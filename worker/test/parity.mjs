// Сверка версий: поднимает обычную версию (PHP) и Worker на чистых временных базах, шлёт обеим одни и те же
// запросы и сравнивает ответы. Интернет и аккаунт Cloudflare не нужны; нужны PHP и `composer install` в корне.
// Запуск: npm run parity (около минуты). SEED=2 — другой набор случайных запросов, FUZZ=1000 — их число,
// PORT=9000 — порты 9000 и 9001 вместо обычных.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const WORKER = fileURLToPath(new URL('..', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DIR = mkdtempSync(join(tmpdir(), 'kassa-parity-'));
const PHP_PORT = Number(process.env.PORT ?? 8911);
const WORKER_PORT = PHP_PORT + 1;

// ---------------------------------------------------------------- Два сервера

const phpEnv = {
  ...process.env, APP_ENV: 'local', APP_DEBUG: 'false', APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
  DB_CONNECTION: 'sqlite', DB_DATABASE: join(DIR, 'php.sqlite'), CACHE_STORE: 'database', SESSION_DRIVER: 'array', QUEUE_CONNECTION: 'sync',
  LOG_CHANNEL: 'stderr', KASSA_TIMEZONE: 'Asia/Tashkent', KASSA_SETUP_CODE: '', KASSA_DEMO_ENABLED: 'false',
};
const workerEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', NO_PROXY: '127.0.0.1,localhost' };
const wrangler = join(WORKER, 'node_modules/.bin/wrangler');
const d1 = ['--local', '--persist-to', join(DIR, 'd1')];
const children = [];

const run = (command, args, cwd, env) => execFileSync(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });

function serve(command, args, cwd, env, log) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const file = createWriteStream(join(DIR, log));
  child.stdout.pipe(file);
  child.stderr.pipe(file);
  children.push(child);
}

/** Правильный EAN-13 с порядковым номером n. */
function ean(n) {
  const code = `478${String(n).padStart(9, '0')}`;
  const sum = [...code].reduce((total, digit, i) => total + digit * (i % 2 ? 3 : 1), 0);

  return code + ((10 - (sum % 10)) % 10);
}

/** Товары, заведённые 40 и 10 дней назад: через API такой истории для прогнозов не создать. */
function fixture() {
  const at = (days) => new Date(Date.now() - days * 86400e3).toISOString().slice(0, 19).replace('T', ' ');
  const products = [
    ['Кабель Type-C', 'cables', ean(1), 14000, 35000, 60, 10, 40], ['Кабель Lightning', 'cables', ean(2), 16000, 39000, 9, 5, 40],
    ['Чехол iPhone 15', 'cases', ean(3), 38000, 89000, 14, 3, 40], ['Стекло 9D', 'screen', ean(4), 9000, 39000, 25, 10, 40],
    ['Наушники', 'audio', ean(5), 90000, 159000, 6, 2, 40], ['Залежавшийся чехол', 'cases', ean(6), 25000, 60000, 7, 1, 40],
    ['Держатель', 'accessories', ean(7), 0, 45000, 30, 4, 10], ['Зарядка 20W', 'chargers', ean(8), 165000, 249000, 0, 4, 40],
  ];

  return `INSERT INTO kassa_products (store_id, name, category, barcode, buy_price, sell_price, stock, min_stock, created_at) VALUES
${products.map((p) => `(1, ${p.map((v, i) => (i === 7 ? `'${at(v)}'` : typeof v === 'string' ? `'${v}'` : v)).join(', ')})`).join(',\n')};`;
}

