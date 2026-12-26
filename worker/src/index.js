// Вход Worker: API кассы (/api/kassa) и само приложение (/kassa/).
import { authenticate } from './auth.js';
import { Clock } from './clock.js';
import { isOutage } from './db.js';
import { HttpError, json, readInput } from './http.js';
import { sha256 } from './pin.js';
import { route } from './routes.js';
import { timeZone } from './settings.js';

// К API можно обращаться и с другого адреса — как в обычной версии: вход держится на токене, а не на cookie.
const PREFLIGHT = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: PREFLIGHT });

      return api(request, url, env, ctx).catch(failure);
    }
    // Файлы приложения Cloudflare отдаёт сам, сюда приходят только адреса без файла.
    if (url.pathname === '/' || url.pathname === '/kassa') return Response.redirect(new URL('/kassa/', url), 302);
    if (url.pathname === '/kassa/') url.pathname = '/kassa/index.html';

    return env.ASSETS.fetch(new Request(url, request));
  },
};

async function api(request, url, env, ctx) {
  const { handler, open, owner, limit = 'LIMIT_API', id } = route(request.method, url.pathname);
  const tokenHash = open ? null : await sha256(request.headers.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1] ?? '');
  const allowed = await env[limit]?.limit({ key: tokenHash ?? request.headers.get('CF-Connecting-IP') ?? '' });
  if (allowed?.success === false) throw new HttpError(429, 'Слишком много запросов. Подождите минуту.', {}, { 'Retry-After': '60' });

  const c = { env, ctx, db: env.DB, clock: new Clock(timeZone(env)), id };
  if (!open) Object.assign(c, await authenticate(c, tokenHash));
  if (owner && c.me.role !== 'owner') throw new HttpError(403, 'Это доступно только владельцу магазина');
  c.input = await readInput(request, url);
  const answer = await handler(c);

  return answer instanceof Response ? answer : json(answer);
}

function failure(error) {
  if (error instanceof HttpError) return json(error.body, error.status, error.headers);
  console.error(error);
  // 503 приложение понимает как «нет связи»: продажи копятся в очереди на устройстве и уйдут, когда база ответит.
  if (isOutage(error)) return json({ message: 'База данных временно недоступна, попробуйте позже' }, 503);
  if (/no such (table|column)/.test(error.message)) return json({ message: 'База данных не подготовлена: примените миграции (npm run db:remote)' }, 500);

  return json({ message: 'Ошибка сервера' }, 500);
}
