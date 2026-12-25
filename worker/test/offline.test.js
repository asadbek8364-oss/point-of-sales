// Чеки, пробитые без связи: очередь уходит на сервер без дублей, конфликты остатков записываются.
// Те же проверки, что в tests/Feature/Kassa/KassaOfflineSyncTest.php обычной версии.
import { beforeEach, expect, it } from 'vitest';
import { clock, count, Device, firstStore, makeEmployee, makeProduct, makeStore, row, rows, signedIn, stockOf, travelTo } from './helpers.js';

let store;
let owner;
let seller;
let api;

beforeEach(async () => {
  store = await firstStore();
  owner = await makeEmployee('Владелец', '5728');
  seller = await makeEmployee('Азиз', '2846', store);
  api = await signedIn(seller);
});

const minutesAgo = (n) => new Date(Date.now() - n * 60000).toISOString();
const item = (p, qty) => ({ product_id: p.id, qty, name: p.name, price: p.sell_price });

/** Чек в том виде, в каком его кладёт в очередь телефон. */
const offline = (items, extra) => ({
  client_uuid: crypto.randomUUID(), store_id: store.id, sold_at: minutesAgo(30), payment: 'card',
  client_total: items.reduce((sum, i) => sum + i.qty * i.price, 0), items, ...extra,
});
const sync = (...sales) => api.post('sales/sync', { sales });

it('чек сохраняется со временем устройства, остаток уменьшается', async () => {
  const p = await makeProduct({ sell_price: 35000, buy_price: 14000, stock: 10 });
  const sold_at = new Date(Math.floor(Date.now() / 60000 - 120) * 60000).toISOString();
  const { results, products } = await sync(offline([item(p, 3)], { payment: 'cash', received: 110000, customer: ' Тимур ', sold_at }));

  expect(results).toMatchObject([{ status: 'created', store_id: store.id, sale: { number: 1001, total: 105000, offline: true, conflict: false, shortage_units: 0, employee: { id: seller.id } } }]);
  expect(products).toMatchObject([{ id: p.id, stock: 7 }]);

  const { sale } = await api.get(`sales/${results[0].sale.id}`);
  expect(sale).toMatchObject({ offline: true, client_total: 105000, customer: 'Тимур', change: 5000, items: [{ shortage: 0 }] });
  expect(Date.parse(sale.created_at)).toBe(Date.parse(sold_at));
  expect(sale.synced_at).not.toBeNull();
  expect((await row('SELECT cost_total FROM kassa_sales')).cost_total).toBe(42000);
  expect((await api.get('journal')).entries[0].offline).toBe(true);
});

it('повторная отправка не создаёт дублей', async () => {
  const p = await makeProduct({ stock: 10 });
  const sale = offline([item(p, 2)]);

  // тот же чек дважды в одной пачке и ещё раз позже (ответ сервера потерялся)
  expect((await sync(sale, sale)).results.map((r) => r.status)).toEqual(['created', 'replay']);
  expect(await sync(sale)).toMatchObject({ results: [{ status: 'replay', sale: { number: 1001 } }], products: [] });

  expect(await count('kassa_sales')).toBe(1);
  expect(await stockOf(p)).toBe(8);
});

it('чек, дошедший до сервера сразу, очередь не удваивает', async () => {
  const p = await makeProduct({ stock: 5 });
  const sale = offline([item(p, 1)]);
  await api.post('sales', { client_uuid: sale.client_uuid, items: [{ product_id: p.id, qty: 1 }], payment: 'card' }, 201);

  expect((await sync(sale)).results[0].status).toBe('replay');
  expect(await count('kassa_sales')).toBe(1);
  expect(await stockOf(p)).toBe(4);
});

it('при нехватке товара чек принимается, остаток доходит до нуля, недостача записывается', async () => {
  const p = await makeProduct({ name: 'Стекло', sell_price: 39000, stock: 1 });
  const other = await makeProduct({ stock: 4 });
  const total = 3 * 39000 + 25000;

  const { results } = await sync(offline([item(p, 3), item(other, 1)]));
  expect(results).toMatchObject([{ status: 'created', sale: { conflict: true, shortage_units: 2, total } }]);
  expect(await stockOf(p)).toBe(0);
  expect(await stockOf(other)).toBe(3);
  expect((await api.get(`sales/${results[0].sale.id}`)).sale).toMatchObject({ conflict: true, items: [{ qty: 3, shortage: 2 }, { qty: 1, shortage: 0 }] });
  // продажа учтена полностью: деньги и штуки
  expect((await api.get('reports?period=week')).summary).toMatchObject({ units: 4, revenue: total });
  expect((await api.get('journal')).entries[0].conflict).toBe(true);
});

it('несколько чеков одной пачки делят остаток по очереди', async () => {
  const p = await makeProduct({ stock: 5 });
  const { results, products } = await sync(offline([item(p, 2)]), offline([item(p, 2)]), offline([item(p, 2)]));
  expect(results.map((r) => [r.sale.number, r.sale.shortage_units])).toEqual([[1001, 0], [1002, 0], [1003, 1]]);
  expect(products).toMatchObject([{ id: p.id, stock: 0 }]);
});

