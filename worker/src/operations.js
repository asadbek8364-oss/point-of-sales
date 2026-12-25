// Операции, которые меняют остатки и деньги: продажа, офлайн-очередь, возврат, приход, инвентаризация.
// Каждая проходит через change() (src/db.js): кассы не мешают друг другу, документ сохраняется целиком или никак.
// Цены и суммы берутся только из базы: приложение присылает лишь товары и количество.
import { parseTime, toDb } from './clock.js';
import { change, insert, insertItems, take } from './db.js';
import { salesByUuid, wholeAudit, wholeIncome, wholeReturn, wholeSale } from './documents.js';
import { created, fail, HttpError } from './http.js';
import * as present from './present.js';
import { check } from './validate.js';

/** Офлайн-чек старше этого срока считается пробитым с неверными часами. */
const OFFLINE_MAX_AGE_DAYS = 30;

const PAYMENT = 'required|in:cash,card,qr';
const MONEY = 'integer|min:0|max:100000000000';

// Плюс перед store_id велит SQLite искать товары по id, а не перебирать на каждую продажу весь каталог магазина.
const productsByIds = (storeId, ids) =>
  ['SELECT * FROM kassa_products WHERE +store_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY id', storeId, JSON.stringify([...ids])];

const saveProducts = (storeId, products) => [
  `UPDATE kassa_products AS p SET stock = v.value ->> 'stock', buy_price = v.value ->> 'buy_price', last_sale_at = v.value ->> 'last_sale_at'
   FROM json_each(?2) v WHERE p.id = v.value ->> 'id' AND +p.store_id = ?1`,
  storeId, JSON.stringify(products.map(({ id, stock, buy_price, last_sale_at }) => ({ id, stock, buy_price, last_sale_at }))),
];

const byId = (rows) => new Map(rows.map((r) => [r.id, r]));
const sum = (rows, value) => rows.reduce((total, r) => total + value(r), 0);

/** Склеивает повторяющиеся строки (один товар дважды) в одну с суммой количества, порядок сохраняется. */
function sumBy(lines, key) {
  const out = new Map();
  for (const l of lines) out.set(l[key], (out.get(l[key]) ?? 0) + l.qty);

  return out;
}

/** Запросы, которые сохраняют чеки с позициями. */
function insertSales(storeId, sales) {
  return [
    insert('kassa_sales', sales.map(({ items, ...head }) => ({ store_id: storeId, ...head }))),
    insertItems('kassa_sale_items', 'kassa_sales', 'sale_id', storeId, sales.flatMap(({ number, items }) => items.map((i) => ({ number, ...i })))),
  ];
}

/** Итоги чека по его позициям. */
export const saleTotals = (items) => ({
  total: sum(items, (i) => i.qty * i.price),
  cost_total: sum(items, (i) => i.qty * i.cost),
  units: sum(items, (i) => i.qty),
  shortage_units: sum(items, (i) => i.shortage),
});

/** Итоги инвентаризации по её позициям. */
export function auditTotals(items) {
  const short = items.filter((i) => i.actual < i.expected);
  const surplus = items.filter((i) => i.actual > i.expected);

  return {
    checked: items.length,
    matched: items.length - short.length - surplus.length,
    shortage_qty: sum(short, (i) => i.expected - i.actual),
    shortage_sum: sum(short, (i) => (i.expected - i.actual) * i.cost),
    surplus_qty: sum(surplus, (i) => i.actual - i.expected),
    surplus_sum: sum(surplus, (i) => (i.actual - i.expected) * i.cost),
  };
}

/** Списывает проданное и запоминает время последней продажи (офлайн-чек может быть старше неё). */
function sellFrom(product, qty, soldAt) {
  product.stock -= qty;
  if (!product.last_sale_at || product.last_sale_at < soldAt) product.last_sale_at = soldAt;
}

