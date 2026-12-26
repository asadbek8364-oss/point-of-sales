// Готовит раздачу приложения: public/kassa (общее для обеих версий) → worker/dist/kassa.
// Запускается сам перед `wrangler dev` и `wrangler deploy` (см. [build] в wrangler.toml).
import { cp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const from = fileURLToPath(new URL('../../public/kassa', import.meta.url));
const dist = fileURLToPath(new URL('../dist', import.meta.url));

await rm(dist, { recursive: true, force: true });
await cp(from, `${dist}/kassa`, { recursive: true });
await writeFile(`${dist}/_headers`, '/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: same-origin\n');
console.log('Приложение скопировано: public/kassa → worker/dist/kassa');
