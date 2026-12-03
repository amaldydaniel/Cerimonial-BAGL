// M1: cache exclusivo de recursos estáticos; nenhuma resposta de API ou dado de usuário.
const CACHE = 'cerimonial-bagl-static-m1-v1';
const FILES = [
 './index.html','./manifest.webmanifest','./assets/css/styles.css',
 './assets/libs/tailwind.min.js','./assets/libs/pdf.min.js',
 './assets/img/icon-180.png','./assets/img/icon-192.png','./assets/img/icon-512.png',
 './data/initial-data.js','./js/utils/toast.js','./js/utils/photo-utils.js',
 './js/utils/rank-parser.js','./js/core/db.js','./js/modules/nominata.js',
 './js/modules/pdf-importer.js','./js/modules/pwa.js',
 './js/modules/sync.js?v=gestor-20261029','./js/modules/accounts.js?v=abas-20261029','./js/app.js'
];
const allowed = new Set(FILES.map(p => new URL(p,self.registration.scope).href));
self.addEventListener('install', event => {
 event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES.map(p => new Request(new URL(p,self.registration.scope),{cache:'reload',credentials:'omit'})))));
});
self.addEventListener('activate', event => {
 event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('cerimonial-bagl-static-') && key !== CACHE) await caches.delete(key);
  await self.clients.claim();
 })());
});
self.addEventListener('message', event => {
 if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
self.addEventListener('fetch', event => {
 const req = event.request;
 if (req.method !== 'GET' || req.headers.has('authorization')) return;
 const url = new URL(req.url);
 const root = new URL(self.registration.scope);
 if (url.origin !== root.origin) return;
 if (req.mode === 'navigate' && (url.pathname === root.pathname || url.pathname === new URL('index.html',root).pathname)) {
  event.respondWith(fetch(req).catch(() => caches.open(CACHE).then(c => c.match(new URL('index.html',root).href))));
 } else if (allowed.has(url.href)) {
  event.respondWith(caches.open(CACHE).then(async c => (await c.match(url.href)) || fetch(req)));
 }
});
