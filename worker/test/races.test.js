// Несколько касс одновременно и обрывы связи с базой: остатки сходятся, документы не теряются и не двоятся.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { count, Device, firstStore, line, makeEmployee, makeProduct, row, rows, signedIn, stockOf } from './helpers.js';

let owner;
let seller;
let api;

beforeEach(async () => {
  owner = await makeEmployee('Владелец', '5728');
  seller = await makeEmployee('Азиз', '2846', await firstStore());
  api = await signedIn(seller);
});

const times = (n, fn) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
const post = async (device, path, body) => (await device.fetch('POST', `/api/kassa/${path}`, { body: JSON.stringify(body) })).status;
const statuses = (list) => list.reduce((sum, s) => ({ ...sum, [s]: (sum[s] ?? 0) + 1 }), {});

describe('одновременные операции', () => {
  it('двадцать касс продают последние десять штук: проданы ровно десять', async () => {
    const p = await makeProduct({ stock: 10 });
    const done = await times(20, () => post(api, 'sales', { items: [line(p, 1)], payment: 'card' }));

    expect(statuses(done)).toEqual({ 201: 10, 422: 10 });
    expect(await stockOf(p)).toBe(0);
    expect((await rows('SELECT number FROM kassa_sales ORDER BY number')).map((s) => s.number)).toEqual([1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010]);
  });

  it('один и тот же чек, отправленный много раз сразу, проводится однажды', async () => {
    const p = await makeProduct({ stock: 10 });
    const sale = { client_uuid: crypto.randomUUID(), store_id: p.store_id, payment: 'card', items: [line(p, 2)] };
    const done = await times(8, (i) => (i % 2 ? post(api, 'sales', sale) : post(api, 'sales/sync', { sales: [sale] })));

    expect(done.every((s) => s === 200 || s === 201)).toBe(true);
    expect(await count('kassa_sales')).toBe(1);
    expect(await count('kassa_sale_items')).toBe(1);
    expect(await stockOf(p)).toBe(8);
  });

  it('продажа, приход, инвентаризация и правка товара не затирают друг друга', async () => {
    const [p, q] = [await makeProduct({ stock: 50 }), await makeProduct({ stock: 5 })];
    const boss = await signedIn(owner);
    const card = { name: 'Новое имя', category: 'cases', barcode: p.barcode, buy_price: 10000, sell_price: 30000, min_stock: 1 };
    const done = await Promise.all([
      ...Array.from({ length: 6 }, () => post(api, 'sales', { items: [line(p, 1)], payment: 'card' })),
      ...Array.from({ length: 6 }, () => post(boss, 'incomes', { items: [{ ...line(p, 10), cost: 12000 }] })),
      post(boss, 'audits', { counts: [{ product_id: q.id, actual: 7 }] }),
      boss.fetch('PUT', `/api/kassa/products/${p.id}`, { body: JSON.stringify(card) }).then((r) => r.status),
    ]);

    expect(statuses(done)).toEqual({ 200: 1, 201: 13 });
    expect(await row('SELECT name, stock, sell_price FROM kassa_products WHERE id = ?', p.id)).toEqual({ name: 'Новое имя', stock: 50 - 6 + 60, sell_price: 30000 });
    expect(await stockOf(q)).toBe(7);
  });

  it('вернуть одну вещь дважды нельзя', async () => {
    const p = await makeProduct();
    const { sale } = await api.post('sales', { items: [line(p, 1)], payment: 'card' }, 201);
    const refund = { sale_id: sale.id, items: [{ sale_item_id: sale.items[0].id, qty: 1 }], reason: 'Брак' };
    expect(statuses(await times(5, () => post(api, 'returns', refund)))).toEqual({ 201: 1, 422: 4 });
    expect(await stockOf(p)).toBe(10);
  });

  it('параллельным перебором нельзя проверить больше пяти PIN', async () => {
    const done = await times(20, (i) => post(new Device(), 'login', { employee_id: owner.id, pin: String(9000 + i) }));
    expect(statuses(done)).toEqual({ 422: 5, 429: 15 });
  });

  it('две первые настройки сразу дают одного владельца', async () => {
    await rows('DELETE FROM kassa_employees');
    const done = await times(4, (i) => post(new Device(), 'setup', { store_name: `Магазин ${i}`, owner_name: `Владелец ${i}`, pin: '5728' }));
    expect(statuses(done)).toEqual({ 201: 1, 409: 3 });
    const [{ store, name }] = await rows('SELECT s.name AS store, e.name FROM kassa_stores s, kassa_employees e');
    expect(store.at(-1)).toBe(name.at(-1)); // название магазина — от того же, кто стал владельцем
  });
});

