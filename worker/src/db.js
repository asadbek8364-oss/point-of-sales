// Работа с D1. Запрос — массив [SQL, ...параметры].
import { HttpError, notFound } from './http.js';

/** Выполняет запросы одной транзакцией и возвращает строки каждого из них. */
export async function run(db, queries) {
  if (!queries.length) return [];
  const results = await db.batch(queries.map(([sql, ...params]) => db.prepare(sql).bind(...params)));

  return results.map((r) => r.results);
}

/** Добавляет все строки одним запросом. Ключи объектов — колонки таблицы. */
export function insert(table, rows) {
  const columns = Object.keys(rows[0]);

  return [
    `INSERT INTO ${table} (${columns.join(', ')}) SELECT ${columns.map((c) => `value ->> '${c}'`).join(', ')} FROM json_each(?) ORDER BY key`,
    JSON.stringify(rows),
  ];
}

/** Позиции документов. id документа ещё неизвестен, поэтому строка ссылается на него номером (number). */
export function insertItems(table, documents, link, storeId, rows) {
  const columns = Object.keys(rows[0]).filter((c) => c !== 'number');

  return [
    `INSERT INTO ${table} (${link}, created_at, ${columns.join(', ')})
     SELECT d.id, d.created_at, ${columns.map((c) => `v.value ->> '${c}'`).join(', ')}
     FROM json_each(?2) v CROSS JOIN ${documents} d ON d.store_id = ?1 AND d.number = v.value ->> 'number' ORDER BY v.key`,
    storeId, JSON.stringify(rows),
  ];
}

/** Выдаёт следующий номер документа: sale | return | income | audit. Сохранит его change(). */
export const take = (store, kind) => store[`next_${kind}_no`]++;

/** База недоступна: обрыв связи, перегрузка, исчерпан дневной лимит. Ошибки самих запросов D1 помечает кодом SQLITE_…. */
export const isOutage = (e) => /^D1_ERROR|Network connection lost/.test(e.message) && !e.message.includes('SQLITE_');

const CONFLICT = /constraint failed: kassa_(stores\.rev|sales\.client_uuid)/;
const MAX_ATTEMPTS = 12;

/**
 * Меняет данные магазина так, будто все кассы работают строго по очереди.
 *
 * D1 не держит транзакцию открытой, пока Worker считает. Поэтому: читаем данные и метку магазина rev, считаем
 * и одним пакетом (это транзакция) записываем результат вместе с новой меткой. Если магазин тем временем изменила
 * другая касса, метка уже другая: rev получает NULL, нарушается NOT NULL, весь пакет откатывается — и мы повторяем
 * с чтения. Это работает, пока любая запись товаров и документов идёт через change().
 *
 * По метке видно и судьбу записи, ответ на которую потерялся в сети: в базе наша метка — операция прошла,
 * прежняя — не прошла, повторяем. Если за это время магазин изменила другая касса, узнать уже нельзя:
 * отвечаем ошибкой, но дважды операцию не проводим.
 *
 * @param load  запросы, по которым считается операция
 * @param plan  (магазин, ...строки load) → { writes, reads, result }: что записать, что перечитать после записи
 *              и как собрать ответ из перечитанного. Без writes — только ответить.
 */
export async function change(db, storeId, load, plan) {
  const mark = crypto.randomUUID();
  let lost = null; // запись, ответ на которую не пришёл
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const [[store], ...found] = await run(db, [['SELECT * FROM kassa_stores WHERE id = ?', storeId], ...load]);
    if (!store) throw notFound();
    const { rev } = store;
    if (lost && rev === mark) return lost.step.result(...(await run(db, lost.step.reads)));
    if (lost && rev !== lost.rev) throw lost.error;

    const step = plan(store, ...found);
    const writes = step.writes?.length ? [moveOn(store, rev, mark), ...step.writes] : [];
    let rows;
    try {
      rows = await run(db, [...writes, ...step.reads]);
    } catch (error) {
      if (isOutage(error) && !lost) {
        lost = { step, rev, error };
        await scheduler.wait(200);
      } else if (CONFLICT.test(error.message)) {
        await scheduler.wait(Math.random() * 20 * attempt);
      } else {
        throw error;
      }
      continue;
    }

    return step.result(...rows.slice(writes.length));
  }
  throw new HttpError(503, 'Слишком много операций одновременно, попробуйте ещё раз');
}

const moveOn = (store, rev, mark) => [
  `UPDATE kassa_stores SET rev = CASE WHEN rev = ?2 THEN ?3 END,
     next_sale_no = ?4, next_return_no = ?5, next_income_no = ?6, next_audit_no = ?7 WHERE id = ?1`,
  store.id, rev, mark, store.next_sale_no, store.next_return_no, store.next_income_no, store.next_audit_no,
];
