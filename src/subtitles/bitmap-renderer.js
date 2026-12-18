/**
 * Main-thread bitmap subtitle renderer for Blu-ray PGS (`.sup` + MKV `S_HDMV/PGS`)
 * and DVD VobSub (`S_VOBSUB`), backed by `bitmap-worker.js`.
 *
 * Fixes ALL verified PGS rendering & memory bugs:
 * - Bounded 20-entry `ImageBitmap` LRU cache calling `bitmap.close()` on eviction and clear/stop/destroy
 * - Fixes fractional-DPR infinite recursion crash: uses `ResizeObserver` on `#video-player` with
 *   canonical `Math.round(rect * dpr)` and ZERO re-entrant resize calls from draw/render
 * - Fixes `dpr < 1` ghost clear bug: resets `ctx.setTransform(1, 0, 0, 1, 0, 0)` before `clearRect`
 * - Keeps `#pgs-canvas` `.hidden` whenever inactive or showing an empty frame (preserves OS MPO overlays!)
 * - Driven exclusively by `sync(mediaTimeSeconds)` from `requestVideoFrameCallback` (NO `rAF` loop!)
 */

import {
  PGS_WORKER_CMD,
  PGS_WORKER_EVENT,
  SUBTITLE_FORMAT,
} from '../contracts.js';

const MAX_BITMAP_CACHE_ENTRIES = 20;
const DEFAULT_SUBTITLE_POSITION = 12;

/**
 * Clamp value to `[min, max]`.
 * @param {number} v
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

/**
 * Compute rendered video rectangle inside a container of size `(canvasW, canvasH)`
 * matching `object-fit: contain` (or `cover` / `fill`).
 *
 * @param {number} canvasW
 * @param {number} canvasH
 * @param {number} videoW
 * @param {number} videoH
 * @param {'contain' | 'cover' | 'fill'} [fit='contain']
 * @returns {{ x: number, y: number, width: number, height: number }}
 */