describe('обрыв связи с базой', () => {
  /**
   * База, с которой рвётся связь на записи. Исход каждой следующей записи: 'lost' — записала, но ответ не дошёл;
   * 'down' — не дошёл и сам запрос; функция — записала, ответ не дошёл, а за это время произошло ещё что-то;
   * ошибка — база не записала и ответила этой ошибкой.
   */
  const unreliable = (...outcomes) => ({
    prepare: (sql) => ({ bind: (...params) => Object.assign(env.DB.prepare(sql).bind(...params), { writes: sql.includes('SET rev') }) }),
    async batch(statements) {
      const outcome = statements.some((s) => s.writes) ? outcomes.shift() : undefined;
      if (outcome instanceof Error) throw outcome;
      const result = outcome === 'down' ? null : await env.DB.batch(statements);
      if (!outcome) return result;
      if (typeof outcome === 'function') await outcome();
      throw new Error('D1_ERROR: Network connection lost.');
    },
  });

  it.each([['ответ потерян', 'lost'], ['запрос не дошёл', 'down']])('%s: операция проводится ровно один раз', async (_, outcome) => {
    const p = await makeProduct({ stock: 10 });
    api.env.DB = unreliable(outcome);
    const { sale } = await api.post('sales', { items: [line(p, 1)], payment: 'card' }, 201);
    expect(sale).toMatchObject({ number: 1001, items: [{ product_id: p.id, qty: 1 }] });

    api.env.DB = unreliable(outcome);
    expect((await api.post('incomes', { items: [{ ...line(p, 5), cost: 1 }] }, 201)).income.number).toBe(1);

    api.env.DB = env.DB;
    expect(await stockOf(p)).toBe(14);
    expect([await count('kassa_sales'), await count('kassa_incomes')]).toEqual([1, 1]);
  });

  it('если судьбу записи уже не узнать, отвечает «нет связи», но дважды не проводит', async () => {
    const p = await makeProduct({ stock: 10 });
    const other = await signedIn(owner);
    api.env.DB = unreliable(() => other.post('sales', { items: [line(p, 1)], payment: 'card' }, 201));
    const sale = { client_uuid: crypto.randomUUID(), items: [line(p, 2)], payment: 'card' };
    expect(await post(api, 'sales', sale)).toBe(503);

    // приложение положит чек в очередь с тем же client_uuid — и получит уже проведённый
    const { results } = await api.post('sales/sync', { sales: [{ ...sale, store_id: p.store_id }] });
    expect(results[0]).toMatchObject({ status: 'replay', sale: { number: 1001 } });
    expect(await stockOf(p)).toBe(7);
  });

  it.each([
    ['нет связи', 'down'],
    ['исчерпан дневной лимит', new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.")],
  ])('пока база недоступна (%s), отвечает 503: приложение копит продажи на устройстве', async (_, outcome) => {
    const p = await makeProduct();
    const sale = { client_uuid: crypto.randomUUID(), store_id: p.store_id, items: [line(p, 1)], payment: 'card' };
    for (const [path, body] of [['sales', sale], ['sales/sync', { sales: [sale] }]]) {
      api.env.DB = unreliable(outcome, outcome);
      expect(await post(api, path, body)).toBe(503);
    }
    expect(await stockOf(p)).toBe(10);
  });

  it('если магазин слишком занят, очередь не отклоняется, а ждёт следующей попытки', async () => {
    const p = await makeProduct();
    const busy = new Error('D1_ERROR: NOT NULL constraint failed: kassa_stores.rev: SQLITE_CONSTRAINT');
    api.env.DB = unreliable(...Array(12).fill(busy));
    expect(await post(api, 'sales/sync', { sales: [{ client_uuid: crypto.randomUUID(), store_id: p.store_id, items: [line(p, 1)], payment: 'card' }] })).toBe(503);
  });
});
