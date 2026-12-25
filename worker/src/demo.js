// Демо (только для разработки): два магазина аксессуаров с общим владельцем — те же данные, что в KassaDemoService
// обычной версии. Основной — 50 товаров, 3 продавца, продажи за 30 дней (8 — сегодня), приходы, возвраты,
// инвентаризация; филиал — 23 товара и 1 продавец. Генерация детерминирована, даты — относительно «сейчас».
import { withCheckDigit } from './barcode.js';
import { toDb } from './clock.js';
import { insert, run } from './db.js';
import { auditTotals, saleTotals } from './operations.js';
import { hashPin } from './pin.js';

/** Подсказка на экране входа демо-магазина. */
export const DEMO_HINT = 'Демо: PIN владельца 1111, продавцов 2222, 3333, 4444; во втором магазине — 5555';

// [категория, название, закупка, розница, остаток, мин. остаток, популярность]
const CATALOG = [
  ['chargers', 'Сетевое ЗУ Apple 20W USB-C', 165000, 249000, 14, 4, 6],
  ['chargers', 'Сетевое ЗУ Samsung 25W Super Fast', 110000, 179000, 11, 4, 5],
  ['chargers', 'Сетевое ЗУ Xiaomi 33W + кабель Type-C', 85000, 139000, 9, 4, 5],
  ['chargers', 'ЗУ Baseus GaN 65W, 3 порта', 260000, 399000, 5, 2, 2],
  ['chargers', 'Автомобильное ЗУ Baseus 30W', 70000, 119000, 8, 3, 2],
  ['chargers', 'Беспроводное ЗУ Samsung 15W', 160000, 259000, 4, 2, 1],
  ['chargers', 'Power Bank Xiaomi 10000 мА·ч 22.5W', 170000, 269000, 10, 3, 3],
  ['chargers', 'Power Bank Baseus 20000 мА·ч 30W', 250000, 389000, 6, 2, 2],
  ['chargers', 'MagSafe зарядка Apple 15W', 290000, 449000, 0, 2, 1],
  ['cables', 'Кабель Apple USB-C – Lightning, 1 м', 120000, 189000, 2, 5, 4],
  ['cables', 'Кабель Apple USB-C – USB-C 60W, 1 м', 140000, 219000, 7, 3, 3],
  ['cables', 'Кабель Baseus USB-C – USB-C 100W, 2 м', 55000, 99000, 15, 5, 4],
  ['cables', 'Кабель Hoco X88 USB – Type-C, 1 м', 14000, 35000, 46, 15, 10],
  ['cables', 'Кабель Hoco X88 USB – Lightning, 1 м', 16000, 39000, 38, 15, 9],
  ['cables', 'Кабель Hoco X88 USB – Micro-USB, 1 м', 12000, 29000, 21, 10, 4],
  ['cables', 'Кабель 3-в-1 Lightning / Type-C / Micro', 28000, 59000, 12, 5, 3],
  ['cables', 'Кабель Ugreen USB-C – USB-C 60W, 1 м', 45000, 79000, 18, 6, 4],
  ['cases', 'Чехол Silicone Case iPhone 15', 38000, 89000, 17, 5, 7],
  ['cases', 'Чехол прозрачный MagSafe iPhone 15 Pro', 52000, 119000, 12, 5, 6],
  ['cases', 'Чехол Silicone Case iPhone 13 / 14', 32000, 75000, 20, 5, 6],
  ['cases', 'Чехол Spigen Ultra Hybrid iPhone 16 Pro', 140000, 229000, 6, 3, 3],
  ['cases', 'Чехол-книжка Samsung Galaxy A55', 42000, 95000, 9, 4, 4],
  ['cases', 'Чехол силиконовый Samsung Galaxy S24', 38000, 85000, 3, 4, 3],
  ['cases', 'Чехол противоударный Redmi Note 13', 26000, 65000, 14, 5, 5],
  ['cases', 'Чехол прозрачный Samsung Galaxy A15', 12000, 35000, 25, 8, 5],
  ['screen', 'Защитное стекло 9D iPhone 15 / 15 Pro', 9000, 39000, 4, 10, 12],
  ['screen', 'Защитное стекло 9D iPhone 13 / 14', 8000, 35000, 33, 10, 10],
  ['screen', 'Защитное стекло 9D Samsung Galaxy A55', 8000, 35000, 19, 8, 6],
  ['screen', 'Защитное стекло 9D Redmi Note 13', 7000, 30000, 26, 8, 7],
  ['screen', 'Стекло «Антишпион» iPhone 15 Pro Max', 18000, 65000, 8, 4, 3],
  ['screen', 'Гидрогелевая плёнка (нарезка на плоттере)', 12000, 49000, 60, 15, 5],
  ['screen', 'Защита камеры iPhone 15 Pro', 12000, 45000, 11, 5, 4],
  ['audio', 'Наушники Apple AirPods Pro 2 (USB-C)', 2550000, 3190000, 1, 2, 1],
  ['audio', 'Наушники Samsung Galaxy Buds FE', 780000, 1090000, 4, 2, 1],
  ['audio', 'Наушники Xiaomi Redmi Buds 6 Active', 170000, 279000, 9, 3, 3],
  ['audio', 'Наушники Hoco EW04 TWS', 90000, 159000, 13, 4, 3],
  ['audio', 'Наушники Apple EarPods USB-C', 170000, 259000, 6, 3, 2],
  ['audio', 'Колонка JBL Go 4', 390000, 569000, 1, 2, 1],
  ['audio', 'Переходник USB-C – 3,5 мм', 18000, 45000, 16, 5, 3],
  ['accessories', 'Автодержатель магнитный Baseus', 65000, 129000, 7, 3, 2],
  ['accessories', 'Попсокет с рисунком', 9000, 29000, 34, 10, 5],
  ['accessories', 'Кольцо-держатель для телефона', 6000, 20000, 28, 10, 3],
  ['accessories', 'Монопод-трипод Bluetooth', 75000, 149000, 5, 2, 1],
  ['accessories', 'Карта памяти SanDisk microSD 64 ГБ', 70000, 115000, 12, 4, 2],
  ['accessories', 'Карта памяти SanDisk microSD 128 ГБ', 115000, 179000, 7, 3, 2],
  ['accessories', 'Флешка SanDisk Dual Drive USB-C 64 ГБ', 95000, 155000, 6, 3, 1],
  ['accessories', 'Ремешок силиконовый Apple Watch 45 мм', 25000, 69000, 15, 5, 2],
  ['accessories', 'Ключ-скрепка для SIM', 1000, 5000, 120, 30, 2],
];

