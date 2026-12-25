// Товары.
import { internalBarcode, isEan13, normalizeBarcode } from './barcode.js';
import { change, insert, run, take } from './db.js';
import { EMPLOYEE } from './documents.js';
import { productForecast, productWithHistory } from './forecast.js';
import { created, fail, notFound } from './http.js';
import * as present from './present.js';
import { check } from './validate.js';

/** Приход, которым оформляется начальный остаток нового товара. */
export const OPENING_SUPPLIER = 'Начальный остаток';

const RULES = {
  name: 'required|string|max:80',
  category: 'required|in:chargers,cables,cases,screen,audio,accessories',
  barcode: 'nullable|string|max:20',
  buy_price: 'required|integer|min:0|max:100000000000',
  sell_price: 'required|integer|min:1|max:100000000000',
  min_stock: 'required|integer|min:0|max:1000000',
  stock: 'nullable|integer|min:0|max:1000000',
};

/** Все товары магазина по алфавиту. */
export const catalog = (storeId) => ['SELECT * FROM kassa_products WHERE store_id = ? ORDER BY name, id', storeId];

const oneProduct = (storeId, id) => ['SELECT * FROM kassa_products WHERE store_id = ? AND id = ?', storeId, id];

const byBarcodes = (storeId, codes) =>
  ['SELECT id, name, barcode FROM kassa_products WHERE store_id = ? AND barcode IN (SELECT value FROM json_each(?))', storeId, JSON.stringify(codes)];

/** То же, и у каждого товара sold — сколько его продали за 30 дней. */
export const catalogWithSold = ({ store, clock }) => [
  `SELECT p.*, (SELECT COALESCE(SUM(i.qty), 0) FROM kassa_sale_items i WHERE i.product_id = p.id AND i.created_at >= ?2) AS sold
   FROM kassa_products p WHERE p.store_id = ?1 ORDER BY p.name, p.id`,
  store.id, clock.start(clock.back(30)),
];

/** Двенадцать товаров в наличии, которые продаются лучше всех; при равных продажах — по алфавиту, как и сам каталог. */
export const popular = (products) => products.filter((p) => p.stock > 0).sort((a, b) => b.sold - a.sold).slice(0, 12).map((p) => p.id);

export async function index(c) {
  const [products] = await run(c.db, [catalogWithSold(c)]);

  return { products: products.map(present.product), popular: popular(products) };
}

const MOVES = 8;
const MOVE_KINDS = [
  ['sale', 'kassa_sale_items', 'kassa_sales', 'sale_id', '-i.qty'],
  ['ret', 'kassa_return_items', 'kassa_returns', 'return_id', 'i.qty'],
  ['inc', 'kassa_income_items', 'kassa_incomes', 'income_id', 'i.qty'],
  ['aud', 'kassa_audit_items', 'kassa_audits', 'audit_id', 'i.actual - i.expected'],
];

/** Движение товара: продажи (−), возвраты и приходы (+), расхождения инвентаризаций. */
const moves = (storeId, productId) => MOVE_KINDS.map(([type, items, documents, link, qty]) => [
  `SELECT '${type}' AS type, d.id, d.number, ${qty} AS qty, e.name AS employee, d.created_at
   FROM ${items} i JOIN ${documents} d ON d.id = i.${link} ${EMPLOYEE}
   WHERE d.store_id = ? AND i.product_id = ? AND ${qty} <> 0 ORDER BY i.created_at DESC, i.id DESC LIMIT ${MOVES}`,
  storeId, productId,
]);

/** Карточка товара: продажи за 30 дней, последние движения, прогноз. */
export async function show(c) {
  const { store, clock } = c;
  const [[product], [sold], ...moved] = await run(c.db, [
    productWithHistory(clock, store.id, c.id),
    [`SELECT COALESCE(SUM(i.qty), 0) AS qty, COALESCE(SUM(i.qty * i.price), 0) AS sum
      FROM kassa_products p JOIN kassa_sale_items i ON i.product_id = p.id
      WHERE p.store_id = ? AND p.id = ? AND i.created_at >= ?`, store.id, c.id, clock.start(clock.back(30))],
    ...moves(store.id, c.id),
  ]);
  if (!product) throw notFound();

  return {
    product: present.product(product),
    sold_30d: sold,
    moves: moved.flat().sort((a, b) => (a.created_at < b.created_at) - (a.created_at > b.created_at)).slice(0, MOVES)
      .map((m) => ({ ...m, created_at: clock.iso(m.created_at) })),
    forecast: productForecast(clock, product),
  };
}

