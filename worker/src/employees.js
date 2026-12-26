// Сотрудники. Продавец работает в одном магазине, владелец — во всех; в магазине видны его продавцы и все владельцы.
import { run } from './db.js';
import { lastSalesOf } from './documents.js';
import { created, fail, notFound } from './http.js';
import { hashPin } from './pin.js';
import * as present from './present.js';
import { bySeller, turnover } from './reports.js';
import { check } from './validate.js';

const VISIBLE = '(store_id = ?1 OR store_id IS NULL)';
const ONE = `SELECT * FROM kassa_employees WHERE ${VISIBLE} AND id = ?2`;

/** Есть ли другой действующий владелец: последнего нельзя ни отключить, ни сделать продавцом. */
const OTHER_OWNER = "EXISTS (SELECT 1 FROM kassa_employees o WHERE o.role = 'owner' AND o.active = 1 AND o.id <> kassa_employees.id)";

/** Продажи по сотрудникам за вложенные периоды: part — с какого отрезка считать. */
const since = (rows, part) => rows.filter((r) => r.part >= part);
const stats = (sales, returns, part) => {
  const sellers = bySeller(since(sales, part), since(returns, part));

  return (id) => sellers.get(id) ?? { checks: 0, sum: 0 };
};

export async function index({ db, store, clock }) {
  const [employees, sales, returns] = await run(db, [
    [`SELECT * FROM kassa_employees WHERE ${VISIBLE} ORDER BY active DESC, role = 'owner' DESC, name, id`, store.id],
    ...turnover(store.id, clock.nested(30, 1)),
  ]);
  const [month, today] = [0, 1].map((part) => stats(sales, returns, part));

  return { employees: employees.map((e) => ({ ...present.employee(e), today: today(e.id), month: month(e.id) })) };
}

export async function show({ db, store, clock, id }) {
  const [[employee], sales, returns, recent] = await run(db, [
    [ONE, store.id, id],
    ...turnover(store.id, clock.nested(30, 7, 1)),
    lastSalesOf(store.id, id, 10),
  ]);
  if (!employee) throw notFound();
  const [month, week, today] = [0, 1, 2].map((part) => stats(sales, returns, part)(id));

  return { employee: present.employee(employee), stats: { today, week, month }, recent_sales: recent.map((s) => present.saleSummary(clock, s)) };
}

async function fields(input, pin) {
  const d = check(input, { name: 'required|string|max:60', role: 'required|in:owner,seller', phone: 'nullable|string|max:20', pin });

  return { name: d.name, role: d.role, phone: d.phone && d.phone !== '+998' ? d.phone : null, pin: d.pin ? await hashPin(String(d.pin)) : null };
}

export async function create({ db, store, clock, input }) {
  const d = await fields(input, 'required|pin');
  const [[employee]] = await run(db, [[
    'INSERT INTO kassa_employees (store_id, name, role, phone, pin, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *',
    d.role === 'owner' ? null : store.id, d.name, d.role, d.phone, d.pin, clock.now,
  ]]);

  return created({ employee: present.employee(employee) });
}

export async function update({ db, store, id, input }) {
  const d = await fields(input, 'nullable|pin');
  const [[found], [employee]] = await run(db, [
    [ONE, store.id, id],
    [`UPDATE kassa_employees SET name = ?3, role = ?4, phone = ?5, pin = COALESCE(?6, pin),
        store_id = CASE WHEN ?4 = 'owner' THEN NULL ELSE COALESCE(store_id, ?1) END
      WHERE ${VISIBLE} AND id = ?2 AND (?4 = 'owner' OR role <> 'owner' OR ${OTHER_OWNER}) RETURNING *`,
    store.id, id, d.name, d.role, d.phone, d.pin],
  ]);
  if (!found) throw notFound();
  if (!employee) fail('role', 'В магазине должен остаться хотя бы один владелец');

  return { employee: present.employee(employee) };
}

/** Отключить или вернуть сотрудника. Отключение сразу закрывает его входы. */
export async function toggle({ db, store, id, me }) {
  const [[found], [employee], , [{ others }]] = await run(db, [
    [ONE, store.id, id],
    [`UPDATE kassa_employees SET active = 1 - active
      WHERE ${VISIBLE} AND id = ?2 AND id <> ?3 AND (active = 0 OR role <> 'owner' OR ${OTHER_OWNER}) RETURNING *`, store.id, id, me.id],
    [`DELETE FROM kassa_tokens WHERE employee_id = (SELECT id FROM kassa_employees WHERE ${VISIBLE} AND id = ?2 AND active = 0)`, store.id, id],
    ["SELECT COUNT(*) AS others FROM kassa_employees WHERE role = 'owner' AND active = 1 AND id <> ?", id],
  ]);
  if (!found) throw notFound();
  if (!employee) fail('employee_id', others ? 'Нельзя отключить самого себя' : 'Нельзя отключить единственного владельца');

  return { employee: present.employee(employee) };
}
