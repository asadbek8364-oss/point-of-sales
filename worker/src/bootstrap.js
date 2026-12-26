// Всё, что нужно приложению при старте: кто вошёл, магазин, сотрудники, каталог.
import { catalogWithSold, OPENING_SUPPLIER, popular } from './catalog.js';
import { run } from './db.js';
import * as present from './present.js';
import { demoAllowed } from './settings.js';

export async function bootstrap(c) {
  const { env, db, me, store } = c;
  const [stores, employees, products, suppliers] = await run(db, [
    ['SELECT * FROM kassa_stores WHERE ?1 IS NULL OR id = ?1 ORDER BY id', me.role === 'owner' ? null : store.id],
    ['SELECT * FROM kassa_employees WHERE store_id = ? OR store_id IS NULL ORDER BY name, id', store.id],
    catalogWithSold(c),
    ['SELECT DISTINCT supplier FROM kassa_incomes WHERE store_id = ? AND supplier <> ? ORDER BY supplier', store.id, OPENING_SUPPLIER],
  ]);

  return {
    employee: present.employee(me),
    store: present.store(store),
    stores: stores.map(present.store),
    employees: employees.map(present.employee),
    products: products.map(present.product),
    popular: popular(products),
    features: { demo: demoAllowed(env) },
    suppliers: suppliers.map((s) => s.supplier),
  };
}
