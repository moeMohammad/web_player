import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createStaticServer, parseRangeHeader } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

// ============================================================================
// Raw HTTP Helper (Preserves `..`, `%2e%2e`, malformed `%` without client URL normalization)
// ============================================================================

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// ============================================================================
// 1. parseRangeHeader Unit Tests
// ============================================================================

test('parseRangeHeader handles standard, open-ended, suffix, clamped, and unsatisfiable ranges', () => {
  // Absent or unknown unit -> null (serve 200)
  assert.equal(parseRangeHeader(undefined, 100), null);
  assert.equal(parseRangeHeader('', 100), null);
  assert.equal(parseRangeHeader('items=0-5', 100), null);

  // Valid ranges
  assert.deepEqual(parseRangeHeader('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRangeHeader('bytes=50-', 100), { start: 50, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=-500', 100), { start: 0, end: 99 });
  // End clamped to totalSize - 1
  assert.deepEqual(parseRangeHeader('bytes=90-999', 100), { start: 90, end: 99 });

  // Unsatisfiable / malformed / multi-range -> 416
  assert.deepEqual(parseRangeHeader('bytes=100-110', 100), { unsatisfiable: true });
  assert.deepEqual(parseRangeHeader('bytes=50-20', 100), { unsatisfiable: true });
  assert.deepEqual(parseRangeHeader('bytes=-0', 100), { unsatisfiable: true });
  assert.deepEqual(parseRangeHeader('bytes=-', 100), { unsatisfiable: true });
  assert.deepEqual(parseRangeHeader('bytes=0-1, 2-3', 100), { unsatisfiable: true });
  assert.deepEqual(parseRangeHeader('bytes=abc-def', 100), { unsatisfiable: true });
  assert.deepEqual(parseRangeHeader('bytes=0-0', 0), { unsatisfiable: true });
});

// ============================================================================
// 2. createStaticServer Integration Tests
// ============================================================================

