/* Оболочка «Кассы и склада» без сети: сначала сеть, при её отсутствии — сохранённая копия.
   Запросы к /api/kassa сюда не попадают: без связи приложение само продаёт по копии каталога
   и складывает чеки в очередь на устройстве (см. app.js). */
const CACHE = 'kassa-v7';
const SHELL = [
  './index.html', './styles.css', './app.js', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './apple-touch-icon.png',
  './lib/zxing-0.21.3.min.js', // распознавание штрих-кодов там, где браузер сам не умеет: сканер нужен и без связи
  './fonts/onest-latin.woff2', './fonts/onest-cyrillic.woff2', './fonts/onest-cyrillic-ext.woff2',
  './fonts/unbounded-latin.woff2', './fonts/unbounded-cyrillic.woff2', './fonts/jetbrains-mono-latin.woff2', './fonts/jetbrains-mono-cyrillic.woff2',
];

self.addEventListener('install', (event) => {
  // reload — мимо кэша браузера, иначе в новую оболочку попали бы файлы прошлой версии
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('kassa-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const inScope = url.origin === self.location.origin && url.pathname.startsWith(new URL(self.registration.scope).pathname);
  if (!inScope) return;
  const cached = () => caches.match(req, { ignoreSearch: true })
    .then((hit) => hit || (req.mode === 'navigate' ? caches.match('./index.html') : undefined));
  // шрифты и распознаватель не меняются (новая версия — новое имя файла): сеть не ждём
  if (/\/(fonts|lib)\//.test(url.pathname)) {
    event.respondWith(cached().then((hit) => hit || fetch(req)));
    return;
  }
  event.respondWith(
    // no-cache — всегда сверяемся с сервером: после обновления index.html и app.js должны быть одной версии
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
          return res;
        }
        // сервер за прокси упал (502/503/504) — открываем сохранённую оболочку, касса продаёт без связи
        if (res.status >= 500) return cached().then((hit) => hit || res);
        return res;
      })
      .catch(() => cached().then((hit) => hit || Response.error())),
  );
});
