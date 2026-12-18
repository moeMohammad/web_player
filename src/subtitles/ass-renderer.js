/**
 * JASSUB (`jassub@2.5.38`) ASS/SSA WebAssembly + WebGL subtitle renderer wrapper.
 *
 * Key design guarantees:
 * - Respects JASSUB v2.5 canvas lifecycle: creates & inserts a fresh `<canvas class="pgs-canvas ass-canvas">`
 *   per ASS session (since `transferControlToOffscreen()` is one-shot and `destroy()` removes its canvas),
 *   keeping any static `#ass-canvas` placeholder permanently `.hidden`.
 * - Always passes `queryFonts: 'local'` (COEP-safe!) and forwards MKV `FontAttachment` `Uint8Array`s.
 * - Supports BOTH external `.ass`/`.ssa` full scripts AND streaming MKV `S_TEXT/ASS`/`S_TEXT/SSA`
 *   (`configurePrune` + `processChunk(line, timecodeMs, durationMs)` with early-packet buffering before `ready`).
 * - Consistent delay semantics (`+delayMs` delays subtitles -> `jassub.timeOffset = -delayMs / 1000`)
 *   with immediate paused repaint.
 * - Clean `notifySeek()` (`removeAllEvents` / `pruneEvents`) and full `destroy()`.
 */

import { SUBTITLE_FORMAT } from '../contracts.js';

const DEFAULT_PRUNE_DELAY_MS = 30_000;
const MAX_PENDING_PACKETS = 2048;

const DEFAULT_ASS_HEADER = [
  '[Script Info]',
  'ScriptType: v4.00+',
  'PlayResX: 1920',
  'PlayResY: 1080',
  'ScaledBorderAndShadow: yes',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Default,Liberation Sans,64,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2.5,1.5,2,20,20,30,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  '',
].join('\n');

const DEFAULT_SSA_EVENTS_HEADER = '\n[Events]\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
const DEFAULT_ASS_EVENTS_HEADER = '\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';

const utf8Decoder = new TextDecoder('utf-8');

/**
 * Decode binary or string payload to UTF-8, stripping BOM and trailing NUL bytes.
 * @param {Uint8Array | ArrayBuffer | string | null | undefined} data
 * @returns {string}
 */
function decodeUtf8(data) {
  if (!data) return '';
  let text = '';
  if (typeof data === 'string') {
    text = data;
  } else if (data instanceof Uint8Array) {
    text = utf8Decoder.decode(data);
  } else if (data instanceof ArrayBuffer) {
    text = utf8Decoder.decode(new Uint8Array(data));
  } else if (ArrayBuffer.isView(data)) {
    text = utf8Decoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }

  if (text.charCodeAt(0) === 0xFEFF) {
    text = text.slice(1);
  }
  if (text.indexOf('\0') !== -1) {
    text = text.replace(/\0+$/g, '').replace(/\0/g, '');
  }
  return text;
}

/**
 * Ensure a streaming MKV ASS/SSA `CodecPrivate` header is valid for `libass` `createTrackMem`.
 * @param {Uint8Array | ArrayBuffer | string | null | undefined} codecPrivate
 * @param {string} [format]
 * @returns {string}
 */
export function normalizeAssHeader(codecPrivate, format) {
  const raw = decodeUtf8(codecPrivate).replace(/\r\n?/g, '\n').trim();
  if (!raw) {
    return DEFAULT_ASS_HEADER;
  }

  if (!/^\s*\[Events\]/im.test(raw)) {
    const isSsa = format === SUBTITLE_FORMAT.SSA || (/^\s*\[V4 Styles\]/im.test(raw) && !/\[V4\+ Styles\]/im.test(raw));
    return raw + (isSsa ? DEFAULT_SSA_EVENTS_HEADER : DEFAULT_ASS_EVENTS_HEADER);
  }

  return raw + '\n';
}

