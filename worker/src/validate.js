// Проверка входных данных. Правила записываются и работают как в обычной версии (KassaController):
// 'required|integer|min:1', для позиций списка — 'items.*.qty'. Тексты ошибок те же.
import { parseTime } from './clock.js';
import { invalid } from './http.js';
import { pinProblem } from './pin.js';

const MESSAGES = {
  required: 'Заполните поле «:attribute»',
  integer: 'Поле «:attribute» должно быть целым числом',
  string: 'Поле «:attribute» должно быть текстом',
  array: 'Поле «:attribute» должно быть списком',
  in: 'Недопустимое значение поля «:attribute»',
  uuid: 'Неверный идентификатор операции',
  date: 'Поле «:attribute» должно быть датой',
  digits_between: 'PIN — от :0 до :1 цифр',
  min: { number: '«:attribute» не может быть меньше :0', text: '«:attribute»: минимум :0 символов', list: 'Добавьте хотя бы одну позицию' },
  max: { number: '«:attribute» не может быть больше :0', text: '«:attribute»: не длиннее :0 символов', list: 'Слишком много позиций: максимум :0' },
};

const NAMES = {
  items: 'товары',
  'items.*.product_id': 'товар',
  'items.*.sale_item_id': 'позиция чека',
  'items.*.qty': 'количество',
  'items.*.cost': 'закупочная цена',
  'items.*.name': 'название товара',
  'items.*.price': 'цена',
  counts: 'пересчёт',
  'counts.*.product_id': 'товар',
  'counts.*.actual': 'факт',
  payment: 'способ оплаты',
  received: 'получено',
  customer: 'покупатель',
  name: 'название',
  category: 'категория',
  barcode: 'штрих-код',
  buy_price: 'закупочная цена',
  sell_price: 'розничная цена',
  min_stock: 'минимальный остаток',
  stock: 'начальный остаток',
  supplier: 'поставщик',
  sale_id: 'чек',
  reason: 'причина',
  role: 'роль',
  phone: 'телефон',
  pin: 'PIN',
  address: 'адрес',
  employee_id: 'сотрудник',
  store_name: 'название магазина',
  owner_name: 'имя владельца',
  period: 'период',
  type: 'тип операции',
  sales: 'чеки',
  client_uuid: 'идентификатор чека',
  store_id: 'магазин',
  sold_at: 'время продажи',
  client_total: 'сумма на устройстве',
  threshold: 'порог',
  dead_days: 'срок без продаж',
};

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

const isList = (v) => typeof v === 'object' && v !== null;
const isInteger = (v) => v === true || (/^[+-]?(0|[1-9]\d*)$/.test(v) && !isList(v) && Number.isSafeInteger(Number(v)));
const isNumeric = (v) => typeof v === 'number' || (typeof v === 'string' && !Number.isNaN(Number(v)));

const TESTS = {
  integer: isInteger,
  string: (v) => typeof v === 'string',
  array: isList,
  in: (v, options) => !isList(v) && options.includes(String(v)),
  uuid: (v) => typeof v === 'string' && UUID.test(v),
  date: (v) => typeof v === 'string' && parseTime(v) !== null,
  digits_between: (v, [min, max]) => !isList(v) && new RegExp(`^\\d{${min},${max}}$`).test(v),
  min: (v, [min], type) => size(v, type) >= min,
  max: (v, [max], type) => size(v, type) <= max,
};

/** С чем сравнивают min и max: число, количество позиций или длина текста. */
function size(value, type) {
  if (type === 'number' && isNumeric(value)) return Number(value);

  return isList(value) ? Object.keys(value).length : [...(value === false ? '' : String(value))].length;
}

/** Проверяет данные и возвращает только описанные в правилах поля (целые числа — числами) или бросает ответ 422. */
export function check(data, schema) {
  const errors = {};
  const out = {};
  const lists = [];
  // сначала сами поля, потом позиции списков: так же упорядочены ошибки в обычной версии
  for (const [path, rules] of Object.entries(schema)) {
    if (path.includes('*')) {
      lists.push([path, rules]);
    } else if (data[path] !== undefined || rules.startsWith('required')) {
      out[path] = checkValue(data[path], parseRules(rules), path, NAMES[path] ?? path, errors);
    }
  }
  const rows = {};
  for (const [path, text] of lists) {
    const [list, name] = path.split('.*.');
    if (errors[list] || !isList(out[list])) continue;
    rows[list] ??= Object.keys(data[list]).map(() => ({}));
    const rules = parseRules(text);
    Object.entries(data[list]).forEach(([key, row], i) => {
      rows[list][i][name] = checkValue(isList(row) ? row[name] : undefined, rules, `${list}.${key}.${name}`, NAMES[path], errors);
    });
  }
  if (Object.keys(errors).length) throw invalid(errors);

  return { ...out, ...rows };
}

const parseRules = (text) => text.split('|').map((rule) => {
  const [name, args] = rule.split(':');

  return [name, args?.split(',') ?? []];
});

function checkValue(value, rules, key, name, errors) {
  const add = (text, args = []) => {
    (errors[key] ??= []).push(text.replace(':attribute', name).replace(/:(\d)/g, (_, i) => args[i]));
  };
  const has = (rule) => rules.some(([r]) => r === rule);
  const empty = value === undefined || value === null || (isList(value) && !Object.keys(value).length);
  if (has('required') ? empty : value === undefined || value === null) {
    if (has('required')) add(MESSAGES.required);

    return null;
  }

  const type = has('integer') ? 'number' : has('array') ? 'list' : 'text';
  for (const [rule, args] of rules) {
    if (rule === 'pin') {
      const problem = pinProblem(String(value));
      if (problem) add(problem);
    } else if (TESTS[rule] && !TESTS[rule](value, args, type)) {
      add(MESSAGES[rule][type] ?? MESSAGES[rule], args);
    }
  }

  return type === 'number' ? Number(value) : value;
}
