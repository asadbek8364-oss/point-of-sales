// Отчёты и сводки. Выручка = продажи − возвраты (по дате возврата). Средний чек = продажи / число чеков.
// Валовая прибыль = выручка − себестоимость (закупочная цена на момент продажи).
import { catalog } from './catalog.js';
import { daysBetween } from './clock.js';
import { run } from './db.js';
import { EMPLOYEE, lastSales } from './documents.js';
import { catalogWithHistory, forecastReport, overview } from './forecast.js';
import * as present from './present.js';
import { check } from './validate.js';

/**
 * Продажи и возвраты по отрезкам времени, способам оплаты и продавцам — из этих двух запросов считаются все суммы.
 * part — номер отрезка в ranges. Возврат относится к тому, кто продал.
 */
export function turnover(storeId, ranges) {
  const query = (documents, seller, join = '') => [
    `SELECT r.key AS part, d.payment, ${seller} AS employee_id, COUNT(*) AS docs, SUM(d.total) AS total, SUM(d.cost_total) AS cost, SUM(d.units) AS units
     FROM json_each(?2) r CROSS JOIN ${documents} d ON d.store_id = ?1 AND d.created_at >= r.value ->> 0 AND d.created_at < r.value ->> 1 ${join}
     GROUP BY r.key, d.payment, ${seller}`,
    storeId, JSON.stringify(ranges.map(({ from, to }) => [from, to])),
  ];

  return [query('kassa_sales', 'd.employee_id'), query('kassa_returns', 's.employee_id', 'CROSS JOIN kassa_sales s ON s.id = d.sale_id')];
}

export const sum = (rows, key) => rows.reduce((total, r) => total + r[key], 0);

export function summary(sales, returns) {
  const gross = sum(sales, 'total');
  const refunds = sum(returns, 'total');
  const checks = sum(sales, 'docs');
  const revenue = gross - refunds;
  const profit = revenue - (sum(sales, 'cost') - sum(returns, 'cost'));

  return {
    revenue,
    gross,
    refunds,
    refunds_count: sum(returns, 'docs'),
    checks,
    units: sum(sales, 'units') - sum(returns, 'units'),
    avg: checks ? present.round(gross / checks) : 0,
    profit,
    margin_pct: revenue > 0 ? present.percent(profit, revenue) : null,
  };
}

/** Продажи по продавцам: id → { checks, sum }. */
export function bySeller(sales, returns) {
  const sellers = new Map();
  const seller = (id) => sellers.get(id) ?? sellers.set(id, { checks: 0, sum: 0 }).get(id);
  for (const r of sales) {
    seller(r.employee_id).checks += r.docs;
    seller(r.employee_id).sum += r.total;
  }
  for (const r of returns) seller(r.employee_id).sum -= r.total;

  return sellers;
}

export const lowStock = (products) => products.filter((p) => p.stock <= p.min_stock).sort((a, b) => a.stock - b.stock);

export function warehouse(products) {
  const cost = products.reduce((a, p) => a + p.stock * p.buy_price, 0);
  const retail = products.reduce((a, p) => a + p.stock * p.sell_price, 0);

  return { positions: products.length, units: sum(products, 'stock'), cost, retail, markup: retail - cost };
}

/** Главная: итоги дня, низкие остатки, последние продажи и короткий прогноз. */
export async function dashboard({ db, store, clock }) {
  const [sales, returns, products, recent] = await run(db, [
    ...turnover(store.id, clock.nested(1)),
    catalogWithHistory(clock, store.id),
    lastSales(store.id, 8),
  ]);

  return {
    today: summary(sales, returns),
    low_stock: lowStock(products).map(present.product),
    recent_sales: recent.map((s) => present.saleSummary(clock, s)),
    forecast: overview(clock, products),
  };
}

export async function forecasts({ db, store, clock, input }) {
  const d = check(input, { threshold: 'nullable|integer|in:3,7,14', dead_days: 'nullable|integer|in:30,60,90' });
  const [products] = await run(db, [catalogWithHistory(clock, store.id)]);

  return forecastReport(clock, products, d.threshold ?? undefined, d.dead_days ?? undefined);
}

