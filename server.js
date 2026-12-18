import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_DIST_DIR = path.resolve(__dirname, 'dist');

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.vtt': 'text/vtt; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.ass': 'text/plain; charset=utf-8',
  '.ssa': 'text/plain; charset=utf-8',
  '.sup': 'application/octet-stream',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.ogv': 'video/ogg',
});

export const SECURITY_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
});

/**
 * Parse a single HTTP `Range: bytes=...` header against a file of `totalSize` bytes.
 * Returns:
 * - `null` when header is absent or uses an unknown unit (serve full 200)
 * - `{ unsatisfiable: true }` when range is malformed or out of bounds (serve 416)
 * - `{ start: number, end: number }` when satisfiable (serve 206)
 *
 * @param {string | undefined} rangeHeader
 * @param {number} totalSize
 */
export function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') {
    return null;
  }

  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return null;
  }

  const spec = trimmed.slice(6).trim();
  // Reject multi-range requests (comma-separated) as unsatisfiable rather than guessing
  if (!spec || spec.includes(',')) {
    return { unsatisfiable: true };
  }

  const dashIndex = spec.indexOf('-');
  if (dashIndex === -1) {
    return { unsatisfiable: true };
  }

  if (totalSize <= 0) {
    return { unsatisfiable: true };
  }

  const startStr = spec.slice(0, dashIndex).trim();
  const endStr = spec.slice(dashIndex + 1).trim();

  if (startStr === '' && endStr === '') {
    return { unsatisfiable: true };
  }

  let start;
  let end;

  if (startStr === '') {
    // Suffix byte-range: bytes=-N
    if (!/^\d+$/.test(endStr)) {
      return { unsatisfiable: true };
    }
    const suffixLength = Number(endStr);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { unsatisfiable: true };
    }
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    if (!/^\d+$/.test(startStr)) {
      return { unsatisfiable: true };
    }
    start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
      return { unsatisfiable: true };
    }

    if (endStr === '') {
      end = totalSize - 1;
    } else {
      if (!/^\d+$/.test(endStr)) {
        return { unsatisfiable: true };
      }
      end = Number(endStr);
      if (!Number.isSafeInteger(end) || end < start) {
        return { unsatisfiable: true };
      }
      end = Math.min(end, totalSize - 1);
    }
  }

  return { start, end };
}

