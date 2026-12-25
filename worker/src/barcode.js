// Штрих-коды EAN-13.

function checkDigit(first12) {
  const sum = [...first12].reduce((s, d, i) => s + d * (i % 2 ? 3 : 1), 0);

  return (10 - (sum % 10)) % 10;
}

export const withCheckDigit = (first12) => first12 + checkDigit(first12);

export const isEan13 = (code) => /^\d{13}$/.test(code) && withCheckDigit(code.slice(0, 12)) === code;

/** Убирает пробелы; 12-значный UPC-A дополняет ведущим нулём. */
export function normalizeBarcode(code) {
  const text = (code ?? '').replace(/\s+/g, '');

  return /^\d{12}$/.test(text) ? `0${text}` : text;
}

/** Внутренний код магазина: префикс 200 (in-store) + 9 случайных цифр + контрольная. */
export function internalBarcode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000_000;

  return withCheckDigit(`200${String(n).padStart(9, '0')}`);
}
