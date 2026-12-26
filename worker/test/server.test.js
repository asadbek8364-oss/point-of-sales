// Всё вокруг API: раздача приложения, чужие адреса, ограничение частоты, ошибки сервера.
import { beforeEach, expect, it, vi } from 'vitest';
import { Device, firstStore, makeEmployee, signedIn } from './helpers.js';

let api;

beforeEach(async () => {
  api = await signedIn(await makeEmployee('Азиз', '2846', await firstStore()));
});

it('открывает приложение по /, /kassa и /kassa/', async () => {
  api.env.ASSETS = { fetch: async (request) => new Response(new URL(request.url).pathname) };
  for (const path of ['/', '/kassa']) {
    const response = await api.fetch('GET', path);
    expect([response.status, response.headers.get('Location')]).toEqual([302, 'https://kassa.test/kassa/']);
  }
  expect(await (await api.fetch('GET', '/kassa/')).text()).toBe('/kassa/index.html');
});

it('неизвестные адреса и методы', async () => {
  expect(await api.get('nope', 404)).toEqual({ message: 'Не найдено' });
  await api.get('products/12/nope', 404);
  await api.get('products/99999999999999999999', 404);
  expect((await api.fetch('GET', '/api/v1/products')).status).toBe(404);
  const wrong = await api.fetch('DELETE', '/api/kassa/products');
  expect([wrong.status, wrong.headers.get('Allow')]).toEqual([405, 'GET, POST']);
});

it('API доступен приложению с другого адреса', async () => {
  const preflight = await api.fetch('OPTIONS', '/api/kassa/sales');
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  const response = await api.fetch('GET', '/api/kassa/ping');
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
});

it('испорченное или огромное тело запроса', async () => {
  const send = async (body, headers) => (await api.fetch('POST', '/api/kassa/sales', { body, headers })).status;
  expect(await send('{"items":')).toBe(422);
  expect(await send('[1,2]')).toBe(422);
  expect(await send(' '.repeat(2_000_001))).toBe(413);
});

it('ограничивает частоту запросов', async () => {
  const stranger = new Device();
  for (let i = 0; i < 5; i++) await stranger.post('setup', {}, 409);
  const response = await stranger.fetch('POST', '/api/kassa/setup', { body: '{}' });
  expect([response.status, response.headers.get('Retry-After')]).toEqual([429, '60']);
  await new Device().post('setup', {}, 409); // с другого адреса можно
});

it('объясняет, если база не подготовлена или настройки неверны', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const broken = (message) => ({ prepare: () => ({ bind: () => ({}) }), batch: () => Promise.reject(new Error(message)) });
  const answer = async (settings) => {
    const response = await new Device(settings).fetch('GET', '/api/kassa/options');

    return [response.status, (await response.json()).message];
  };
  expect(await answer({ DB: broken('D1_ERROR: no such table: kassa_stores: SQLITE_ERROR') })).toEqual([500, 'База данных не подготовлена: примените миграции (npm run db:remote)']);
  expect(await answer({ DB: broken("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.") })).toEqual([503, 'База данных временно недоступна, попробуйте позже']);
  expect(await answer({ DB: broken('что-то ещё') })).toEqual([500, 'Ошибка сервера']);
  expect(log).toHaveBeenCalledTimes(3);
  expect(await answer({ KASSA_TIMEZONE: 'Азия/Ташкент' })).toEqual([500, 'Неизвестный часовой пояс KASSA_TIMEZONE: «Азия/Ташкент»']);
});
