// Ответы и ошибки API, разбор запроса.

const MAX_BODY = 2_000_000; // больше не бывает: самая длинная инвентаризация — около 300 КБ

export const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...headers } });

export const created = (data) => json(data, 201);

/** Ошибка с готовым ответом для клиента. */
export class HttpError extends Error {
  constructor(status, message, extra = {}, headers = {}) {
    super(message);
    this.status = status;
    this.body = { message, ...extra };
    this.headers = headers;
  }
}

export const notFound = () => new HttpError(404, 'Не найдено');

/** 422 с ошибками по полям — в том же виде, что и в обычной версии. */
export function invalid(errors) {
  const all = Object.values(errors).flat();
  const rest = all.length - 1;

  return new HttpError(422, all[0] + (rest ? ` (and ${rest} more ${rest === 1 ? 'error' : 'errors'})` : ''), { errors });
}

export function fail(field, message) {
  throw invalid({ [field]: [message] });
}

/** Параметры адреса и JSON из тела. Строки — без пробелов и невидимых знаков по краям, пустые — null (как в Laravel). */
export async function readInput(request, url) {
  const query = Object.fromEntries(url.searchParams);
  if (!request.body) return clean(query);
  limitSize(Number(request.headers.get('Content-Length'))); // ещё до чтения
  const text = await request.text();
  limitSize(text.length); // Content-Length могли и не прислать
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // не JSON — считаем запрос пустым, дальше ответит проверка полей
  }

  return clean({ ...query, ...(body && typeof body === 'object' && !Array.isArray(body) ? body : {}) });
}

/** Число из параметра адреса, как (int) в PHP: «7 шт» — 7, «abc» — 0. */
export const toInt = (value) => Math.trunc(parseFloat(value)) || 0;

function limitSize(size) {
  if (size > MAX_BODY) throw new HttpError(413, 'Слишком большой запрос');
}

function clean(value) {
  if (typeof value === 'string') return value.replace(/^[\s\p{Cf}\0]+|[\s\p{Cf}\0]+$/gu, '') || null;
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]));

  return value;
}