/**
 * Extract safe, non-detached `Uint8Array` font buffers from `FontAttachment[]`.
 * @param {Array<import('../contracts.js').FontAttachment | Uint8Array>} [fonts]
 * @returns {Uint8Array[]}
 */
export function normalizeFontAttachments(fonts) {
  if (!Array.isArray(fonts) || fonts.length === 0) return [];
  /** @type {Uint8Array[]} */
  const out = [];
  for (let i = 0; i < fonts.length; i++) {
    const item = fonts[i];
    if (!item) continue;
    const raw = item instanceof Uint8Array
      ? item
      : item.data instanceof Uint8Array
        ? item.data
        : item.data instanceof ArrayBuffer
          ? new Uint8Array(item.data)
          : null;
    if (raw && raw.byteLength > 0) {
      // Pass a fresh slice copy so caller's cached font attachments can never be detached across sessions
      out.push(raw.slice());
    }
  }
  return out;
}

/**
 * Check whether the current browser environment has the primitives JASSUB requires.
 * @returns {boolean}
 */
export function isJassubSupported() {
  return (
    typeof Worker !== 'undefined'
    && typeof WebAssembly !== 'undefined'
    && typeof OffscreenCanvas !== 'undefined'
    && typeof HTMLCanvasElement !== 'undefined'
    && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function'
  );
}

export class AssSubtitleRenderer {
  /**
   * @param {HTMLVideoElement | null} videoElement
   * @param {HTMLElement | null} assHostElement - `.video-wrapper` container OR `#ass-canvas` placeholder
   * @param {{ jassubLoader?: () => Promise<any> }} [options]
   */
  constructor(videoElement, assHostElement, options = {}) {
    /** @type {HTMLVideoElement | null} */
    this.video = videoElement || null;
    /** @type {HTMLElement | null} */
    this.assHost = assHostElement || null;
    this._hasCustomLoader = typeof options.jassubLoader === 'function';
    this._jassubLoader = options.jassubLoader
      || (async () => (await import('jassub')).default);

    /** @type {any | null} */
    this._jassub = null;
    /** @type {HTMLCanvasElement | null} */
    this._sessionCanvas = null;
    this._sessionId = 0;
    this._ready = false;
    this._isStreaming = false;
    this._delayMs = 0;
    this._lastSyncTime = 0;
    this._lastPausedRenderTime = -1;
    /** @type {Array<{ line: string, ptsMs: number, durationMs: number, isDialogue: boolean }>} */
    this._pendingPackets = [];
    this._destroyed = false;

    // Tier 2 / Tier 3 custom-clock surface state (when `<video>` is hidden 0×0)
    this._isCustomClock = false;
    /** @type {boolean | null} */
    this._sessionIsCustomClock = null;
    this._videoWidth = 0;
    this._videoHeight = 0;
    /** @type {{ time: number, sessionId: number } | null} */
    this._pendingForceRepaint = null;
    /** @type {ResizeObserver | null} */
    this._customResizeObserver = null;
    this._boundOnCustomLayout = () => {
      this._layoutCustomClockCanvas();
      if (this._ready && this._isCustomClock && this._jassub && this._sessionIsCustomClock === true) {
        const sid = this._sessionId;
        try {
          Promise.resolve(this._jassub.resize?.(true))
            .then(() => {
              if (!this._destroyed && sid === this._sessionId && this._ready) {
                this._triggerRepaint(this._lastSyncTime, true);
              }
            })
            .catch(() => {});
        } catch {
          // Ignore resize race during teardown
        }
      }
    };

    this._ensurePlaceholderHidden();
  }

