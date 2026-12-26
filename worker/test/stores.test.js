// Несколько магазинов: создание, переключение, изоляция данных, сводка владельца.
// Те же проверки, что в tests/Feature/Kassa/KassaMultiStoreTest.php обычной версии.
// Кроме того, каждый запрос к таблицам магазинов во всех тестах обязан содержать store_id (см. helpers.js).
import { beforeEach, expect, it } from 'vitest';
import { count, Device, firstStore, line, makeEmployee, makeProduct, makeStore, row, rows, signedIn, stockOf } from './helpers.js';

let a;
let b;
let owner;
let sellerA;
let sellerB;

beforeEach(async () => {
  await rows("UPDATE kassa_stores SET name = 'Юнусабад'");
  a = await firstStore();
  b = await makeStore('Чиланзар');
  owner = await makeEmployee('Владелец', '5728');
  sellerA = await makeEmployee('Азиз', '2846', a);
  sellerB = await makeEmployee('Мадина', '3957', b);
});

const names = (list) => list.map((x) => x.name);

it('владелец создаёт магазин и переключается на него', async () => {
  const api = await signedIn(owner, a);
  expect(await api.get('bootstrap')).toMatchObject({ store: { id: a.id }, stores: [{ id: a.id }, { id: b.id }] });

  expect((await api.post('stores', { name: 'юнусабад' }, 422)).errors.name).toEqual(['Магазин «юнусабад» уже есть']);
  const { store } = await api.post('stores', { name: 'Сергели', address: 'ул. Янги Сергели, 5' }, 201);
  expect(store).toMatchObject({ name: 'Сергели', address: 'ул. Янги Сергели, 5', is_demo: false });

  expect((await api.post(`stores/${store.id}/switch`)).store.id).toBe(store.id);
  const start = await api.get('bootstrap');
  expect(start).toMatchObject({ store: { name: 'Сергели' }, products: [] });
  expect(start.stores).toHaveLength(3);
  expect(names((await api.get('employees')).employees)).toEqual(['Владелец']); // продавцы остались в своих магазинах
  await api.post('stores/999/switch', undefined, 404);
});

it('магазинов может быть не больше двадцати', async () => {
  const api = await signedIn(owner);
  for (let n = 3; n <= 20; n++) await api.post('stores', { name: `Магазин ${n}` }, 201);
  expect((await api.post('stores', { name: 'Лишний' }, 422)).errors.name).toEqual(['Можно создать не больше 20 магазинов']);
});

it('товары и документы магазинов не видны друг другу', async () => {
  const pa = await makeProduct({ store: a, name: 'Кабель А', stock: 5 });
  const pb = await makeProduct({ store: b, name: 'Кабель Б', barcode: pa.barcode, stock: 7 });

  const inA = await signedIn(sellerA);
  expect(names((await inA.get('products')).products)).toEqual(['Кабель А']);
  await inA.get(`products/${pb.id}`, 404);
  await inA.put(`products/${pb.id}`, { name: 'Чужой', category: 'cables', buy_price: 1, sell_price: 2, min_stock: 0 }, 404);
  // чужой товар нельзя продать, оприходовать и пересчитать: для этого магазина его нет
  expect((await inA.post('sales', { items: [line(pb, 1)], payment: 'card' }, 422)).errors).toHaveProperty('items');
  expect((await inA.post('incomes', { items: [{ ...line(pb, 1), cost: 1 }] }, 422)).errors).toHaveProperty('items');
  expect((await inA.post('audits', { counts: [{ product_id: pb.id, actual: 0 }] }, 201)).audit.checked).toBe(0);
  const { sale } = await inA.post('sales', { items: [line(pa, 2)], payment: 'card' }, 201);
  expect(sale.number).toBe(1001);
  const { income } = await inA.post('incomes', { items: [{ ...line(pa, 1), cost: 5000 }] }, 201);
  const refundOf = (s) => ({ sale_id: s.id, items: [{ sale_item_id: s.items[0].id, qty: 1 }], reason: 'Брак' });
  const { return: refund } = await inA.post('returns', refundOf(sale), 201);

  const inB = await signedIn(sellerB);
  await inB.get(`sales/${sale.id}`, 404);
  await inB.get(`returns/${refund.id}`, 404);
  await inB.get(`incomes/${income.id}`, 404);
  await inB.get('audits/1', 404);
  await inB.get(`employees/${sellerA.id}`, 404);
  expect((await inB.post('returns', refundOf(sale), 422)).errors.sale_id).toEqual(['Не найдено: «чек»']);
  expect(await inB.get('sales')).toEqual({ sales: [] });
  expect(await inB.get('returns')).toEqual({ returns: [] });
  expect(await inB.get('incomes')).toEqual({ incomes: [] });
  expect(await inB.get('audits')).toEqual({ audits: [] });
  expect((await inB.get('journal')).counts.all).toBe(0);
  expect((await inB.get('journal?q=1')).total).toBe(0);
  expect((await inB.get('dashboard')).today.checks).toBe(0);
  expect((await inB.get('reports?period=all'))).toMatchObject({ summary: { revenue: 0 }, top: [], by_seller: [] });

  // своя нумерация документов в каждом магазине
  expect((await inB.post('sales', { items: [line(pb, 1)], payment: 'qr' }, 201)).sale.number).toBe(1001);
  expect((await inB.post('incomes', { items: [{ ...line(pb, 3), cost: 9000 }] }, 201)).income.number).toBe(1);
  expect(await stockOf(pa)).toBe(5); // 5 − 2 + 1 + 1
  expect(await stockOf(pb)).toBe(9); // 7 − 1 + 3
});