export function computeVideoDisplayRect(canvasW, canvasH, videoW, videoH, fit = 'contain') {
  if (canvasW <= 0 || canvasH <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  if (fit === 'fill' || videoW <= 0 || videoH <= 0) {
    return { x: 0, y: 0, width: canvasW, height: canvasH };
  }

  const canvasAspect = canvasW / canvasH;
  const videoAspect = videoW / videoH;

  let drawW;
  let drawH;
  if (fit === 'cover') {
    if (canvasAspect > videoAspect) {
      drawW = canvasW;
      drawH = canvasW / videoAspect;
    } else {
      drawH = canvasH;
      drawW = canvasH * videoAspect;
    }
  } else {
    // contain
    if (canvasAspect > videoAspect) {
      drawH = canvasH;
      drawW = canvasH * videoAspect;
    } else {
      drawW = canvasW;
      drawH = canvasW / videoAspect;
    }
  }

  return {
    x: (canvasW - drawW) / 2,
    y: (canvasH - drawH) / 2,
    width: drawW,
    height: drawH,
  };
}

export class BitmapSubtitleRenderer {
  /**
   * @param {HTMLVideoElement | null} videoElement
   * @param {HTMLCanvasElement | null} canvasElement - `#pgs-canvas`
   * @param {{ workerFactory?: () => Worker, maxCacheSize?: number }} [options]
   */
  constructor(videoElement, canvasElement, options = {}) {
    /** @type {HTMLVideoElement | null} */
    this.video = videoElement || null;
    /** @type {HTMLCanvasElement | null} */
    this.canvas = canvasElement || null;
    /** @type {CanvasRenderingContext2D | null} */
    this.ctx = this.canvas ? this.canvas.getContext('2d', { alpha: true }) : null;

    this._workerFactory = options.workerFactory
      || (() => new Worker(new URL('./bitmap-worker.js', import.meta.url), { type: 'module' }));
    this._maxCacheSize = Math.max(1, options.maxCacheSize ?? MAX_BITMAP_CACHE_ENTRIES);

    /** @type {Worker | null} */
    this._worker = null;
    this._sessionId = 0;
    this._requestCounter = 0;
    /** @type {Map<number, { resolve: Function, reject: Function }>} */
    this._pendingLoads = new Map();

    /** @type {'pgs' | 'vobsub' | null} */
    this._mode = null;
    this.active = false;
    this.delayMs = 0;
    this.scale = 1;
    /** @type {number | null} */
    this.position = null;

    /** @type {Array<{ id: number, startTime: number, endTime: number, isClear: boolean }>} */
    this._timeline = [];
    /** @type {Map<number, number>} frameId -> timeline index (kept fresh on updates) */
    this._timelineIndexById = new Map();
    this._streamVideoWidth = 1920;
    this._streamVideoHeight = 1080;

    /** Bounded LRU cache (`Map` preserves insertion order: oldest first, MRU last). */
    /** @type {Map<number, any>} */
    this._bitmapCache = new Map();
    /** @type {Set<number>} */
    this._inFlightIds = new Set();

    this._desiredFrameId = -1;
    this._drawnFrameId = -1;
    /** @type {any | null} */
    this._currentDrawnFrame = null;
    /** @type {number | null} */
    this._lastMediaTime = null;

    // Cached layout dimensions updated ONLY by ResizeObserver / resize events (zero layout thrash in sync)
    this._cssWidth = 0;
    this._cssHeight = 0;
    this._pixelWidth = 0;
    this._pixelHeight = 0;

    this._destroyed = false;

    this._boundOnVideoResize = () => this._handleLayoutResize();
    this._boundOnWindowResize = () => this._handleLayoutResize();
    this._boundOnWorkerMessage = (e) => this._onWorkerMessage(e);
    this._boundOnWorkerError = (e) => this._onWorkerError(e);

    /** @type {ResizeObserver | null} */
    this._resizeObserver = null;
    this._attachResizeObservers();
    this._hideCanvas();
  }

  /** Number of currently cached `ImageBitmap` entries (useful for diagnostics/tests). */
  get cacheSize() {
    return this._bitmapCache.size;
  }

  /**
   * Load an entire external Blu-ray `.sup` file buffer into the worker (lazy RLE indexing).
   * @param {ArrayBuffer | Uint8Array} buffer
   * @returns {Promise<{ count: number, videoWidth: number, videoHeight: number }>}
   */
  async loadSupBuffer(buffer) {
    if (this._destroyed) {
      return { count: 0, videoWidth: 1920, videoHeight: 1080 };
    }

    this._resetSessionState();
    this._mode = SUBTITLE_FORMAT.PGS;
    this.active = true;

    const sessionId = this._sessionId;
    const requestId = ++this._requestCounter;
    const worker = this._ensureWorker();

    // Always hand the worker an owned ArrayBuffer copy so callers retain their buffer if cached
    let transferBuf;
    if (buffer instanceof ArrayBuffer) {
      transferBuf = buffer.slice(0);
    } else if (ArrayBuffer.isView(buffer)) {
      transferBuf = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    } else {
      throw new TypeError('Invalid .sup buffer');
    }

    return new Promise((resolve, reject) => {
      this._pendingLoads.set(requestId, { resolve, reject });
      worker.postMessage(
        {
          cmd: PGS_WORKER_CMD.PARSE_SUP,
          sessionId,
          requestId,
          buffer: transferBuf,
        },
        [transferBuf],
      );
    });
  }

  /**
   * Start streaming embedded MKV `S_HDMV/PGS` packets.
   */
  startStreamingPgs() {
    if (this._destroyed) return;
    this._resetSessionState();
    this._mode = SUBTITLE_FORMAT.PGS;
    this.active = true;

    const worker = this._ensureWorker();
    worker.postMessage({
      cmd: 'init-stream',
      sessionId: this._sessionId,
      format: SUBTITLE_FORMAT.PGS,
    });
  }

  /**
   * Start streaming embedded MKV `S_VOBSUB` packets with parsed IDX `CodecPrivate`.
   * @param {Uint8Array | ArrayBuffer | string | null | undefined} codecPrivate
   */
  startStreamingVobSub(codecPrivate) {
    if (this._destroyed) return;
    this._resetSessionState();
    this._mode = SUBTITLE_FORMAT.VOBSUB;
    this.active = true;

    const worker = this._ensureWorker();
    worker.postMessage({
      cmd: 'init-stream',
      sessionId: this._sessionId,
      format: SUBTITLE_FORMAT.VOBSUB,
      codecPrivate: codecPrivate ?? null,
    });
  }

  /**
   * Push one streamed MKV `S_HDMV/PGS` or `S_VOBSUB` binary packet to the worker.
   * @param {import('../contracts.js').SubtitlePacket} packet
   */
  pushPacket(packet) {
    if (this._destroyed || !this.active || !packet || !packet.data) return;

    const worker = this._ensureWorker();
    let payload;
    /** @type {Transferable[]} */
    const transfer = [];

    if (packet.data instanceof Uint8Array) {
      // Only transfer if the Uint8Array exclusively owns its backing ArrayBuffer
      if (packet.data.byteOffset === 0 && packet.data.byteLength === packet.data.buffer.byteLength) {
        payload = packet.data;
        transfer.push(packet.data.buffer);
      } else {
        payload = packet.data.slice();
        transfer.push(payload.buffer);
      }
    } else if (packet.data instanceof ArrayBuffer) {
      payload = new Uint8Array(packet.data);
      transfer.push(packet.data);
    } else {
      return;
    }

    worker.postMessage(
      {
        cmd: PGS_WORKER_CMD.PUSH_PACKET,
        sessionId: this._sessionId,
        format: packet.format || this._mode || SUBTITLE_FORMAT.PGS,
        pts: packet.pts,
        duration: packet.duration || 0,
        data: payload,
      },
      transfer,
    );
  }

  /**
   * Synchronize rendered bitmap subtitle to `mediaTimeSeconds`.
   * Called from the player's `requestVideoFrameCallback` loop (no unconditional rAF).
   * @param {number} mediaTimeSeconds
   */
  sync(mediaTimeSeconds) {
    if (this._destroyed) return;
    if (Number.isFinite(mediaTimeSeconds)) {
      this._lastMediaTime = mediaTimeSeconds;
    }

    if (!this.active || !Number.isFinite(mediaTimeSeconds) || this._timeline.length === 0) {
      this._desiredFrameId = -1;
      if (this._drawnFrameId !== -1) {
        this._clearCanvasAndHide();
      }
      return;
    }

    const effectiveTime = mediaTimeSeconds - this.delayMs / 1000;
    const activeIdx = this._findActiveTimelineIndex(effectiveTime);

    if (activeIdx === -1) {
      this._desiredFrameId = -1;
      if (this._drawnFrameId !== -1) {
        this._clearCanvasAndHide();
      }
      return;
    }

    const entry = this._timeline[activeIdx];
    if (entry.isClear) {
      this._desiredFrameId = -1;
      if (this._drawnFrameId !== -1) {
        this._clearCanvasAndHide();
      }
      return;
    }

    // Strict dirty check: already displaying this exact frame
    if (entry.id === this._drawnFrameId) {
      this._desiredFrameId = entry.id;
      return;
    }

    this._desiredFrameId = entry.id;

    const cached = this._cacheGet(entry.id);
    if (cached) {
      this._presentFrame(entry.id, cached);
      this._prefetchNextFrame(activeIdx);
      return;
    }

    this._requestFrameDecode(entry.id);
    this._prefetchNextFrame(activeIdx);
  }

  /**
   * Set subtitle timing delay in milliseconds (`+delay` shows subtitles later).
   * @param {number} delayMs
   */
  setDelay(delayMs) {
    const parsed = Number(delayMs);
    const next = Number.isFinite(parsed) ? parsed : 0;
    if (next === this.delayMs) return;
    this.delayMs = next;

    if (this.active && this._lastMediaTime !== null) {
      this.sync(this._lastMediaTime);
    }
  }

  /**
   * Set user scale multiplier for bitmap subtitles.
   * @param {number | null | undefined} scale
   */
  setScale(scale) {
    const next = scale == null || !Number.isFinite(Number(scale))
      ? 1
      : clamp(Number(scale), 0.5, 2.5);
    if (Math.abs(next - this.scale) < 1e-6) return;
    this.scale = next;
    if (this._currentDrawnFrame && this._drawnFrameId !== -1) {
      this._drawFrameToCanvas(this._currentDrawnFrame);
    }
  }

  /**
   * Set user vertical position percentage (`null` or `12` = native PGS/VobSub placement).
   * @param {number | string | null | undefined} percent
   */
  setPosition(percent) {
    const next = (
      percent == null
      || percent === ''
      || percent === 'default'
      || !Number.isFinite(Number(percent))
      || Math.abs(Number(percent) - DEFAULT_SUBTITLE_POSITION) < 1e-6
    )
      ? null
      : clamp(Number(percent), 0, 90);

    if (next === this.position) return;
    this.position = next;
    if (this._currentDrawnFrame && this._drawnFrameId !== -1) {
      this._drawFrameToCanvas(this._currentDrawnFrame);
    }
  }

  /**
   * Clear active subtitle state, release ALL cached `ImageBitmap`s, hide canvas, and clear worker RAM.
   */
  clear() {
    this.active = false;
    this._mode = null;
    this._resetSessionState();
    if (this._worker) {
      this._worker.postMessage({
        cmd: PGS_WORKER_CMD.CLEAR,
        sessionId: this._sessionId,
      });
    }
  }

  /** Alias for `clear()` for lifecycle parity. */
  stop() {
    this.clear();
  }

  /**
   * Fully destroy renderer: close all ImageBitmaps, disconnect ResizeObserver, terminate Worker.
   */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.active = false;
    this._resetSessionState();
    this._detachResizeObservers();

    if (this._worker) {
      try {
        this._worker.postMessage({ cmd: PGS_WORKER_CMD.DISPOSE, sessionId: this._sessionId });
      } catch {
        // Ignore if worker already closed
      }
      this._worker.removeEventListener?.('message', this._boundOnWorkerMessage);
      this._worker.removeEventListener?.('error', this._boundOnWorkerError);
      this._worker.terminate();
      this._worker = null;
    }

    this.video = null;
    this.canvas = null;
    this.ctx = null;
  }

  // --------------------------------------------------------------------------
  // Worker Lifecycle & Message Handling
  // --------------------------------------------------------------------------

  _ensureWorker() {
    if (!this._worker) {
      this._worker = this._workerFactory();
      this._worker.addEventListener('message', this._boundOnWorkerMessage);
      this._worker.addEventListener('error', this._boundOnWorkerError);
    }
    return this._worker;
  }

  _resetSessionState() {
    this._sessionId++;
    this._timeline = [];
    this._timelineIndexById.clear();
    this._inFlightIds.clear();
    this._desiredFrameId = -1;
    this._drawnFrameId = -1;
    this._currentDrawnFrame = null;
    this._clearCache();
    this._clearCanvasAndHide();

    // Reject any pending loadSupBuffer promises from the superseded session
    for (const [, pending] of this._pendingLoads) {
      pending.reject(new Error('Bitmap subtitle load cancelled'));
    }
    this._pendingLoads.clear();
  }

  /**
   * @param {MessageEvent} event
   */
  _onWorkerMessage(event) {
    const msg = event.data;
    if (!msg) return;

    // Close any transferred ImageBitmap from a stale/cancelled session to avoid VRAM leaks!
    if (typeof msg.sessionId === 'number' && msg.sessionId !== this._sessionId) {
      if (msg.frame?.bitmap && typeof msg.frame.bitmap.close === 'function') {
        msg.frame.bitmap.close();
      }
      return;
    }

    switch (msg.event) {
      case PGS_WORKER_EVENT.INDEX_UPDATED: {
        if (msg.videoWidth > 0 && msg.videoHeight > 0) {
          this._streamVideoWidth = msg.videoWidth;
          this._streamVideoHeight = msg.videoHeight;
        }

        if (msg.incremental && Array.isArray(msg.entries)) {
          this._applyIncrementalTimelineUpdates(msg.entries);
        } else if (msg.ids && msg.startTimes && msg.endTimes && msg.isClears) {
          const count = msg.ids.length;
          const timeline = new Array(count);
          this._timelineIndexById.clear();
          for (let i = 0; i < count; i++) {
            const entry = {
              id: msg.ids[i],
              startTime: msg.startTimes[i],
              endTime: msg.endTimes[i],
              isClear: msg.isClears[i] === 1,
            };
            timeline[i] = entry;
            this._timelineIndexById.set(entry.id, i);
          }
          this._timeline = timeline;
        }

        if (msg.requestId && this._pendingLoads.has(msg.requestId)) {
          const pending = this._pendingLoads.get(msg.requestId);
          this._pendingLoads.delete(msg.requestId);
          pending.resolve({
            count: this._timeline.length,
            videoWidth: this._streamVideoWidth,
            videoHeight: this._streamVideoHeight,
          });
        }

        if (this.active && this._lastMediaTime !== null) {
          this.sync(this._lastMediaTime);
        }
        break;
      }

      case PGS_WORKER_EVENT.FRAME: {
        const frameId = msg.frameId;
        this._inFlightIds.delete(frameId);

        const frame = msg.frame;
        if (!frame) {
          if (frameId === this._desiredFrameId) {
            this._clearCanvasAndHide();
          }
          return;
        }

        this._cacheSet(frameId, frame);

        if (this.active && frameId === this._desiredFrameId) {
          this._presentFrame(frameId, frame);
        }
        break;
      }

      case PGS_WORKER_EVENT.ERROR: {
        if (msg.requestId && this._pendingLoads.has(msg.requestId)) {
          const pending = this._pendingLoads.get(msg.requestId);
          this._pendingLoads.delete(msg.requestId);
          pending.reject(new Error(msg.message || 'Bitmap subtitle worker error'));
        }
        break;
      }

      default:
        break;
    }
  }

  _onWorkerError(err) {
    const message = err?.message || 'Bitmap subtitle worker crashed';
    for (const [, pending] of this._pendingLoads) {
      pending.reject(new Error(message));
    }
    this._pendingLoads.clear();
    this._inFlightIds.clear();
  }

  // --------------------------------------------------------------------------
  // Timeline Management & Binary Search
  // --------------------------------------------------------------------------

  /**
   * Merge incremental timeline updates from streaming PGS/VobSub into sorted `_timeline`.
   * @param {Array<{ id: number, startTime: number, endTime: number, isClear: boolean }>} entries
   */
  _applyIncrementalTimelineUpdates(entries) {
    let needsReindex = false;
    for (let i = 0; i < entries.length; i++) {
      const incoming = entries[i];
      const existingIdx = this._timelineIndexById.get(incoming.id);
      if (existingIdx !== undefined && this._timeline[existingIdx]?.id === incoming.id) {
        this._timeline[existingIdx].startTime = incoming.startTime;
        this._timeline[existingIdx].endTime = incoming.endTime;
        this._timeline[existingIdx].isClear = incoming.isClear;
        continue;
      }

      // Fast-path monotonic append
      const n = this._timeline.length;
      if (n === 0 || incoming.startTime >= this._timeline[n - 1].startTime) {
        this._timelineIndexById.set(incoming.id, n);
        this._timeline.push({
          id: incoming.id,
          startTime: incoming.startTime,
          endTime: incoming.endTime,
          isClear: incoming.isClear,
        });
      } else {
        // Out-of-order insert (e.g., after backward seek)
        let pos = n;
        while (pos > 0 && this._timeline[pos - 1].startTime > incoming.startTime) {
          pos--;
        }
        this._timeline.splice(pos, 0, {
          id: incoming.id,
          startTime: incoming.startTime,
          endTime: incoming.endTime,
          isClear: incoming.isClear,
        });
        needsReindex = true;
      }
    }

    if (needsReindex) {
      this._timelineIndexById.clear();
      for (let i = 0; i < this._timeline.length; i++) {
        this._timelineIndexById.set(this._timeline[i].id, i);
      }
    }
  }

  /**
   * Binary-search `_timeline` for the active display set at `time` using half-open `[startTime, endTime)`.
   * @param {number} time
   * @returns {number} Index into `_timeline`, or `-1` if none active.
   */
  _findActiveTimelineIndex(time) {
    const list = this._timeline;
    let lo = 0;
    let hi = list.length - 1;
    let candidate = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].startTime <= time) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (candidate < 0) return -1;
    const entry = list[candidate];
    if (time < entry.endTime) {
      return candidate;
    }
    return -1;
  }

  // --------------------------------------------------------------------------
  // Bounded 20-Entry ImageBitmap LRU Cache
  // --------------------------------------------------------------------------

  _cacheGet(frameId) {
    if (!this._bitmapCache.has(frameId)) return null;
    const entry = this._bitmapCache.get(frameId);
    // Refresh MRU position
    this._bitmapCache.delete(frameId);
    this._bitmapCache.set(frameId, entry);
    return entry;
  }

  _cacheSet(frameId, frame) {
    if (this._bitmapCache.has(frameId)) {
      const prev = this._bitmapCache.get(frameId);
      if (prev && prev !== frame && prev.bitmap && prev.bitmap !== frame.bitmap) {
        prev.bitmap.close?.();
      }
      this._bitmapCache.delete(frameId);
    }

    while (this._bitmapCache.size >= this._maxCacheSize) {
      const oldestKey = this._bitmapCache.keys().next().value;
      const evicted = this._bitmapCache.get(oldestKey);
      this._bitmapCache.delete(oldestKey);
      if (evicted?.bitmap && typeof evicted.bitmap.close === 'function') {
        evicted.bitmap.close();
      }
      if (this._currentDrawnFrame === evicted) {
        this._currentDrawnFrame = null;
      }
    }

    this._bitmapCache.set(frameId, frame);
  }

  _clearCache() {
    for (const [, entry] of this._bitmapCache) {
      if (entry?.bitmap && typeof entry.bitmap.close === 'function') {
        entry.bitmap.close();
      }
    }
    this._bitmapCache.clear();
  }

  _requestFrameDecode(frameId) {
    if (this._inFlightIds.has(frameId) || !this._worker) return;
    this._inFlightIds.add(frameId);
    this._worker.postMessage({
      cmd: PGS_WORKER_CMD.RENDER_AT,
      sessionId: this._sessionId,
      requestId: ++this._requestCounter,
      frameId,
    });
  }

  /**
   * Pre-warm ONLY the next non-clear frame so upcoming subtitles appear with zero frame lag.
   * @param {number} activeIdx
   */
  _prefetchNextFrame(activeIdx) {
    for (let i = activeIdx + 1; i < this._timeline.length && i <= activeIdx + 2; i++) {
      const next = this._timeline[i];
      if (!next.isClear) {
        if (!this._bitmapCache.has(next.id) && !this._inFlightIds.has(next.id)) {
          this._requestFrameDecode(next.id);
        }
        break;
      }
    }
  }

  // --------------------------------------------------------------------------
  // DPR-Safe Canvas Sizing & Zero-Recursion Drawing
  // --------------------------------------------------------------------------

  /**
   * Configure playback surface dimensions & custom-clock mode (for Tier 2/3 when `<video>` is hidden).
   * @param {{ isCustomClock?: boolean, videoWidth?: number, videoHeight?: number }} [surface]
   */
  setPlaybackSurface({ isCustomClock, videoWidth, videoHeight } = {}) {
    if (typeof isCustomClock === 'boolean') {
      this._isCustomClock = isCustomClock;
    }
    if (Number.isFinite(videoWidth) && videoWidth > 0) {
      this._surfaceVideoWidth = Math.round(videoWidth);
    }
    if (Number.isFinite(videoHeight) && videoHeight > 0) {
      this._surfaceVideoHeight = Math.round(videoHeight);
    }
    this._handleLayoutResize();
    if (this.active && this._drawnFrameId !== -1 && this._currentDrawnFrame) {
      this._drawFrameToCanvas(this._currentDrawnFrame);
    }
  }

  _attachResizeObservers() {
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver((entries) => {
        for (let i = 0; i < entries.length; i++) {
          const rect = entries[i].contentRect;
          if (rect.width > 0 && rect.height > 0) {
            this._updateCanvasDimensions(rect.width, rect.height);
          }
        }
      });
      if (this.video) {
        this._resizeObserver.observe(this.video);
      }
      const parent = this.canvas?.parentElement;
      if (parent && parent !== this.video) {
        this._resizeObserver.observe(parent);
      }
    }

    this.video?.addEventListener('loadedmetadata', this._boundOnVideoResize);
    this.video?.addEventListener('resize', this._boundOnVideoResize);
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this._boundOnWindowResize);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', this._boundOnWindowResize);
      document.addEventListener('webkitfullscreenchange', this._boundOnWindowResize);
    }

    // Initial synchronous size seed (safe outside sync loop)
    this._handleLayoutResize();
  }

  _detachResizeObservers() {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    this.video?.removeEventListener('loadedmetadata', this._boundOnVideoResize);
    this.video?.removeEventListener('resize', this._boundOnVideoResize);
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this._boundOnWindowResize);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('fullscreenchange', this._boundOnWindowResize);
      document.removeEventListener('webkitfullscreenchange', this._boundOnWindowResize);
    }
  }

  _handleLayoutResize() {
    if (this._destroyed) return;
    let width = 0;
    let height = 0;
    if (!this._isCustomClock && this.video) {
      width = this.video.clientWidth || this.video.getBoundingClientRect?.().width || 0;
      height = this.video.clientHeight || this.video.getBoundingClientRect?.().height || 0;
    }
    if (width <= 0 || height <= 0) {
      const parent = this.canvas?.parentElement || this.video?.parentElement;
      if (parent) {
        width = parent.clientWidth || parent.getBoundingClientRect?.().width || 0;
        height = parent.clientHeight || parent.getBoundingClientRect?.().height || 0;
      }
    }
    if ((width <= 0 || height <= 0) && this.video) {
      width = this.video.clientWidth || this.video.getBoundingClientRect?.().width || 0;
      height = this.video.clientHeight || this.video.getBoundingClientRect?.().height || 0;
    }
    this._updateCanvasDimensions(width, height);
  }

  /**
   * Canonical resize handler — uses `Math.round(css * dpr)` consistently and NEVER recurses.
   * Drawing never invokes `_updateCanvasDimensions`, eliminating the fractional-DPR infinite loop.
   * @param {number} cssWidth
   * @param {number} cssHeight
   */
  _updateCanvasDimensions(cssWidth, cssHeight) {
    if (!this.canvas || cssWidth <= 0 || cssHeight <= 0) return;

    const dpr = (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0)
      ? window.devicePixelRatio
      : 1;

    const targetW = Math.max(1, Math.round(cssWidth * dpr));
    const targetH = Math.max(1, Math.round(cssHeight * dpr));

    this._cssWidth = cssWidth;
    this._cssHeight = cssHeight;

    const changed = this.canvas.width !== targetW || this.canvas.height !== targetH;
    if (changed) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this._pixelWidth = targetW;
      this._pixelHeight = targetH;

      // Re-composite current visible frame if any (one-way call; draw NEVER calls resize!)
      if (this.active && this._drawnFrameId !== -1 && this._currentDrawnFrame) {
        this._drawFrameToCanvas(this._currentDrawnFrame);
      }
    }
  }

  _presentFrame(frameId, frame) {
    this._drawnFrameId = frameId;
    this._currentDrawnFrame = frame;

    // Seed initial canvas size once if ResizeObserver hasn't fired yet
    if (this.canvas && (this.canvas.width <= 1 || this.canvas.height <= 1)) {
      this._handleLayoutResize();
    }

    this._drawFrameToCanvas(frame);
  }

  /**
   * Draw decoded bitmap frame to `#pgs-canvas`.
   * NEVER resizes canvas or calls `getBoundingClientRect()` (zero recursion, zero layout thrash).
   * @param {any} frame
   */
  _drawFrameToCanvas(frame) {
    if (!this.canvas || !this.ctx || !frame) return;

    const cw = this.canvas.width;
    const ch = this.canvas.height;
    if (cw <= 0 || ch <= 0) return;

    // Reset transform to identity BEFORE clearing (fixes dpr < 1 partial-clear ghost bug!)
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, cw, ch);

    const screenW = frame.screenWidth || this._streamVideoWidth || 1920;
    const screenH = frame.screenHeight || this._streamVideoHeight || 1080;
    const videoW = (!this._isCustomClock && this.video?.videoWidth) || this._surfaceVideoWidth || screenW;
    const videoH = (!this._isCustomClock && this.video?.videoHeight) || this._surfaceVideoHeight || screenH;

    // Respect player fit mode class if set on ancestor `.player-container`
    let fit = 'contain';
    const containerClasses = (
      this.canvas?.closest?.('.player-container')
      || this.video?.closest?.('.player-container')
    )?.classList;
    if (containerClasses?.contains('fit-cover')) fit = 'cover';
    else if (containerClasses?.contains('fit-fill')) fit = 'fill';

    const videoRect = computeVideoDisplayRect(cw, ch, videoW, videoH, fit);
    if (videoRect.width <= 0 || videoRect.height <= 0) return;

    const scaleX = videoRect.width / screenW;
    const scaleY = videoRect.height / screenH;

    let drawW = frame.width * scaleX * this.scale;
    let drawH = frame.height * scaleY * this.scale;

    // Anchor scaling cleanly around horizontal center and top/bottom edge depending on vertical half
    const baseX = videoRect.x + frame.x * scaleX;
    const baseY = videoRect.y + frame.y * scaleY;
    const baseW = frame.width * scaleX;
    const baseH = frame.height * scaleY;

    let drawX = baseX - (drawW - baseW) / 2;
    const isBottomHalf = (frame.y + frame.height / 2) >= (screenH / 2);
    let drawY = isBottomHalf ? (baseY + baseH - drawH) : baseY;

    // Apply optional user vertical position override for bottom-anchored subtitles
    if (this.position !== null && isBottomHalf) {
      const deltaPct = this.position - DEFAULT_SUBTITLE_POSITION;
      drawY -= (deltaPct / 100) * videoRect.height;
    }

    // Clamp inside video display area so scaled/repositioned bitmaps stay on screen
    if (drawW > videoRect.width) {
      const ratio = videoRect.width / drawW;
      drawW *= ratio;
      drawH *= ratio;
    }
    drawX = clamp(drawX, videoRect.x, videoRect.x + videoRect.width - drawW);
    drawY = clamp(drawY, videoRect.y, videoRect.y + videoRect.height - drawH);

    // Reveal canvas ONLY when actively drawing a non-empty frame (MPO safe!)
    this.canvas.classList?.remove('hidden');

    if (frame.bitmap) {
      this.ctx.drawImage(frame.bitmap, drawX, drawY, drawW, drawH);
    } else if (frame.rgbaBuffer && typeof ImageData === 'function') {
      // Fallback path when createImageBitmap was unavailable
      const imgData = new ImageData(new Uint8ClampedArray(frame.rgbaBuffer), frame.width, frame.height);
      const tmp = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(frame.width, frame.height)
        : document.createElement('canvas');
      tmp.width = frame.width;
      tmp.height = frame.height;
      tmp.getContext('2d')?.putImageData(imgData, 0, 0);
      this.ctx.drawImage(tmp, drawX, drawY, drawW, drawH);
    }
  }

  _clearCanvasAndHide() {
    this._drawnFrameId = -1;
    this._currentDrawnFrame = null;

    if (this.ctx && this.canvas) {
      // CRITICAL: identity transform BEFORE clearRect so dpr < 1 clears 100% of surface!
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this._hideCanvas();
  }

  _hideCanvas() {
    if (this.canvas?.classList) {
      this.canvas.classList.add('hidden');
    }
  }
}