  /**
   * Configure playback surface dimensions and whether playback is driven by a
   * custom-clock canvas tier (Tier 2/3) instead of a visible `<video>` element.
   *
   * @param {{ isCustomClock?: boolean, videoWidth?: number, videoHeight?: number }} [surface]
   */
  setPlaybackSurface({ isCustomClock, videoWidth, videoHeight } = {}) {
    if (typeof isCustomClock === 'boolean') {
      this._isCustomClock = isCustomClock;
    }
    if (Number.isFinite(videoWidth) && videoWidth > 0) {
      this._videoWidth = Math.round(videoWidth);
    }
    if (Number.isFinite(videoHeight) && videoHeight > 0) {
      this._videoHeight = Math.round(videoHeight);
    }

    // Only lay out / resize in place when the active session already matches the target surface mode.
    // When surface mode flipped (`needsSurfaceRestart()`), SubtitleManager will cleanly restart JASSUB.
    if (
      this._isCustomClock
      && this._sessionIsCustomClock === true
      && this._sessionCanvas
    ) {
      this._layoutCustomClockCanvas();
      if (this._ready && this._jassub) {
        const sid = this._sessionId;
        try {
          Promise.resolve(this._jassub.resize?.(true))
            .then(() => {
              if (!this._destroyed && sid === this._sessionId && this._ready) {
                this._triggerRepaint(this._lastSyncTime, true);
              }
            })
            .catch(() => {});
        } catch {
          // Non-fatal
        }
      }
    }
  }

  /**
   * Returns `true` when an active JASSUB session was started for the opposite
   * playback surface (`<video>`-bound vs canvas-only custom clock) and must be
   * restarted so JASSUB binds to the active surface cleanly.
   * @returns {boolean}
   */
  needsSurfaceRestart() {
    return (
      this.hasActiveSession()
      && this._sessionIsCustomClock !== null
      && this._sessionIsCustomClock !== this._isCustomClock
    );
  }

  get isReady() {
    return this._ready && !this._destroyed && this._jassub !== null;
  }

  /** Returns true if an active JASSUB worker or session canvas needs teardown. */
  hasActiveSession() {
    return this._jassub !== null || this._sessionCanvas !== null || this._isStreaming;
  }

  /**
   * Load a complete external `.ass` or `.ssa` script into a fresh JASSUB session.
   * @param {string} assContent
   * @param {Array<import('../contracts.js').FontAttachment | Uint8Array>} [fonts]
   * @returns {Promise<void>}
   */
  async loadFullContent(assContent, fonts = []) {
    const content = decodeUtf8(assContent);
    if (!content.trim()) {
      throw new Error('ASS subtitle file is empty');
    }
    await this._startSession({
      subContent: content,
      fonts,
      streaming: false,
    });
  }

  /**
   * Initialize a streaming MKV ASS/SSA session using the track's `CodecPrivate` header.
   * Any packets arriving via `pushPacket()` before `jassub.ready` resolves are buffered
   * and flushed automatically right after `configurePrune()`.
   *
   * @param {Uint8Array | ArrayBuffer | string | null | undefined} codecPrivate
   * @param {string} [format]
   * @param {Array<import('../contracts.js').FontAttachment | Uint8Array>} [fonts]
   * @returns {Promise<void>}
   */
  async loadStreamingHeader(codecPrivate, format = SUBTITLE_FORMAT.ASS, fonts = []) {
    const header = normalizeAssHeader(codecPrivate, format);
    await this._startSession({
      subContent: header,
      fonts,
      streaming: true,
    });
  }

  /**
   * Feed a streamed MKV `S_TEXT/ASS` or `S_TEXT/SSA` packet to JASSUB.
   * @param {import('../contracts.js').SubtitlePacket} packet
   */
  pushPacket(packet) {
    if (this._destroyed || !this._isStreaming || !packet) return;

    const rawLine = decodeUtf8(packet.data).replace(/\r\n?/g, '\n').trim();
    if (!rawLine) return;

    const isDialogue = /^Dialogue\s*:/i.test(rawLine);
    let line = rawLine;
    if (!isDialogue && packet.readOrder != null && !/^\d+,/.test(rawLine)) {
      line = `${packet.readOrder},${rawLine}`;
    }

    const ptsMs = Number.isFinite(packet.pts) ? Math.round(packet.pts * 1000) : 0;
    const durationMs = Number.isFinite(packet.duration) && packet.duration > 0
      ? Math.round(packet.duration * 1000)
      : 0;

    if (!this._ready || !this._jassub?.renderer) {
      if (this._pendingPackets.length < MAX_PENDING_PACKETS) {
        this._pendingPackets.push({ line, ptsMs, durationMs, isDialogue });
      }
      return;
    }

    this._dispatchPacket(line, ptsMs, durationMs, isDialogue);
  }