it('последний товар, проданный без связи на двух устройствах, записан в обоих чеках', async () => {
  const p = await makeProduct({ stock: 1 });
  const second = await signedIn(owner);
  expect((await sync(offline([item(p, 1)]))).results[0].sale.conflict).toBe(false);
  expect((await second.post('sales/sync', { sales: [offline([item(p, 1)])] })).results[0]).toMatchObject({ status: 'created', sale: { conflict: true, number: 1002 } });
  expect(await stockOf(p)).toBe(0);
});

it('цены берутся с сервера, сумма с устройства сохраняется для сверки', async () => {
  const p = await makeProduct({ sell_price: 30000, stock: 5 });
  const sale = offline([item(p, 2)]);
  await rows('UPDATE kassa_products SET sell_price = 32000 WHERE id = ?', p.id); // пока чек ждал, цену подняли
  expect((await sync(sale)).results[0].sale).toMatchObject({ total: 64000, client_total: 60000, conflict: true });
});

it('товар, удалённый за это время, записан по названию и цене с устройства', async () => {
  const p = await makeProduct({ name: 'Попсокет', sell_price: 29000, stock: 3 });
  const sale = offline([item(p, 2)]);
  await (await signedIn(owner)).delete(`products/${p.id}`);

  const { results } = await sync(sale);
  expect(results[0]).toMatchObject({ status: 'created', sale: { total: 58000 } });
  expect((await api.get(`sales/${results[0].sale.id}`)).sale.items).toMatchObject([{ product_id: null, name: 'Попсокет', qty: 2, shortage: 2 }]);
});

it('если часы устройства врут, берётся время сервера', async () => {
  const p = await makeProduct({ stock: 10 });
  travelTo('2026-11-03T15:00:00+05:00');
  await api.login(seller);
  await sync(...['2027-01-01T10:00:00+05:00', '2026-08-01T10:00:00+05:00', '2026-11-02T18:30:00+05:00'].map((sold_at) => offline([item(p, 1)], { sold_at })));

  const times = (await rows('SELECT created_at FROM kassa_sales ORDER BY number')).map((s) => clock().iso(s.created_at));
  expect(times).toEqual(['2026-11-03T15:00:00+05:00', '2026-11-03T15:00:00+05:00', '2026-11-02T18:30:00+05:00']);
});

it('неверные чеки и чеки чужого магазина отклоняются по одному, остальные проходят', async () => {
  const p = await makeProduct({ stock: 10 });
  const foreign = await makeStore('Другой');
  const q = await makeProduct({ store: foreign, stock: 4 });

  const { results } = await sync(
    offline([item(p, 1)], { payment: 'crypto' }),
    offline([item(q, 1)], { store_id: foreign.id }),
    offline([item(p, 1)]),
    'мусор',
    offline([item(p, 1)], { sold_at: '2026-02-30T10:00:00Z' }),
  );
  expect(results.map((r) => r.message ?? r.status)).toEqual([
    'Недопустимое значение поля «способ оплаты»',
    'Чек пробит в магазине, где этот сотрудник не работает',
    'created',
    'Заполните поле «идентификатор чека»',
    'Поле «время продажи» должно быть датой',
  ]);
  expect(await stockOf(p)).toBe(9);
  expect(await stockOf(q)).toBe(4);
  await api.post('sales/sync', { sales: [] }, 422);
  await api.post('sales/sync', { sales: Array(51).fill(offline([item(p, 1)])) }, 422);
});

it('очередь владельца из другого магазина сохраняется в том магазине', async () => {
  const other = await makeStore('Чиланзар');
  const q = await makeProduct({ store: other, stock: 4 });
  api = await signedIn(owner, store); // владелец уже переключился обратно

  const { results, products } = await sync(offline([item(q, 1)], { store_id: other.id }));
  expect(results).toMatchObject([{ status: 'created', store_id: other.id }]);
  expect(products).toEqual([]); // товары другого магазина в каталог текущего не попадают
  expect(await stockOf(q)).toBe(3);
  expect(await rows('SELECT store_id FROM kassa_sales')).toEqual([{ store_id: other.id }]);
  expect(await api.get('sales')).toEqual({ sales: [] });
});

it('тот же client_uuid в другом магазине не проводится второй раз', async () => {
  const other = await makeStore('Чиланзар');
  const [p, q] = [await makeProduct(), await makeProduct({ store: other })];
  api = await signedIn(owner, store);
  const sale = offline([item(p, 1)]);
  await sync(sale);
  expect((await sync({ ...sale, store_id: other.id })).results[0]).toEqual({ client_uuid: sale.client_uuid, status: 'rejected', message: 'Этот чек уже проведён в другом магазине' });

  await api.post(`stores/${other.id}/switch`);
  await api.post('sales', { client_uuid: sale.client_uuid, items: [{ product_id: q.id, qty: 1 }], payment: 'card' }, 409);
  expect(await count('kassa_sales')).toBe(1);
});

it('очередь требует входа', async () => {
  const stranger = new Device();
  await stranger.post('sales/sync', { sales: [{ client_uuid: crypto.randomUUID() }] }, 401);
  await stranger.get('ping', 401);
  expect((await api.get('ping')).store_id).toBe(store.id);
});
