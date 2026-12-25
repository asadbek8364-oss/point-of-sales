// Прогноз спроса по истории продаж. Правила те же, что в KassaForecastService обычной версии:
//  - ряд — продажи товара по дням за 28 полных дней до сегодня (возвраты спрос не уменьшают), со дня создания товара;
//  - тренд — наклон прямой по методу наименьших квадратов, если в ряду не меньше 14 дней;
//  - спрос в день = среднее + наклон × (n + H) / 2 (линия тренда в середине горизонта H = 14 дней),
//    поправка на тренд не больше половины среднего;
//  - хватит на N дней = остаток / спрос; к заказу = спрос × H + мин. остаток − остаток;
//  - «мёртвый» товар есть на складе, но не продавался N+ дней; заморожено = остаток × закупочная цена.
// Товаров бывают тысячи, а процессорное время запроса ограничено. Поэтому даты сравниваются как текст,
// а в пояс магазина переводятся только у товаров, попавших в ответ.
import { daysBetween } from './clock.js';
import { round } from './present.js';

const HISTORY_DAYS = 28;
const HORIZON_DAYS = 14;
const MIN_TREND_DAYS = 14;
const TREND_CAP = 0.5;
const FAR = 36500; // дату дальше ста лет не считаем: она ни о чём не говорит

/** Дни истории: 28 полных дней до сегодня. Считаются один раз на запрос. */
const historyDays = (clock) => (clock.history ??= clock.days(clock.today.subtract({ days: HISTORY_DAYS }), clock.today.subtract({ days: 1 })));

/** Товары, у каждого history — его продажи за дни истории через запятую: время и сразу за ним количество. */
const withHistory = (clock, storeId, rest, ...params) => [
  `SELECT p.*, (SELECT group_concat(i.created_at || i.qty) FROM kassa_sale_items i
                WHERE i.product_id = p.id AND i.created_at >= ?2 AND i.created_at < ?3) AS history
   FROM kassa_products p WHERE p.store_id = ?1 ${rest}`,
  storeId, historyDays(clock)[0].from, historyDays(clock).at(-1).to, ...params,
];
export const catalogWithHistory = (clock, storeId) => withHistory(clock, storeId, 'ORDER BY p.name, p.id');
export const productWithHistory = (clock, storeId, id) => withHistory(clock, storeId, 'AND p.id = ?4', id);

/** Сколько продано в каждый день истории, начиная со дня создания товара. */
function daily(clock, { history, created_at }) {
  const days = historyDays(clock);
  const sold = days.map(() => 0);
  let day = 0;
  for (const sale of history?.split(',') ?? []) {
    while (day < days.length - 1 && sale >= days[day].to) day++;
    while (sale < days[day].from) day--;
    sold[day] += Number(sale.slice(19));
  }
  const first = days.findIndex(({ to }) => created_at < to);

  return first < 0 ? [] : sold.slice(first);
}

/** Среднее, тренд и спрос по дневному ряду продаж (от старых дней к новым). */
export function fromSeries(series) {
  const n = series.length;
  if (!n) return { days: 0, avg_7: 0, avg: 0, trend_pct: null, rate: 0 };
  const average = (xs) => xs.reduce((a, x) => a + x, 0) / xs.length;
  const mean = average(series);
  let slope = 0;
  if (n >= MIN_TREND_DAYS) {
    const middle = (n - 1) / 2;
    const top = series.reduce((a, y, t) => a + (t - middle) * (y - mean), 0);
    slope = top / series.reduce((a, _, t) => a + (t - middle) ** 2, 0);
  }
  const cap = TREND_CAP * mean;
  const shift = Math.max(-cap, Math.min(cap, (slope * (n + HORIZON_DAYS)) / 2));

  return {
    days: n,
    avg_7: average(series.slice(-7)),
    avg: mean,
    trend_pct: n >= MIN_TREND_DAYS && mean > 0 ? round(((slope * 7) / mean) * 100) : null,
    rate: Math.max(0, mean + shift),
  };
}