  /**
   * Dynamically add late-arriving MKV `FontAttachment`s to an active JASSUB session.
   * @param {Array<import('../contracts.js').FontAttachment | Uint8Array>} fonts
   * @returns {Promise<void>}
   */
  async addFonts(fonts) {
    if (!this._ready || !this._jassub?.renderer) return;
    const buffers = normalizeFontAttachments(fonts);
    if (buffers.length === 0) return;
    try {
      await this._jassub.renderer.addFonts(buffers);
      this._triggerRepaint();
    } catch (err) {
      console.warn('AssSubtitleRenderer: failed to add fonts', err);
    }
  }

  /**
   * Set subtitle delay in milliseconds.
   * Positive delay shows subtitles later (`effectiveTime = mediaTime - delayMs / 1000`,
   * matching JASSUB's `mediaTime + timeOffset` via `timeOffset = -delayMs / 1000`).
   * @param {number} delayMs
   */
  setDelay(delayMs) {
    const parsed = Number(delayMs);
    this._delayMs = Number.isFinite(parsed) ? parsed : 0;

    if (this._jassub) {
      this._jassub.timeOffset = -this._delayMs / 1000;
      this._triggerRepaint();
    }
  }

  /**
   * Notify JASSUB of a seek event.
   * In streaming mode, clears stale buffered packets and prunes/resets events appropriately.
   * @param {number} timeSeconds
   */
  notifySeek(timeSeconds) {
    if (this._destroyed) return;
    const targetSec = Number.isFinite(timeSeconds) ? Math.max(0, timeSeconds) : 0;
    const prevSec = this._lastSyncTime;
    this._lastSyncTime = targetSec;
    this._lastPausedRenderTime = -1;

    if (this._isStreaming) {
      this._pendingPackets.length = 0;

      if (this._ready && this._jassub?.renderer) {
        const renderer = this._jassub.renderer;
        const sessionId = this._sessionId;
        const isLargeBackwardSeek = targetSec < prevSec - 10;
        const op = isLargeBackwardSeek
          ? Promise.resolve(renderer.removeAllEvents())
          : Promise.resolve(renderer.pruneEvents(Math.max(0, Math.round((targetSec - 15) * 1000))));

        op.then(() => {
          if (sessionId === this._sessionId && (this._isCustomClock || this.video?.paused)) {
            this._triggerRepaint(targetSec, true);
          }
        }).catch(() => {});
      }
      return;
    }

    if (this._ready && (this._isCustomClock || this.video?.paused)) {
      this._triggerRepaint(targetSec, true);
    }
  }

  /**
   * Synchronize subtitle frame.
   * - In Tier 0/1 (`<video>`), repaints on paused scrubs/seeks (JASSUB drives active frames via rVFC).
   * - In Tier 2/3 (`isCustomClock`), drives JASSUB canvas-only `manualRender` on every frame.
   * @param {number} mediaTimeSeconds
   */
  sync(mediaTimeSeconds) {
    if (this._destroyed || !Number.isFinite(mediaTimeSeconds)) return;
    this._lastSyncTime = mediaTimeSeconds;

    if (!this._ready || !this._jassub) return;

    if (this._isCustomClock) {
      const hasPendingForce = Boolean(
        this._pendingForceRepaint && this._pendingForceRepaint.sessionId === this._sessionId,
      );
      if (hasPendingForce && !this._jassub.busy) {
        this._pendingForceRepaint = null;
        this._lastPausedRenderTime = mediaTimeSeconds;
        this._triggerRepaint(mediaTimeSeconds, true);
        return;
      }
      if (Math.abs(mediaTimeSeconds - this._lastPausedRenderTime) > 1e-4) {
        this._lastPausedRenderTime = mediaTimeSeconds;
        this._triggerRepaint(mediaTimeSeconds, false);
      }
      return;
    }

    if (this.video?.paused && Math.abs(mediaTimeSeconds - this._lastPausedRenderTime) > 1e-4) {
      this._lastPausedRenderTime = mediaTimeSeconds;
      this._triggerRepaint(mediaTimeSeconds, true);
    }
  }

