/**
 * Unified SubtitleManager facade orchestrating:
 * - DOM Text subtitles (`TextSubtitleRenderer`: SRT, WebVTT, TX3G/plain text, and ASS fallback)
 * - WebAssembly/WebGL ASS/SSA subtitles (`AssSubtitleRenderer` via `jassub@2.5.38` + MKV fonts)
 * - Off-main-thread Bitmap subtitles (`BitmapSubtitleRenderer`: Blu-ray PGS `.sup`/MKV + DVD VobSub)
 *
 * Enforces strict monotonic `selectionId` request tokens so rapid track switching (`C`-key cycling)
 * or file reloads never let a stale async load win.
 */

import {
  SUBTITLE_FORMAT,
  SUBTITLE_RENDERER_MODE,
  createDefaultDisposition,
  formatTrackLabel,
  isBitmapSubtitleFormat,
  normalizeSubtitleFormat,
} from '../contracts.js';
import {
  parseAssToPlainCues,
  parseExternalTextSubtitle,
  parseStreamingAssPacketToPlainCue,
} from './text-parser.js';
import { TextSubtitleRenderer } from './text-renderer.js';
import { AssSubtitleRenderer } from './ass-renderer.js';

const utf8Decoder = new TextDecoder('utf-8');

/**
 * Strip file extension from filename for clean UI display.
 * @param {string} fileName
 * @returns {string}
 */
