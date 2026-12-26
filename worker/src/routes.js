// Адреса API /api/kassa — те же, что в routes/api.php обычной версии.
import * as auth from './auth.js';
import { bootstrap } from './bootstrap.js';
import * as catalog from './catalog.js';
import * as documents from './documents.js';
import * as employees from './employees.js';
import { HttpError, notFound } from './http.js';
import * as operations from './operations.js';
import * as reports from './reports.js';
import * as stores from './stores.js';

const PREFIX = '/api/kassa/';

const ROUTES = {
  // без входа; limit — ограничение частоты запросов с одного адреса (wrangler.toml)
  'GET options': { handler: auth.options, open: true, limit: 'LIMIT_PUBLIC' },
  'POST setup': { handler: auth.setup, open: true, limit: 'LIMIT_SETUP' },
  'POST login': { handler: auth.login, open: true, limit: 'LIMIT_LOGIN' },

  // для вошедшего сотрудника
  'POST logout': { handler: auth.logout },
  'GET ping': { handler: auth.ping },
  'GET bootstrap': { handler: bootstrap },

  'GET dashboard': { handler: reports.dashboard },
  'GET reports': { handler: reports.report },
  'GET journal': { handler: reports.journal },
  'GET forecasts': { handler: reports.forecasts },

  'GET products': { handler: catalog.index },
  'GET products/barcode': { handler: catalog.barcode },
  'GET products/:id': { handler: catalog.show },
  'POST products': { handler: catalog.create },
  'PUT products/:id': { handler: catalog.update },
  'DELETE products/:id': { handler: catalog.destroy, owner: true },

  'GET sales': { handler: documents.sales },
  'GET sales/:id': { handler: documents.sale },
  'POST sales': { handler: operations.sell },
  'POST sales/sync': { handler: operations.sync },

  'GET returns': { handler: documents.refunds },
  'GET returns/:id': { handler: documents.refund },
  'POST returns': { handler: operations.refund },

  'GET incomes': { handler: documents.incomes },
  'GET incomes/:id': { handler: documents.income },
  'POST incomes': { handler: operations.receive },

  'GET audits': { handler: documents.audits },
  'GET audits/:id': { handler: documents.audit },
  'POST audits': { handler: operations.count },

  'GET employees': { handler: employees.index },
  'GET employees/:id': { handler: employees.show },
  'POST employees': { handler: employees.create, owner: true },
  'PUT employees/:id': { handler: employees.update, owner: true },
  'POST employees/:id/toggle': { handler: employees.toggle, owner: true },

  'PUT store': { handler: stores.update, owner: true },
  'GET stores': { handler: stores.index, owner: true },
  'POST stores': { handler: stores.create, owner: true },
  'POST stores/:id/switch': { handler: stores.enter, owner: true },
  'POST data/demo': { handler: stores.demo, owner: true },
  'POST data/wipe': { handler: stores.wipe, owner: true },
};

/** Находит обработчик по методу и адресу; число в адресе — id. */
export function route(method, path) {
  if (!path.startsWith(PREFIX)) throw new HttpError(404, 'Этот раздел API есть только в обычной версии (Laravel); здесь работает /api/kassa');
  let id = null;
  const key = path.slice(PREFIX.length).replace(/(?<=\/)\d+(?=\/|$)/, (digits) => {
    id = Number(digits);

    return ':id';
  });
  const found = ROUTES[`${method === 'HEAD' ? 'GET' : method} ${key}`];
  if (found) return { ...found, id };

  const allow = ['GET', 'POST', 'PUT', 'DELETE'].filter((m) => ROUTES[`${m} ${key}`]);
  if (allow.length) throw new HttpError(405, `Метод ${method} здесь не поддерживается`, {}, { Allow: allow.join(', ') });
  throw notFound();
}
