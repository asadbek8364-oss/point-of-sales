import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { vi } from 'vitest';
import { withCheckDigit } from '../src/barcode.js';
import { Clock, toDb } from '../src/clock.js';
import worker from '../src/index.js';
import { hashPin } from '../src/pin.js';

export const TZ = 'Asia/Tashkent';

let seq = 0;

/** Строки прямо из базы — мимо API. */
export const rows = async (sql, ...params) => (await env.DB.prepare(sql).bind(...params).all()).results;
export const row = async (sql, ...params) => (await rows(sql, ...params))[0];
export const count = async (table) => (await row(`SELECT COUNT(*) AS n FROM ${table}`)).n;
export const stockOf = async ({ id }) => (await row('SELECT stock FROM kassa_products WHERE id = ?', id)).stock;

/** Запрос к таблицам магазинов без store_id — это утечка между магазинами: такой запрос роняет тест. */
const STORE_DATA = /kassa_(products|(sale|return|income|audit)(s|_items))\b/;
const guarded = (db) => ({
  prepare(sql) {
    if (STORE_DATA.test(sql) && !sql.includes('store_id')) throw new Error(`Запрос без магазина: ${sql}`);

    return db.prepare(sql);
  },
  batch: (statements) => db.batch(statements),
});

/** Устройство с приложением: помнит вход и обращается к API. settings подменяют настройки сервера. */
export class Device {
  constructor(settings = {}) {
    this.env = { ...env, DB: guarded(env.DB), APP_ENV: 'local', KASSA_DEMO_ENABLED: 'false', KASSA_SETUP_CODE: '', ...settings };
    this.ip = `10.0.0.${++seq}`;
    this.token = null;
  }

  async fetch(method, path, { body, headers } = {}) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request(`https://kassa.test${path}`, {
      method,
      headers: { 'CF-Connecting-IP': this.ip, ...(this.token && { Authorization: `Bearer ${this.token}` }), ...headers },
      body,
    }), this.env, ctx);
    await waitOnExecutionContext(ctx);

    return response;
  }

  /** Запрос к API; ответ с другим кодом — ошибка теста. */
  async send(method, path, body, expected = 200) {
    const response = await this.fetch(method, `/api/kassa/${path}`, { body: body && JSON.stringify(body) });
    const data = await response.json();
    if (response.status !== expected) throw new Error(`${method} ${path}: ${response.status} вместо ${expected} — ${JSON.stringify(data)}`);

    return data;
  }

  get = (path, expected) => this.send('GET', path, undefined, expected);

  post = (path, body, expected) => this.send('POST', path, body, expected);

  put = (path, body, expected) => this.send('PUT', path, body, expected);

  delete = (path, expected) => this.send('DELETE', path, undefined, expected);

  async login(employee, store) {
    const data = await this.post('login', { employee_id: employee.id, pin: employee.pin, store_id: store?.id });
    this.token = data.token;

    return data;
  }
}

/** Устройство, на котором уже вошёл сотрудник. */
export async function signedIn(employee, store, settings) {
  const device = new Device(settings);
  await device.login(employee, store);

  return device;
}

export const makeStore = (name) => row("INSERT INTO kassa_stores (name, created_at) VALUES (?, datetime('now')) RETURNING *", name);

export const firstStore = () => row('SELECT * FROM kassa_stores ORDER BY id LIMIT 1');

/** Сотрудник; без магазина — владелец. В ответе pin — сам PIN, а не хеш. */
export async function makeEmployee(name, pin, store = null) {
  const saved = await row("INSERT INTO kassa_employees (store_id, name, role, pin, created_at) VALUES (?, ?, ?, ?, datetime('now')) RETURNING *",
    store?.id ?? null, name, store ? 'seller' : 'owner', await hashPin(pin));

  return { ...saved, pin };
}

export async function makeProduct({ store, ...attrs } = {}) {
  const n = ++seq;
  const p = {
    store_id: store?.id ?? (await firstStore()).id, name: `Товар ${n}`, category: 'cables', barcode: withCheckDigit(`4790000${String(n).padStart(5, '0')}`),
    buy_price: 10000, sell_price: 25000, stock: 10, min_stock: 2, created_at: clock().now, ...attrs,
  };

  return row(`INSERT INTO kassa_products (${Object.keys(p).join(', ')}) VALUES (${Object.keys(p).map(() => '?').join(', ')}) RETURNING *`, ...Object.values(p));
}

export const clock = () => new Clock(TZ);

/** Время в формате базы: столько-то дней назад, в hour часов магазина. */
export const daysAgo = (days, hour = 12) => toDb(clock().today.subtract({ days }).toZonedDateTime({ timeZone: TZ, plainTime: { hour } }).toInstant());

/** Товар, заведённый days дней назад: прогноз считает историю со дня создания. */
export const oldProduct = (days, attrs) => makeProduct({ created_at: daysAgo(days, 9), ...attrs });

/** Продажа задним числом (история для прогноза), без списания остатка. */
export async function pastSale(p, qty, created_at) {
  const { id } = await row(`INSERT INTO kassa_sales (store_id, number, payment, total, cost_total, units, created_at) VALUES (?, ?, 'card', ?, ?, ?, ?) RETURNING id`,
    p.store_id, 5000 + ++seq, qty * p.sell_price, qty * p.buy_price, qty, created_at);
  await rows('INSERT INTO kassa_sale_items (sale_id, product_id, name, qty, price, cost, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, p.id, p.name, qty, p.sell_price, p.buy_price, created_at);
  await rows("UPDATE kassa_products SET last_sale_at = MAX(COALESCE(last_sale_at, ''), ?) WHERE id = ?", created_at, p.id);
}

export function travelTo(time) {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(time) });
}

export const line = (p, qty) => ({ product_id: p.id, qty });
