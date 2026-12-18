/**
 * Hover scrub-bar thumbnail preview service.
 *
 * Delegates keyframe-snapped 320x180 video decoding to `thumbnail-worker.js`,
 * enforces latest-request-wins cancellation on rapid hover, maintains a bounded
 * 60-entry `ImageBitmap` LRU cache calling `.close()` on every eviction/clear,
 * and gracefully no-ops when WebCodecs or OffscreenCanvas is unavailable.
 */

// ============================================================================
// Bounded ImageBitmap LRU Cache (Pure & Unit-Testable)
// ============================================================================

export class BitmapLruCache {
  /**
   * @param {number} [maxEntries=60]
   */
  constructor(maxEntries = 60) {
    this.maxEntries = Math.max(1, maxEntries);
    /** @type {Map<string, ImageBitmap>} */
    this._map = new Map();
  }

  get size() {
    return this._map.size;
  }

  /**
   * Retrieve a bitmap and mark it as most recently used.
   * @param {string} key
   * @returns {ImageBitmap | null}
   */
  get(key) {
    if (!this._map.has(key)) return null;
    const bitmap = this._map.get(key);
    this._map.delete(key);
    this._map.set(key, bitmap);
    return bitmap;
  }

  /**
   * Insert/update a bitmap, closing any replaced or evicted `ImageBitmap`.
   * @param {string} key
   * @param {ImageBitmap} bitmap
   */
  set(key, bitmap) {
    if (this._map.has(key)) {
      const existing = this._map.get(key);
      if (existing && existing !== bitmap && typeof existing.close === 'function') {
        try { existing.close(); } catch { /* ignore */ }
      }
      this._map.delete(key);
    }

    while (this._map.size >= this.maxEntries) {
      const oldestKey = this._map.keys().next().value;
      const oldest = this._map.get(oldestKey);
      this._map.delete(oldestKey);
      if (oldest && typeof oldest.close === 'function') {
        try { oldest.close(); } catch { /* ignore */ }
      }
    }

    this._map.set(key, bitmap);
  }

  /**
   * Close all cached `ImageBitmap`s and empty the cache.
   */
  clear() {
    for (const bitmap of this._map.values()) {
      if (bitmap && typeof bitmap.close === 'function') {
        try { bitmap.close(); } catch { /* ignore */ }
      }
    }
    this._map.clear();
  }
}

// ============================================================================
// ThumbnailService
// ============================================================================

const DEFAULT_THUMB_WIDTH = 320;
const DEFAULT_THUMB_HEIGHT = 180;
const DEFAULT_MAX_CACHE_ENTRIES = 60;

export class ThumbnailService {
  /**
   * @param {{ width?: number, height?: number, maxCacheEntries?: number }} [options]
   */
  constructor(options = {}) {
    this.width = options.width || DEFAULT_THUMB_WIDTH;
    this.height = options.height || DEFAULT_THUMB_HEIGHT;
    this._cache = new BitmapLruCache(options.maxCacheEntries || DEFAULT_MAX_CACHE_ENTRIES);

    this._worker = null;
    this._supported = false;
    this._readyPromise = null;
    this._readyResolver = null;
    this._attached = false;
    this._destroyed = false;
    this._duration = 0;

    this._requestCounter = 0;
    this._activeRequestId = 0;
    /** @type {Map<number, { resolve: (bitmap: ImageBitmap | null) => void, bucketKey: string }>} */
    this._pending = new Map();
  }

  /**
   * Attach a local media `File` and its `MediaProbeResult` for scrub preview generation.
   * Safe no-op if the file has no video track or WebCodecs/Worker is unavailable.
   *
   * @param {File | null} file
   * @param {import('../contracts.js').MediaProbeResult | null} [probe]
   */
  attachFile(file, probe = null) {
    if (this._destroyed) return;

    this.clear();

    const hasVideo = !probe || (Array.isArray(probe.videoTracks) && probe.videoTracks.length > 0);
    const hasEnvironment = typeof globalThis.Worker !== 'undefined'
      && typeof globalThis.VideoDecoder !== 'undefined'
      && typeof globalThis.OffscreenCanvas !== 'undefined';

    if (!file || !hasVideo || !hasEnvironment) {
      this._supported = false;
      this._attached = false;
      return;
    }

    this._duration = Number.isFinite(probe?.duration) ? probe.duration : 0;
    const primaryVideo = probe?.videoTracks?.find((t) => t.disposition?.default)
      || probe?.videoTracks?.[0]
      || null;

    this._ensureWorker();
    this._attached = true;
    this._supported = false;

    this._readyPromise = new Promise((resolve) => {
      this._readyResolver = resolve;
    });

    this._worker.postMessage({
      type: 'attach',
      file,
      videoTrackId: primaryVideo?.id ?? null,
      width: this.width,
      height: this.height,
    });
  }

