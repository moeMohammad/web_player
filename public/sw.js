/**
 * Local Media Player — Offline PWA Service Worker
 *
 * Caching strategy:
 * - Navigations (`/` & `/index.html`): Network-First with offline shell fallback
 * - `/assets/*` (content-hashed JS, CSS, WASM, workers, fonts): Cache-First
 * - Other same-origin static files (manifest, icons): Stale-While-Revalidate
 *
 * CRITICAL: Every response served by this worker (network or cache) preserves
 * Cross-Origin-Opener-Policy, Cross-Origin-Embedder-Policy, and
 * Cross-Origin-Resource-Policy headers so `window.crossOriginIsolated === true`
 * (required for SharedArrayBuffer, multi-threaded SIMD WASM & SAB AudioWorklet)
 * NEVER breaks when launched offline or from standalone PWA mode.
 */

const CACHE_PREFIX = 'lmp-';
const CACHE_VERSION = 'v3';
const SHELL_CACHE = `${CACHE_PREFIX}shell-${CACHE_VERSION}`;
const ASSETS_CACHE = `${CACHE_PREFIX}assets-${CACHE_VERSION}`;

const ISOLATION_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

const PRECACHE_URLS = [
  '/',
  '/manifest.webmanifest',
  '/logo.svg',
  '/icon-192.svg',
  '/icon-512.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
];

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Ensure a same-origin Response always carries COOP/COEP/CORP isolation headers.
 * @param {Response} response
 * @returns {Response}
 */
function withIsolationHeaders(response) {
  if (
    !response
    || response.status === 0
    || response.type === 'opaque'
    || response.type === 'opaqueredirect'
  ) {
    return response;
  }

  const hasAll = Object.entries(ISOLATION_HEADERS).every(
    ([key, value]) => response.headers.get(key) === value,
  );
  if (hasAll) {
    return response;
  }

  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(ISOLATION_HEADERS)) {
    headers.set(key, value);
  }

  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Put an already-isolated, pre-cloned response into a named cache.
 * @param {string} cacheName
 * @param {Request | string} key
 * @param {Response} clonedResponse
 */
async function cachePut(cacheName, key, clonedResponse) {
  try {
    const cache = await caches.open(cacheName);
    await cache.put(key, clonedResponse);
  } catch {
    // Ignore transient Cache API quota/storage failures
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await Promise.allSettled(
        PRECACHE_URLS.map(async (url) => {
          const res = await fetch(url, { cache: 'no-cache' });
          if (res.ok && res.status === 200) {
            await cache.put(url, withIsolationHeaders(res));
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE && key !== ASSETS_CACHE)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept non-GET requests (POST/PUT/etc.)
  if (request.method !== 'GET') {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Never intercept blob:, data:, chrome-extension:, or non-same-origin requests
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== self.location.origin) {
    return;
  }

  // Never cache/intercept the service worker script itself
  if (url.pathname === '/sw.js') {
    return;
  }

  // Let byte-range requests pass directly to the network
  if (request.headers.has('range')) {
    return;
  }

  // 1. Navigations (`/` and `/index.html`): Network-First with offline fallback
  if (
    request.mode === 'navigate'
    || url.pathname === '/'
    || url.pathname === '/index.html'
  ) {
    event.respondWith(
      (async () => {
        try {
          const networkRes = await fetch(request);
          const isolated = withIsolationHeaders(networkRes);
          if (isolated.ok && isolated.status === 200) {
            event.waitUntil(cachePut(SHELL_CACHE, '/', isolated.clone()));
          }
          return isolated;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          const cached = (await cache.match('/')) || (await cache.match('/index.html')) || (await cache.match(request));
          if (cached) {
            return withIsolationHeaders(cached);
          }
          return new Response('Offline — Local Media Player shell not cached yet.', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              ...ISOLATION_HEADERS,
            },
          });
        }
      })(),
    );
    return;
  }

  // 2. Content-hashed `/assets/*` (JS, CSS, WASM, workers, fonts): Cache-First
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSETS_CACHE);
        const cached = await cache.match(request);
        if (cached) {
          return withIsolationHeaders(cached);
        }
        const networkRes = await fetch(request);
        const isolated = withIsolationHeaders(networkRes);
        if (isolated.ok && isolated.status === 200) {
          event.waitUntil(cachePut(ASSETS_CACHE, request, isolated.clone()));
        }
        return isolated;
      })(),
    );
    return;
  }

  // 3. Other same-origin static files (manifest, icons, favicon): Stale-While-Revalidate
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(request);
      const revalidate = fetch(request)
        .then(async (networkRes) => {
          const isolated = withIsolationHeaders(networkRes);
          if (isolated.ok && isolated.status === 200) {
            await cachePut(SHELL_CACHE, request, isolated.clone());
          }
          return isolated;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(revalidate);
        return withIsolationHeaders(cached);
      }

      const fresh = await revalidate;
      if (fresh) {
        return fresh;
      }

      return new Response('Offline', {
        status: 503,
        statusText: 'Service Unavailable',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          ...ISOLATION_HEADERS,
        },
      });
    })(),
  );
});