/** Свободный внутренний штрих-код для нового товара. */
export async function barcode(c) {
  const codes = candidates();
  const [taken] = await run(c.db, [byBarcodes(c.store.id, codes)]);

  return { barcode: freeCode(codes, taken) };
}

const candidates = () => Array.from({ length: 5 }, internalBarcode);
const freeCode = (codes, taken) => codes.find((code) => !taken.some((p) => p.barcode === code));

/** Проверенные поля товара и подходящие ему штрих-коды: введённый или несколько внутренних на выбор. */
function fields(input) {
  const { stock, barcode: typed, ...data } = check(input, RULES);
  const code = normalizeBarcode(typed);
  if (code && !isEan13(code)) fail('barcode', 'Штрих-код должен быть EAN-13: 13 цифр с верной контрольной цифрой');

  return { data, opening: stock ?? 0, codes: code ? [code] : candidates() };
}

function pickCode(codes, taken) {
  const code = freeCode(codes, taken);
  if (!code) fail('barcode', `Штрих-код уже занят товаром «${taken[0].name}»`);

  return code;
}

/** Новый товар; начальный остаток оформляется приходом «Начальный остаток». */
export async function create(c) {
  const { data, opening, codes } = fields(c.input);

  return change(c.db, c.store.id, [byBarcodes(c.store.id, codes)], (store, taken) => {
    const code = pickCode(codes, taken);
    const created_at = c.clock.now;
    const writes = [insert('kassa_products', [{ store_id: store.id, ...data, barcode: code, stock: opening, created_at }])];
    if (opening > 0) {
      const number = take(store, 'income');
      writes.push(
        insert('kassa_incomes', [{ store_id: store.id, number, employee_id: c.me.id, supplier: OPENING_SUPPLIER, total: opening * data.buy_price, units: opening, created_at }]),
        [`INSERT INTO kassa_income_items (income_id, product_id, name, qty, cost, created_at)
          SELECT d.id, p.id, p.name, p.stock, p.buy_price, d.created_at FROM kassa_incomes d JOIN kassa_products p ON p.store_id = d.store_id AND p.barcode = ?3
          WHERE d.store_id = ?1 AND d.number = ?2`, store.id, number, code],
      );
    }

    return {
      writes,
      reads: [['SELECT * FROM kassa_products WHERE store_id = ? AND barcode = ?', store.id, code]],
      result: ([product]) => created({ product: present.product(product) }),
    };
  });
}

/** Остаток здесь не меняется: его меняют только операции. */
export async function update(c) {
  const { data, codes } = fields(c.input);

  return change(c.db, c.store.id, [oneProduct(c.store.id, c.id), byBarcodes(c.store.id, codes)], (store, [product], owners) => {
    if (!product) throw notFound();
    const code = pickCode(codes, owners.filter((p) => p.id !== product.id));

    return {
      writes: [[`UPDATE kassa_products SET name = ?3, category = ?4, barcode = ?5, buy_price = ?6, sell_price = ?7, min_stock = ?8
        WHERE store_id = ?1 AND id = ?2`, store.id, product.id, data.name, data.category, code, data.buy_price, data.sell_price, data.min_stock]],
      reads: [oneProduct(store.id, product.id)],
      result: ([saved]) => ({ product: present.product(saved) }),
    };
  });
}

/** Удаляет товар; в проведённых документах остаются его название и цена. */
export async function destroy(c) {
  return change(c.db, c.store.id, [oneProduct(c.store.id, c.id)], (store, [product]) => {
    if (!product) throw notFound();

    return {
      writes: [['DELETE FROM kassa_products WHERE store_id = ? AND id = ?', store.id, product.id]],
      reads: [],
      result: () => ({ ok: true, id: product.id }),
    };
  });
}