  /**
   * Stop and tear down the active JASSUB session and remove its per-session canvas.
   * @returns {Promise<void>}
   */
  async stop() {
    this._sessionId++;
    this._ready = false;
    this._isStreaming = false;
    this._sessionIsCustomClock = null;
    this._pendingForceRepaint = null;
    this._pendingPackets.length = 0;
    this._lastPausedRenderTime = -1;
    this._detachCustomResizeObservers();

    const jassub = this._jassub;
    const canvas = this._sessionCanvas;
    this._jassub = null;
    this._sessionCanvas = null;

    if (jassub) {
      try {
        await jassub.destroy();
      } catch {
        // Ignore teardown errors if worker was already terminated
      }
    }

    if (canvas && canvas.isConnected) {
      canvas.remove();
    }
    this._ensurePlaceholderHidden();
  }

  /**
   * Permanently destroy this renderer wrapper.
   * @returns {Promise<void>}
   */
  async destroy() {
    this._destroyed = true;
    await this.stop();
    this.video = null;
    this.assHost = null;
  }

  // --------------------------------------------------------------------------
  // Internal Session & Canvas Lifecycle
  // --------------------------------------------------------------------------

  async _startSession({ subContent, fonts, streaming }) {
    if (this._destroyed) return;
    if (!this._isCustomClock && !this.video) {
      throw new Error('AssSubtitleRenderer requires a video element');
    }

    // Stop any existing JASSUB session first (skip extra await tick if already idle)
    if (this._jassub || this._sessionCanvas) {
      await this.stop();
      if (this._destroyed) return;
    }

    const sessionId = ++this._sessionId;
    const useCustomClock = Boolean(this._isCustomClock);
    this._ready = false;
    this._isStreaming = streaming;
    this._sessionIsCustomClock = useCustomClock;
    this._pendingForceRepaint = null;
    this._pendingPackets.length = 0;

    const JASSUB = await this._jassubLoader();
    if (this._destroyed || sessionId !== this._sessionId) return;

    // Validate browser OffscreenCanvas/WASM capabilities unless using a custom test mock
    if (!this._hasCustomLoader && !isJassubSupported()) {
      this._isStreaming = false;
      this._sessionIsCustomClock = null;
      throw new Error('JASSUB is not supported in this browser (OffscreenCanvas/WASM unavailable)');
    }

    const canvas = this._createSessionCanvas();
    this._sessionCanvas = canvas;

    if (useCustomClock) {
      this._layoutCustomClockCanvas();
      this._attachCustomResizeObservers();
    }

    const fontBuffers = normalizeFontAttachments(fonts);
    const jassubOpts = {
      canvas,
      subContent,
      fonts: fontBuffers,
      timeOffset: -this._delayMs / 1000,
      queryFonts: 'local', // COEP-safe: never issue cross-origin remote font requests
    };
    // In Tier 2/3 (`isCustomClock`), `<video>` is hidden (0×0), so omit `video`
    // to run JASSUB cleanly in canvas-only mode driven by `sync(mediaTimeSeconds)`.
    if (!useCustomClock && this.video) {
      jassubOpts.video = this.video;
    }

    let instance;
    try {
      instance = new JASSUB(jassubOpts);
      if (useCustomClock) {
        // Disconnect JASSUB's internal ResizeObserver in canvas-only mode: its default
        // `resize(!!this._video?.paused)` passes `forceRepaint=false`, which clears the
        // OffscreenCanvas and skips redraw if libass reports unchanged! Our own
        // `_customResizeObserver` owns sizing and always forces repaint.
        try {
          instance._ro?.disconnect?.();
        } catch {
          // Ignore if mock/version omits `_ro`
        }
        // Seed video dimensions immediately so `resize()` never divides 0 / 0.
        instance._videoWidth = this._videoWidth || 1920;
        instance._videoHeight = this._videoHeight || 1080;
      }
    } catch (err) {
      this._detachCustomResizeObservers();
      canvas.remove();
      this._sessionCanvas = null;
      this._isStreaming = false;
      this._sessionIsCustomClock = null;
      throw err;
    }

    this._jassub = instance;

    try {
      await instance.ready;
    } catch (err) {
      if (this._jassub === instance) {
        this._jassub = null;
        this._sessionCanvas = null;
        this._isStreaming = false;
        this._sessionIsCustomClock = null;
      }
      this._detachCustomResizeObservers();
      try {
        await instance.destroy();
      } catch {
        // Ignore cleanup failure
      }
      if (canvas.isConnected) canvas.remove();
      throw err;
    }

    // Abort cleanly if superseded while WASM was booting
    if (this._destroyed || sessionId !== this._sessionId) {
      try {
        await instance.destroy();
      } catch {
        // Ignore cleanup failure
      }
      if (canvas.isConnected) canvas.remove();
      return;
    }

    this._ready = true;

    if (streaming && instance.renderer) {
      try {
        await instance.renderer.configurePrune(DEFAULT_PRUNE_DELAY_MS);
      } catch (err) {
        console.warn('AssSubtitleRenderer: configurePrune failed', err);
      }

      if (this._destroyed || sessionId !== this._sessionId) return;

      // Flush packets buffered while JASSUB WASM was initializing
      const queued = this._pendingPackets.splice(0, this._pendingPackets.length);
      for (let i = 0; i < queued.length; i++) {
        const pkt = queued[i];
        this._dispatchPacket(pkt.line, pkt.ptsMs, pkt.durationMs, pkt.isDialogue);
      }
    }

    // Trigger initial layout & paint if video metadata is already loaded
    try {
      if (useCustomClock) {
        this._layoutCustomClockCanvas();
        await instance.resize(true);
        if (this._destroyed || sessionId !== this._sessionId) return;
        this._triggerRepaint(this._lastSyncTime, true);
      } else {
        if (this.video && this.video.videoWidth > 0 && this.video.videoHeight > 0) {
          await instance.resize(true);
        }
        if (this.video?.paused) {
          this._triggerRepaint(this.video.currentTime, true);
        }
      }
    } catch {
      // Non-fatal; JASSUB will resize automatically on the next rVFC/sync frame
    }
  }

