// Вход по PIN, первая настройка и проверка входа в каждом запросе.
import { run } from './db.js';
import { DEMO_HINT, loadDemo } from './demo.js';
import { created, fail, HttpError, toInt } from './http.js';
import { hashPin, sha256, verifyPin } from './pin.js';
import * as present from './present.js';
import { demoAllowed, setupMode, tokenDays } from './settings.js';
import { check } from './validate.js';

/** После пяти неверных PIN подряд вход сотрудника закрыт на 15 минут. */
const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_SECONDS = 900;

const TOUCH_SECONDS = 3600; // срок входа продлеваем не чаще раза в час, чтобы не писать в базу на каждый запрос

/** Магазин с этим id, а если такого нет — первый. */
const STORE_FOR = '(SELECT id FROM kassa_stores ORDER BY id = ?1 DESC, id LIMIT 1)';

/** Экран входа: магазины, сотрудники выбранного магазина, нужна ли первая настройка. */
export async function options({ env, db, input }) {
  const id = toInt(input.store_id);
  const [[store], stores, employees, [{ total }]] = await run(db, [
    [`SELECT * FROM kassa_stores WHERE id = ${STORE_FOR}`, id],
    ['SELECT id, name FROM kassa_stores ORDER BY id'],
    [`SELECT id, name, role FROM kassa_employees WHERE active = 1 AND (store_id = ${STORE_FOR} OR store_id IS NULL)
      ORDER BY role = 'owner' DESC, name, id`, id],
    ['SELECT COUNT(*) AS total FROM kassa_employees'],
  ]);
  const setup = setupMode(env);

  return {
    store: present.store(store),
    stores,
    needs_setup: total === 0,
    employees,
    demo_hint: store.is_demo && demoAllowed(env) ? DEMO_HINT : null,
    demo_available: demoAllowed(env),
    setup_code_required: setup.required,
    setup_ready: setup.ready,
    // обычная версия этого поля не присылает: приложение тогда отправляет администратора к файлу .env
    setup_hint: 'задайте код установки командой npx wrangler secret put KASSA_SETUP_CODE в папке worker',
  };
}

/** Первая настройка: доступна, пока нет ни одного сотрудника. */
export async function setup(c) {
  const { env, db, input, clock } = c;
  const taken = new HttpError(409, 'Касса уже настроена — войдите по PIN');
  const [[employee]] = await run(db, [['SELECT id FROM kassa_employees LIMIT 1']]);
  if (employee) throw taken;

  const { code, required, ready } = setupMode(env);
  if (!ready) throw new HttpError(403, 'Мастер установки закрыт: задайте секрет KASSA_SETUP_CODE — npx wrangler secret put KASSA_SETUP_CODE');
  if (required && (await sha256(code)) !== (await sha256(String(input.setup_code ?? '')))) {
    fail('setup_code', 'Неверный код установки — он задан в секрете KASSA_SETUP_CODE этого Worker');
  }

  if ([true, 1, '1', 'true', 'on', 'yes'].includes(input.demo)) {
    if (!demoAllowed(env)) throw new HttpError(404, 'Демо-данные на этом сервере отключены');
    await loadDemo(c);
  } else {
    const d = check(input, { store_name: 'required|string|max:60', owner_name: 'required|string|max:60', pin: 'required|pin' });
    // Оба запроса смотрят, что сотрудников нет: из двух одновременных настроек пройдёт одна.
    const [, owners] = await run(db, [
      ['UPDATE kassa_stores SET name = ? WHERE id = (SELECT MIN(id) FROM kassa_stores) AND NOT EXISTS (SELECT 1 FROM kassa_employees)', d.store_name],
      [`INSERT INTO kassa_employees (name, role, pin, created_at) SELECT ?, 'owner', ?, ? WHERE NOT EXISTS (SELECT 1 FROM kassa_employees) RETURNING id`,
        d.owner_name, await hashPin(String(d.pin)), clock.now],
    ]);
    if (!owners.length) throw taken;
  }
  const [[owner]] = await run(db, [["SELECT * FROM kassa_employees WHERE role = 'owner' ORDER BY id LIMIT 1"]]);

  return created(await openSession(c, owner, null));
}