test('createStaticServer enforces COOP/COEP/CORP, blocks traversal/dotfiles/symlinks, and serves Range/HEAD/ETag/Cache-Control', async () => {
  const tempBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'web-player-srv-test-'));
  const rootDir = path.join(tempBase, 'dist');
  const assetsDir = path.join(rootDir, 'assets');
  const subDir = path.join(rootDir, 'subdir');
  const outsideFile = path.join(tempBase, 'secret.txt');

  await fsp.mkdir(assetsDir, { recursive: true });
  await fsp.mkdir(subDir, { recursive: true });

  const htmlContent = '<!doctype html><html><body>Hello Player</body></html>';
  const assetContent = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  await fsp.writeFile(path.join(rootDir, 'index.html'), htmlContent, 'utf8');
  await fsp.writeFile(path.join(assetsDir, 'app-1234.js'), assetContent, 'utf8');
  await fsp.writeFile(path.join(assetsDir, 'worker.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]), undefined);
  await fsp.writeFile(path.join(rootDir, '.env'), 'SECRET=1', 'utf8');
  await fsp.writeFile(outsideFile, 'TOP SECRET OUTSIDE ROOT', 'utf8');
  await fsp.symlink(outsideFile, path.join(rootDir, 'escape-link.txt'));

  const server = createStaticServer({ rootDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Root `/` serves index.html with COOP/COEP/CORP/nosniff, no ACAO: *, and Cache-Control: no-cache
    const rootRes = await rawRequest(port, { path: '/' });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.body.toString('utf8'), htmlContent);
    assert.equal(rootRes.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(rootRes.headers['cross-origin-embedder-policy'], 'require-corp');
    assert.equal(rootRes.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(rootRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(rootRes.headers['access-control-allow-origin'], undefined);
    assert.equal(rootRes.headers['cache-control'], 'no-cache');
    assert.match(rootRes.headers['content-type'], /text\/html/);
    assert.ok(rootRes.headers.etag);

    // `/index.html` also gets `no-cache`
    const indexRes = await rawRequest(port, { path: '/index.html' });
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers['cache-control'], 'no-cache');

    // 2. ETag conditional GET -> 304 Not Modified with empty body
    const notModRes = await rawRequest(port, {
      path: '/index.html',
      headers: { 'If-None-Match': rootRes.headers.etag },
    });
    assert.equal(notModRes.status, 304);
    assert.equal(notModRes.body.length, 0);

    // 3. `/assets/*` gets `public, max-age=31536000, immutable` and correct MIME types
    const jsRes = await rawRequest(port, { path: '/assets/app-1234.js' });
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.match(jsRes.headers['content-type'], /javascript/);

    const wasmRes = await rawRequest(port, { path: '/assets/worker.wasm' });
    assert.equal(wasmRes.status, 200);
    assert.equal(wasmRes.headers['content-type'], 'application/wasm');
    assert.equal(wasmRes.headers['cache-control'], 'public, max-age=31536000, immutable');

    // 4. Range 206 Partial Content and 416 Range Not Satisfiable
    const rangeRes = await rawRequest(port, {
      path: '/assets/app-1234.js',
      headers: { Range: 'bytes=10-19' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.body.toString('utf8'), 'ABCDEFGHIJ');
    assert.equal(rangeRes.headers['content-range'], `bytes 10-19/${assetContent.length}`);
    assert.equal(rangeRes.headers['content-length'], '10');

    const badRangeRes = await rawRequest(port, {
      path: '/assets/app-1234.js',
      headers: { Range: 'bytes=999-1000' },
    });
    assert.equal(badRangeRes.status, 416);
    assert.equal(badRangeRes.headers['content-range'], `bytes */${assetContent.length}`);

    // 5. HEAD returns headers and Content-Length with empty body
    const headRes = await rawRequest(port, { method: 'HEAD', path: '/assets/app-1234.js' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers['content-length'], String(assetContent.length));
    assert.equal(headRes.body.length, 0);

    const headRangeRes = await rawRequest(port, {
      method: 'HEAD',
      path: '/assets/app-1234.js',
      headers: { Range: 'bytes=0-4' },
    });
    assert.equal(headRangeRes.status, 206);
    assert.equal(headRangeRes.headers['content-length'], '5');
    assert.equal(headRangeRes.body.length, 0);

    // 6. Path traversal, dotfiles, and symlink escape ALL blocked with 403
    assert.equal((await rawRequest(port, { path: '/../secret.txt' })).status, 403);
    assert.equal((await rawRequest(port, { path: '/%2e%2e/secret.txt' })).status, 403);
    assert.equal((await rawRequest(port, { path: '/assets/../../secret.txt' })).status, 403);
    assert.equal((await rawRequest(port, { path: '/.env' })).status, 403);
    assert.equal((await rawRequest(port, { path: '/escape-link.txt' })).status, 403);

    // 7. Directory request returns 404 (NEVER 500!)
    assert.equal((await rawRequest(port, { path: '/subdir' })).status, 404);
    assert.equal((await rawRequest(port, { path: '/assets' })).status, 404);
    assert.equal((await rawRequest(port, { path: '/does-not-exist.js' })).status, 404);

    // 8. Malformed encoding / null byte / backslash -> 400; POST -> 405
    assert.equal((await rawRequest(port, { path: '/%E0%A4%A' })).status, 400);
    assert.equal((await rawRequest(port, { path: '/index%00.html' })).status, 400);
    assert.equal((await rawRequest(port, { path: '/assets%5Capp-1234.js' })).status, 400);
    const postRes = await rawRequest(port, { method: 'POST', path: '/' });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.allow, 'GET, HEAD');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tempBase, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. PWA Manifest, Service Worker, Icons & COOP/COEP/CORP Header Contract Tests
// ============================================================================

test('createStaticServer serves manifest.webmanifest, sw.js, and PWA icons with exact MIME, caching, Service-Worker-Allowed, and COOP/COEP/CORP headers', async () => {
  const server = createStaticServer({ rootDir: PUBLIC_DIR });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const assertIsolationHeaders = (res, label) => {
    assert.equal(res.headers['cross-origin-opener-policy'], 'same-origin', `${label}: COOP`);
    assert.equal(res.headers['cross-origin-embedder-policy'], 'require-corp', `${label}: COEP`);
    assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin', `${label}: CORP`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', `${label}: nosniff`);
  };

  try {
    // 1. /manifest.webmanifest
    const manifestRes = await rawRequest(port, { path: '/manifest.webmanifest' });
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers['content-type'], 'application/manifest+json; charset=utf-8');
    assert.equal(manifestRes.headers['cache-control'], 'no-cache');
    assert.equal(manifestRes.headers['service-worker-allowed'], undefined);
    assertIsolationHeaders(manifestRes, '/manifest.webmanifest');

    const manifest = JSON.parse(manifestRes.body.toString('utf8'));
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4);
    assert.ok(manifest.icons.some((ic) => ic.purpose === 'maskable'));
    assert.ok(Array.isArray(manifest.file_handlers) && manifest.file_handlers.length >= 1);
    const acceptedExts = Object.values(manifest.file_handlers[0].accept).flat();
    for (const ext of ['.mkv', '.mp4', '.webm', '.srt', '.vtt', '.ass', '.sup']) {
      assert.ok(acceptedExts.includes(ext), `Manifest file_handlers missing ${ext}`);
    }

    // 2. /sw.js
    const swRes = await rawRequest(port, { path: '/sw.js' });
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(swRes.headers['cache-control'], 'no-cache');
    assert.equal(swRes.headers['service-worker-allowed'], '/');
    assertIsolationHeaders(swRes, '/sw.js');

    // HEAD /sw.js also returns Service-Worker-Allowed + isolation headers with empty body
    const swHead = await rawRequest(port, { method: 'HEAD', path: '/sw.js' });
    assert.equal(swHead.status, 200);
    assert.equal(swHead.headers['service-worker-allowed'], '/');
    assert.equal(swHead.headers['cache-control'], 'no-cache');
    assert.equal(swHead.body.length, 0);
    assertIsolationHeaders(swHead, 'HEAD /sw.js');

    // 3. Brand logo + all PWA icons referenced by manifest + apple-touch-icon.png
    const iconChecks = [
      ['/logo.svg', 'image/svg+xml'],
      ['/icon-192.svg', 'image/svg+xml'],
      ['/icon-512.svg', 'image/svg+xml'],
      ['/icon-192.png', 'image/png'],
      ['/icon-512.png', 'image/png'],
      ['/apple-touch-icon.png', 'image/png'],
    ];

    for (const [iconPath, expectedMime] of iconChecks) {
      const res = await rawRequest(port, { path: iconPath });
      assert.equal(res.status, 200, `Expected 200 for ${iconPath}`);
      assert.equal(res.headers['content-type'], expectedMime, `MIME mismatch for ${iconPath}`);
      assert.ok(res.body.length > 0, `Empty body for ${iconPath}`);
      assertIsolationHeaders(res, iconPath);
      if (expectedMime === 'image/png') {
        // Verify PNG magic header bytes
        assert.deepEqual([...res.body.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      } else {
        assert.match(res.body.toString('utf8'), /<svg\b/);
      }
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('public/sw.js preserves COOP/COEP/CORP isolation headers across network, cache, and offline responses while bypassing non-cacheable requests', async () => {
  const swSource = await fsp.readFile(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');

  // Lightweight in-memory CacheStorage mock
  const cacheBuckets = new Map();
  const keyOf = (req) => {
    if (typeof req === 'string') return new URL(req, 'https://player.local').pathname;
    if (req && typeof req.url === 'string') return new URL(req.url, 'https://player.local').pathname;
    return String(req);
  };
  const cachesMock = {
    async open(name) {
      if (!cacheBuckets.has(name)) cacheBuckets.set(name, new Map());
      const bucket = cacheBuckets.get(name);
      return {
        async put(req, res) {
          bucket.set(keyOf(req), res.clone());
        },
        async match(req) {
          const hit = bucket.get(keyOf(req));
          return hit ? hit.clone() : undefined;
        },
      };
    },
    async keys() {
      return Array.from(cacheBuckets.keys());
    },
    async delete(name) {
      return cacheBuckets.delete(name);
    },
  };

  let fetchHandler = async () => new Response('ok', { status: 200 });
  const listeners = new Map();
  let skipWaitingCount = 0;
  let clientsClaimCount = 0;

  const selfMock = {
    location: new URL('https://player.local/sw.js'),
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    async skipWaiting() {
      skipWaitingCount += 1;
    },
    clients: {
      async claim() {
        clientsClaimCount += 1;
      },
    },
  };

  const sandbox = {
    self: selfMock,
    caches: cachesMock,
    fetch: (req, init) => fetchHandler(req, init),
    Response,
    Headers,
    URL,
    Request,
    Set,
    Map,
    Promise,
    Object,
  };
  vm.runInNewContext(swSource, sandbox, { filename: 'public/sw.js' });

  const assertIso = (res, label) => {
    assert.ok(res, `${label}: expected Response`);
    assert.equal(res.headers.get('Cross-Origin-Opener-Policy'), 'same-origin', `${label}: COOP`);
    assert.equal(res.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp', `${label}: COEP`);
    assert.equal(res.headers.get('Cross-Origin-Resource-Policy'), 'same-origin', `${label}: CORP`);
  };

  const dispatchFetch = async (url, { method = 'GET', mode = 'cors', headers = {} } = {}) => {
    let respondedPromise = null;
    const waitPromises = [];
    const req = {
      url,
      method,
      mode,
      headers: new Headers(headers),
    };
    listeners.get('fetch')({
      request: req,
      respondWith(p) { respondedPromise = Promise.resolve(p); },
      waitUntil(p) { waitPromises.push(Promise.resolve(p)); },
    });
    if (!respondedPromise) {
      return { intercepted: false, response: null };
    }
    const response = await respondedPromise;
    await Promise.all(waitPromises);
    return { intercepted: true, response };
  };

  // 1. Offline navigation with empty cache -> 503 still carries COOP/COEP/CORP
  fetchHandler = async () => { throw new Error('offline'); };
  const coldOffline = await dispatchFetch('https://player.local/', { mode: 'navigate' });
  assert.equal(coldOffline.intercepted, true);
  assert.equal(coldOffline.response.status, 503);
  assertIso(coldOffline.response, 'cold offline 503');

  // 2. Navigation network-first wraps bare upstream Response (missing isolation headers) & caches it
  fetchHandler = async () => new Response('<html>shell</html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
  const navOnline = await dispatchFetch('https://player.local/', { mode: 'navigate' });
  assert.equal(navOnline.intercepted, true);
  assert.equal(navOnline.response.status, 200);
  assert.equal(await navOnline.response.text(), '<html>shell</html>');
  assertIso(navOnline.response, 'online navigate');

  // 3. Offline navigation fallback serves cached shell WITH COOP/COEP/CORP
  fetchHandler = async () => { throw new Error('network down'); };
  const navOffline = await dispatchFetch('https://player.local/', { mode: 'navigate' });
  assert.equal(navOffline.intercepted, true);
  assert.equal(navOffline.response.status, 200);
  assert.equal(await navOffline.response.text(), '<html>shell</html>');
  assertIso(navOffline.response, 'offline navigate fallback');

  // 4. /assets/* Cache-First wraps & caches on first fetch, serves from cache on second without fetch
  let assetFetchCalls = 0;
  fetchHandler = async () => {
    assetFetchCalls += 1;
    return new Response('wasm-bytes', { status: 200, headers: { 'Content-Type': 'application/wasm' } });
  };
  const asset1 = await dispatchFetch('https://player.local/assets/h264-simd.wasm');
  assert.equal(asset1.intercepted, true);
  assert.equal(assetFetchCalls, 1);
  assertIso(asset1.response, '/assets/* network');

  const asset2 = await dispatchFetch('https://player.local/assets/h264-simd.wasm');
  assert.equal(asset2.intercepted, true);
  assert.equal(assetFetchCalls, 1); // served from cache
  assert.equal(await asset2.response.text(), 'wasm-bytes');
  assertIso(asset2.response, '/assets/* cache hit');

  // 5. Same-origin static file Stale-While-Revalidate preserves isolation headers
  fetchHandler = async () => new Response('{"display":"standalone"}', {
    status: 200,
    headers: { 'Content-Type': 'application/manifest+json' },
  });
  const manifestFetch = await dispatchFetch('https://player.local/manifest.webmanifest');
  assert.equal(manifestFetch.intercepted, true);
  assertIso(manifestFetch.response, 'manifest SWR');

  // 6. Bypass rules: POST, /sw.js, Range, blob:, cross-origin MUST NOT be intercepted
  assert.equal((await dispatchFetch('https://player.local/', { method: 'POST' })).intercepted, false);
  assert.equal((await dispatchFetch('https://player.local/sw.js')).intercepted, false);
  assert.equal((await dispatchFetch('https://player.local/assets/video.mp4', { headers: { Range: 'bytes=0-100' } })).intercepted, false);
  assert.equal((await dispatchFetch('blob:https://player.local/1234-5678')).intercepted, false);
  assert.equal((await dispatchFetch('https://cdn.example.com/lib.js')).intercepted, false);

  // 7. install precaches shell/manifest/icons with isolation headers and skips waiting
  let installWait = null;
  fetchHandler = async (url) => new Response(`body:${url}`, { status: 200 });
  listeners.get('install')({ waitUntil(p) { installWait = p; } });
  await installWait;
  assert.equal(skipWaitingCount, 1);
  const shellCache = await cachesMock.open('lmp-shell-v3');
  assertIso(await shellCache.match('/'), 'precached /');
  assertIso(await shellCache.match('/manifest.webmanifest'), 'precached manifest');
  assertIso(await shellCache.match('/logo.svg'), 'precached logo.svg');
  assertIso(await shellCache.match('/icon-512.png'), 'precached icon-512.png');

  // 8. activate cleans old lmp-* caches while keeping current & foreign caches, and claims clients
  cacheBuckets.set('lmp-shell-v1', new Map());
  cacheBuckets.set('foreign-app-cache', new Map());
  let activateWait = null;
  listeners.get('activate')({ waitUntil(p) { activateWait = p; } });
  await activateWait;
  assert.equal(cacheBuckets.has('lmp-shell-v1'), false);
  assert.equal(cacheBuckets.has('foreign-app-cache'), true);
  assert.equal(clientsClaimCount, 1);

  // 9. SKIP_WAITING message triggers skipWaiting()
  listeners.get('message')({ data: { type: 'SKIP_WAITING' } });
  assert.equal(skipWaitingCount, 2);
});