const CUSTOMERS = ['Тимур', 'Нигора', 'Сардор', 'Мадина', 'Жасур', 'Камола', 'Ойбек', 'Лола', 'Бехзод', 'Дильшод', 'Севара', 'Улугбек', 'Гульнора', 'Фаррух'];

const SUPPLIERS = ['ООО «Mobile Distribution»', 'Baseus Uzbekistan', 'ИП Рахмонов (оптовый склад)', 'Hoco Tashkent'];

/** Второй магазин: [строка CATALOG, остаток, мин. остаток, популярность]. */
const BRANCH = [
  [0, 3, 2, 3], [2, 6, 3, 3], [6, 2, 2, 2], [9, 1, 3, 3], [11, 8, 4, 2], [12, 19, 8, 6], [13, 4, 8, 6],
  [17, 9, 3, 4], [18, 5, 3, 3], [19, 12, 4, 3], [23, 7, 3, 3], [24, 14, 5, 3], [25, 9, 6, 6], [26, 12, 6, 5],
  [28, 15, 5, 4], [34, 6, 2, 2], [35, 7, 2, 2], [38, 9, 3, 2], [40, 18, 6, 3], [43, 5, 2, 1],
  [21, 8, 2, 0], [36, 4, 1, 0], [45, 6, 2, 0],
];

/** Залежавшийся товар: заведён давно и с тех пор не продавался. [категория, название, закупка, розница, остаток] */
const STALE = [
  ['cases', 'Чехол-книжка iPhone 11 (прошлое поколение)', 30000, 69000, 14],
  ['cables', 'Кабель Lightning – 3,5 мм', 24000, 49000, 9],
];

/** Датчик случайных чисел с заданным началом (mulberry32): демо каждый раз одинаковое. */
function randomizer(seed) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}

const TABLES = [
  'kassa_stores', 'kassa_employees', 'kassa_products', 'kassa_sales', 'kassa_sale_items', 'kassa_returns',
  'kassa_return_items', 'kassa_incomes', 'kassa_income_items', 'kassa_audits', 'kassa_audit_items',
];