/** Вход по PIN. Продавец попадает в свой магазин, владелец — в магазин телефона (store_id) или в первый. */
export async function login(c) {
  const d = check(c.input, { employee_id: 'required|integer', pin: 'required|digits_between:4,6', store_id: 'nullable|integer' });
  const now = Math.floor(c.clock.instant.epochMilliseconds / 1000);
  // Попытка засчитывается до проверки PIN, поэтому и параллельными запросами больше пяти PIN не проверить.
  const [[employee], [known]] = await run(c.db, [
    [`UPDATE kassa_employees SET pin_fails = CASE WHEN pin_reset_at > ?2 THEN pin_fails + 1 ELSE 1 END,
        pin_reset_at = CASE WHEN pin_reset_at > ?2 THEN pin_reset_at ELSE ?2 + ${PIN_LOCK_SECONDS} END
      WHERE id = ?1 AND active = 1 AND (pin_fails < ${MAX_PIN_ATTEMPTS} OR pin_reset_at <= ?2) RETURNING *`, d.employee_id, now],
    ['SELECT pin_reset_at FROM kassa_employees WHERE id = ? AND active = 1', d.employee_id],
  ]);
  if (known && !employee) throw new HttpError(429, `Слишком много попыток. Попробуйте через ${known.pin_reset_at - now} сек.`);
  if (!employee || !(await verifyPin(String(d.pin), employee.pin))) fail('pin', 'Неверный PIN');

  return openSession(c, employee, employee.role === 'owner' ? d.store_id ?? null : employee.store_id);
}

/** Выдаёт вход. В базе хранится только хеш токена; просроченные входы сотрудника заодно удаляются. */
async function openSession({ env, db, clock }, employee, storeId) {
  const token = crypto.getRandomValues(new Uint8Array(24)).toHex();
  const [[store]] = await run(db, [
    [`SELECT * FROM kassa_stores WHERE id = ${STORE_FOR}`, storeId],
    [`INSERT INTO kassa_tokens (store_id, employee_id, token_hash, last_used_at, expires_at) VALUES (${STORE_FOR}, ?2, ?3, ?4, ?5)`,
      storeId, employee.id, await sha256(token), clock.now, clock.after({ hours: 24 * tokenDays(env) })],
    ['DELETE FROM kassa_tokens WHERE employee_id = ? AND expires_at <= ?', employee.id, clock.now],
    ['UPDATE kassa_employees SET pin_fails = 0, pin_reset_at = 0 WHERE id = ?', employee.id],
  ]);

  return { token, employee: present.employee(employee), store: present.store(store) };
}

/**
 * Кто вошёл и в каком магазине работает: продавец — всегда в своём, владелец — в том, на который переключился.
 * Отключённый сотрудник теряет доступ сразу.
 */
export async function authenticate({ env, ctx, db, clock }, tokenHash) {
  const [[row], [store]] = await run(db, [
    [`SELECT e.*, t.id AS token_id, t.last_used_at FROM kassa_tokens t JOIN kassa_employees e ON e.id = t.employee_id
      WHERE t.token_hash = ? AND t.expires_at > ? AND e.active = 1`, tokenHash, clock.now],
    [`SELECT s.* FROM kassa_tokens t JOIN kassa_employees e ON e.id = t.employee_id
      JOIN kassa_stores s ON s.id = COALESCE(CASE WHEN e.role = 'owner' THEN t.store_id ELSE e.store_id END, (SELECT MIN(id) FROM kassa_stores))
      WHERE t.token_hash = ?`, tokenHash],
  ]);
  if (!row || !store) throw new HttpError(401, 'Войдите в кассу заново');
  if (row.last_used_at < clock.after({ seconds: -TOUCH_SECONDS })) {
    ctx.waitUntil(run(db, [['UPDATE kassa_tokens SET last_used_at = ?, expires_at = ? WHERE id = ?', clock.now, clock.after({ hours: 24 * tokenDays(env) }), row.token_id]]).catch(() => {}));
  }

  return { me: row, store, tokenId: row.token_id };
}

/** Проверка связи для офлайн-очереди: сервер доступен и вход ещё действует. */
export const ping = ({ store, clock }) => ({ ok: true, store_id: store.id, time: `${clock.now.replace(' ', 'T')}+00:00` });

export async function logout({ db, tokenId }) {
  await run(db, [['DELETE FROM kassa_tokens WHERE id = ?', tokenId]]);

  return { ok: true };
}