async function start() {
  const sql = join(DIR, 'fixture.sql');
  writeFileSync(sql, fixture());
  writeFileSync(phpEnv.DB_DATABASE, '');
  writeFileSync(join(DIR, 'vars'), 'APP_ENV=local\nKASSA_DEMO_ENABLED=false\nKASSA_SETUP_CODE=\n');
  run('php', ['artisan', 'migrate', '--force'], ROOT, phpEnv);
  run('php', ['-r', `(new PDO('sqlite:'.$argv[1]))->exec("INSERT INTO kassa_stores (name) VALUES ('Мой магазин');".file_get_contents($argv[2]));`, phpEnv.DB_DATABASE, sql], ROOT, phpEnv);
  run(wrangler, ['d1', 'migrations', 'apply', 'DB', ...d1], WORKER, workerEnv);
  run(wrangler, ['d1', 'execute', 'DB', ...d1, '--file', sql, '--yes'], WORKER, workerEnv);

  serve('php', ['artisan', 'serve', '--no-reload', '--host=127.0.0.1', `--port=${PHP_PORT}`], ROOT, phpEnv, 'php.log');
  serve(wrangler, ['dev', '--ip', '127.0.0.1', '--port', String(WORKER_PORT), '--persist-to', join(DIR, 'd1'), '--env-file', join(DIR, 'vars')], WORKER, workerEnv, 'worker.log');
  for (const port of [PHP_PORT, WORKER_PORT]) {
    for (let i = 0; ; i++) {
      const ok = await fetch(`http://127.0.0.1:${port}/api/kassa/options`).then((r) => r.ok, () => false);
      if (ok) break;
      if (i > 100) throw new Error(`Сервер на порту ${port} не запустился, журналы: ${DIR}`);
      await sleep(300);
    }
  }
}

function stop() {
  for (const child of children) {
    try {
      process.kill(-child.pid); // вместе с дочерними процессами
    } catch {
      // уже завершился
    }
  }
}

// ---------------------------------------------------------------- Сравнение

let checks = 0;
let phpFailures = 0;
const problems = [];

async function send(port, method, path, body, token) {
  const response = await fetch(`http://127.0.0.1:${port}/api/kassa/${path}`, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  return { status: response.status, body: await response.json().catch(() => null) };
}

/** Порядок записей с одинаковым key обычная версия не задаёт — расставляем такие соседние записи по id. */
function ties(list, key, id = (x) => x.id) {
  const place = (x) => list.findIndex((y) => y[key] === x[key]);

  return list.toSorted((a, b) => place(a) - place(b) || (id(a) > id(b) ? 1 : -1));
}

/** Убирает то, что и должно различаться: токены, случайные штрих-коды, секунды до конца блокировки, порядок равных. */
function normalize(value, key) {
  if (['token', 'time', 'setup_hint'].includes(key)) return undefined;
  if (key === 'barcode' && /^200\d{10}$/.test(value)) return '<внутренний код>';
  if (key === 'message' && typeof value === 'string') return value.replace(/через \d+ сек/, 'через N сек');
  if (key === 'active' && value === null) return true; // сразу после создания PHP не знает значения по умолчанию
  if (key === 'days' && Array.isArray(value) && !value.length) return {}; // пустой объект PHP отдаёт списком
  if (key === 'popular') return value.toSorted((a, b) => a - b);
  if (key === 'moves') value = ties(value, 'created_at', (m) => m.type + m.id);
  if (key === 'products') value = ties(value, 'name');
  if (key === 'top') value = ties(value, 'value', (p) => p.name + p.product_id);
  if (Array.isArray(value)) return value.map((v) => normalize(v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, k)]).filter(([, v]) => v !== undefined));
  }

  return value;
}

function difference(a, b, path = '') {
  if (isDeepStrictEqual(a, b)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => difference(a[k], b[k], path ? `${path}.${k}` : k));
  }

  return [`${path}: PHP ${JSON.stringify(a)?.slice(0, 200)} ≠ Worker ${JSON.stringify(b)?.slice(0, 200)}`];
}

/** Вход на обоих серверах сразу. */
class Session {
  constructor() {
    this.tokens = [null, null];
  }

  async send(method, path, body) {
    // Не начинаем запись в конце секунды: тогда время документов на серверах совпадает.
    const left = 1000 - (Date.now() % 1000);
    if (method !== 'GET' && left < 450) await sleep(left + 5);
    const [php, worker] = await Promise.all([PHP_PORT, WORKER_PORT].map((port, i) => send(port, method, path, body, this.tokens[i])));
    checks++;
    // Тексты 404 и 405 в Laravel английские и служебные — их сравнивать незачем.
    const bodies = [php, worker].map((r) => ([404, 405].includes(r.status) ? null : normalize(r.body)));
    if (path === 'sales/sync') for (const body of bodies) body?.products?.sort((a, b) => a.id - b.id);
    if (process.env.VERBOSE) console.log(method, path, php.status, JSON.stringify(php.body)?.slice(0, 160));
    if (php.status === 500 && worker.status === 422) { // например, на список вместо PIN обычная версия отвечает ошибкой сервера
      phpFailures++;

      return php.body;
    }
    const found = [...difference(php.status, worker.status, 'код ответа'), ...difference(...bodies)];
    if (found.length) problems.push(`${method} ${path} ${body === undefined ? '' : JSON.stringify(body).slice(0, 400)}\n    ${found.slice(0, 6).join('\n    ')}`);
    if (php.body?.token) this.tokens = [php.body.token, worker.body?.token];

    return php.body;
  }

