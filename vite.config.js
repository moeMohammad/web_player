import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function pwaHeadersPlugin() {
  const applyMiddleware = (middlewares) => {
    middlewares.use((req, res, next) => {
      const urlPath = (req.url || '').split('?')[0];
      if (urlPath === '/sw.js') {
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Service-Worker-Allowed', '/');
      } else if (urlPath.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
      }
      next();
    });
  };

  return {
    name: 'lmp-pwa-headers',
    configureServer(server) {
      applyMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      applyMiddleware(server.middlewares);
    },
  };
}

export default defineConfig({
  plugins: [pwaHeadersPlugin()],
  resolve: {
    alias: {
      // Allow standalone Tier 3 ES Module Web Workers to initialize @libmedia/cheap's
      // shared WASM heap without ever loading @libmedia/cheap on the main thread.
      '@libmedia/cheap/heap': path.resolve(__dirname, 'node_modules/@libmedia/cheap/dist/esm/heap.js'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    headers: ISOLATION_HEADERS,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    headers: ISOLATION_HEADERS,
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: [
      'jassub',
      '@mediabunny/ac3',
      '@mediabunny/dts',
      '@mediabunny/truehd',
      '@mediabunny/aac-encoder',
      '@libmedia/avcodec',
      '@libmedia/avutil',
      '@libmedia/cheap',
      '@libmedia/common',
      '@cbingb666/libmedia',
    ],
  },
  assetsInclude: ['**/*.wasm', '**/*.woff2'],
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 2000,
  },
});