  /**
   * Decode (or draw from LRU cache) a preview frame at `timeSeconds` onto `canvas`.
   * Latest-request-wins: superseded hover calls resolve cleanly to `false`.
   *
   * @param {HTMLCanvasElement} canvas
   * @param {number} timeSeconds
   * @returns {Promise<boolean>}
   */
  async renderToCanvas(canvas, timeSeconds) {
    if (
      this._destroyed
      || !this._attached
      || !canvas
      || !Number.isFinite(timeSeconds)
      || timeSeconds < 0
    ) {
      return false;
    }

    if (this._readyPromise) {
      await this._readyPromise;
    }
    if (this._destroyed || !this._attached || !this._supported) {
      return false;
    }

    const bucketKey = this._getBucketKey(timeSeconds);
    const cached = this._cache.get(bucketKey);
    if (cached) {
      this._activeRequestId = ++this._requestCounter;
      this._cancelPendingRequests();
      return this._drawBitmap(canvas, cached);
    }

    // Cancel any earlier in-flight decode promises (latest-request-wins)
    this._cancelPendingRequests();

    const requestId = ++this._requestCounter;
    this._activeRequestId = requestId;

    const bitmap = await new Promise((resolve) => {
      this._pending.set(requestId, { resolve, bucketKey });
      this._worker.postMessage({
        type: 'render',
        requestId,
        timeSeconds,
      });
    });

    if (!bitmap || this._destroyed || requestId !== this._activeRequestId) {
      return false;
    }

    return this._drawBitmap(canvas, bitmap);
  }

  /**
   * Clear cached thumbnails (closing all `ImageBitmap`s) and cancel pending decodes.
   */
  clear() {
    this._activeRequestId = ++this._requestCounter;
    this._cancelPendingRequests();
    this._cache.clear();
    this._attached = false;
    this._supported = false;
    if (this._readyResolver) {
      const resolve = this._readyResolver;
      this._readyResolver = null;
      this._readyPromise = null;
      resolve(false);
    }
    if (this._worker) {
      try {
        this._worker.postMessage({ type: 'clear' });
      } catch { /* ignore */ }
    }
  }

  /**
   * Permanently dispose the thumbnail cache and terminate the worker.
   */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.clear();
    if (this._worker) {
      this._worker.terminate();
      this._worker = null;
    }
  }

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  _getBucketKey(timeSeconds) {
    // Adaptive bucket granularity: 1s for typical videos, 2s for long movies (> 1 hr)
    const step = this._duration > 3600 ? 2 : 1;
    const quantized = Math.round(timeSeconds / step) * step;
    return `${quantized}`;
  }

  _drawBitmap(canvas, bitmap) {
    if (!canvas || !bitmap) return false;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    const targetW = canvas.width || this.width;
    const targetH = canvas.height || this.height;
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;

    ctx.clearRect(0, 0, targetW, targetH);

    // Preserve aspect ratio cleanly inside the preview canvas
    const srcW = bitmap.width || targetW;
    const srcH = bitmap.height || targetH;
    const scale = Math.min(targetW / srcW, targetH / srcH);
    const drawW = Math.round(srcW * scale);
    const drawH = Math.round(srcH * scale);
    const dx = Math.round((targetW - drawW) / 2);
    const dy = Math.round((targetH - drawH) / 2);

    ctx.drawImage(bitmap, dx, dy, drawW, drawH);
    return true;
  }

  _cancelPendingRequests() {
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      entry.resolve(null);
    }
  }

  _ensureWorker() {
    if (this._worker) return;
    this._worker = new Worker(new URL('./thumbnail-worker.js', import.meta.url), { type: 'module' });
    this._worker.addEventListener('message', (ev) => this._onWorkerMessage(ev.data));
    this._worker.addEventListener('error', () => {
      this._supported = false;
      if (this._readyResolver) {
        const resolve = this._readyResolver;
        this._readyResolver = null;
        this._readyPromise = null;
        resolve(false);
      }
      this._cancelPendingRequests();
    });
  }

  _onWorkerMessage(msg) {
    if (!msg || !msg.type) return;

    if (msg.type === 'ready') {
      this._supported = Boolean(msg.supported);
      if (this._readyResolver) {
        const resolve = this._readyResolver;
        this._readyResolver = null;
        this._readyPromise = null;
        resolve(this._supported);
      }
      return;
    }

    if (msg.type === 'cancelled') {
      const pending = this._pending.get(msg.requestId);
      if (pending) {
        this._pending.delete(msg.requestId);
        pending.resolve(null);
      }
      return;
    }

    if (msg.type === 'result') {
      const bitmap = msg.bitmap || null;
      const pending = this._pending.get(msg.requestId);

      if (this._destroyed || !this._attached) {
        if (bitmap && typeof bitmap.close === 'function') {
          try { bitmap.close(); } catch { /* ignore */ }
        }
        if (pending) {
          this._pending.delete(msg.requestId);
          pending.resolve(null);
        }
        return;
      }

      if (pending) {
        this._pending.delete(msg.requestId);
        if (bitmap) {
          this._cache.set(pending.bucketKey, bitmap);
        }
        pending.resolve(bitmap);
      } else if (bitmap && typeof bitmap.close === 'function') {
        // Request was superseded while decoding — release GPU memory immediately!
        try { bitmap.close(); } catch { /* ignore */ }
      }
    }
  }
}
