// Прогнозы: скользящее среднее и тренд, «хватит на N дней», сколько заказать, товары без продаж.
// Те же проверки, что в tests/Feature/Kassa/KassaForecastTest.php обычной версии.
import { beforeEach, describe, expect, it } from 'vitest';
import { fromSeries } from '../src/forecast.js';
import { clock, daysAgo, makeEmployee, makeStore, oldProduct, pastSale, signedIn } from './helpers.js';

const days = (n, value) => Array.from({ length: n }, (_, t) => value(t));

describe('расчёт по ряду продаж', () => {
  it('среднее без тренда', () => {
    expect(fromSeries(days(28, () => 2))).toEqual({ days: 28, avg_7: 2, avg: 2, trend_pct: 0, rate: 2 });
    expect(fromSeries([])).toEqual({ days: 0, avg_7: 0, avg: 0, trend_pct: null, rate: 0 });
  });

  it('тренд продолжает прямую наименьших квадратов до середины горизонта', () => {
    // y = 10 + 0,1·t: среднее 11,35, наклон 0,1 → +0,1 × (28 + 14) / 2 = +2,1
    const up = fromSeries(days(28, (t) => 10 + 0.1 * t));
    expect(up.avg).toBeCloseTo(11.35, 9);
    expect(up.rate).toBeCloseTo(13.45, 9);
    expect(up.trend_pct).toBe(6); // 0,1 × 7 / 11,35 = 6 % в неделю
  });

  it('поправка на тренд — не больше половины среднего', () => {
    expect(fromSeries(days(28, (t) => 4 - 0.1 * t)).rate).toBeCloseTo(2.65 / 2, 9);
    const steep = fromSeries(days(28, (t) => t));
    expect(steep.rate).toBeCloseTo(13.5 * 1.5, 9);
    expect(steep.trend_pct).toBe(52);
  });

  it('короткая история — простое среднее', () => {
    expect(fromSeries([1, 3, 2, 4, 5])).toEqual({ days: 5, avg_7: 3, avg: 3, trend_pct: null, rate: 3 });
  });
});

describe('прогноз магазина', () => {
  let api;

  beforeEach(async () => {
    api = await signedIn(await makeEmployee('Владелец', '5728'));
  });

  /** Продажи по perDay штук в каждый из последних n полных дней. */
  const dailySales = async (p, perDay, n = 28) => {
    for (let d = 1; d <= n; d++) await pastSale(p, perDay, daysAgo(d));
  };

  it('что заканчивается: на сколько дней хватит и сколько заказать', async () => {
    const glass = await oldProduct(40, { name: 'Стекло', stock: 6, buy_price: 8000 });
    await dailySales(glass, 2);
    await dailySales(await oldProduct(40, { name: 'Кабель', stock: 0 }), 1);
    await dailySales(await oldProduct(40, { name: 'Чехол', stock: 100 }), 1);
    await dailySales(await oldProduct(3, { name: 'Новинка', stock: 3, min_stock: 0 }), 2, 3);
    await pastSale(glass, 9, daysAgo(0, 0)); // сегодняшний неполный день в прогноз не входит

    const report = await api.get('forecasts?threshold=7');
    expect(report).toMatchObject({ history_days: 28, horizon_days: 14, date: clock().today.toString() });
    expect(report.running_out).toMatchObject([
      { name: 'Кабель', days_left: 0, order_qty: 16 }, // 1 × 14 + 2 − 0
      { name: 'Новинка', days_left: 1, order_qty: 25, history_days: 3, trend_pct: null }, // история — со дня создания; 2 × 14 + 0 − 3
      { name: 'Стекло', days_left: 3, order_qty: 24, order_sum: 24 * 8000, per_day: 2, runs_out_on: clock().today.add({ days: 3 }).toString() }, // 2 × 14 + 2 − 6
    ]);
    expect(report.totals).toMatchObject({ running_out: 3, order_units: 24 + 16 + 25 });

    expect((await api.get('forecasts?threshold=3')).running_out.map((r) => r.name)).toEqual(['Кабель', 'Новинка']);
    expect((await api.get('forecasts?threshold=5', 422)).errors).toHaveProperty('threshold');
  });

  it('что не продаётся и сколько в нём заморожено денег', async () => {
    await oldProduct(40, { name: 'Не продавался', stock: 5, buy_price: 12000 });
    await pastSale(await oldProduct(80, { name: 'Давно продавался', stock: 2, buy_price: 30000 }), 1, daysAgo(35, 15));
    await oldProduct(5, { name: 'Новый', stock: 9 });
    await oldProduct(40, { name: 'Закончился', stock: 0 });
    await pastSale(await oldProduct(40, { name: 'Продаётся', stock: 4 }), 1, daysAgo(10, 15));
    await oldProduct(90, { name: 'Чужой залежавшийся', stock: 50, store: await makeStore('Другой магазин') });

    const { dead, totals, dead_days } = await api.get('forecasts');
    expect(dead_days).toBe(30);
    expect(dead).toMatchObject([
      { name: 'Давно продавался', idle_days: 35, frozen: 60000, last_sale_at: clock().iso(daysAgo(35, 15)) },
      { name: 'Не продавался', idle_days: 40, frozen: 60000, last_sale_at: null },
    ]);
    expect(totals).toMatchObject({ dead: 2, dead_units: 7, dead_frozen: 120000 });
    expect((await api.get('forecasts?dead_days=60')).totals.dead).toBe(0);
  });

  it('прогноз виден на главной и в карточке товара', async () => {
    const p = await oldProduct(40, { name: 'Стекло', stock: 6 });
    await dailySales(p, 2);
    await oldProduct(40, { name: 'Залежался', stock: 3, buy_price: 20000 });

    expect((await api.get('dashboard')).forecast).toEqual({
      threshold: 7, dead_days: 30, running_out_count: 1,
      running_out: [{ product_id: p.id, name: 'Стекло', stock: 6, per_day: 2, days_left: 3, order_qty: 24 }],
      order_sum: 240000, dead_count: 1, dead_frozen: 60000,
    });
    expect((await api.get(`products/${p.id}`)).forecast).toMatchObject({ history_days: 28, trend_pct: 0, days_left: 3, forecast_qty: 28, order_qty: 24 });
  });
});
