// Магазины и управление данными — только для владельца.
import { change, run } from './db.js';
import { loadDemo } from './demo.js';
import { catalogWithHistory, overview } from './forecast.js';
import { created, fail, HttpError, notFound } from './http.js';
import * as present from './present.js';
import { lowStock, sum, summary, turnover, warehouse } from './reports.js';
import { demoAllowed } from './settings.js';
import { check } from './validate.js';

/** Сколько магазинов может создать владелец. */
const MAX_STORES = 20;

const RULES = { name: 'required|string|max:60', address: 'nullable|string|max:120' };
const PERIOD_DAYS = { today: 1, week: 7, month: 30 };

/** Сводка по всем магазинам: выручка, чеки, прибыль, склад и что заканчивается — по каждому и в сумме. */
export async function index({ db, clock, input, store: current }) {
  const period = check(input, { period: 'nullable|in:today,week,month' }).period ?? 'today';
  const days = PERIOD_DAYS[period];
  const [stores] = await run(db, [['SELECT * FROM kassa_stores ORDER BY id']]);
  const data = await run(db, stores.flatMap(({ id }) => [...turnover(id, clock.nested(days)), catalogWithHistory(clock, id)]));

  const rows = stores.map((s, i) => {
    const [sales, returns, products] = data.slice(i * 3, i * 3 + 3);
    const forecast = overview(clock, products);

    return {
      ...present.store(s),
      current: s.id === current.id,
      summary: summary(sales, returns),
      warehouse: warehouse(products),
      low_stock: lowStock(products).length,
      running_out: forecast.running_out_count,
      dead_frozen: forecast.dead_frozen,
    };
  });
  const total = (part, key) => sum(rows.map((r) => r[part]), key);
  const [revenue, gross, checks, profit] = ['revenue', 'gross', 'checks', 'profit'].map((key) => total('summary', key));

  return {
    period,
    from: clock.back(days).toString(),
    to: clock.today.toString(),
    stores: rows,
    total: {
      stores: rows.length,
      revenue,
      gross,
      refunds: total('summary', 'refunds'),
      checks,
      units: total('summary', 'units'),
      avg: checks ? present.round(gross / checks) : 0,
      profit,
      margin_pct: revenue > 0 ? present.percent(profit, revenue) : null,
      warehouse_cost: total('warehouse', 'cost'),
      warehouse_units: total('warehouse', 'units'),
      low_stock: sum(rows, 'low_stock'),
      running_out: sum(rows, 'running_out'),
      dead_frozen: sum(rows, 'dead_frozen'),
    },
  };
}

/** Новый магазин: пустой каталог, своя нумерация документов; продавцов владелец добавит в нём. */
export async function create({ db, clock, input }) {
  const { name, address = null } = check(input, RULES);
  for (;;) {
    const [stores] = await run(db, [['SELECT name FROM kassa_stores']]);
    if (stores.length >= MAX_STORES) fail('name', `Можно создать не больше ${MAX_STORES} магазинов`);
    // сравниваем здесь: lower() в SQLite не переводит кириллицу в нижний регистр
    if (stores.some((s) => s.name.toLowerCase() === name.toLowerCase())) fail('name', `Магазин «${name}» уже есть`);

    const [[store]] = await run(db, [[
      'INSERT INTO kassa_stores (name, address, created_at) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM kassa_stores) = ? RETURNING *',
      name, address, clock.now, stores.length,
    ]]);
    if (store) return created({ store: present.store(store) });
    // пока проверяли, появился ещё один магазин — проверяем заново
  }
}

/** Переключиться на другой магазин: на этом устройстве владелец работает уже в нём. */
export async function enter({ db, id, tokenId }) {
  const [, [store]] = await run(db, [
    ['UPDATE kassa_tokens SET store_id = ?1 WHERE id = ?2 AND EXISTS (SELECT 1 FROM kassa_stores WHERE id = ?1)', id, tokenId],
    ['SELECT * FROM kassa_stores WHERE id = ?', id],
  ]);
  if (!store) throw notFound();

  return { store: present.store(store) };
}

/** Название и адрес текущего магазина. */
export async function update({ db, store, input }) {
  const { name, address = null } = check(input, RULES);
  const [[saved]] = await run(db, [['UPDATE kassa_stores SET name = ?, address = ? WHERE id = ? RETURNING *', name, address, store.id]]);

  return { store: present.store(saved) };
}

/** Заменяет все данные демо-магазинами; все сотрудники входят заново по демо-PIN. */
export async function demo(c) {
  if (!demoAllowed(c.env)) throw new HttpError(404, 'Демо-данные на этом сервере отключены');
  await loadDemo(c);

  return { ok: true, relogin: true };
}

/** Удаляет товары и документы текущего магазина; сотрудники и название остаются. Нужна только для выхода из демо. */
export async function wipe({ env, db, store }) {
  if (!demoAllowed(env)) throw new HttpError(404, 'Очистка данных на этом сервере отключена');

  return change(db, store.id, [], (s) => {
    Object.assign(s, { next_sale_no: 1001, next_return_no: 1, next_income_no: 1, next_audit_no: 1 });

    return {
      writes: [
        ...['kassa_sales', 'kassa_incomes', 'kassa_audits', 'kassa_products'].map((table) => [`DELETE FROM ${table} WHERE store_id = ?`, s.id]),
        ['UPDATE kassa_stores SET is_demo = 0 WHERE id = ?', s.id],
      ],
      reads: [],
      result: () => ({ ok: true }),
    };
  });
}