const topProducts = (storeId, from) => [
  `SELECT product_id, name, SUM(qty) AS qty, SUM(value) AS value FROM (
     SELECT i.product_id, i.name, i.qty, i.qty * i.price AS value
     FROM kassa_sales d CROSS JOIN kassa_sale_items i ON i.sale_id = d.id WHERE d.store_id = ?1 AND d.created_at >= ?2
     UNION ALL
     SELECT i.product_id, i.name, -i.qty, -i.qty * i.price
     FROM kassa_returns d CROSS JOIN kassa_return_items i ON i.return_id = d.id WHERE d.store_id = ?1 AND d.created_at >= ?2
   ) GROUP BY product_id, name HAVING SUM(qty) > 0 ORDER BY SUM(value) DESC, name LIMIT 10`,
  storeId, from,
];

const PERIOD_DAYS = { today: 1, week: 7, month: 30 };

export async function report(c) {
  const { db, store, clock } = c;
  const { period } = check(c.input, { period: 'required|in:today,week,month,all' });
  const from = period === 'all' ? await firstDay(c) : clock.back(PERIOD_DAYS[period]);
  // выручка по часам (сегодня), дням (до 62 дней) или месяцам
  const unit = period === 'today' ? 'hour' : daysBetween(from, clock.today) < 62 ? 'day' : 'month';
  const parts = { hour: () => clock.hours(from), day: () => clock.days(from, clock.today), month: () => clock.months(from, clock.today) }[unit]();

  const [sales, returns, top, products, staff] = await run(db, [
    ...turnover(store.id, parts),
    topProducts(store.id, clock.start(from)),
    catalog(store.id),
    ['SELECT id, name FROM kassa_employees WHERE store_id = ? OR store_id IS NULL', store.id],
  ]);
  const totals = summary(sales, returns);
  const names = new Map(staff.map((e) => [e.id, e.name]));

  return {
    period,
    from: from.toString(),
    to: clock.today.toString(),
    summary: totals,
    series: { unit, points: points(clock, unit, parts, sales, returns) },
    by_payment: ['cash', 'card', 'qr'].map((payment) => {
      const of = (rows) => sum(rows.filter((r) => r.payment === payment), 'total');
      const value = of(sales) - of(returns);

      return { payment, value, share_pct: totals.revenue > 0 ? present.percent(value, totals.revenue) : 0 };
    }),
    by_seller: [...bySeller(sales, returns)]
      .map(([id, s]) => ({ employee_id: id, name: names.get(id) ?? 'Сотрудник удалён', checks: s.checks, value: s.sum }))
      .sort((a, b) => b.value - a.value || a.employee_id - b.employee_id),
    top,
    low_stock: lowStock(products).map(present.product),
    warehouse: warehouse(products),
  };
}

/** День первой операции магазина. */
async function firstDay({ db, store, clock }) {
  const [[{ at }]] = await run(db, [[
    `SELECT MIN(at) AS at FROM (SELECT MIN(created_at) AS at FROM kassa_sales WHERE store_id = ?1
       UNION ALL SELECT MIN(created_at) FROM kassa_returns WHERE store_id = ?1)`, store.id,
  ]]);

  return at ? clock.day(at) : clock.today;
}

function points(clock, unit, parts, sales, returns) {
  const values = Array(parts.length).fill(0);
  for (const r of sales) values[r.part] += r.total;
  for (const r of returns) values[r.part] -= r.total;
  const all = parts.map(({ key }, i) => ({ key, value: values[i] }));
  if (unit !== 'hour') return all;
  // часы — с 9 до 20, шире — если уже позже или продавали раньше
  const busy = [...sales, ...returns].map((r) => r.part);

  return all.slice(Math.min(9, ...busy), Math.max(20, clock.local(clock.now).hour, ...busy) + 1);
}

// Журнал: таблицы, свои колонки, где искать текст и какие номера сравнивать.
const JOURNAL = {
  sale: { documents: 'kassa_sales', items: 'kassa_sale_items', link: 'sale_id', text: 'd.customer', columns: 'd.payment, d.customer, d.total, d.synced_at, d.shortage_units, d.client_total' },
  ret: { documents: 'kassa_returns', items: 'kassa_return_items', link: 'return_id', text: 'd.reason', columns: 's.number AS sale_number, d.reason, d.total', join: 'JOIN kassa_sales s ON s.id = d.sale_id', numbers: ['d.number', 's.number'] },
  inc: { documents: 'kassa_incomes', items: 'kassa_income_items', link: 'income_id', text: 'd.supplier', columns: 'd.supplier, d.total, d.units' },
  aud: { documents: 'kassa_audits', items: 'kassa_audit_items', link: 'audit_id', columns: 'd.checked, d.shortage_qty, d.surplus_qty' },
};