  get = (path) => this.send('GET', path);

  post = (path, body) => this.send('POST', path, body);

  put = (path, body) => this.send('PUT', path, body);

  delete = (path) => this.send('DELETE', path);
}

// ---------------------------------------------------------------- Сценарий

/** Датчик случайных чисел с заданным началом: сценарий каждый раз одинаковый. */
let seed = Number(process.env.SEED ?? 1);
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n) => Math.floor(random() * n);
const pick = (list) => list[int(list.length)];
const uuid = () => [8, 4, 4, 4, 12].map((n) => Array.from({ length: n }, () => int(16).toString(16)).join('')).join('-');
const ago = (days, hours) => new Date(Date.now() - days * 86400e3 - hours * 3600e3).toISOString();

const READS = [
  'bootstrap', 'dashboard', 'products', 'employees', 'sales', 'sales?limit=50', 'sales?limit=0', 'sales?limit=abc', 'sales?number=1001', 'sales?number=77777',
  'returns', 'returns?limit=50', 'incomes', 'incomes?limit=2', 'audits', 'forecasts', 'forecasts?threshold=14&dead_days=60', 'forecasts?threshold=3', 'forecasts?threshold=8',
  'reports', 'reports?period=today', 'reports?period=week', 'reports?period=month', 'reports?period=all', 'reports?period=year',
  'journal', 'journal?type=sale', 'journal?type=ret&limit=3', 'journal?type=inc', 'journal?type=aud', 'journal?type=x', 'journal?limit=5&offset=7', 'journal?limit=201', 'journal?offset=-1',
  // Слова — в том регистре, в каком записаны: без учёта регистра кириллицу (как и % с _) ищет только Worker.
  ...['1001', '№1003', '1', 'Тимур', 'имур', 'hoco', 'HOCO', 'Кабель', 'Брак', 'Азиз', '  Нигора ', 'type-c', "'", 'я'.repeat(61)].map((q) => `journal?q=${encodeURIComponent(q)}`),
];

async function readEverything(session) {
  for (const path of READS) await session.get(path);
  for (const [list, key] of [['sales', 'sales'], ['returns', 'returns'], ['incomes', 'incomes'], ['audits', 'audits'], ['products', 'products'], ['employees', 'employees']]) {
    for (const { id } of ((await session.get(`${list}?limit=50`))[key] ?? []).slice(0, 12)) await session.get(`${list}/${id}`);
  }
}