/** Полностью заменяет данные кассы двумя демо-магазинами с общим владельцем — одной транзакцией. */
export async function loadDemo({ db, clock }) {
  const [[lastIds]] = await run(db, [[`SELECT ${TABLES.map((t) => `(SELECT COALESCE(MAX(id), 0) FROM ${t}) AS ${t}`).join(', ')}`]]);
  const rows = Object.fromEntries(TABLES.map((t) => [t, []]));
  const add = (table, row) => {
    const saved = { id: ++lastIds[table], ...row };
    rows[table].push(saved);

    return saved;
  };
  const created_at = clock.now;
  const addStore = (name, address) => add('kassa_stores', { name, address, is_demo: 1, created_at });
  const addPerson = async (store, name, phone, pin) => add('kassa_employees', {
    store_id: store?.id ?? null, name, role: store ? 'seller' : 'owner', phone, pin: await hashPin(pin), created_at,
  });

  const main = addStore('Mobi Aksessuar', 'г. Ташкент, Юнусабадский р-н, ул. Амира Темура, 107');
  const branch = addStore('Mobi Aksessuar Chilonzor', 'г. Ташкент, Чиланзарский р-н, ул. Бунёдкор, 12');
  const owner = await addPerson(null, 'Бахтиёр Каримов', '+998 90 912-45-67', '1111');
  const aziz = await addPerson(main, 'Азиз Рахимов', '+998 93 541-20-18', '2222');
  const dilnoza = await addPerson(main, 'Дилноза Юсупова', '+998 97 730-55-02', '3333');
  const shahzod = await addPerson(main, 'Шахзод Тошматов', '+998 99 104-87-33', '4444');
  const madina = await addPerson(branch, 'Мадина Алиева', '+998 94 220-61-48', '5555');

  fill(add, clock, main, randomizer(20261102), {
    catalog: CATALOG.map((row, i) => [i, ...row]),
    perDay: [13, 9, 5], sellers: [aziz, aziz, aziz, dilnoza, dilnoza, dilnoza, shahzod, shahzod, owner],
    todaySales: 8, todaySeller: (k) => (k % 3 === 2 ? dilnoza : aziz), returns: 5, returners: [aziz, dilnoza, shahzod],
    incomeDays: [28, 21, 15, 9, 4, 1], owner, audit: true,
  });
  STALE.forEach(([category, name, buy_price, sell_price, stock], i) => add('kassa_products', {
    store_id: main.id, name, category, barcode: withCheckDigit(`47815209${String(i + 1).padStart(4, '0')}`),
    buy_price, sell_price, stock, min_stock: 2, last_sale_at: null, created_at: toDb(moment(clock, 64, 11 * 3600)),
  }));
  fill(add, clock, branch, randomizer(20261103), {
    catalog: BRANCH.map(([i, stock, min, weight]) => [i, ...CATALOG[i].slice(0, 4), stock, min, weight]),
    perDay: [5, 6, 3], sellers: [madina, madina, madina, owner],
    todaySales: 4, todaySeller: () => madina, returns: 2, returners: [madina], incomeDays: [25, 12, 3], owner, audit: false,
  });

  await run(db, [
    ['DELETE FROM kassa_stores'], // вместе со всеми товарами, документами и продавцами
    ['DELETE FROM kassa_employees'], // владельцы и их входы
    ...TABLES.map((table) => insert(table, rows[table])),
  ]);
}

/** Момент: столько-то дней назад, секунд от начала суток магазина. */
const moment = (clock, daysAgo, seconds) =>
  clock.today.subtract({ days: daysAgo }).toZonedDateTime(clock.timeZone).toInstant().add({ seconds });