/** Пробить чек: сервер берёт цены, считает итог и сдачу, списывает остатки. Повтор того же client_uuid дубля не создаёт. */
export async function sell(c) {
  const d = check(c.input, {
    items: 'required|array|min:1|max:100',
    'items.*.product_id': 'required|integer',
    'items.*.qty': 'required|integer|min:1|max:10000',
    payment: PAYMENT,
    received: `nullable|${MONEY}`,
    customer: 'nullable|string|max:60',
    client_uuid: 'nullable|uuid',
  });
  const uuid = d.client_uuid ?? null;
  const wanted = sumBy(d.items, 'product_id');

  return change(c.db, c.store.id, [
    ['SELECT id, store_id FROM kassa_sales WHERE client_uuid = ?', uuid],
    productsByIds(c.store.id, wanted.keys()),
  ], (store, [existing], rows) => {
    if (existing && existing.store_id !== store.id) throw new HttpError(409, 'Этот чек уже проведён в другом магазине');
    if (existing) {
      return {
        reads: wholeSale(store.id, 'id', existing.id),
        result: ([head], items, refunds) => ({ sale: present.sale(c.clock, head, items, refunds), products: [], replay: true }),
      };
    }

    const products = byId(rows);
    const items = [...wanted].map(([id, qty]) => {
      const p = products.get(id) ?? fail('items', 'Товар удалён из каталога — уберите его из чека');
      if (qty > p.stock) fail('items', `Недостаточно «${p.name}»: на складе ${p.stock} шт`);

      return { product_id: id, name: p.name, qty, price: p.sell_price, cost: p.buy_price, shortage: 0 };
    });
    const sums = saleTotals(items);
    const received = d.payment === 'cash' ? d.received || sums.total : null;
    if (received !== null && received < sums.total) fail('received', 'Получено меньше суммы чека');

    const number = take(store, 'sale');
    for (const [id, qty] of wanted) sellFrom(products.get(id), qty, c.clock.now);

    return {
      writes: [
        ...insertSales(store.id, [{
          number, employee_id: c.me.id, customer: d.customer ?? null, payment: d.payment, ...sums, received,
          change_amount: received === null ? 0 : received - sums.total, client_uuid: uuid, created_at: c.clock.now, items,
        }]),
        saveProducts(store.id, rows),
      ],
      reads: [...wholeSale(store.id, 'number', number), productsByIds(store.id, wanted.keys())],
      result: ([head], saved, refunds, stock) =>
        created({ sale: present.sale(c.clock, head, saved, refunds), products: stock.map(present.product), replay: false }),
    };
  });
}

/**
 * Очередь чеков, пробитых на устройстве без связи. Каждый чек проводится в своём магазине; ответ — результат
 * по каждому client_uuid: created, replay (уже был) или rejected (с причиной).
 *
 * Правило конфликтов по остаткам (как в KassaService::syncOffline обычной версии): такой чек — свершившийся факт
 * (товар у покупателя, деньги в кассе), поэтому сервер принимает его всегда и не отклоняет из-за остатков:
 *  - товар списывается, сколько есть, остаток не уходит ниже нуля; недостающее записывается в позицию (shortage) —
 *    это расхождение закроет приход или инвентаризация;
 *  - цены, себестоимость и итог — по серверу; сумма с устройства хранится в client_total;
 *  - товар, удалённый из каталога, записывается по названию и цене с устройства, без списания;
 *  - время продажи — по часам устройства, если оно не в будущем и не старше OFFLINE_MAX_AGE_DAYS дней;
 *  - номер чека выдаётся при отправке; повтор того же client_uuid возвращает уже сохранённый чек.
 */
export async function sync(c) {
  const { sales } = check(c.input, { sales: 'required|array|min:1|max:50' });
  const results = [];
  const queues = new Map(); // магазин → его чеки
  Object.values(sales).forEach((raw, place) => {
    const client_uuid = typeof raw?.client_uuid === 'string' ? raw.client_uuid : null;
    const reject = (message) => {
      results[place] = { client_uuid, status: 'rejected', message };
    };
    try {
      const sale = check(raw ?? {}, {
        client_uuid: 'required|uuid',
        store_id: 'required|integer',
        sold_at: 'nullable|date',
        payment: PAYMENT,
        customer: 'nullable|string|max:60',
        received: `nullable|${MONEY}`,
        client_total: `nullable|${MONEY}`,
        items: 'required|array|min:1|max:100',
        'items.*.product_id': 'required|integer',
        'items.*.qty': 'required|integer|min:1|max:10000',
        'items.*.name': 'nullable|string|max:80',
        'items.*.price': `nullable|${MONEY}`,
      });
      const queue = queues.get(sale.store_id) ?? queues.set(sale.store_id, []).get(sale.store_id);
      queue.push({ ...sale, place, reject });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      reject(Object.values(e.body.errors)[0][0]);
    }
  });

  let products = [];
  for (const [storeId, queue] of queues) {
    try {
      if (c.me.role !== 'owner' && storeId !== c.me.store_id) throw new HttpError(404);
      const saved = await syncStore(c, storeId, queue);
      saved.results.forEach((r) => {
        results[r.place] = r.answer;
      });
      if (storeId === c.store.id) products = saved.products;
    } catch (e) {
      if (e.status !== 404) throw e; // база занята или недоступна: приложение отправит очередь ещё раз
      queue.forEach((sale) => sale.reject('Чек пробит в магазине, где этот сотрудник не работает'));
    }
  }

  return { results, products };
}