async function scenario() {
  const guest = new Session();
  await guest.get('options');
  await guest.get('bootstrap');
  await guest.post('setup', { store_name: '', owner_name: 'я'.repeat(61), pin: '1234' });
  await guest.post('setup', { demo: true });
  const owner = new Session();
  await owner.post('setup', { store_name: ' Smart Case ', owner_name: 'Ойбек', pin: '5728' });
  await guest.post('setup', { store_name: 'X', owner_name: 'Y', pin: '9184' });

  // сотрудники
  const { employee: aziz } = await owner.post('employees', { name: 'Азиз Рахимов', role: 'seller', phone: '+998 93 541-20-18', pin: '2846' });
  const { employee: madina } = await owner.post('employees', { name: 'мадина алиева', role: 'seller', phone: '+998', pin: '395712' });
  await owner.post('employees', { name: 'Слабый', role: 'seller', pin: '1111' });
  await owner.post('employees', { role: 'boss' });
  await owner.put(`employees/${madina.id}`, { name: 'Мадина Алиева', role: 'seller', phone: '', pin: null });
  await owner.put('employees/1', { name: 'Ойбек', role: 'seller' });
  await owner.post('employees/1/toggle');
  await owner.post(`employees/${madina.id}/toggle`);
  await guest.post('login', { employee_id: madina.id, pin: '395712' });
  await owner.post(`employees/${madina.id}/toggle`);
  await new Session().post('login', { employee_id: madina.id, pin: '395712' });
  await owner.post('employees/999/toggle');
  await guest.get('options');
  await guest.get('options?store_id=5');

  // вход и перебор PIN
  const seller = new Session();
  for (const body of [{}, { employee_id: 'x', pin: 'abcd' }, { employee_id: 999, pin: '1234' }, { employee_id: aziz.id, pin: '123' }]) await guest.post('login', body);
  await seller.post('login', { employee_id: aziz.id, pin: '2846' });
  for (let i = 0; i < 5; i++) await guest.post('login', { employee_id: madina.id, pin: '9999' });
  await guest.send('POST', 'login', { employee_id: madina.id, pin: '395712' });
  await seller.get('ping');

  // товары
  const card = { name: 'Чехол iPhone 16', category: 'cases', buy_price: 40000, sell_price: 95000, min_stock: 3 };
  const { product } = await seller.post('products', { ...card, stock: 12 });
  await seller.post('products', { ...card, barcode: ean(1) });
  await seller.post('products', { ...card, barcode: ean(1) });
  await seller.post('products', { ...card, name: ' power bank ', barcode: ' 012345 678905 ', stock: null });
  await seller.put(`products/${product.id}`, { ...card, name: 'Чехол iPhone 16 Pro', barcode: product.barcode, stock: 500 });
  await seller.put(`products/${product.id}`, { ...card, barcode: ean(2) });
  await seller.delete(`products/${product.id}`);
  await seller.get('products/barcode');

  // месяц продаж: очередь, накопленная без связи
  const catalog = (await seller.get('products')).products;
  for (let pack = 0; pack < 4; pack++) {
    const sales = Array.from({ length: 14 }, () => {
      const items = Array.from({ length: 1 + int(3) }, () => pick(catalog)).map((p) => ({ product_id: p.id, qty: 1 + int(3), name: p.name, price: p.sell_price }));

      return {
        client_uuid: uuid(), store_id: 1, sold_at: ago(int(29), 1 + int(12)), payment: pick(['cash', 'card', 'qr']), items,
        customer: pick([null, 'Тимур', ' Нигора ', '']), received: pick([null, 0, 1000, 5000000]), client_total: pick([null, items.reduce((s, i) => s + i.qty * i.price, 0), 1000]),
      };
    });
    await (pack % 2 ? owner : seller).post('sales/sync', { sales: [...sales, sales[0], { ...sales[1], client_uuid: 'плохой' }, { ...sales[2], client_uuid: uuid(), store_id: 9 }] });
    await seller.post('sales/sync', { sales: sales.slice(3, 5) });
  }
  await seller.post('sales/sync', { sales: [
    { client_uuid: uuid(), store_id: 1, sold_at: '2020-01-01T00:00:00Z', payment: 'cash', items: [{ product_id: 555, qty: 2, name: 'Удалён до отправки', price: 7000 }, { product_id: 556, qty: 1 }] },
    { client_uuid: uuid(), store_id: 1, sold_at: 'вчера', payment: 'cash', items: [{ product_id: 1, qty: 1 }] }, 'строка', null, {},
  ] });

  // приход, продажи, возвраты, инвентаризация
  await seller.post('incomes', { supplier: 'Hoco Tashkent', items: [{ product_id: 1, qty: 40, cost: 13000 }, { product_id: 8, qty: 10, cost: 0 }, { product_id: 1, qty: 5, cost: 12500 }] });
  await owner.post('incomes', { supplier: ' ', items: [{ product_id: 4, qty: 30, cost: 9500 }, { product_id: 3, qty: 10, cost: 38000 }, { product_id: 5, qty: 5, cost: 91000 }] });
  await seller.post('incomes', { items: [{ product_id: 777, qty: 1, cost: 1 }] });
  await seller.post('sales', { items: [{ product_id: 1, qty: 2 }, { product_id: 4, qty: 1 }, { product_id: 1, qty: 1 }], payment: 'cash', received: 200000, customer: 'Тимур' });
  const key = uuid();
  const { sale } = await seller.post('sales', { client_uuid: key, items: [{ product_id: 5, qty: 2 }, { product_id: 3, qty: 1 }], payment: 'card', received: 5 });
  await seller.post('sales', { client_uuid: key, items: [{ product_id: 5, qty: 2 }], payment: 'card' });
  await seller.post('sales', { items: [{ product_id: 1, qty: 9999 }], payment: 'card' });
  await seller.post('sales', { items: [{ product_id: 1, qty: 1 }], payment: 'cash', received: 100 });
  await seller.post('sales', { items: [{ product_id: 1, qty: 1 }], payment: 'cash', received: 0 });
  await owner.post('sales', { items: [{ product_id: 999, qty: 1 }], payment: 'qr' });
  await owner.post('sales', { items: [{ product_id: 7, qty: 3 }], payment: 'qr' });
  const back = (items, reason = 'Брак') => ({ sale_id: sale.id, items, reason });
  await seller.post('returns', back([{ sale_item_id: sale.items[0].id, qty: 1 }]));
  await owner.post('returns', back([{ sale_item_id: sale.items[0].id, qty: 1 }, { sale_item_id: sale.items[1].id, qty: 1 }], 'Не подошёл'));
  await seller.post('returns', back([{ sale_item_id: sale.items[0].id, qty: 1 }]));
  await seller.post('returns', back([{ sale_item_id: 99999, qty: 1 }]));
  await seller.post('returns', { ...back([{ sale_item_id: 1, qty: 1 }]), sale_id: 99999 });
  await seller.post('returns', back([{ sale_item_id: sale.items[0].id, qty: 1 }], 'Каприз'));
  await seller.post('audits', { counts: [{ product_id: 1, actual: 20 }, { product_id: 2, actual: 9 }, { product_id: 6, actual: 8 }, { product_id: 888, actual: 1 }, { product_id: 1, actual: 30 }] });
  await readEverything(seller);
  await readEverything(owner);

  // второй магазин
  await owner.post('stores', { name: ' SMART case' });
  await owner.post('stores', { name: 'Чиланзар', address: 'ул. Бунёдкор, 12' });
  await owner.post('stores/2/switch');
  await owner.post('stores/3/switch');
  await owner.put('store', { name: 'Чиланзар-2', address: ' ' });
  await owner.post('products', { ...card, stock: 5, barcode: ean(1) });
  const there = (await owner.get('products')).products[0];
  const { sale: sold } = await owner.post('sales', { items: [{ product_id: there.id, qty: 2 }], payment: 'card' });
  const { employee: umid } = await owner.post('employees', { name: 'Умид', role: 'seller', pin: '4096' });
  await owner.put('employees/2', { name: 'Чужой', role: 'seller' });
  await owner.post('sales', { items: [{ product_id: 1, qty: 1 }], payment: 'card' });
  await owner.post('sales/sync', { sales: [{ client_uuid: uuid(), store_id: 1, sold_at: ago(0, 2), payment: 'cash', items: [{ product_id: 1, qty: 1 }] }] });
  for (const path of ['stores', 'stores?period=week', 'stores?period=month', 'stores?period=all', 'sales/1', 'employees/2', 'products/1', 'returns/1', 'incomes/1', 'audits/1']) await owner.get(path);
  await readEverything(owner);
  for (const [method, path, body] of [['GET', 'stores'], ['POST', 'stores', { name: 'Мой' }], ['PUT', 'store', { name: 'Мой' }], ['POST', 'employees', {}], ['POST', 'data/wipe']]) await seller.send(method, path, body);
  await owner.post('data/demo');
  await owner.post('data/wipe');

  // испорченные запросы: случайные значения в случайных полях
  const valid = {
    login: { employee_id: umid.id, pin: '4096', store_id: 2 },
    products: { ...card, barcode: ean(10), stock: 3 },
    [`products/${there.id}`]: { ...card, barcode: there.barcode },
    sales: { items: [{ product_id: there.id, qty: 1 }], payment: 'cash', received: 95000, customer: 'Али', client_uuid: null },
    'sales/sync': { sales: [{ client_uuid: null, store_id: 2, sold_at: ago(1, 1), payment: 'cash', customer: 'Али', received: 95000, client_total: 95000, items: [{ product_id: there.id, qty: 1, name: 'Чехол', price: 95000 }] }] },
    returns: { sale_id: sold.id, items: [{ sale_item_id: sold.items[0].id, qty: 1 }], reason: 'Брак' },
    incomes: { supplier: 'Опт', items: [{ product_id: there.id, qty: 2, cost: 41000 }] },
    audits: { counts: [{ product_id: there.id, actual: 9 }] },
    employees: { name: 'Кто-то', role: 'seller', phone: '+998 90', pin: '7391' },
    [`employees/${umid.id}`]: { name: 'Умид', role: 'seller', phone: '1', pin: '7391' },
    stores: { name: 'Ещё', address: 'Адрес' },
    store: { name: 'Чиланзар-2', address: 'Адрес' },
  };
  const JUNK = [
    undefined, null, '', ' ', 0, -1, 1.5, 2.0, 1e11, 1e11 + 1, 1e15, '5', '05', '+5', '-3', ' 7 ', '1e3', '1.0', '0x1f', 'abc', 'cash', true, false, [], {}, [1], [[]], { a: 1 }, [null],
    'я'.repeat(61), 'я'.repeat(121), '😀'.repeat(20), '\u200b', '\u200b7', '2026-13-01', '2026-02-30', '2026-12-01', '2026-12-01 10:00', '2026-12-01T10:00:00+05:00', 'tomorrow', uuid(),
  ];
  const slots = (value, path = []) => (value && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => [[...path, k], ...slots(v, [...path, k])]) : []);
  const put = (value, [key, ...rest], junk) => {
    if (rest.length) put(value[key] ?? {}, rest, junk);
    else if (value && typeof value === 'object') value[key] = junk;
  };
  const queries = {
    journal: { type: 'sale', q: '1001', offset: 0, limit: 5 }, sales: { limit: 5, number: 1001 }, returns: { limit: 5 }, incomes: { limit: 5 },
    audits: { limit: 5 }, forecasts: { threshold: 7, dead_days: 30 }, reports: { period: 'week' }, stores: { period: 'today' }, options: { store_id: 2 },
  };
  let session = owner;
  let logins = 0;
  for (let i = 0; i < Number(process.env.FUZZ ?? 400); i++) {
    if (i % 200 === 0) { // не упираемся в ограничение частоты: у каждого входа оно своё
      session = new Session();
      const { token } = await session.post('login', { employee_id: 1, pin: '5728', store_id: 2 });
      if (!token) throw new Error('владелец не смог войти');
    }
    if (int(4) === 0) {
      const path = pick(Object.keys(queries));
      const query = { ...queries[path], [pick(Object.keys(queries[path]))]: pick(JUNK.filter((v) => typeof v !== 'object' && v !== undefined)) };
      await session.get(`${path}?${new URLSearchParams(query)}`);
      continue;
    }
    const path = pick(Object.keys(valid));
    if (path === 'login' && ++logins > 10) continue; // вход ограничен 30 попытками в минуту с одного адреса
    const body = structuredClone(valid[path]);
    if (path === 'products') body.barcode = null;
    // Чек для возврата обычная версия ищет вместе с проверкой остальных полей, поэтому там портим одно поле.
    for (let n = path === 'returns' ? 1 : 1 + int(2); n > 0; n--) put(body, pick(slots(body)), structuredClone(pick(JUNK)));
    await (path === 'login' ? guest : session).send(/\d$|^store$/.test(path) ? 'PUT' : 'POST', path, body);
  }
  await session.get('products');
  await session.get('employees');
  await session.get('journal?limit=1');

  // удаление и выход
  await owner.post('stores/1/switch');
  await owner.delete('products/1');
  await owner.delete('products/1');
  for (const path of ['sales/1', 'products/1', 'reports?period=month', 'forecasts', 'journal', 'nope', 'products/abc']) await owner.get(path);
  await owner.delete('sales');
  await owner.post(`employees/${aziz.id}/toggle`);
  await seller.get('ping');
  await owner.post('logout');
  await owner.get('ping');
}

process.on('exit', stop);
process.on('SIGINT', () => process.exit(130));
process.exitCode = 1; // пока не доказано обратное
try {
  const began = Date.now();
  console.log('Запускаю обычную версию и Worker на временных базах…');
  await start();
  console.log(`Готово за ${Math.round((Date.now() - began) / 1000)} с, выполняю сценарий…`);
  await scenario().catch((error) => problems.push(`сценарий прерван: ${error.stack}`));
  for (const text of problems.slice(0, 40)) console.log(`\n✗ ${text}`);
  console.log(`\nСравнено ответов: ${checks}, расхождений: ${problems.length}, ответов 500 у обычной версии: ${phpFailures} (${Math.round((Date.now() - began) / 1000)} с)`);
  if (!problems.length) process.exitCode = 0;
} finally {
  stop();
  if (process.exitCode) console.log(`Журналы серверов: ${DIR}`);
  else rmSync(DIR, { recursive: true, force: true });
}
