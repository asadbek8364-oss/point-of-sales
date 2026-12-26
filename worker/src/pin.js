// PIN сотрудника: требования и хранение.

// На бесплатном тарифе Worker даёт 10 мс процессора на запрос — отсюда число итераций (около 3 мс).
// Для PIN из 4–6 цифр оно и не решает: от подбора защищает блокировка входа после пяти ошибок (src/auth.js).
const ITERATIONS = 5000;

const COMMON = ['1212', '1122', '2580', '0852', '6969', '1004', '2000', '1010', '2001', '1313', '121212', '112233', '123123', '654321', '696969'];

/** Чем плох PIN, или null: 4–6 цифр и не из тех, что подбирают первыми (как правило KassaPin обычной версии). */
export function pinProblem(pin) {
  if (!/^\d{4,6}$/.test(pin)) return 'PIN — от 4 до 6 цифр';
  const steps = [...pin].slice(1).map((d, i) => d - pin[i]);
  if (COMMON.includes(pin) || [0, 1, -1].some((step) => steps.every((s) => s === step))) {
    return 'PIN слишком простой: не используйте одинаковые цифры, цифры подряд (1234, 4321) и частые комбинации';
  }

  return null;
}

export async function hashPin(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));

  return ['pbkdf2', ITERATIONS, salt.toHex(), (await derive(pin, salt, ITERATIONS)).toHex()].join('$');
}

export async function verifyPin(pin, stored) {
  const [, iterations, salt, hash] = stored.split('$');

  return crypto.subtle.timingSafeEqual(await derive(pin, Uint8Array.fromHex(salt), Number(iterations)), Uint8Array.fromHex(hash));
}

async function derive(pin, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);

  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

export async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toHex();
}