function syncStore(c, storeId, queue) {
  const uuids = queue.map((sale) => sale.client_uuid);
  const wanted = new Set(queue.flatMap((sale) => sale.items.map((i) => i.product_id)));

  return change(c.db, storeId, [
    ['SELECT client_uuid, store_id FROM kassa_sales WHERE client_uuid IN (SELECT value FROM json_each(?))', JSON.stringify(uuids)],
    productsByIds(storeId, wanted),
  ], (store, existing, rows) => {
    const known = new Map(existing.map((s) => [s.client_uuid, s.store_id]));
    const products = byId(rows);
    const changed = new Map();
    const status = new Map();
    const sales = [];
    for (const sale of queue) {
      const uuid = sale.client_uuid;
      status.set(sale, known.has(uuid) ? 'replay' : 'created');
      if (known.has(uuid)) continue; // уже в базе или выше в этой же пачке
      known.set(uuid, storeId);
      sales.push(offlineSale(c, store, sale, products, changed));
    }

    return {
      writes: sales.length ? [...insertSales(storeId, sales), ...(changed.size ? [saveProducts(storeId, [...changed.values()])] : [])] : [],
      reads: [salesByUuid(storeId, uuids), productsByIds(storeId, changed.keys())],
      result: (saved, stock) => {
        const heads = new Map(saved.map((s) => [s.client_uuid, s]));

        return {
          products: stock.map(present.product),
          results: queue.map((sale) => {
            const head = heads.get(sale.client_uuid);
            const answer = head
              ? {
                client_uuid: sale.client_uuid,
                status: status.get(sale),
                store_id: storeId,
                sale: { ...present.saleSummary(c.clock, head), shortage_units: head.shortage_units, client_total: head.client_total },
              }
              : { client_uuid: sale.client_uuid, status: 'rejected', message: 'Этот чек уже проведён в другом магазине' };

            return { place: sale.place, answer };
          }),
        };
      },
    };
  });
}

/** Чек из очереди: списывает товар из products и запоминает изменённые товары в changed. */
function offlineSale(c, store, sale, products, changed) {
  const soldAt = offlineTime(c.clock, sale.sold_at);
  const lines = new Map();
  for (const l of sale.items) {
    const line = lines.get(l.product_id) ?? { qty: 0, name: l.name, price: l.price };
    line.qty += l.qty;
    lines.set(l.product_id, line);
  }
  const items = [...lines].map(([id, l]) => {
    const p = products.get(id);
    if (!p) return { product_id: null, name: l.name ?? 'Удалённый товар', qty: l.qty, price: l.price ?? 0, cost: 0, shortage: l.qty };
    const shortage = Math.max(0, l.qty - p.stock);
    sellFrom(p, l.qty - shortage, soldAt);
    changed.set(id, p);

    return { product_id: id, name: p.name, qty: l.qty, price: p.sell_price, cost: p.buy_price, shortage };
  });
  const sums = saleTotals(items);
  const received = sale.payment === 'cash' ? sale.received || sums.total : null;

  return {
    number: take(store, 'sale'), employee_id: c.me.id, customer: sale.customer ?? null, payment: sale.payment, ...sums, received,
    change_amount: received === null ? 0 : Math.max(0, received - sums.total),
    client_uuid: sale.client_uuid, client_total: sale.client_total ?? null, synced_at: c.clock.now, created_at: soldAt, items,
  };
}

/** Время продажи по часам устройства; явно неверное (будущее, старше месяца) заменяется временем сервера. */
function offlineTime(clock, text) {
  const t = text ? parseTime(text) : null;
  const oldest = clock.instant.subtract({ hours: 24 * OFFLINE_MAX_AGE_DAYS });
  const wrong = !t || Temporal.Instant.compare(t, clock.instant) > 0 || Temporal.Instant.compare(t, oldest) < 0;

  return wrong ? clock.now : toDb(t);
}