function stripExtension(fileName) {
  if (!fileName || typeof fileName !== 'string') return 'External';
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * Extract lowercase extension including leading dot from a filename.
 * @param {string} fileName
 * @returns {string}
 */
function getExtension(fileName) {
  if (!fileName || typeof fileName !== 'string') return '';
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 ? fileName.slice(dot).toLowerCase() : '';
}

/**
 * Decode UTF-8 packet payload cleanly, stripping BOM and NUL characters.
 * @param {Uint8Array | ArrayBuffer | string} data
 * @returns {string}
 */
function decodePacketText(data) {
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
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  if (text.indexOf('\0') !== -1) text = text.replace(/\0/g, '');
  return text;
}

export class SubtitleManager {
  /**
   * @param {{
   *   video: HTMLVideoElement | null,
   *   textOverlay: HTMLElement | null,
   *   pgsCanvas: HTMLCanvasElement | null,
   *   assHost: HTMLElement | null,
   *   bitmapWorkerFactory?: () => Worker,
   *   jassubLoader?: () => Promise<any>,
   * }} options
   */
  constructor({ video, textOverlay, pgsCanvas, assHost, bitmapWorkerFactory, jassubLoader } = {}) {
    /** @type {HTMLVideoElement | null} */
    this.video = video || null;
    /** @type {HTMLElement | null} */
    this.textOverlay = textOverlay || null;
    /** @type {HTMLCanvasElement | null} */
    this.pgsCanvas = pgsCanvas || null;
    /** @type {HTMLElement | null} */
    this.assHost = assHost || null;

    this.textRenderer = new TextSubtitleRenderer(this.textOverlay);
    this._bitmapWorkerFactory = bitmapWorkerFactory;
    /** @type {any | null} */
    this.bitmapRenderer = null;
    this._bitmapLoadPromise = null;
    this._bitmapInitializing = false;
    /** @type {import('../contracts.js').SubtitlePacket[]} */
    this._earlyBitmapPackets = [];
    this.assRenderer = new AssSubtitleRenderer(this.video, this.assHost, {
      jassubLoader,
    });

    /** @type {import('../contracts.js').SubtitleTrackInfo[]} */
    this._tracks = [];
    /** @type {import('../contracts.js').FontAttachment[]} */
    this._fonts = [];
    this._duration = 0;
    this._isCustomClock = false;
    this._videoWidth = 0;
    this._videoHeight = 0;

    /** @type {import('../contracts.js').SubtitleTrackInfo | null} */
    this._activeTrack = null;
    /** @type {string} */
    this._activeMode = SUBTITLE_RENDERER_MODE.NONE;
    this._assFallbackToText = false;
    this._assInitializing = false;
    /** @type {import('../contracts.js').SubtitlePacket[]} */
    this._earlyAssPackets = [];
    /** @type {string | null} */
    this._pendingTrackId = null;
    /** @type {import('../contracts.js').SubtitlePacket[]} */
    this._pendingTeardownPackets = [];

    /** Monotonic request token preventing stale async track loads from winning. */
    this._selectionId = 0;
    this._externalTrackCounter = 0;
    /** @type {number | null} */
    this._lastPacketGeneration = null;
    /** @type {number | null} */
    this._lastMediaTime = null;

    /** Cached external file contents (`track.id -> string | ArrayBuffer`) for instant re-selection. */
    /** @type {Map<string, string | ArrayBuffer>} */
    this._externalContentCache = new Map();

    // User preferences persisted across track switches
    this._delayMs = 0;
    this._scale = 1;
    /** @type {number | null} */
    this._position = null;

    this._destroyed = false;
  }

  /**
   * Provide media context (embedded tracks, MKV font attachments, duration, surface dimensions)
   * for the active video. Clears any previous track state cleanly.
   * @param {{
   *   tracks?: import('../contracts.js').SubtitleTrackInfo[],
   *   fonts?: import('../contracts.js').FontAttachment[],
   *   duration?: number,
   *   videoWidth?: number,
   *   videoHeight?: number,
   *   isCustomClock?: boolean,
   * }} context
   */
  setVideoContext({ tracks = [], fonts = [], duration = 0, videoWidth = 0, videoHeight = 0, isCustomClock = false } = {}) {
    if (this._destroyed) return;
    this.clear();
    this._tracks = Array.isArray(tracks) ? [...tracks] : [];
    this._fonts = Array.isArray(fonts) ? [...fonts] : [];
    this._duration = Number.isFinite(duration) ? duration : 0;
    this._externalContentCache.clear();
    this._externalTrackCounter = 0;
    this.setPlaybackSurface({ isCustomClock, videoWidth, videoHeight });
  }

  /**
   * Update playback surface metadata (Tier 0/1 `<video>` vs Tier 2/3 custom-clock canvas)
   * so ASS (JASSUB) and PGS/VobSub bitmap renderers lay out and paint reliably when
   * `<video>` is hidden.
   *
   * @param {{ isCustomClock?: boolean, videoWidth?: number, videoHeight?: number }} [surface]
   */
  setPlaybackSurface({ isCustomClock, videoWidth, videoHeight } = {}) {
    if (this._destroyed) return;
    if (typeof isCustomClock === 'boolean') {
      this._isCustomClock = isCustomClock;
    }
    if (Number.isFinite(videoWidth) && videoWidth > 0) {
      this._videoWidth = Math.round(videoWidth);
    }
    if (Number.isFinite(videoHeight) && videoHeight > 0) {
      this._videoHeight = Math.round(videoHeight);
    }

    const payload = {
      isCustomClock: this._isCustomClock,
      videoWidth: this._videoWidth,
      videoHeight: this._videoHeight,
    };
    this.assRenderer.setPlaybackSurface?.(payload);
    this.bitmapRenderer?.setPlaybackSurface?.(payload);
  }

  /**
   * Returns `true` when an active ASS (JASSUB) session was started for the opposite
   * playback surface (`<video>`-bound vs canvas-only custom clock) and must be
   * restarted so JASSUB binds cleanly to the active surface.
   * @returns {boolean}
   */
  needsSurfaceRestart() {
    return (
      this._activeMode === SUBTITLE_RENDERER_MODE.JASSUB
      && Boolean(this.assRenderer.needsSurfaceRestart?.())
    );
  }

  async _ensureBitmapRenderer() {
    if (this._destroyed) return null;
    if (this.bitmapRenderer) return this.bitmapRenderer;
    if (this._bitmapLoadPromise) return this._bitmapLoadPromise;

    this._bitmapLoadPromise = (async () => {
      const { BitmapSubtitleRenderer } = await import('./bitmap-renderer.js');
      if (this._destroyed || this.bitmapRenderer) return this.bitmapRenderer;
      const renderer = new BitmapSubtitleRenderer(this.video, this.pgsCanvas, {
        workerFactory: this._bitmapWorkerFactory,
      });
      renderer.setPlaybackSurface?.({
        isCustomClock: this._isCustomClock,
        videoWidth: this._videoWidth,
        videoHeight: this._videoHeight,
      });
      renderer.setDelay(this._delayMs);
      renderer.setScale(this._scale);
      renderer.setPosition(this._position);
      this.bitmapRenderer = renderer;
      return renderer;
    })().finally(() => {
      this._bitmapLoadPromise = null;
    });

    return this._bitmapLoadPromise;
  }

  /**
   * Update/append MKV font attachments (e.g. if fonts arrive asynchronously after initial probe).
   * @param {import('../contracts.js').FontAttachment[]} fonts
   */
  setFonts(fonts) {
    if (this._destroyed || !Array.isArray(fonts)) return;
    this._fonts = [...fonts];
    if (this._activeMode === SUBTITLE_RENDERER_MODE.JASSUB && this.assRenderer.isReady) {
      this.assRenderer.addFonts(this._fonts);
    }
  }

  /**
   * Select and activate a subtitle track, or pass `null` to turn subtitles off.
   * Uses strict monotonic `selectionId` so rapid track switches never race.
   *
   * @param {import('../contracts.js').SubtitleTrackInfo | null} track
   * @returns {Promise<void>}
   */
  async selectTrack(track) {
    if (this._destroyed) return;

    // Fast path: if the exact same external track is already loaded & active (and does not
    // require a JASSUB surface restart after Tier 0/1 <-> Tier 2/3 switch), just re-sync.
    const needsAssSurfaceRestart = this.needsSurfaceRestart();
    if (
      track
      && track.source === 'external'
      && this._activeTrack?.id === track.id
      && this._activeMode !== SUBTITLE_RENDERER_MODE.NONE
      && !needsAssSurfaceRestart
    ) {
      this._syncCurrentTime();
      return;
    }

    const token = ++this._selectionId;

    // Deactivate previous renderers cleanly before starting the new one.
    // If an active JASSUB session requires async teardown, buffer incoming packets for the
    // incoming track so zero packets are dropped during the teardown await tick.
    this.textRenderer.clear();
    this.bitmapRenderer?.clear();
    this._activeTrack = null;
    this._activeMode = SUBTITLE_RENDERER_MODE.NONE;
    this._assFallbackToText = false;
    this._assInitializing = false;
    this._earlyAssPackets.length = 0;
    this._bitmapInitializing = false;
    this._earlyBitmapPackets.length = 0;
    this._lastPacketGeneration = null;
    this._pendingTeardownPackets.length = 0;

    if (this.assRenderer.hasActiveSession()) {
      this._pendingTrackId = track?.id ?? null;
      await this.assRenderer.stop();
      if (this._destroyed || token !== this._selectionId) {
        this._pendingTrackId = null;
        this._pendingTeardownPackets.length = 0;
        return;
      }
    }
    this._pendingTrackId = null;
    const queuedDuringTeardown = this._pendingTeardownPackets.splice(0, this._pendingTeardownPackets.length);

    if (!track) {
      return;
    }

    const format = normalizeSubtitleFormat(track.format || track.codecId);
    this._activeTrack = track;

    if (track.source === 'external') {
      await this._activateExternalTrack(track, format, token);
    } else {
      await this._activateEmbeddedTrack(track, format, token);
    }

    if (this._destroyed || token !== this._selectionId) return;

    for (let i = 0; i < queuedDuringTeardown.length; i++) {
      this.pushPacket(queuedDuringTeardown[i]);
    }

    this._applySettingsToActiveRenderer();
    this._syncCurrentTime();
  }

  /**
   * Load and activate an external subtitle file (`.srt`, `.vtt`, `.ass`, `.ssa`, `.sup`)
   * and return its normalized `SubtitleTrackInfo`.
   *
   * @param {File} file
   * @returns {Promise<import('../contracts.js').SubtitleTrackInfo>}
   */
  async loadExternalFile(file) {
    if (this._destroyed) {
      throw new Error('SubtitleManager is destroyed');
    }
    if (!file || typeof file.name !== 'string') {
      throw new TypeError('Expected a valid subtitle File');
    }

    const ext = getExtension(file.name);
    const format = normalizeSubtitleFormat(ext);
    if (
      format !== SUBTITLE_FORMAT.SRT
      && format !== SUBTITLE_FORMAT.VTT
      && format !== SUBTITLE_FORMAT.ASS
      && format !== SUBTITLE_FORMAT.SSA
      && format !== SUBTITLE_FORMAT.PGS
    ) {
      throw new Error(`Unsupported external subtitle format: "${ext || file.name}"`);
    }

    const id = `ext-${++this._externalTrackCounter}`;
    const baseName = stripExtension(file.name);

    // Read file content upfront so invalid/unreadable files fail fast before registering the track
    const rawContent = format === SUBTITLE_FORMAT.PGS
      ? await file.arrayBuffer()
      : await file.text();

    if (this._destroyed) {
      throw new Error('SubtitleManager was destroyed while loading subtitle file');
    }

    this._externalContentCache.set(id, rawContent);

    /** @type {import('../contracts.js').SubtitleTrackInfo} */
    const trackInfo = {
      id,
      trackNumber: null,
      uid: null,
      source: 'external',
      format,
      codecId: null,
      language: 'und',
      name: baseName,
      label: formatTrackLabel(
        {
          name: baseName,
          language: 'und',
          format,
          disposition: createDefaultDisposition(),
        },
        this._tracks.length,
      ),
      isBitmap: isBitmapSubtitleFormat(format),
      codecPrivate: null,
      contentEncoding: null,
      disposition: createDefaultDisposition(),
      externalFile: file,
    };

    this._tracks.push(trackInfo);
    await this.selectTrack(trackInfo);
    return trackInfo;
  }

  /**
   * Feed an incremental embedded `SubtitlePacket` streamed from `StreamingEngine`.
   * @param {import('../contracts.js').SubtitlePacket} packet
   */
  pushPacket(packet) {
    if (this._destroyed || !packet) return;

    // Buffer packets belonging to a track currently awaiting prior JASSUB teardown
    if (!this._activeTrack) {
      if (
        this._pendingTrackId !== null
        && (packet.trackId == null || String(packet.trackId) === String(this._pendingTrackId))
        && this._pendingTeardownPackets.length < 512
      ) {
        this._pendingTeardownPackets.push(packet);
      }
      return;
    }

    // Drop packets belonging to a different track
    if (
      packet.trackId != null
      && this._activeTrack.id != null
      && String(packet.trackId) !== String(this._activeTrack.id)
    ) {
      return;
    }

    // Drop stale packets from superseded seek/load generations
    if (typeof packet.generation === 'number') {
      if (this._lastPacketGeneration !== null && packet.generation < this._lastPacketGeneration) {
        return;
      }
      this._lastPacketGeneration = packet.generation;
    }

    const mode = this._activeMode;

    if (mode === SUBTITLE_RENDERER_MODE.PGS || mode === SUBTITLE_RENDERER_MODE.VOBSUB) {
      if (this._bitmapInitializing || !this.bitmapRenderer) {
        if (this._earlyBitmapPackets.length < 512) {
          this._earlyBitmapPackets.push(packet);
        }
        return;
      }
      this.bitmapRenderer.pushPacket(packet);
      return;
    }

    if (mode === SUBTITLE_RENDERER_MODE.JASSUB && !this._assFallbackToText) {
      if (this._assInitializing && this._earlyAssPackets.length < 512) {
        this._earlyAssPackets.push(packet);
      }
      this.assRenderer.pushPacket(packet);
      return;
    }

    if (mode === SUBTITLE_RENDERER_MODE.DOM) {
      const text = decodePacketText(packet.data);
      if (!text.trim()) return;

      if (this._assFallbackToText) {
        const cue = parseStreamingAssPacketToPlainCue(text, packet.pts, packet.duration);
        if (cue) this.textRenderer.pushCue(cue);
        return;
      }

      const startTime = Number.isFinite(packet.pts) ? Math.max(0, packet.pts) : 0;
      const duration = Number.isFinite(packet.duration) && packet.duration > 0 ? packet.duration : 4;
      this.textRenderer.pushCue({
        startTime,
        endTime: startTime + duration,
        text: text.trim(),
      });
    }
  }

  /**
   * Notify active subtitle renderer of a media seek.
   * @param {number} timeSeconds
   */
  notifySeek(timeSeconds) {
    if (this._destroyed) return;
    if (Number.isFinite(timeSeconds)) {
      this._lastMediaTime = timeSeconds;
    }

    if (this._activeMode === SUBTITLE_RENDERER_MODE.JASSUB) {
      this.assRenderer.notifySeek(timeSeconds);
    } else if (this._activeMode === SUBTITLE_RENDERER_MODE.DOM) {
      this.textRenderer.sync(timeSeconds);
    } else if (
      this._activeMode === SUBTITLE_RENDERER_MODE.PGS
      || this._activeMode === SUBTITLE_RENDERER_MODE.VOBSUB
    ) {
      this.bitmapRenderer?.sync(timeSeconds);
    }
  }

  /**
   * Synchronize active subtitle display to `mediaTimeSeconds`.
   * Intended to be driven from the player's `requestVideoFrameCallback` loop.
   * @param {number} mediaTimeSeconds
   */
  sync(mediaTimeSeconds) {
    if (this._destroyed || !Number.isFinite(mediaTimeSeconds)) return;
    this._lastMediaTime = mediaTimeSeconds;

    switch (this._activeMode) {
      case SUBTITLE_RENDERER_MODE.DOM:
        this.textRenderer.sync(mediaTimeSeconds);
        break;
      case SUBTITLE_RENDERER_MODE.PGS:
      case SUBTITLE_RENDERER_MODE.VOBSUB:
        this.bitmapRenderer?.sync(mediaTimeSeconds);
        break;
      case SUBTITLE_RENDERER_MODE.JASSUB:
        this.assRenderer.sync(mediaTimeSeconds);
        break;
      default:
        break;
    }
  }

  /**
   * Set subtitle timing delay in milliseconds (applies across Text, Bitmap, and ASS renderers).
   * @param {number} delayMs
   */
  setDelay(delayMs) {
    const parsed = Number(delayMs);
    this._delayMs = Number.isFinite(parsed) ? parsed : 0;
    this.textRenderer.setDelay(this._delayMs);
    this.bitmapRenderer?.setDelay(this._delayMs);
    this.assRenderer.setDelay(this._delayMs);
  }

  /**
   * Set subtitle size scale multiplier (`0.5..2.5`).
   * @param {number | null | undefined} scale
   */
  setScale(scale) {
    this._scale = scale == null || !Number.isFinite(Number(scale)) ? 1 : Number(scale);
    this.textRenderer.setScale(this._scale);
    this.bitmapRenderer?.setScale(this._scale);
  }

  /**
   * Set subtitle vertical bottom offset percentage (`null` or `12` restores CSS defaults).
   * @param {number | string | null | undefined} percent
   */
  setPosition(percent) {
    this._position = percent == null || percent === '' || percent === 'default'
      ? null
      : Number(percent);
    this.textRenderer.setPosition(this._position);
    this.bitmapRenderer?.setPosition(this._position);
  }

  /**
   * Get the currently active renderer mode (`SUBTITLE_RENDERER_MODE`).
   * @returns {string}
   */
  getActiveMode() {
    return this._activeMode;
  }

  /**
   * Get the currently active `SubtitleTrackInfo`, or `null` if subtitles are off.
   * @returns {import('../contracts.js').SubtitleTrackInfo | null}
   */
  getActiveTrack() {
    return this._activeTrack;
  }

  /**
   * Human-readable subtitle status string (for Stats for Nerds).
   * @returns {string}
   */
  getStatusText() {
    if (!this._activeTrack || this._activeMode === SUBTITLE_RENDERER_MODE.NONE) {
      return 'Off';
    }
    const modeLabel = {
      [SUBTITLE_RENDERER_MODE.DOM]: this._assFallbackToText ? 'DOM (ASS Fallback)' : 'DOM',
      [SUBTITLE_RENDERER_MODE.JASSUB]: 'JASSUB (WASM/WebGL)',
      [SUBTITLE_RENDERER_MODE.PGS]: 'PGS Bitmap Worker',
      [SUBTITLE_RENDERER_MODE.VOBSUB]: 'VobSub Bitmap Worker',
    }[this._activeMode] || this._activeMode;

    return `${this._activeTrack.label || this._activeTrack.name || 'Subtitle'} • ${modeLabel}`;
  }

  /**
   * Clear active subtitle rendering and cancel any in-flight track selection.
   */
  clear() {
    this._selectionId++;
    this._activeTrack = null;
    this._activeMode = SUBTITLE_RENDERER_MODE.NONE;
    this._assFallbackToText = false;
    this._assInitializing = false;
    this._earlyAssPackets.length = 0;
    this._bitmapInitializing = false;
    this._earlyBitmapPackets.length = 0;
    this._pendingTrackId = null;
    this._pendingTeardownPackets.length = 0;
    this._lastPacketGeneration = null;

    this.textRenderer.clear();
    this.bitmapRenderer?.clear();
    this.assRenderer.stop().catch(() => {});
  }

  /**
   * Permanently tear down all subtitle renderers, workers, caches, and observers.
   */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._selectionId++;
    this._activeTrack = null;
    this._activeMode = SUBTITLE_RENDERER_MODE.NONE;
    this._tracks = [];
    this._fonts = [];
    this._externalContentCache.clear();
    this._earlyBitmapPackets.length = 0;

    this.textRenderer.destroy();
    this.bitmapRenderer?.destroy();
    this.assRenderer.destroy().catch(() => {});

    this.video = null;
    this.textOverlay = null;
    this.pgsCanvas = null;
    this.assHost = null;
  }

  // --------------------------------------------------------------------------
  // Internal Activation Paths
  // --------------------------------------------------------------------------

  async _activateExternalTrack(track, format, token) {
    let content = this._externalContentCache.get(track.id);
    if (content === undefined && track.externalFile) {
      content = format === SUBTITLE_FORMAT.PGS
        ? await track.externalFile.arrayBuffer()
        : await track.externalFile.text();
      if (this._destroyed || token !== this._selectionId) return;
      this._externalContentCache.set(track.id, content);
    }

    if (content === undefined) {
      throw new Error(`External subtitle content missing for track "${track.id}"`);
    }

    if (format === SUBTITLE_FORMAT.PGS) {
      this._activeMode = SUBTITLE_RENDERER_MODE.PGS;
      const bitmapRenderer = await this._ensureBitmapRenderer();
      if (!bitmapRenderer || this._destroyed || token !== this._selectionId) return;
      await bitmapRenderer.loadSupBuffer(/** @type {ArrayBuffer} */ (content));
      if (this._destroyed || token !== this._selectionId) {
        bitmapRenderer.clear();
      }
      return;
    }

    if (format === SUBTITLE_FORMAT.ASS || format === SUBTITLE_FORMAT.SSA) {
      const textContent = String(content);
      try {
        this._activeMode = SUBTITLE_RENDERER_MODE.JASSUB;
        await this.assRenderer.loadFullContent(textContent, this._fonts);
        if (this._destroyed || token !== this._selectionId) {
          await this.assRenderer.stop();
        }
        return;
      } catch (err) {
        if (this._destroyed || token !== this._selectionId) return;
        console.warn('SubtitleManager: JASSUB unavailable, falling back to plain DOM cues', err);
        this._assFallbackToText = true;
        this._activeMode = SUBTITLE_RENDERER_MODE.DOM;
        const cues = parseAssToPlainCues(textContent);
        this.textRenderer.loadCues(cues);
        return;
      }
    }

    // SRT / WebVTT / plain text
    const cues = parseExternalTextSubtitle(String(content), format);
    if (this._destroyed || token !== this._selectionId) return;
    this._activeMode = SUBTITLE_RENDERER_MODE.DOM;
    this.textRenderer.loadCues(cues);
  }

  async _activateEmbeddedTrack(track, format, token) {
    if (format === SUBTITLE_FORMAT.PGS) {
      this._activeMode = SUBTITLE_RENDERER_MODE.PGS;
      this._bitmapInitializing = true;
      this._earlyBitmapPackets.length = 0;
      const bitmapRenderer = await this._ensureBitmapRenderer();
      this._bitmapInitializing = false;
      const buffered = this._earlyBitmapPackets.splice(0, this._earlyBitmapPackets.length);
      if (!bitmapRenderer || this._destroyed || token !== this._selectionId) return;
      bitmapRenderer.startStreamingPgs();
      for (let i = 0; i < buffered.length; i++) {
        bitmapRenderer.pushPacket(buffered[i]);
      }
      return;
    }

    if (format === SUBTITLE_FORMAT.VOBSUB) {
      this._activeMode = SUBTITLE_RENDERER_MODE.VOBSUB;
      this._bitmapInitializing = true;
      this._earlyBitmapPackets.length = 0;
      const bitmapRenderer = await this._ensureBitmapRenderer();
      this._bitmapInitializing = false;
      const buffered = this._earlyBitmapPackets.splice(0, this._earlyBitmapPackets.length);
      if (!bitmapRenderer || this._destroyed || token !== this._selectionId) return;
      bitmapRenderer.startStreamingVobSub(track.codecPrivate);
      for (let i = 0; i < buffered.length; i++) {
        bitmapRenderer.pushPacket(buffered[i]);
      }
      return;
    }

    if (format === SUBTITLE_FORMAT.ASS || format === SUBTITLE_FORMAT.SSA) {
      // Set JASSUB mode immediately so packets streamed during WASM startup buffer cleanly
      this._activeMode = SUBTITLE_RENDERER_MODE.JASSUB;
      this._assInitializing = true;
      this._earlyAssPackets.length = 0;
      try {
        await this.assRenderer.loadStreamingHeader(track.codecPrivate, format, this._fonts);
        this._assInitializing = false;
        this._earlyAssPackets.length = 0;
        if (this._destroyed || token !== this._selectionId) {
          await this.assRenderer.stop();
        }
        return;
      } catch (err) {
        this._assInitializing = false;
        const buffered = this._earlyAssPackets.splice(0, this._earlyAssPackets.length);
        if (this._destroyed || token !== this._selectionId) return;
        console.warn('SubtitleManager: JASSUB streaming init failed, falling back to DOM text', err);
        this._assFallbackToText = true;
        this._activeMode = SUBTITLE_RENDERER_MODE.DOM;
        this.textRenderer.startStreaming();
        for (let i = 0; i < buffered.length; i++) {
          const text = decodePacketText(buffered[i].data);
          const cue = parseStreamingAssPacketToPlainCue(text, buffered[i].pts, buffered[i].duration);
          if (cue) this.textRenderer.pushCue(cue);
        }
        return;
      }
    }

    // Embedded SRT / WebVTT / TX3G / plain text
    this._activeMode = SUBTITLE_RENDERER_MODE.DOM;
    this.textRenderer.startStreaming();
  }

  _applySettingsToActiveRenderer() {
    this.textRenderer.setDelay(this._delayMs);
    this.textRenderer.setScale(this._scale);
    this.textRenderer.setPosition(this._position);
    this.bitmapRenderer?.setDelay(this._delayMs);
    this.bitmapRenderer?.setScale(this._scale);
    this.bitmapRenderer?.setPosition(this._position);
    this.assRenderer.setDelay(this._delayMs);
  }

  _syncCurrentTime() {
    const t = Number.isFinite(this._lastMediaTime)
      ? this._lastMediaTime
      : (!this._isCustomClock && Number.isFinite(this.video?.currentTime) ? this.video.currentTime : 0);
    if (Number.isFinite(t)) {
      this.sync(t);
    }
  }
}
