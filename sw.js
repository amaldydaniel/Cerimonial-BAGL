// Cerimonial BAGL — Service Worker (Cache exclusivamente de recursos estáticos versionados)
// NUNCA armazena respostas do Supabase, tokens, dados pessoais ou fotos de cerimônias.
const CACHE_PREFIX = 'cerimonial-bagl-static-';
const CACHE_VERSION = 'v3-20261218-authority-actions';
const CACHE = CACHE_PREFIX + CACHE_VERSION;

const STATIC_ASSETS = [
  './index.html',
  './manifest.webmanifest',
  './assets/css/styles.css',
  './assets/fonts/cinzel-800-normal-latin-ext.woff2',
  './assets/fonts/cinzel-800-normal-latin.woff2',
  './assets/fonts/inter-700-normal-latin-ext.woff2',
  './assets/fonts/inter-700-normal-latin.woff2',
  './assets/fonts/lora-400-italic-latin-ext.woff2',
  './assets/fonts/lora-400-italic-latin.woff2',
  './assets/fonts/lora-600-normal-latin-ext.woff2',
  './assets/fonts/lora-600-normal-latin.woff2',
  './assets/img/icon-180.png',
  './assets/img/icon-192.png',
  './assets/img/icon-512.png',
  './assets/img/emblema-bagl.png',
  './assets/img/fundo-estrelado-login.jpg',
  './assets/img/gladio-alado.png',
  './assets/img/heraldica-fab.jpg',
  './assets/libs/tailwind.min.js',
  './assets/libs/pdf.min.js',
  './assets/libs/pdf.worker.min.js',
  './data/initial-data.js',
  './js/utils/toast.js',
  './js/utils/photo-utils.js',
  './js/utils/rank-parser.js',
  './js/core/db.js',
  './js/modules/offline.js',
  './js/modules/nominata.js',
  './js/modules/pdf-importer.js',
  './js/modules/pwa.js',
  './js/modules/sync.js?v=actions-20261218',
  './js/modules/accounts.js?v=abas-20261029',
  './js/app.js?v=actions-20261218'
];

const allowedUrls = new Set(STATIC_ASSETS.map((p) => new URL(p, self.registration.scope).href));

async function precacheAtomically() {
  const cache = await caches.open(CACHE);
  try {
    for (const relPath of STATIC_ASSETS) {
      const targetUrl = new URL(relPath, self.registration.scope).href;
      const req = new Request(targetUrl, { cache: 'reload', credentials: 'omit' });
      const res = await fetch(req);
      if (!res || !res.ok || res.type !== 'basic') {
        throw new Error(`Falha ao pré-cachear recurso estático: ${relPath} (${res ? res.status : 'sem resposta'})`);
      }
      await cache.put(targetUrl, res);
    }
  } catch (err) {
    // Rollback limpo: remove cache parcial para preservar a versão anterior intacta
    await caches.delete(CACHE).catch(() => {});
    throw err;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheAtomically());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('authorization')) return;

  const url = new URL(req.url);
  const root = new URL(self.registration.scope);
  if (url.origin !== root.origin) return;

  const indexUrl = new URL('index.html', root).href;
  const isAppNavigation =
    req.mode === 'navigate' &&
    (url.pathname === root.pathname || url.pathname === new URL('index.html', root).pathname);

  if (isAppNavigation) {
    // Versão atômica: serve o index.html correspondente ao mesmo cache dos scripts/estilos ativos,
    // evitando misturar HTML novo com JS antigo durante atualizações controladas.
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const cachedIndex = await cache.match(indexUrl);
        if (cachedIndex) return cachedIndex;
        return fetch(req);
      })
    );
    return;
  }

  if (allowedUrls.has(url.href)) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const cached = await cache.match(url.href);
        if (cached) return cached;
        return fetch(req);
      })
    );
  }
});