/** Возврат по чеку: не больше купленного за вычетом уже возвращённого, по цене из чека; товар возвращается на склад. */
export async function refund(c) {
  const d = check(c.input, {
    sale_id: 'required|integer',
    items: 'required|array|min:1|max:100',
    'items.*.sale_item_id': 'required|integer',
    'items.*.qty': 'required|integer|min:1|max:10000',
    reason: 'required|in:Брак,Не подошёл,Передумал,Другое',
  });
  const wanted = sumBy(d.items, 'sale_item_id');

  return change(c.db, c.store.id, [
    ...wholeSale(c.store.id, 'id', d.sale_id).slice(0, 2),
    ['SELECT * FROM kassa_products WHERE +store_id = ? AND id IN (SELECT product_id FROM kassa_sale_items WHERE sale_id = ?)', c.store.id, d.sale_id],
  ], (store, [sale], rows, stock) => {
    if (!sale) fail('sale_id', 'Не найдено: «чек»');
    const sold = byId(rows);
    const products = byId(stock);
    const changed = new Map();
    const items = [...wanted].map(([id, qty]) => {
      const item = sold.get(id) ?? fail('items', `Этого товара нет в чеке №${sale.number}`);
      const left = item.qty - item.returned;
      if (qty > left) fail('items', `Нельзя вернуть больше, чем куплено: «${item.name}», доступно ${left} шт`);
      const p = products.get(item.product_id);
      if (p) {
        p.stock += qty;
        changed.set(p.id, p);
      }

      return { sale_item_id: id, product_id: item.product_id, name: item.name, qty, price: item.price, cost: item.cost };
    });
    const number = take(store, 'return');

    return {
      writes: [
        insert('kassa_returns', [{
          store_id: store.id, number, sale_id: sale.id, employee_id: c.me.id, payment: sale.payment, reason: d.reason,
          total: sum(items, (i) => i.qty * i.price), cost_total: sum(items, (i) => i.qty * i.cost), units: sum(items, (i) => i.qty), created_at: c.clock.now,
        }]),
        insertItems('kassa_return_items', 'kassa_returns', 'return_id', store.id, items.map((i) => ({ number, ...i }))),
        ...(changed.size ? [saveProducts(store.id, [...changed.values()])] : []),
      ],
      reads: [...wholeReturn(store.id, 'number', number), productsByIds(store.id, changed.keys())],
      result: ([head], saved, left) => created({ return: present.refund(c.clock, head, saved), products: left.map(present.product) }),
    };
  });
}

/** Приход: остатки растут; ненулевая закупочная цена становится текущей ценой товара. */
export async function receive(c) {
  const d = check(c.input, {
    supplier: 'nullable|string|max:60',
    items: 'required|array|min:1|max:200',
    'items.*.product_id': 'required|integer',
    'items.*.qty': 'required|integer|min:1|max:1000000',
    'items.*.cost': `required|${MONEY}`,
  });
  const wanted = sumBy(d.items, 'product_id');
  const costs = new Map(d.items.map((l) => [l.product_id, l.cost]));

  return change(c.db, c.store.id, [productsByIds(c.store.id, wanted.keys())], (store, rows) => {
    const products = byId(rows);
    const items = [...wanted].map(([id, qty]) => {
      const p = products.get(id) ?? fail('items', 'Товар удалён из каталога — уберите его из прихода');
      const cost = costs.get(id);
      p.stock += qty;
      p.buy_price = cost || p.buy_price;

      return { product_id: id, name: p.name, qty, cost };
    });
    const number = take(store, 'income');

    return {
      writes: [
        insert('kassa_incomes', [{
          store_id: store.id, number, employee_id: c.me.id, supplier: d.supplier ?? null,
          total: sum(items, (i) => i.qty * i.cost), units: sum(items, (i) => i.qty), created_at: c.clock.now,
        }]),
        insertItems('kassa_income_items', 'kassa_incomes', 'income_id', store.id, items.map((i) => ({ number, ...i }))),
        saveProducts(store.id, rows),
      ],
      reads: [...wholeIncome(store.id, 'number', number), productsByIds(store.id, wanted.keys())],
      result: ([head], saved, stock) => created({ income: present.income(c.clock, head, saved), products: stock.map(present.product) }),
    };
  });
}

/** Инвентаризация: учётный остаток фиксируется на момент проведения, затем становится равен факту. */
export async function count(c) {
  const d = check(c.input, {
    counts: 'required|array|min:1|max:5000',
    'counts.*.product_id': 'required|integer',
    'counts.*.actual': 'required|integer|min:0|max:1000000',
  });
  const actual = new Map(d.counts.map((x) => [x.product_id, x.actual]));

  return change(c.db, c.store.id, [productsByIds(c.store.id, actual.keys())], (store, rows) => {
    const products = byId(rows);
    // товар, удалённый, пока шёл пересчёт, пропускаем
    const items = [...actual].filter(([id]) => products.has(id)).map(([id, fact]) => {
      const p = products.get(id);
      const item = { product_id: id, name: p.name, expected: p.stock, actual: fact, cost: p.buy_price };
      p.stock = fact;

      return item;
    });
    const changed = items.filter((i) => i.actual !== i.expected).map((i) => products.get(i.product_id));
    const number = take(store, 'audit');

    return {
      writes: [
        insert('kassa_audits', [{ store_id: store.id, number, employee_id: c.me.id, ...auditTotals(items), created_at: c.clock.now }]),
        ...(items.length ? [insertItems('kassa_audit_items', 'kassa_audits', 'audit_id', store.id, items.map((i) => ({ number, ...i })))] : []),
        ...(changed.length ? [saveProducts(store.id, changed)] : []),
      ],
      reads: [...wholeAudit(store.id, 'number', number), productsByIds(store.id, actual.keys())],
      result: ([head], saved, stock) => created({ audit: present.audit(c.clock, head, saved), products: stock.map(present.product) }),
    };
  });
}