  _dispatchPacket(line, ptsMs, durationMs, isDialogue) {
    const renderer = this._jassub?.renderer;
    if (!renderer) return;

    const sessionId = this._sessionId;
    const op = isDialogue
      ? Promise.resolve(renderer.processData(line + '\n'))
      : Promise.resolve(renderer.processChunk(line, ptsMs, durationMs));

    op.then(() => {
      if (sessionId !== this._sessionId) return;
      if (!this._isCustomClock && !this.video?.paused) return;
      const curSec = this._isCustomClock
        ? this._lastSyncTime
        : (Number.isFinite(this.video?.currentTime) ? this.video.currentTime : this._lastSyncTime);
      const curMs = (curSec - this._delayMs / 1000) * 1000;
      if (ptsMs <= curMs + 250 && (durationMs === 0 || ptsMs + durationMs >= curMs - 250)) {
        this._triggerRepaint(curSec, true);
      }
    }).catch(() => {
      // Ignore transient worker errors if session is tearing down
    });
  }

  _triggerRepaint(mediaTime, forceRepaint = true) {
    if (!this._ready || !this._jassub) return;
    if (!this._isCustomClock && !this.video) return;

    const fallbackTime = this._isCustomClock
      ? this._lastSyncTime
      : (Number.isFinite(this.video?.currentTime) ? this.video.currentTime : this._lastSyncTime);
    const t = Number.isFinite(mediaTime) ? mediaTime : (Number.isFinite(fallbackTime) ? fallbackTime : 0);

    const width = this._isCustomClock
      ? (this._videoWidth || this._jassub._videoWidth || 1920)
      : (this.video?.videoWidth || this._videoWidth || this._jassub._videoWidth || 0);
    const height = this._isCustomClock
      ? (this._videoHeight || this._jassub._videoHeight || 1080)
      : (this.video?.videoHeight || this._videoHeight || this._jassub._videoHeight || 0);
    if (width <= 0 || height <= 0) return;

    const sessionId = this._sessionId;
    const wantForce = Boolean(forceRepaint);

    // If JASSUB is mid-frame (`busy === true`), calling `manualRender(..., true)` would
    // be silently downgraded by JASSUB to `repaint = false` via `_skipped = true`!
    // Queue the forced repaint and flush it as soon as the in-flight render settles.
    if (wantForce && this._jassub.busy) {
      this._pendingForceRepaint = { time: t, sessionId };
      return;
    }

    try {
      const renderPromise = this._jassub.manualRender(
        {
          expectedDisplayTime: typeof performance !== 'undefined' ? performance.now() : Date.now(),
          width,
          height,
          mediaTime: t,
        },
        wantForce,
      );
      if (renderPromise && typeof renderPromise.then === 'function') {
        renderPromise
          .catch(() => {})
          .finally(() => {
            if (
              this._destroyed
              || sessionId !== this._sessionId
              || !this._ready
              || !this._jassub
            ) {
              return;
            }
            const pending = this._pendingForceRepaint;
            if (pending && pending.sessionId === sessionId && !this._jassub.busy) {
              this._pendingForceRepaint = null;
              this._triggerRepaint(pending.time, true);
            }
          });
      }
    } catch {
      // Ignore render race during teardown
    }
  }

