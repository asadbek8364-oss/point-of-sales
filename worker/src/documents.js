// Чтение документов: чеки, возвраты, приходы, инвентаризации — списком и по одному.
import { run } from './db.js';
import { notFound, toInt } from './http.js';
import * as present from './present.js';

/** Имя сотрудника видно, если он работает в магазине документа; владельцы — общие для всех магазинов. */
export const EMPLOYEE = 'LEFT JOIN kassa_employees e ON e.id = d.employee_id AND (e.store_id = d.store_id OR e.store_id IS NULL)';

const SALE = `SELECT d.*, e.name AS employee_name, EXISTS (SELECT 1 FROM kassa_returns r WHERE r.sale_id = d.id) AS has_refund
  FROM kassa_sales d ${EMPLOYEE}`;
const RETURN = `SELECT d.*, e.name AS employee_name, s.number AS sale_number
  FROM kassa_returns d JOIN kassa_sales s ON s.id = d.sale_id ${EMPLOYEE}`;
const INCOME = `SELECT d.*, e.name AS employee_name FROM kassa_incomes d ${EMPLOYEE}`;
const AUDIT = `SELECT d.*, e.name AS employee_name FROM kassa_audits d ${EMPLOYEE}`;

const NEWEST = 'ORDER BY d.created_at DESC, d.id DESC LIMIT ?2';

export const lastSales = (storeId, limit) => [`${SALE} WHERE d.store_id = ?1 ${NEWEST}`, storeId, limit];

export const lastSalesOf = (storeId, employeeId, limit) =>
  [`${SALE} WHERE d.store_id = ?1 AND d.employee_id = ?3 ${NEWEST}`, storeId, limit, employeeId];

// плюс перед store_id велит SQLite искать чеки по client_uuid, а не перебирать всю историю магазина
export const salesByUuid = (storeId, uuids) =>
  [`${SALE} WHERE +d.store_id = ?1 AND d.client_uuid IN (SELECT value FROM json_each(?2))`, storeId, JSON.stringify(uuids)];

/** Чек целиком: шапка, позиции с уже возвращённым количеством, возвраты по нему. column — id или number. */
export function wholeSale(storeId, column, value) {
  const id = `(SELECT id FROM kassa_sales WHERE store_id = ?1 AND ${column} = ?2)`;

  return [
    [`${SALE} WHERE d.store_id = ?1 AND d.${column} = ?2`, storeId, value],
    [`SELECT i.*, (SELECT COALESCE(SUM(r.qty), 0) FROM kassa_return_items r WHERE r.sale_item_id = i.id) AS returned
      FROM kassa_sale_items i WHERE i.sale_id = ${id} ORDER BY i.id`, storeId, value],
    [`SELECT id, number, created_at, total FROM kassa_returns WHERE store_id = ?1 AND sale_id = ${id} ORDER BY id`, storeId, value],
  ];
}

/** Документ с позициями: возврат, приход или инвентаризация. column — id или number. */
const whole = (head, documents, items, link) => (storeId, column, value) => [
  [`${head} WHERE d.store_id = ?1 AND d.${column} = ?2`, storeId, value],
  [`SELECT i.* FROM ${items} i JOIN ${documents} d ON d.id = i.${link} WHERE d.store_id = ?1 AND d.${column} = ?2 ORDER BY i.id`, storeId, value],
];
export const wholeReturn = whole(RETURN, 'kassa_returns', 'kassa_return_items', 'return_id');
export const wholeIncome = whole(INCOME, 'kassa_incomes', 'kassa_income_items', 'income_id');
export const wholeAudit = whole(AUDIT, 'kassa_audits', 'kassa_audit_items', 'audit_id');

const limit = (c, byDefault) => Math.min(50, Math.max(1, toInt(c.input.limit ?? byDefault)));

/** Последние чеки; ?number=1023 — поиск чека по номеру. */
export async function sales(c) {
  const number = c.input.number;
  const [rows] = await run(c.db, [number == null
    ? lastSales(c.store.id, limit(c, 12))
    : [`${SALE} WHERE d.store_id = ?1 AND d.number = ?2`, c.store.id, toInt(number)]]);

  return { sales: rows.map((s) => present.saleSummary(c.clock, s)) };
}

export async function sale(c) {
  const [[head], items, refunds] = await run(c.db, wholeSale(c.store.id, 'id', c.id));
  if (!head) throw notFound();

  return { sale: present.sale(c.clock, head, items, refunds) };
}

const list = (key, head, view, byDefault) => async (c) => {
  const [rows] = await run(c.db, [[`${head} WHERE d.store_id = ?1 ${NEWEST}`, c.store.id, limit(c, byDefault)]]);

  return { [key]: rows.map((d) => view(c.clock, d)) };
};
const one = (key, queries, view) => async (c) => {
  const [[head], items] = await run(c.db, queries(c.store.id, 'id', c.id));
  if (!head) throw notFound();

  return { [key]: view(c.clock, head, items) };
};

export const refunds = list('returns', RETURN, present.refund, 8);
export const refund = one('return', wholeReturn, present.refund);
export const incomes = list('incomes', INCOME, present.income, 10);
export const income = one('income', wholeIncome, present.income);
export const audits = list('audits', AUDIT, present.audit, 6);
export const audit = one('audit', wholeAudit, present.audit);