/** Прогноз одного товара из каталога с историей — всё, кроме даты, когда он закончится. */
function forecast(clock, p) {
  const f = fromSeries(daily(clock, p));
  const { rate } = f;
  const need = rate > 0 ? rate * HORIZON_DAYS + p.min_stock - p.stock : 0;
  const order = need > 0 ? Math.ceil(need - 1e-9) : 0;

  return {
    product_id: p.id,
    name: p.name,
    category: p.category,
    stock: p.stock,
    min_stock: p.min_stock,
    buy_price: p.buy_price,
    history_days: f.days,
    avg_7: round(f.avg_7, 2),
    avg_28: round(f.avg, 2),
    trend_pct: f.trend_pct,
    per_day: round(rate, 2),
    forecast_qty: round(rate * HORIZON_DAYS),
    horizon_days: HORIZON_DAYS,
    days_left: rate > 0 ? Math.floor(p.stock / rate) : null,
    order_qty: order,
    order_sum: order * p.buy_price,
  };
}

const withDate = (clock, f) => ({
  ...f,
  runs_out_on: f.days_left === null ? null : clock.today.add({ days: Math.min(f.days_left, FAR) }).toString(),
});

/** Прогноз одного товара для его карточки. */
export const productForecast = (clock, p) => withDate(clock, forecast(clock, p));

const lastMove = (p) => p.last_sale_at ?? p.created_at;
const frozen = (p) => p.stock * p.buy_price;
const sum = (rows, value) => rows.reduce((total, r) => total + value(r), 0);

/** Что закончится раньше threshold дней, что не продаётся deadDays дней и дольше, и итоги по тому и другому. */
function analyze(clock, products, threshold, deadDays) {
  const running = products.map((p) => forecast(clock, p))
    .filter((f) => f.days_left !== null && f.days_left < threshold)
    .sort((a, b) => a.days_left - b.days_left || b.per_day - a.per_day);
  const soldSince = clock.start(clock.back(deadDays));
  const dead = products.filter((p) => p.stock > 0 && lastMove(p) < soldSince)
    .sort((a, b) => frozen(b) - frozen(a)); // при равной сумме — по алфавиту, как и сами products

  return {
    running,
    dead,
    totals: {
      running_out: running.length,
      order_units: sum(running, (f) => f.order_qty),
      order_sum: sum(running, (f) => f.order_sum),
      dead: dead.length,
      dead_units: sum(dead, (p) => p.stock),
      dead_frozen: sum(dead, frozen),
    },
  };
}

const THRESHOLD = 7;
const DEAD_DAYS = 30;

/** Раздел «Прогнозы»: что закончится и сколько заказать; что не продаётся и сколько в нём денег. products — каталог с историей. */
export function forecastReport(clock, products, threshold = THRESHOLD, deadDays = DEAD_DAYS) {
  const { running, dead, totals } = analyze(clock, products, threshold, deadDays);

  return {
    threshold,
    dead_days: deadDays,
    history_days: HISTORY_DAYS,
    horizon_days: HORIZON_DAYS,
    date: clock.today.toString(),
    running_out: running.map((f) => withDate(clock, f)),
    dead: dead.map((p) => ({
      product_id: p.id,
      name: p.name,
      category: p.category,
      stock: p.stock,
      buy_price: p.buy_price,
      last_sale_at: clock.iso(p.last_sale_at),
      idle_days: daysBetween(clock.day(lastMove(p)), clock.today),
      frozen: frozen(p),
    })),
    totals,
  };
}

/** Короткая сводка для главного экрана и сводки по магазинам. */
export function overview(clock, products) {
  const { running, totals } = analyze(clock, products, THRESHOLD, DEAD_DAYS);

  return {
    threshold: THRESHOLD,
    dead_days: DEAD_DAYS,
    running_out_count: totals.running_out,
    running_out: running.slice(0, 3).map(({ product_id, name, stock, per_day, days_left, order_qty }) => ({ product_id, name, stock, per_day, days_left, order_qty })),
    order_sum: totals.order_sum,
    dead_count: totals.dead,
    dead_frozen: totals.dead_frozen,
  };
}
