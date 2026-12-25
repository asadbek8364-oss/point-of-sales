// Касса одного магазина: вход, продажи, возвраты, приход, инвентаризация, отчёты, товары, первая настройка, демо.
// Те же проверки, что в tests/Feature/Kassa/KassaApiTest.php обычной версии.
import { beforeEach, describe, expect, it } from 'vitest';
import { clock, count, daysAgo, Device, firstStore, line, makeEmployee, makeProduct, oldProduct, row, rows, signedIn, stockOf, travelTo } from './helpers.js';
import { pinProblem } from '../src/pin.js';

const OWNER = ['Бахтиёр Каримов', '1111'];
const SELLER = ['Азиз Рахимов', '2222'];

describe('работа кассы', () => {
  let owner;
  let seller;
  let api;

  beforeEach(async () => {
    owner = await makeEmployee(...OWNER);
    seller = await makeEmployee(...SELLER, await firstStore());
    api = await signedIn(seller);
  });

  const sell = (items, payment = 'card', extra = {}, expected = 201) => api.post('sales', { items, payment, ...extra }, expected);

  it('без входа не пускает, неверный PIN отклоняет', async () => {
    const stranger = new Device();
    expect(await stranger.get('bootstrap', 401)).toEqual({ message: 'Войдите в кассу заново' });
    const { errors } = await stranger.post('login', { employee_id: seller.id, pin: '9999' }, 422);
    expect(errors.pin).toEqual(['Неверный PIN']);

    await stranger.login(seller);
    expect(await stranger.get('bootstrap')).toMatchObject({ employee: { name: 'Азиз Рахимов' }, store: { name: 'Тестовый магазин' } });
  });

  it('после пяти неверных PIN закрывает вход на 15 минут, верный вход счётчик обнуляет', async () => {
    travelTo('2026-11-03T10:00:00Z');
    const wrong = async (n) => {
      for (let i = 0; i < n; i++) await api.post('login', { employee_id: owner.id, pin: `000${i}` }, 422);
    };
    await wrong(4);
    await new Device().login(owner);
    await wrong(5);
    const { message } = await api.post('login', { employee_id: owner.id, pin: owner.pin }, 429);
    expect(message).toBe('Слишком много попыток. Попробуйте через 900 сек.');
    await new Device().login(seller); // остальные сотрудники входят как обычно

    travelTo('2026-11-03T10:15:01Z');
    await new Device().login(owner);
  });

  it('чек: цены берёт с сервера, считает сдачу, уменьшает остаток', async () => {
    const cable = await makeProduct({ sell_price: 35000, stock: 10 });
    const glass = await makeProduct({ sell_price: 39000, stock: 4 });

    const { sale, products } = await sell([{ ...line(cable, 2), price: 1 }, line(glass, 1)], 'cash', { received: 150000, customer: ' Тимур ' });

    expect(sale).toMatchObject({ number: 1001, total: 109000, received: 150000, change: 41000, customer: 'Тимур', units: 3, employee: { id: seller.id } });
    expect(sale.items.map((i) => [i.name, i.qty, i.price, i.sum])).toEqual([[cable.name, 2, 35000, 70000], [glass.name, 1, 39000, 39000]]);
    expect(await stockOf(cable)).toBe(8);
    expect(await stockOf(glass)).toBe(3);
    expect(products.find((p) => p.id === cable.id).stock).toBe(8);
  });

  it('чек: один товар двумя строками становится одной позицией', async () => {
    const p = await makeProduct({ stock: 3 });
    const { errors } = await sell([line(p, 2), line(p, 2)], 'card', {}, 422);
    expect(errors.items).toEqual([`Недостаточно «${p.name}»: на складе 3 шт`]);

    const { sale } = await sell([line(p, 1), line(p, 2)]);
    expect(sale.items).toHaveLength(1);
    expect(sale.items[0].qty).toBe(3);
  });

  it('больше остатка не продаёт', async () => {
    const p = await makeProduct({ stock: 1 });
    expect((await sell([line(p, 2)], 'card', {}, 422)).errors).toHaveProperty('items');
    expect(await stockOf(p)).toBe(1);
    expect(await count('kassa_sales')).toBe(0);
  });

  it('наличных меньше суммы не принимает', async () => {
    const p = await makeProduct({ sell_price: 35000 });
    expect((await sell([line(p, 1)], 'cash', { received: 30000 }, 422)).errors).toHaveProperty('received');
    expect(await stockOf(p)).toBe(10);
  });

  it('чек с тем же client_uuid сохраняет один раз', async () => {
    const p = await makeProduct({ stock: 5 });
    const client_uuid = crypto.randomUUID();
    const first = await sell([line(p, 1)], 'qr', { client_uuid });
    const second = await sell([line(p, 1)], 'qr', { client_uuid }, 200);

    expect(second).toEqual({ sale: first.sale, products: [], replay: true });
    expect(await stockOf(p)).toBe(4);
    expect(await count('kassa_sales')).toBe(1);
  });

  it('возврат возвращает товар на склад и не даёт вернуть больше купленного', async () => {
    const p = await makeProduct({ sell_price: 35000 });
    const { sale } = await sell([line(p, 2)]);
    const refund = (qty, expected) => api.post('returns', { sale_id: sale.id, items: [{ sale_item_id: sale.items[0].id, qty }], reason: 'Брак' }, expected);

    expect((await refund(1, 201)).return).toMatchObject({ number: 1, total: 35000, sale_number: sale.number, payment: 'card', reason: 'Брак' });
    expect(await stockOf(p)).toBe(9);
    expect((await refund(2, 422)).errors.items).toEqual([`Нельзя вернуть больше, чем куплено: «${p.name}», доступно 1 шт`]);
    expect((await api.get(`sales/${sale.id}`)).sale).toMatchObject({ has_refund: true, items: [{ returned: 1, returnable: 1 }], refunds: [{ total: 35000 }] });
  });

  it('приход увеличивает остаток и обновляет закупочную цену; цена 0 её не трогает', async () => {
    const p = await makeProduct({ buy_price: 9000, stock: 4 });
    const income = (cost) => api.post('incomes', { supplier: 'Hoco Tashkent', items: [{ product_id: p.id, qty: 30, cost }] }, 201);

    expect((await income(8500)).income).toMatchObject({ number: 1, total: 255000, units: 30, supplier: 'Hoco Tashkent' });
    expect((await income(0)).products[0]).toMatchObject({ stock: 64, buy_price: 8500 });
  });

  it('инвентаризация приравнивает остаток к факту и считает расхождения', async () => {
    const short = await makeProduct({ stock: 33, buy_price: 8000 });
    const extra = await makeProduct({ stock: 5, buy_price: 26000 });
    const exact = await makeProduct({ stock: 7 });

    const { audit } = await api.post('audits', { counts: [[short, 31], [extra, 6], [exact, 7]].map(([p, actual]) => ({ product_id: p.id, actual })) }, 201);

    expect(audit).toMatchObject({ checked: 3, matched: 1, shortage_qty: 2, shortage_sum: 16000, surplus_qty: 1, surplus_sum: 26000 });
    expect(await Promise.all([short, extra, exact].map(stockOf))).toEqual([31, 6, 7]);
  });

  it('инвентаризация всего склада — тысячи позиций одним документом', async () => {
    const store = await firstStore();
    await rows(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO kassa_products (store_id, name, category, barcode, buy_price, sell_price, stock, created_at)
      SELECT ?, 'Товар ' || i, 'cables', i, 100, 200, 5, datetime('now') FROM n`, store.id);
    const all = await rows('SELECT id FROM kassa_products');

    const { audit, products } = await api.post('audits', { counts: all.map(({ id }) => ({ product_id: id, actual: 4 })) }, 201);

    expect(audit).toMatchObject({ checked: 5000, shortage_qty: 5000, shortage_sum: 500000 });
    expect(products).toHaveLength(5000);
    expect((await row('SELECT SUM(stock) AS n FROM kassa_products')).n).toBe(20000);
  });

  it('отчёт считает сервер', async () => {
    const cable = await makeProduct({ name: 'Кабель', buy_price: 14000, sell_price: 35000, stock: 20 });
    const pods = await makeProduct({ name: 'Наушники', buy_price: 90000, sell_price: 159000, stock: 5 });
    const { sale } = await sell([line(cable, 2)], 'cash'); // 70 000
    await sell([line(pods, 1), line(cable, 1)], 'card'); // 194 000
    await api.post('returns', { sale_id: sale.id, items: [{ sale_item_id: sale.items[0].id, qty: 1 }], reason: 'Передумал' }, 201);

    const report = await api.get('reports?period=today');
    // себестоимость: 3 кабеля × 14 000 + наушники 90 000 − возврат 14 000 = 118 000
    expect(report.summary).toEqual({ gross: 264000, refunds: 35000, refunds_count: 1, revenue: 229000, checks: 2, units: 3, avg: 132000, profit: 111000, margin_pct: 48 });
    expect(report.by_payment).toEqual([
      { payment: 'cash', value: 35000, share_pct: 15 }, { payment: 'card', value: 194000, share_pct: 85 }, { payment: 'qr', value: 0, share_pct: 0 },
    ]);
    expect(report.by_seller).toEqual([{ employee_id: seller.id, name: seller.name, checks: 2, value: 229000 }]);
    expect(report.top).toEqual([{ product_id: pods.id, name: 'Наушники', qty: 1, value: 159000 }, { product_id: cable.id, name: 'Кабель', qty: 2, value: 70000 }]);
    expect(report.series.points.reduce((sum, p) => sum + p.value, 0)).toBe(229000);

    const dashboard = await api.get('dashboard');
    expect(dashboard.today.revenue).toBe(229000);
    expect(dashboard.recent_sales[0].total).toBe(194000);
  });

  it('отчёт: день и час — по времени магазина, периоды разбиты на часы, дни и месяцы', async () => {
    travelTo('2026-11-03T20:30:00Z'); // в Ташкенте уже 4 ноября, 01:30
    const p = await makeProduct();
    await api.login(seller); // прежний вход к этому времени ещё не начался
    await sell([line(p, 1)]);

    const today = await api.get('reports?period=today');
    expect(today.from).toBe('2026-11-04');
    expect(today.series.points[0]).toEqual({ key: '2026-11-04T01:00:00+05:00', value: 25000 });
    expect(today.series.points.at(-1).key).toBe('2026-11-04T20:00:00+05:00');
    expect((await api.get('reports?period=week')).series.points.map((x) => x.key)).toEqual(
      ['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'],
    );

    travelTo('2027-02-10T06:00:00Z');
    await api.login(seller);
    const all = await api.get('reports?period=all');
    expect(all).toMatchObject({ from: '2026-11-04', to: '2027-02-10', series: { unit: 'month' } });
    expect(all.series.points.map((x) => x.key)).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect((await api.get('reports?period=year', 422)).errors.period).toEqual(['Недопустимое значение поля «период»']);
  });

  it('журнал: новые сверху, поиск по тексту и номеру, постранично', async () => {
    travelTo('2026-11-03T10:00:00Z');
    await api.login(seller);
    const p = await makeProduct({ name: 'Попсокет' });
    const { sale } = await sell([line(p, 1)], 'card', { customer: 'Нигора' });
    travelTo('2026-11-03T10:00:05Z');
    await api.post('incomes', { supplier: 'Hoco Tashkent', items: [{ product_id: p.id, qty: 3, cost: 9000 }] }, 201);

    const all = await api.get('journal');
    expect(all.entries.map((e) => e.type)).toEqual(['inc', 'sale']);
    expect(all.counts).toEqual({ sale: 1, ret: 0, inc: 1, aud: 0, all: 2 });
    expect(all.days).toEqual({ '2026-11-03': { net: 25000 } });
    expect((await api.get('journal?limit=1&offset=1')).entries.map((e) => e.type)).toEqual(['sale']);
    expect((await api.get('journal?type=inc'))).toMatchObject({ total: 1, entries: [{ type: 'inc' }], counts: { sale: 1 } });

    const found = async (q) => (await api.get(`journal?q=${encodeURIComponent(q)}`)).entries.map((e) => e.type);
    expect(await found('нигора')).toEqual(['sale']);
    expect(await found(`№${sale.number}`)).toEqual(['sale']);
    expect(await found('hoco')).toEqual(['inc']);
    expect(await found('ПОПСОКЕТ')).toEqual(['inc', 'sale']); // по названию товара в документе
    expect(await found('азиз')).toEqual(['inc', 'sale']); // по сотруднику
    expect(await found('50%_')).toEqual([]);
  });

  it('карточка товара показывает продажи за 30 дней и последние движения', async () => {
    const p = await oldProduct(5, { stock: 10 });
    const { sale } = await sell([line(p, 3)]);
    await api.post('returns', { sale_id: sale.id, items: [{ sale_item_id: sale.items[0].id, qty: 1 }], reason: 'Другое' }, 201);
    await api.post('incomes', { items: [{ product_id: p.id, qty: 2, cost: 0 }] }, 201);
    await api.post('audits', { counts: [{ product_id: p.id, actual: 9 }] }, 201);
    await api.post('audits', { counts: [{ product_id: p.id, actual: 9 }] }, 201); // без расхождения — не движение

    const card = await api.get(`products/${p.id}`);
    expect(card.sold_30d).toEqual({ qty: 3, sum: 75000 });
    expect(Object.fromEntries(card.moves.map((m) => [m.type, m.qty]))).toEqual({ sale: -3, ret: 1, inc: 2, aud: -1 });
    expect(card.moves).toHaveLength(4);
  });

  it('продавец не управляет сотрудниками, магазином и не удаляет товары', async () => {
    const p = await makeProduct();
    await api.delete(`products/${p.id}`, 403);
    await api.post('employees', { name: 'Новый', role: 'seller', pin: '7391' }, 403);
    await api.put('store', { name: 'Чужой' }, 403);
    await api.post('data/wipe', undefined, 403);

    const boss = await signedIn(owner);
    const madina = { name: 'Мадина Алиева', role: 'seller', phone: '+998' };
    expect((await boss.post('employees', { ...madina, pin: '5555' }, 422)).errors).toHaveProperty('pin');
    expect((await boss.post('employees', { ...madina, pin: '7391' }, 201)).employee).toMatchObject({ role: 'seller', phone: null, active: true });
    expect(await boss.delete(`products/${p.id}`)).toEqual({ ok: true, id: p.id });
  });

  it('товар удаляется из каталога, но остаётся в проведённых документах', async () => {
    const p = await makeProduct({ name: 'Попсокет' });
    const { sale } = await sell([line(p, 2)]);
    await (await signedIn(owner)).delete(`products/${p.id}`);

    await api.get(`products/${p.id}`, 404);
    expect((await api.get(`sales/${sale.id}`)).sale.items[0]).toMatchObject({ product_id: null, name: 'Попсокет', qty: 2 });
    await api.post('returns', { sale_id: sale.id, items: [{ sale_item_id: sale.items[0].id, qty: 1 }], reason: 'Брак' }, 201);
    expect((await api.get('reports?period=today')).top).toEqual([{ product_id: null, name: 'Попсокет', qty: 1, value: 25000 }]);
  });

  it('отключённый сотрудник сразу теряет доступ', async () => {
    const boss = await signedIn(owner);
    expect((await boss.post(`employees/${seller.id}/toggle`)).employee.active).toBe(false);
    await api.get('bootstrap', 401);
    expect((await api.post('login', { employee_id: seller.id, pin: seller.pin }, 422)).errors.pin).toEqual(['Неверный PIN']);

    await boss.post(`employees/${seller.id}/toggle`);
    await api.get('bootstrap', 401); // прежний вход не оживает
    await api.login(seller);
  });

  it('в магазине всегда остаётся действующий владелец', async () => {
    const boss = await signedIn(owner);
    const demote = (id, expected) => boss.put(`employees/${id}`, { name: 'Бахтиёр', role: 'seller' }, expected);
    expect((await demote(owner.id, 422)).errors.role).toEqual(['В магазине должен остаться хотя бы один владелец']);
    expect((await boss.post(`employees/${owner.id}/toggle`, undefined, 422)).errors.employee_id).toEqual(['Нельзя отключить единственного владельца']);

    const second = await makeEmployee('Второй владелец', '5728');
    expect((await boss.post(`employees/${owner.id}/toggle`, undefined, 422)).errors.employee_id).toEqual(['Нельзя отключить самого себя']);
    await boss.post(`employees/${second.id}/toggle`);
    await demote(owner.id, 422); // второй владелец отключён — он не в счёт
  });

  it('PIN меняется, если его указали', async () => {
    const boss = await signedIn(owner);
    await boss.put(`employees/${seller.id}`, { name: 'Азиз', role: 'seller', pin: '' });
    await new Device().login(seller);
    await boss.put(`employees/${seller.id}`, { name: 'Азиз', role: 'seller', pin: '7391' });
    await api.post('login', { employee_id: seller.id, pin: seller.pin }, 422);
    await new Device().login({ ...seller, pin: '7391' });
  });

  it('товару нужен правильный и свободный EAN-13; начальный остаток — это приход', async () => {
    const existing = await makeProduct();
    const base = { name: 'Чехол iPhone 16', category: 'cases', buy_price: 40000, sell_price: 95000, min_stock: 3 };
    expect((await api.post('products', { ...base, barcode: '4780000000001' }, 422)).errors).toHaveProperty('barcode');
    expect((await api.post('products', { ...base, barcode: existing.barcode }, 422)).errors.barcode).toEqual([`Штрих-код уже занят товаром «${existing.name}»`]);

    const { product } = await api.post('products', { ...base, stock: 12 }, 201);
    expect(product).toMatchObject({ stock: 12, margin_pct: 138 });
    expect(product.barcode).toMatch(/^200\d{10}$/);
    expect((await api.get('incomes')).incomes[0]).toMatchObject({ supplier: 'Начальный остаток', units: 12, total: 480000 });
    expect((await api.get('bootstrap')).suppliers).toEqual([]); // это не поставщик

    const upc = await api.post('products', { ...base, barcode: '0 12345 67890 5' }, 201); // UPC-A дополняется нулём
    expect(upc.product.barcode).toBe('0012345678905');
    const { product: saved } = await api.put(`products/${product.id}`, { ...base, name: 'Чехол', barcode: product.barcode, stock: 999 });
    expect(saved).toMatchObject({ name: 'Чехол', barcode: product.barcode, stock: 12 }); // остаток меняют только операции
  });

  it('ошибки проверки — по полям, с русскими текстами', async () => {
    expect(await api.post('sales', { items: [{ product_id: 'x', qty: 0 }], payment: 'crypto' }, 422)).toEqual({
      message: 'Недопустимое значение поля «способ оплаты» (and 2 more errors)',
      errors: {
        payment: ['Недопустимое значение поля «способ оплаты»'],
        'items.0.product_id': ['Поле «товар» должно быть целым числом'],
        'items.0.qty': ['«количество» не может быть меньше 1'],
      },
    });
    expect((await api.post('sales', {}, 422)).errors).toEqual({ items: ['Заполните поле «товары»'], payment: ['Заполните поле «способ оплаты»'] });
    expect((await api.post('incomes', { items: Array(201).fill({ product_id: 1, qty: 1, cost: 1 }) }, 422)).errors.items).toEqual(['Слишком много позиций: максимум 200']);
    expect((await api.post('products', { name: 'я'.repeat(81) }, 422)).errors.name).toEqual(['«название»: не длиннее 80 символов']);
  });

  it('вход забывается через KASSA_TOKEN_TTL_DAYS без работы, а работа его продлевает', async () => {
    travelTo('2026-11-03T10:00:00Z');
    await api.login(seller);
    travelTo('2026-12-02T10:00:00Z');
    await api.get('ping');
    travelTo('2026-12-31T10:00:00Z');
    expect(await api.get('ping')).toEqual({ ok: true, store_id: seller.store_id, time: '2026-12-31T10:00:00+00:00' });
    travelTo('2027-01-31T10:00:00Z');
    await api.get('ping', 401);
  });

  it('выход закрывает вход на этом устройстве', async () => {
    const other = await signedIn(seller);
    await api.post('logout');
    await api.get('ping', 401);
    await other.get('ping');
  });
});

describe('первая настройка', () => {
  const shop = { store_name: 'Smart Case', owner_name: 'Ойбек', pin: '5728' };

  it('создаёт владельца один раз', async () => {
    const api = new Device();
    expect(await api.get('options')).toMatchObject({ needs_setup: true, setup_code_required: false, setup_ready: true, employees: [] });
    const { token, employee } = await api.post('setup', shop, 201);
    expect(employee).toMatchObject({ name: 'Ойбек', role: 'owner' });

    api.token = token;
    expect((await api.get('bootstrap')).store.name).toBe('Smart Case');
    expect(await api.post('setup', { ...shop, store_name: 'X' }, 409)).toEqual({ message: 'Касса уже настроена — войдите по PIN' });
    expect((await api.get('options')).needs_setup).toBe(false);
  });

  it('не принимает простые PIN', async () => {
    const api = new Device();
    for (const pin of ['1111', '1234', '987654', '2580', '12']) expect((await api.post('setup', { ...shop, pin }, 422)).errors, pin).toHaveProperty('pin');
    expect(await count('kassa_employees')).toBe(0);
    for (const pin of ['0000', '4321', '0123', '1212', '777777']) expect(pinProblem(pin), pin).toMatch('слишком простой');
    for (const pin of ['5728', '1357', '904162', '2468']) expect(pinProblem(pin), pin).toBeNull();
  });

  it('на рабочем сервере закрыта, пока не задан код установки', async () => {
    const api = new Device({ APP_ENV: undefined, KASSA_DEMO_ENABLED: 'true' }); // без APP_ENV сервер считается рабочим
    expect(await api.get('options')).toMatchObject({ setup_code_required: true, setup_ready: false, demo_available: false });
    await api.post('setup', shop, 403);
    expect(await count('kassa_employees')).toBe(0);
  });

  it('на рабочем сервере требует верный код установки', async () => {
    const api = new Device({ APP_ENV: 'production', KASSA_SETUP_CODE: 'k7Q2-9xPa' });
    expect((await api.get('options')).setup_ready).toBe(true);
    expect((await api.post('setup', shop, 422)).errors).toHaveProperty('setup_code');
    expect((await api.post('setup', { ...shop, setup_code: 'guess' }, 422)).errors).toHaveProperty('setup_code');
    expect((await api.post('setup', { ...shop, setup_code: 'k7Q2-9xPa' }, 201)).employee.name).toBe('Ойбек');
  });
});

describe('демо-данные', () => {
  it('выключены по умолчанию и недоступны на рабочем сервере', async () => {
    const owner = await makeEmployee(...OWNER);
    for (const settings of [{}, { APP_ENV: 'production', KASSA_DEMO_ENABLED: 'true' }]) {
      const api = await signedIn(owner, null, settings);
      await api.post('data/demo', undefined, 404);
      await api.post('data/wipe', undefined, 404);
      expect((await api.get('bootstrap')).features.demo).toBe(false);
    }
    await rows('DELETE FROM kassa_employees');
    await new Device().post('setup', { demo: true }, 404);
    expect(await count('kassa_products')).toBe(0);
  });

  it('загружаются с сегодняшними продажами', async () => {
    const api = new Device({ KASSA_DEMO_ENABLED: 'true', DB: undefined });
    api.env.DB = (await import('cloudflare:workers')).env.DB; // демо записывает позиции напрямую, с готовыми id
    api.token = (await api.post('setup', { demo: true }, 201)).token;

    const dashboard = await api.get('dashboard');
    expect(dashboard.today.checks).toBe(8);
    expect(dashboard.low_stock).toHaveLength(6);
    expect(dashboard.forecast.dead_count).toBe(2);
    expect(dashboard.forecast.running_out_count).toBeGreaterThan(0);
    expect((await api.get('products')).products).toHaveLength(50);
    expect((await api.get('reports?period=month')).series.unit).toBe('day');

    const stores = await api.get('stores');
    expect(stores.stores.map((s) => s.name)).toEqual(['Mobi Aksessuar', 'Mobi Aksessuar Chilonzor']);
    expect(stores.stores[1].summary.checks).toBe(4);
    expect(stores.total.checks).toBe(12);
    expect((await api.get('options')).demo_hint).toContain('1111');

    // демо можно сразу продолжать: номера и остатки согласованы
    const [product] = (await api.get('products')).products.filter((p) => p.stock > 0);
    const { sale } = await api.post('sales', { items: [line(product, 1)], payment: 'card' }, 201);
    expect(sale.number).toBe((await row('SELECT MAX(number) AS n FROM kassa_sales WHERE store_id = ?', (await firstStore()).id)).n);
    await api.post('data/wipe');
    expect((await api.get('stores')).stores.map((s) => s.warehouse.positions)).toEqual([0, 23]);
  });

  it('не содержат продаж из будущего даже сразу после полуночи', async () => {
    travelTo('2026-11-02T19:00:20Z'); // 3 ноября, 00:00:20 в Ташкенте
    const api = new Device({ KASSA_DEMO_ENABLED: 'true' });
    api.env.DB = (await import('cloudflare:workers')).env.DB;
    await api.post('setup', { demo: true }, 201);

    expect(await rows('SELECT id FROM kassa_sales WHERE created_at > ?', clock().now)).toEqual([]);
    const { id } = await firstStore();
    expect(await rows('SELECT id FROM kassa_sales WHERE store_id = ? AND created_at >= ?', id, daysAgo(0, 0))).toHaveLength(8);
  });
});