  _getLayoutContainer() {
    const host = this.assHost;
    if (host && host.tagName?.toUpperCase() === 'CANVAS' && host.parentElement) {
      return host.parentElement;
    }
    return host || this._sessionCanvas?.parentElement || this.video?.parentElement || null;
  }

  _layoutCustomClockCanvas() {
    const canvas = this._sessionCanvas;
    if (!canvas || !canvas.style) return;

    const container = this._getLayoutContainer();
    if (!container) return;

    const cw = container.clientWidth || container.getBoundingClientRect?.().width || 0;
    const ch = container.clientHeight || container.getBoundingClientRect?.().height || 0;
    if (cw <= 0 || ch <= 0) return;

    const vw = this._videoWidth > 0 ? this._videoWidth : 1920;
    const vh = this._videoHeight > 0 ? this._videoHeight : 1080;
    const containerClasses = container.closest?.('.player-container')?.classList;

    let drawW = cw;
    let drawH = ch;
    let x = 0;
    let y = 0;

    if (!containerClasses?.contains('fit-fill')) {
      const videoRatio = vw / vh;
      const boxRatio = cw / ch;
      if (containerClasses?.contains('fit-cover')) {
        if (boxRatio > videoRatio) {
          drawW = cw;
          drawH = cw / videoRatio;
        } else {
          drawH = ch;
          drawW = ch * videoRatio;
        }
      } else if (boxRatio > videoRatio) {
        drawH = ch;
        drawW = ch * videoRatio;
      } else {
        drawW = cw;
        drawH = cw / videoRatio;
      }
      x = (cw - drawW) / 2;
      y = (ch - drawH) / 2;
    }

    canvas.style.left = `${Math.round(x)}px`;
    canvas.style.top = `${Math.round(y)}px`;
    canvas.style.width = `${Math.max(1, Math.round(drawW))}px`;
    canvas.style.height = `${Math.max(1, Math.round(drawH))}px`;

    // Seed initial pixel backing size BEFORE `transferControlToOffscreen()`
    if (!this._jassub) {
      const dpr = (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0)
        ? window.devicePixelRatio
        : 1;
      canvas.width = Math.max(1, Math.round(drawW * dpr));
      canvas.height = Math.max(1, Math.round(drawH * dpr));
    }
  }