/** Каталог, продажи за 30 дней и сегодня, возвраты, приходы и инвентаризация одного магазина. */
function fill(add, clock, store, random, o) {
  const numbers = { sale: 1001, return: 1, income: 1, audit: 1 };
  const document = (kind, employee, at) => ({ store_id: store.id, number: numbers[kind]++, employee_id: employee.id, created_at: toDb(at) });

  const products = o.catalog.map(([i, category, name, buy_price, sell_price, stock, min_stock, weight]) => ({
    weight,
    row: add('kassa_products', {
      store_id: store.id, name, category, barcode: withCheckDigit(`4781520${String(i + 1).padStart(5, '0')}`),
      buy_price, sell_price, stock, min_stock, last_sale_at: null, created_at: toDb(moment(clock, 31, 0)),
    }),
  }));
  const totalWeight = products.reduce((sum, p) => sum + p.weight, 0);
  const popular = () => {
    let x = random.next() * totalWeight;

    return products.find((p) => p.weight > 0 && (x -= p.weight) <= 0).row;
  };
  /** Несколько разных товаров: чем популярнее, тем чаще. */
  const several = (n) => {
    const chosen = new Set();
    for (let tries = 0; chosen.size < n && tries < 40; tries++) chosen.add(popular());

    return [...chosen];
  };

  // Продажи: 30 прошлых дней с 10:00 до 21:00, в выходные больше.
  const [base, spread, weekend] = o.perDay;
  const plans = [];
  for (let d = 30; d >= 1; d--) {
    const count = base + random.int(spread) + (clock.today.subtract({ days: d }).dayOfWeek > 5 ? weekend : 0);
    for (let k = 0; k < count; k++) plans.push({ at: moment(clock, d, 10 * 3600 + random.int(11 * 3600)), seller: random.pick(o.sellers), daysAgo: d });
  }
  // Сегодняшние — строго между началом дня (или открытием в 10:00) и текущим моментом, даже сразу после полуночи.
  const now = clock.instant;
  const later = (a, b) => (Temporal.Instant.compare(a, b) > 0 ? a : b);
  const open = moment(clock, 0, 10 * 3600);
  const from = later(now, open.add({ minutes: 90 })) === now ? open : later(moment(clock, 0, 0), now.subtract({ hours: 3 }));
  const span = from.until(later(from, now.subtract({ minutes: 1 }))).total('seconds');
  for (let k = 0; k < o.todaySales; k++) {
    plans.push({ at: from.add({ seconds: Math.floor((span * (k + 0.2 + random.next() * 0.6)) / o.todaySales) }), seller: o.todaySeller(k), daysAgo: 0 });
  }
  plans.sort((a, b) => Temporal.Instant.compare(a.at, b.at));

  const sales = plans.map(({ at, seller, daysAgo }) => {
    const items = several(random.next() < 0.62 ? 1 : random.next() < 0.75 ? 2 : 3).map((p) => ({
      product_id: p.id, name: p.name, qty: p.sell_price < 60000 && random.next() < 0.22 ? 2 : 1, price: p.sell_price, cost: p.buy_price, shortage: 0,
    }));
    const totals = saleTotals(items);
    const x = random.next();
    const payment = x < 0.45 ? 'cash' : x < 0.8 ? 'card' : 'qr';
    const note = totals.total > 500000 ? 100000 : 10000; // сдача с крупной купюры
    const received = payment !== 'cash' ? null : random.next() < 0.45 ? totals.total : Math.ceil((totals.total + 1) / note) * note;
    const sale = add('kassa_sales', {
      ...document('sale', seller, at), customer: random.next() < 0.38 ? random.pick(CUSTOMERS) : null, payment, ...totals,
      received, change_amount: received === null ? 0 : received - totals.total,
    });
    const saved = items.map((i) => add('kassa_sale_items', { sale_id: sale.id, ...i, created_at: sale.created_at }));
    for (const { row } of products) if (items.some((i) => i.product_id === row.id)) row.last_sale_at = sale.created_at;

    return { sale, item: saved[0], daysAgo };
  });

  // Возвраты по чекам прошлых дней — на следующий день после покупки.
  const past = sales.filter((s) => s.daysAgo > 2 && s.daysAgo < 26);
  const returned = new Set();
  while (returned.size < o.returns) returned.add(random.pick(past));
  for (const { sale, item, daysAgo } of returned) {
    const { product_id, name, price, cost } = item;
    const refund = add('kassa_returns', {
      ...document('return', random.pick(o.returners), moment(clock, daysAgo - 1, 12 * 3600 + random.int(6 * 3600))),
      sale_id: sale.id, payment: sale.payment, reason: random.pick(['Брак', 'Не подошёл', 'Передумал']), total: price, cost_total: cost, units: 1,
    });
    add('kassa_return_items', { return_id: refund.id, sale_item_id: item.id, product_id, name, qty: 1, price, cost, created_at: refund.created_at });
  }

  // Приходы от поставщиков.
  o.incomeDays.forEach((d, k) => {
    const items = several(4 + random.int(5)).map((p) => ({
      product_id: p.id, name: p.name, cost: p.buy_price,
      qty: p.buy_price > 500000 ? 2 : p.buy_price > 100000 ? 3 + random.int(4) : 10 + random.int(21),
    }));
    const income = add('kassa_incomes', {
      ...document('income', o.owner, moment(clock, d, 9 * 3600 + random.int(40 * 60))), supplier: SUPPLIERS[k % SUPPLIERS.length],
      total: items.reduce((sum, i) => sum + i.qty * i.cost, 0), units: items.reduce((sum, i) => sum + i.qty, 0),
    });
    for (const i of items) add('kassa_income_items', { income_id: income.id, ...i, created_at: income.created_at });
  });

  // Инвентаризация защитных стёкол и чехлов 12 дней назад.
  if (o.audit) {
    const diff = { 'Защитное стекло 9D iPhone 13 / 14': -2, 'Защитное стекло 9D Redmi Note 13': -1, 'Чехол противоударный Redmi Note 13': 1 };
    const items = products.map((p) => p.row).filter((p) => ['screen', 'cases'].includes(p.category)).map((p) => {
      const expected = p.stock + 6;

      return { product_id: p.id, name: p.name, expected, actual: expected + (diff[p.name] ?? 0), cost: p.buy_price };
    });
    const audit = add('kassa_audits', { ...document('audit', o.owner, moment(clock, 12, 20 * 3600 + 50 * 60)), ...auditTotals(items) });
    for (const i of items) add('kassa_audit_items', { audit_id: audit.id, ...i, created_at: audit.created_at });
  }

  Object.assign(store, { next_sale_no: numbers.sale, next_return_no: numbers.return, next_income_no: numbers.income, next_audit_no: numbers.audit });
}