function getCacheControl(urlPath) {
  if (urlPath.startsWith('/assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  if (
    urlPath === '/'
    || urlPath === '/index.html'
    || urlPath === '/sw.js'
    || urlPath.endsWith('.webmanifest')
  ) {
    return 'no-cache';
  }
  return 'public, max-age=3600';
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function sendError(res, statusCode, message, isHead = false, extraHeaders = {}) {
  const body = isHead ? '' : message;
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(message),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Create a hardened static HTTP server serving only files inside `rootDir`.
 *
 * @param {{ rootDir?: string }} [options]
 * @returns {http.Server}
 */
export function createStaticServer({ rootDir = DEFAULT_DIST_DIR } = {}) {
  const resolvedRoot = path.resolve(rootDir);

  return http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const isHead = method === 'HEAD';

    if (method !== 'GET' && method !== 'HEAD') {
      sendError(res, 405, 'Method Not Allowed', isHead, { Allow: 'GET, HEAD' });
      return;
    }

    if (!req.url || !req.url.startsWith('/')) {
      sendError(res, 400, 'Bad Request', isHead);
      return;
    }

    const rawPath = req.url.split('?')[0].split('#')[0];

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      sendError(res, 400, 'Bad Request: malformed URL encoding', isHead);
      return;
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      sendError(res, 400, 'Bad Request', isHead);
      return;
    }

    const requestPath = decodedPath === '/' ? '/index.html' : decodedPath;
    const rawSegments = requestPath.split('/').filter(Boolean);

    // Explicitly block path traversal segments and dotfiles / hidden directories
    for (const seg of rawSegments) {
      if (seg === '..' || seg === '.') {
        sendError(res, 403, 'Forbidden', isHead);
        return;
      }
      if (seg.startsWith('.')) {
        sendError(res, 403, 'Forbidden', isHead);
        return;
      }
    }

    const candidatePath = path.resolve(resolvedRoot, ...rawSegments);
    if (
      candidatePath !== resolvedRoot
      && !candidatePath.startsWith(resolvedRoot + path.sep)
    ) {
      sendError(res, 403, 'Forbidden', isHead);
      return;
    }

    let realRoot;
    try {
      realRoot = await fsp.realpath(resolvedRoot);
    } catch {
      sendError(res, 404, 'Not Found (build output missing — run npm run build)', isHead);
      return;
    }

    let realFile;
    try {
      realFile = await fsp.realpath(candidatePath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        sendError(res, 404, 'Not Found', isHead);
        return;
      }
      if (err && err.code === 'EACCES') {
        sendError(res, 403, 'Forbidden', isHead);
        return;
      }
      sendError(res, 404, 'Not Found', isHead);
      return;
    }

    // Reject symlinks escaping dist/ as well as dist/ itself
    if (!realFile.startsWith(realRoot + path.sep)) {
      sendError(res, 403, 'Forbidden', isHead);
      return;
    }

    let stat;
    try {
      stat = await fsp.stat(realFile);
    } catch {
      sendError(res, 404, 'Not Found', isHead);
      return;
    }

    if (!stat.isFile()) {
      sendError(res, 404, 'Not Found', isHead);
      return;
    }

    const normalizedUrlPath = '/' + rawSegments.join('/');
    const contentType = getContentType(realFile);
    const cacheControl = getCacheControl(normalizedUrlPath);
    const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
    const lastModified = stat.mtime.toUTCString();

    const baseHeaders = {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'Accept-Ranges': 'bytes',
      'ETag': etag,
      'Last-Modified': lastModified,
      ...(normalizedUrlPath === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}),
    };

    const parsedRange = parseRangeHeader(req.headers.range, stat.size);

    if (parsedRange && parsedRange.unsatisfiable) {
      res.writeHead(416, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Range': `bytes */${stat.size}`,
        'Content-Length': 21,
      });
      res.end(isHead ? '' : 'Range Not Satisfiable');
      return;
    }

    if (parsedRange) {
      const { start, end } = parsedRange;
      const chunkLength = end - start + 1;

      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': chunkLength,
      });

      if (isHead) {
        res.end();
        return;
      }

      const stream = fs.createReadStream(realFile, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) {
          sendError(res, 404, 'Not Found', false);
        } else {
          res.destroy();
        }
      });
      res.on('close', () => {
        if (!stream.destroyed) {
          stream.destroy();
        }
      });
      stream.pipe(res);
      return;
    }

    // Check conditional GET/HEAD (If-None-Match)
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': stat.size,
    });

    if (isHead || stat.size === 0) {
      res.end();
      return;
    }

    const stream = fs.createReadStream(realFile);
    stream.on('error', () => {
      if (!res.headersSent) {
        sendError(res, 404, 'Not Found', false);
      } else {
        res.destroy();
      }
    });
    res.on('close', () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
    stream.pipe(res);
  });
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isMainModule) {
  const HOST = process.env.HOST || '127.0.0.1';
  const PORT = Number(process.env.PORT) || 3000;
  const server = createStaticServer({ rootDir: DEFAULT_DIST_DIR });

  if (!fs.existsSync(DEFAULT_DIST_DIR)) {
    console.warn(
      `  [warn] dist/ directory not found at ${DEFAULT_DIST_DIR}. Run "npm run build" first.`,
    );
  }

  server.listen(PORT, HOST, () => {
    console.log(`\n  Local Media Player`);
    console.log(`  ──────────────────`);
    console.log(`  Serving dist/ at: http://${HOST}:${PORT}`);
    console.log(`  Press Ctrl+C to stop\n`);
  });
}