  _attachCustomResizeObservers() {
    this._detachCustomResizeObservers();
    const container = this._getLayoutContainer();
    if (typeof ResizeObserver !== 'undefined' && container) {
      this._customResizeObserver = new ResizeObserver(this._boundOnCustomLayout);
      this._customResizeObserver.observe(container);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this._boundOnCustomLayout);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', this._boundOnCustomLayout);
      document.addEventListener('webkitfullscreenchange', this._boundOnCustomLayout);
    }
  }

  _detachCustomResizeObservers() {
    if (this._customResizeObserver) {
      this._customResizeObserver.disconnect();
      this._customResizeObserver = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this._boundOnCustomLayout);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('fullscreenchange', this._boundOnCustomLayout);
      document.removeEventListener('webkitfullscreenchange', this._boundOnCustomLayout);
    }
  }

  /**
   * Create a fresh `<canvas class="pgs-canvas ass-canvas">` inserted cleanly in the video wrapper.
   * Keeps static `#ass-canvas` placeholder hidden and untouched because `transferControlToOffscreen`
   * is one-shot and `JASSUB.destroy()` removes its canvas from the DOM.
   * @returns {HTMLCanvasElement}
   */
  _createSessionCanvas() {
    this._ensurePlaceholderHidden();

    const doc = this.assHost?.ownerDocument || this.video?.ownerDocument || globalThis.document;
    const canvas = doc.createElement('canvas');
    canvas.className = 'pgs-canvas ass-canvas';
    if (typeof canvas.setAttribute === 'function') {
      canvas.setAttribute('aria-hidden', 'true');
    }
    if (canvas.style) {
      // Clear CSS `inset: 0` right/bottom constraints so JASSUB top/left/width/height align accurately
      canvas.style.right = 'auto';
      canvas.style.bottom = 'auto';
    }

    const host = this.assHost;
    if (host && host.tagName?.toUpperCase() === 'CANVAS' && host.parentElement) {
      // Caller passed the static `#ass-canvas` placeholder element itself -> insert sibling next to it
      if (typeof host.insertAdjacentElement === 'function') {
        host.insertAdjacentElement('afterend', canvas);
      } else {
        host.parentElement.appendChild(canvas);
      }
    } else if (host) {
      // Caller passed `.video-wrapper` container -> insert before `#subtitle-overlay` if present
      const overlay = host.querySelector?.('#subtitle-overlay') || null;
      if (overlay && typeof host.insertBefore === 'function') {
        host.insertBefore(canvas, overlay);
      } else {
        host.appendChild(canvas);
      }
    } else if (this.video?.parentElement) {
      if (typeof this.video.insertAdjacentElement === 'function') {
        this.video.insertAdjacentElement('afterend', canvas);
      } else {
        this.video.parentElement.appendChild(canvas);
      }
    }

    return canvas;
  }

  _ensurePlaceholderHidden() {
    if (!this.assHost) return;
    if (this.assHost.tagName?.toUpperCase() === 'CANVAS') {
      this.assHost.classList?.add('hidden');
    } else {
      const placeholder = this.assHost.querySelector?.('#ass-canvas');
      placeholder?.classList?.add('hidden');
    }
  }
}
