-- «Касса и склад»: схема D1. Те же таблицы, что в обычной версии (database/migrations/2026_11_*_kassa_*.php).
-- Деньги — целые сумы. Время — UTC, текст 'ГГГГ-ММ-ДД ЧЧ:ММ:СС'.
-- Отличия от обычной версии:
--   * kassa_stores.rev — метка последнего изменения магазина, на ней держится защита от гонок (src/db.js);
--   * числа, которые не меняются после проведения документа (units, shortage_units, итоги пересчёта),
--     и время документа в позициях хранятся сразу: D1 считает прочитанные строки, поэтому списки,
--     отчёты и карточка товара не перечитывают всю историю;
--   * kassa_products.last_sale_at — время последней продажи товара, для прогноза;
--   * позиции документов не хранят store_id: магазин однозначно задан документом.

-- Магазины и счётчики номеров документов (у каждого магазина своя нумерация).
CREATE TABLE kassa_stores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  address TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  next_sale_no INTEGER NOT NULL DEFAULT 1001,
  next_return_no INTEGER NOT NULL DEFAULT 1,
  next_income_no INTEGER NOT NULL DEFAULT 1,
  next_audit_no INTEGER NOT NULL DEFAULT 1,
  rev TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
) STRICT;

-- Первый магазин: мастер первого запуска даёт ему название.
INSERT INTO kassa_stores (name, created_at) VALUES ('Мой магазин', datetime('now'));

-- Продавец работает в одном магазине, владелец — во всех (store_id = NULL).
CREATE TABLE kassa_employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER REFERENCES kassa_stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'seller')),
  phone TEXT,
  pin TEXT NOT NULL,                       -- хеш с солью (src/pin.js)
  pin_fails INTEGER NOT NULL DEFAULT 0,    -- попытки входа с неверным PIN
  pin_reset_at INTEGER NOT NULL DEFAULT 0, -- когда счётчик попыток обнулится (unix-время, секунды)
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  CHECK ((role = 'owner') = (store_id IS NULL))
) STRICT;
CREATE INDEX kassa_employees_store ON kassa_employees (store_id);

-- Входы на устройствах: хранится только хеш токена.
CREATE TABLE kassa_tokens (
  id INTEGER PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES kassa_employees (id) ON DELETE CASCADE,
  store_id INTEGER REFERENCES kassa_stores (id) ON DELETE SET NULL,
  token_hash TEXT NOT NULL UNIQUE,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX kassa_tokens_employee ON kassa_tokens (employee_id);

-- AUTOINCREMENT: id удалённого товара не достаётся новому, иначе офлайн-чек списал бы чужой товар.
CREATE TABLE kassa_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER NOT NULL REFERENCES kassa_stores (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  barcode TEXT NOT NULL,
  buy_price INTEGER NOT NULL CHECK (buy_price >= 0),
  sell_price INTEGER NOT NULL CHECK (sell_price >= 0),
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  min_stock INTEGER NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
  last_sale_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, barcode)
) STRICT;
CREATE INDEX kassa_products_name ON kassa_products (store_id, name);

-- Чеки. client_uuid — ключ от дублей; synced_at, client_total и shortage_units — для чеков, пробитых без связи.
CREATE TABLE kassa_sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER NOT NULL REFERENCES kassa_stores (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  employee_id INTEGER REFERENCES kassa_employees (id) ON DELETE SET NULL,
  customer TEXT,
  payment TEXT NOT NULL CHECK (payment IN ('cash', 'card', 'qr')),
  total INTEGER NOT NULL,
  cost_total INTEGER NOT NULL,
  units INTEGER NOT NULL,
  shortage_units INTEGER NOT NULL DEFAULT 0,
  received INTEGER,
  change_amount INTEGER NOT NULL DEFAULT 0,
  client_uuid TEXT UNIQUE,
  client_total INTEGER,
  synced_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, number)
) STRICT;
CREATE INDEX kassa_sales_time ON kassa_sales (store_id, created_at);
CREATE INDEX kassa_sales_employee ON kassa_sales (employee_id, created_at);

CREATE TABLE kassa_sale_items (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES kassa_sales (id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES kassa_products (id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  price INTEGER NOT NULL,
  cost INTEGER NOT NULL,
  shortage INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX kassa_sale_items_sale ON kassa_sale_items (sale_id);
CREATE INDEX kassa_sale_items_product ON kassa_sale_items (product_id, created_at, qty); -- спрос на товары — по одному индексу

-- Возвраты по чекам.
CREATE TABLE kassa_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER NOT NULL REFERENCES kassa_stores (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  sale_id INTEGER NOT NULL REFERENCES kassa_sales (id) ON DELETE CASCADE,
  employee_id INTEGER REFERENCES kassa_employees (id) ON DELETE SET NULL,
  payment TEXT NOT NULL,
  reason TEXT NOT NULL,
  total INTEGER NOT NULL,
  cost_total INTEGER NOT NULL,
  units INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, number)
) STRICT;
CREATE INDEX kassa_returns_time ON kassa_returns (store_id, created_at);
CREATE INDEX kassa_returns_sale ON kassa_returns (sale_id);

CREATE TABLE kassa_return_items (
  id INTEGER PRIMARY KEY,
  return_id INTEGER NOT NULL REFERENCES kassa_returns (id) ON DELETE CASCADE,
  sale_item_id INTEGER NOT NULL REFERENCES kassa_sale_items (id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES kassa_products (id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  price INTEGER NOT NULL,
  cost INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX kassa_return_items_return ON kassa_return_items (return_id);
CREATE INDEX kassa_return_items_sale_item ON kassa_return_items (sale_item_id);
CREATE INDEX kassa_return_items_product ON kassa_return_items (product_id, created_at);

-- Приход от поставщиков.
CREATE TABLE kassa_incomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER NOT NULL REFERENCES kassa_stores (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  employee_id INTEGER REFERENCES kassa_employees (id) ON DELETE SET NULL,
  supplier TEXT,
  total INTEGER NOT NULL,
  units INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, number)
) STRICT;
CREATE INDEX kassa_incomes_time ON kassa_incomes (store_id, created_at);

CREATE TABLE kassa_income_items (
  id INTEGER PRIMARY KEY,
  income_id INTEGER NOT NULL REFERENCES kassa_incomes (id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES kassa_products (id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  cost INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX kassa_income_items_income ON kassa_income_items (income_id);
CREATE INDEX kassa_income_items_product ON kassa_income_items (product_id, created_at);

-- Инвентаризации: учётный остаток на момент проведения и факт.
CREATE TABLE kassa_audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER NOT NULL REFERENCES kassa_stores (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  employee_id INTEGER REFERENCES kassa_employees (id) ON DELETE SET NULL,
  checked INTEGER NOT NULL,
  matched INTEGER NOT NULL,
  shortage_qty INTEGER NOT NULL,
  shortage_sum INTEGER NOT NULL,
  surplus_qty INTEGER NOT NULL,
  surplus_sum INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, number)
) STRICT;
CREATE INDEX kassa_audits_time ON kassa_audits (store_id, created_at);

CREATE TABLE kassa_audit_items (
  id INTEGER PRIMARY KEY,
  audit_id INTEGER NOT NULL REFERENCES kassa_audits (id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES kassa_products (id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  expected INTEGER NOT NULL,
  actual INTEGER NOT NULL,
  cost INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX kassa_audit_items_audit ON kassa_audit_items (audit_id);
CREATE INDEX kassa_audit_items_product ON kassa_audit_items (product_id, created_at);
