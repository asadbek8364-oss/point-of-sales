// Настройки из wrangler.toml и секретов. Смысл тот же, что у .env обычной версии.

export const isProduction = (env) => (env.APP_ENV || 'production') === 'production';

/** Демо-данные и очистка разрешены только явно (KASSA_DEMO_ENABLED = "true") и никогда на рабочем сервере. */
export const demoAllowed = (env) => ['true', '1'].includes(String(env.KASSA_DEMO_ENABLED)) && !isProduction(env);

/**
 * Мастер первой настройки. Код обязателен, если задан секрет KASSA_SETUP_CODE или сервер рабочий;
 * на рабочем сервере без кода мастер закрыт — так магазин не займёт посторонний.
 */
export function setupMode(env) {
  const code = env.KASSA_SETUP_CODE || '';

  return { code, required: code !== '' || isProduction(env), ready: code !== '' || !isProduction(env) };
}

/** Сколько дней без входа помнить сотрудника на устройстве. */
export const tokenDays = (env) => Number(env.KASSA_TOKEN_TTL_DAYS) || 30;

export const timeZone = (env) => env.KASSA_TIMEZONE || 'Asia/Tashkent';
