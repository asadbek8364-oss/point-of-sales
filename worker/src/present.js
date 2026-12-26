// Строки базы → JSON для приложения. Поля те же, что в Presenter обычной версии. Все суммы — целые сумы.

/** Округление как в PHP: половина — от нуля. */
export function round(x, digits = 0) {
  const k = 10 ** digits;

  return (Math.sign(x) * Math.round(Math.abs(x) * k)) / k;
}

export const percent = (part, whole) => round((part / whole) * 100);

export const store = (s) => ({ id: s.id, name: s.name, address: s.address, is_demo: Boolean(s.is_demo) });

export const employee = (e) => ({ id: e.id, name: e.name, role: e.role, phone: e.phone, active: Boolean(e.active) });

export const product = (p) => ({
  id: p.id,
  name: p.name,
  category: p.category,
  barcode: p.barcode,
  buy_price: p.buy_price,
  sell_price: p.sell_price,
  stock: p.stock,
  min_stock: p.min_stock,
  is_low: p.stock <= p.min_stock,
  margin_pct: p.buy_price > 0 ? percent(p.sell_price - p.buy_price, p.buy_price) : null,
});

const head = (clock, d) => ({
  id: d.id,
  number: d.number,
  ...clock.stamp(d.created_at),
  employee: d.employee_name === null ? null : { id: d.employee_id, name: d.employee_name },
});

/** Расхождение офлайн-чека: на складе не хватило товара или сумма на устройстве не совпала с ценами сервера. */
export const saleConflict = (s) =>
  s.synced_at !== null && (s.shortage_units > 0 || (s.client_total !== null && s.client_total !== s.total));

export const saleSummary = (clock, s) => ({
  ...head(clock, s),
  customer: s.customer,
  payment: s.payment,
  total: s.total,
  units: s.units,
  has_refund: Boolean(s.has_refund),
  offline: s.synced_at !== null,
  conflict: saleConflict(s),
});

export const sale = (clock, s, items, refunds) => ({
  ...saleSummary(clock, s),
  received: s.received,
  change: s.change_amount,
  synced_at: clock.iso(s.synced_at),
  client_total: s.client_total,
  items: items.map((i) => ({
    id: i.id,
    product_id: i.product_id,
    name: i.name,
    qty: i.qty,
    price: i.price,
    sum: i.qty * i.price,
    returned: i.returned,
    returnable: i.qty - i.returned,
    shortage: i.shortage,
  })),
  refunds: refunds.map((r) => ({ id: r.id, number: r.number, created_at: clock.iso(r.created_at), total: r.total })),
});

// Списки документов отдаются без позиций (items не передан).
export const refund = (clock, r, items) => ({
  ...head(clock, r),
  sale_id: r.sale_id,
  sale_number: r.sale_number,
  payment: r.payment,
  reason: r.reason,
  total: r.total,
  ...(items && { items: items.map((i) => ({ product_id: i.product_id, name: i.name, qty: i.qty, price: i.price, sum: i.qty * i.price })) }),
});

export const income = (clock, d, items) => ({
  ...head(clock, d),
  supplier: d.supplier,
  total: d.total,
  units: d.units,
  ...(items && { items: items.map((i) => ({ product_id: i.product_id, name: i.name, qty: i.qty, cost: i.cost, sum: i.qty * i.cost })) }),
});

export const audit = (clock, a, items) => ({
  ...head(clock, a),
  checked: a.checked,
  matched: a.matched,
  shortage_qty: a.shortage_qty,
  shortage_sum: a.shortage_sum,
  surplus_qty: a.surplus_qty,
  surplus_sum: a.surplus_sum,
  ...(items && { items: items.map((i) => ({ product_id: i.product_id, name: i.name, expected: i.expected, actual: i.actual, diff: i.actual - i.expected })) }),
});