it('продавец всегда работает в своём магазине и магазинами не управляет', async () => {
  await makeProduct({ store: b, name: 'Только в Б' });
  const api = new Device();
  expect((await api.login(sellerB, a)).store.id).toBe(b.id);
  expect(await api.get('bootstrap')).toMatchObject({ store: { id: b.id }, products: [{ name: 'Только в Б' }], stores: [{ id: b.id }] });

  await api.get('stores', 403);
  await api.post('stores', { name: 'Мой' }, 403);
  await api.post(`stores/${a.id}/switch`, undefined, 403);
  expect((await api.get('ping')).store_id).toBe(b.id);
});

it('экран входа показывает сотрудников выбранного магазина', async () => {
  const api = new Device();
  const inStore = async (id) => api.get(`options?store_id=${id}`);
  expect(await inStore(a.id)).toMatchObject({ store: { name: 'Юнусабад' }, stores: [{ id: a.id }, { id: b.id }] });
  expect(names((await inStore(a.id)).employees)).toEqual(['Владелец', 'Азиз']);
  expect(names((await inStore(b.id)).employees)).toEqual(['Владелец', 'Мадина']);
  expect((await inStore(999)).store.id).toBe(a.id);
});

it('продавец принадлежит магазину, а владелец — всем', async () => {
  const api = await signedIn(owner, b);
  const { employee } = await api.post('employees', { name: 'Сардор', role: 'seller', pin: '7391' }, 201);
  expect(names((await api.get('employees')).employees)).toEqual(['Владелец', 'Мадина', 'Сардор']);
  await api.get(`employees/${sellerA.id}`, 404);
  await api.put(`employees/${sellerA.id}`, { name: 'Чужой', role: 'seller' }, 404);
  await api.post(`employees/${sellerA.id}/toggle`, undefined, 404);

  await api.put(`employees/${employee.id}`, { name: 'Сардор', role: 'owner' }); // теперь работает во всех магазинах
  await api.post(`stores/${a.id}/switch`);
  expect(names((await api.get('employees')).employees)).toEqual(['Владелец', 'Сардор', 'Азиз']);
});

it('владелец видит сводку по всем магазинам', async () => {
  const pa = await makeProduct({ store: a, sell_price: 30000, buy_price: 10000, stock: 10 });
  const pb = await makeProduct({ store: b, sell_price: 50000, buy_price: 20000, stock: 4, min_stock: 5 });
  await (await signedIn(sellerA)).post('sales', { items: [line(pa, 2)], payment: 'cash' }, 201);
  await (await signedIn(sellerB)).post('sales', { items: [line(pb, 1)], payment: 'card' }, 201);

  const api = await signedIn(owner, a);
  const { stores, total } = await api.get('stores?period=today');
  expect(stores).toMatchObject([
    { name: 'Юнусабад', current: true, summary: { revenue: 60000 }, low_stock: 0 },
    { name: 'Чиланзар', current: false, summary: { revenue: 50000 }, low_stock: 1 },
  ]);
  expect(total).toMatchObject({ stores: 2, revenue: 110000, checks: 2, avg: 55000, profit: 40000 + 30000, warehouse_cost: 8 * 10000 + 3 * 20000 });
  await api.get('stores?period=year', 422);
  expect((await api.get('dashboard')).today.revenue).toBe(60000); // сводка не сбивает текущий магазин
});

it('название, адрес и очистка касаются только текущего магазина', async () => {
  const pa = await makeProduct({ store: a });
  const pb = await makeProduct({ store: b });
  const api = await signedIn(owner, b, { KASSA_DEMO_ENABLED: 'true' });
  await api.post('sales', { items: [line(pb, 1)], payment: 'card' }, 201);

  expect((await api.put('store', { name: 'Чиланзар-2' })).store).toMatchObject({ id: b.id, name: 'Чиланзар-2' });
  await api.post('data/wipe');

  expect(names(await rows('SELECT name FROM kassa_stores ORDER BY id'))).toEqual(['Юнусабад', 'Чиланзар-2']);
  expect(await rows('SELECT id FROM kassa_products')).toEqual([{ id: pa.id }]);
  expect(await count('kassa_sales')).toBe(0);
  expect((await row('SELECT next_sale_no FROM kassa_stores WHERE id = ?', b.id)).next_sale_no).toBe(1001);
});