/** Документы одного вида, новые сверху; found — сколько их всего (с учётом поиска). */
function journalQuery(type, storeId, q, limit) {
  const { documents, items, link, text, columns, join = '', numbers = ['d.number'] } = JOURNAL[type];
  const params = [storeId, limit];
  let where = 'd.store_id = ?1';
  // номера идут подряд, поэтому без поиска документы не пересчитываем
  let found = `(SELECT MAX(number) FROM ${documents} WHERE store_id = ?1) - (SELECT MIN(number) FROM ${documents} WHERE store_id = ?1) + 1`;
  if (q) {
    // lower() в SQLite не знает кириллицы, поэтому ищем слово как введено, строчными и с заглавной буквы
    const lower = q.toLowerCase();
    params.push(q.replace(/[A-Z]+/g, (s) => s.toLowerCase()), lower, lower[0].toUpperCase() + lower.slice(1));
    const has = (column) => [3, 4, 5].map((n) => `instr(lower(${column}), ?${n})`).join(' OR ');
    const any = [
      `d.employee_id IN (SELECT id FROM kassa_employees e WHERE (e.store_id = ?1 OR e.store_id IS NULL) AND (${has('e.name')}))`,
      `EXISTS (SELECT 1 FROM ${items} i WHERE i.${link} = d.id AND (${has('i.name')}))`,
    ];
    if (text) any.push(has(text));
    if (/^\d+$/.test(q)) {
      params.push(Number(q));
      any.push(...numbers.map((n) => `${n} = ?6`));
    }
    where += ` AND (${any.join(' OR ')})`;
    found = 'COUNT(*) OVER ()';
  }

  return [
    `SELECT '${type}' AS type, d.id, d.number, d.created_at, e.name AS employee, ${columns}, ${found} AS found
     FROM ${documents} d ${join} ${EMPLOYEE} WHERE ${where} ORDER BY d.created_at DESC, d.id DESC LIMIT ?2`,
    ...params,
  ];
}

/**
 * Журнал операций: продажи, возвраты, приходы, инвентаризации — по убыванию времени,
 * с поиском и итогом выручки за каждый показанный день.
 */
export async function journal({ db, store, clock, input }) {
  const d = check(input, {
    type: 'nullable|in:all,sale,ret,inc,aud',
    q: 'nullable|string|max:60',
    offset: 'nullable|integer|min:0',
    limit: 'nullable|integer|min:1|max:200',
  });
  const type = d.type ?? 'all';
  const q = (d.q ?? '').replace(/^№+/, '').trim();
  const end = (d.offset ?? 0) + (d.limit ?? 80);
  const types = Object.keys(JOURNAL);
  const wanted = (t) => type === 'all' || type === t;

  const lists = await run(db, types.map((t) => journalQuery(t, store.id, q, wanted(t) ? end : 1)));
  const counts = Object.fromEntries(types.map((t, i) => [t, lists[i][0]?.found ?? 0]));
  counts.all = types.reduce((total, t) => total + counts[t], 0);

  const page = lists.filter((_, i) => wanted(types[i])).flat()
    .sort((a, b) => (a.created_at < b.created_at) - (a.created_at > b.created_at) || b.id - a.id)
    .slice(d.offset ?? 0, end)
    .map((e) => journalEntry(clock, e));

  const days = [...new Set(page.map((e) => e.day))];
  const ranges = days.flatMap((day) => clock.days(Temporal.PlainDate.from(day), Temporal.PlainDate.from(day)));
  const [sales, returns] = days.length ? await run(db, turnover(store.id, ranges)) : [[], []];
  const net = (part) => sum(sales.filter((r) => r.part === part), 'total') - sum(returns.filter((r) => r.part === part), 'total');

  return { entries: page, counts, total: counts[type], days: Object.fromEntries(days.map((day, part) => [day, { net: net(part) }])) };
}

function journalEntry(clock, { found, created_at, synced_at, shortage_units, client_total, ...e }) {
  return {
    ...e,
    ...clock.stamp(created_at),
    ...(e.type === 'sale' && { offline: synced_at !== null, conflict: present.saleConflict({ synced_at, shortage_units, client_total, total: e.total }) }),
  };
}
