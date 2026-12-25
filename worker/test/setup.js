import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, vi } from 'vitest';

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

/** Каждый тест начинает с пустой базы, какой её оставляют миграции: один магазин и ни одного сотрудника. */
beforeEach(async () => {
  await env.DB.batch([
    'DELETE FROM kassa_stores', // вместе с товарами, документами и продавцами
    'DELETE FROM kassa_employees',
    'DELETE FROM sqlite_sequence',
    "INSERT INTO kassa_stores (name, created_at) VALUES ('Тестовый магазин', datetime('now'))",
  ].map((sql) => env.DB.prepare(sql)));
});

afterEach(() => vi.useRealTimers());
