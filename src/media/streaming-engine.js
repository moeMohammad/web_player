/**
 * Unified 4-Tier Media Streaming Engine Facade:
 * - Tier 0: Direct native `<video>` playback
 * - Tier 1: Streaming fMP4 MSE / iOS ManagedMediaSource (with Hybrid WASM Audio)
 * - Tier 2: WebCodecs hardware video decode + GPU shader renderer + Lossless PCM AudioWorklet
 * - Tier 3: Multi-threaded SIMD LGPL WASM software video decode (Hi10P, HEVC, AV1, MPEG-2, VC-1, etc.)
 *
 * Orchestrates `media-worker.js`, `capabilities.js`, serialized `SourceBuffer`
 * queues with byte-budgeted sliding-window eviction, lazy `WebCodecsEngine`,
 * seamless audio track switching, instant seeking, frame stepping, and MKV
 * subtitle packet streaming.
 */

import {
  AUDIO_PIPELINE,
  ERROR_CODE,
  GPU_BACKEND,
  MEDIA_WORKER_CMD,
  MEDIA_WORKER_EVENT,
  MSE_DEFAULTS,
  PLAYBACK_TIER,
  STATUS_LEVEL,
  VIDEO_PIPELINE,
  formatChannelLayout,
} from '../contracts.js';

import {
  annotateAudioTracksForBrowser,
  detectBrowserCapabilities,
  planPlayback,
  queryMediaCapabilities,
  resolveWasmVideoCodec,
} from './capabilities.js';

// ============================================================================
// Pure TimeRanges Helpers
// ============================================================================

/**
 * Find the end of the buffered TimeRange covering `time` (with small tolerance).
 * Returns `time` if `time` is not inside any buffered range.
 *
 * @param {TimeRanges | null | undefined} buffered
 * @param {number} time
 * @param {number} [tolerance=0.25]
 * @returns {number}
 */
export function findBufferedEnd(buffered, time, tolerance = 0.25) {
  if (!buffered || buffered.length === 0 || !Number.isFinite(time)) {
    return Number.isFinite(time) ? time : 0;
  }
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (time >= start - tolerance && time <= end + tolerance) {
      return Math.max(time, end);
    }
  }
  return time;
}

/**
 * Return `true` if `time` is buffered inside `buffered` with at least `minAhead` seconds available.
 * @param {TimeRanges | null | undefined} buffered
 * @param {number} time
 * @param {number} [minAhead=0.1]
 * @returns {boolean}
 */
export function isTimeBuffered(buffered, time, minAhead = 0.1) {
  if (!buffered || buffered.length === 0 || !Number.isFinite(time)) return false;
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (time >= start - 0.15 && time <= end - minAhead) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Serialized, Byte-Budgeted, Leak-Free SourceBufferQueue
// ============================================================================

export class SourceBufferQueue {
  /**
   * @param {{
   *   sourceBuffer: SourceBuffer,
   *   mediaSource: MediaSource,
   *   kind: 'video' | 'audio',
   *   mimeType: string,
   *   maxBytes: number,
   *   getCurrentTime: () => number,
   *   onQuotaError?: (err: Error) => void,
   *   onError?: (err: Error) => void,
   *   onIdle?: () => void
   * }} options
   */
  constructor(options) {
    this.sb = options.sourceBuffer;
    this.mediaSource = options.mediaSource;
    this.kind = options.kind;
    this.mimeType = options.mimeType;
    this.maxBytes = options.maxBytes;
    this.getCurrentTime = options.getCurrentTime;
    this.onQuotaError = options.onQuotaError || null;
    this.onError = options.onError || null;
    this.onIdle = options.onIdle || null;

    this.queue = [];
    this.processing = false;
    this.disposed = false;
    this.generation = 0;

    /** @type {Array<{ start: number, end: number, bytes: number }>} */
    this.segments = [];
    this.trackedBytes = 0;

    this._onBufferedChange = () => {
      this._reconcileTrackedSegments();
    };
    if (this.sb && typeof this.sb.addEventListener === 'function') {
      try {
        this.sb.addEventListener('bufferedchange', this._onBufferedChange);
      } catch {
        // Older MSE implementations do not support bufferedchange
      }
    }
  }

  isOpen() {
    if (this.disposed || !this.sb || !this.mediaSource) return false;
    const rs = this.mediaSource.readyState;
    return rs === 'open' || rs === 'ended';
  }

  /**
   * Enqueue an init segment (`ftyp+moov`) or media segment (`moof+mdat`).
   * @param {Uint8Array | ArrayBuffer} data
   * @param {{ isInit?: boolean, startTime?: number, endTime?: number, generation?: number }} [meta]
   */
  enqueueAppend(data, meta = {}) {
    if (this.disposed) return;
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.queue.push({
      type: 'append',
      bytes,
      isInit: Boolean(meta.isInit),
      startTime: Number.isFinite(meta.startTime) ? meta.startTime : 0,
      endTime: Number.isFinite(meta.endTime) ? meta.endTime : 0,
      generation: meta.generation ?? this.generation,
    });
    this._kick();
  }

  /**
   * Drop all queued operations for older generations and execute an abort + full
   * range clear (and optional `changeType` for audio track switching).
   *
   * @param {{ newGeneration: number, changeMimeType?: string | null }} opts
   * @returns {Promise<void>}
   */
  resetForSeekOrSwitch({ newGeneration, changeMimeType = null }) {
    this.generation = newGeneration;
    this.queue = [];
    return new Promise((resolve) => {
      if (this.disposed) {
        resolve();
        return;
      }
      this.queue.push({
        type: 'reset',
        generation: newGeneration,
        changeMimeType,
        resolve,
      });
      this._kick();
    });
  }

  /**
   * Wait for all currently queued operations to finish.
   * @returns {Promise<void>}
   */
  whenIdle() {
    if (!this.processing && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push({
        type: 'barrier',
        generation: this.generation,
        resolve,
      });
      this._kick();
    });
  }

  dispose() {
    this.disposed = true;
    const pending = this.queue;
    this.queue = [];
    for (const item of pending) {
      if (typeof item.resolve === 'function') item.resolve();
    }
    if (this.sb && typeof this.sb.removeEventListener === 'function') {
      try {
        this.sb.removeEventListener('bufferedchange', this._onBufferedChange);
      } catch {
        // ignore
      }
    }
    this.segments = [];
    this.trackedBytes = 0;
  }

  _kick() {
    if (this.processing || this.disposed) return;
    this.processing = true;
    this._drain().finally(() => {
      this.processing = false;
      if (!this.disposed && this.queue.length > 0) {
        this._kick();
      } else if (!this.disposed && this.onIdle) {
        this.onIdle();
      }
    });
  }

  async _drain() {
    while (!this.disposed && this.queue.length > 0) {
      const task = this.queue.shift();
      if (!task) continue;

      if (task.type === 'barrier') {
        task.resolve();
        continue;
      }

      if (task.type === 'reset') {
        try {
          await this._execReset(task.changeMimeType);
        } catch (err) {
          if (!this.disposed && this.onError) this.onError(err);
        } finally {
          task.resolve();
        }
        continue;
      }

      // Discard stale appends from superseded seek/audio generations
      if (task.generation !== this.generation) {
        continue;
      }

      if (task.type === 'append') {
        try {
          await this._execAppendWithEviction(task);
        } catch (err) {
          if (!this.disposed) {
            if (err?.name === 'QuotaExceededError' && this.onQuotaError) {
              this.onQuotaError(err);
            } else if (this.onError) {
              this.onError(err);
            }
          }
        }
      }
    }
  }

  _waitUntilNotUpdating() {
    if (!this.sb || !this.sb.updating) return Promise.resolve();
    return new Promise((resolve) => {
      const sb = this.sb;
      const cleanup = () => {
        sb.removeEventListener('updateend', onDone);
        sb.removeEventListener('error', onDone);
        sb.removeEventListener('abort', onDone);
      };
      const onDone = () => {
        cleanup();
        resolve();
      };
      sb.addEventListener('updateend', onDone);
      sb.addEventListener('error', onDone);
      sb.addEventListener('abort', onDone);
    });
  }

  /**
   * Execute an asynchronous SourceBuffer mutation (`appendBuffer` or `remove`)
   * with strict `updating` synchronization and ZERO listener leaks if the
   * SourceBuffer method throws synchronously.
   */
  async _runSbMutation(fn) {
    if (!this.isOpen()) return;
    await this._waitUntilNotUpdating();
    if (!this.isOpen()) return;

    const sb = this.sb;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        sb.removeEventListener('updateend', onEnd);
        sb.removeEventListener('error', onErr);
        sb.removeEventListener('abort', onAbort);
      };
      const onEnd = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      const onErr = (ev) => {
        cleanup();
        reject(ev?.error || new Error(`SourceBuffer (${this.kind}) mutation error`));
      };

      sb.addEventListener('updateend', onEnd);
      sb.addEventListener('error', onErr);
      sb.addEventListener('abort', onAbort);

      try {
        fn(sb);
      } catch (syncErr) {
        cleanup();
        reject(syncErr);
      }
    });
  }

  async _execReset(changeMimeType) {
    if (!this.isOpen()) return;

    // W3C MSE spec: SourceBuffer.abort() is only valid when readyState === 'open'
    // (remove/appendBuffer/changeType are legal in 'ended' and reopen MediaSource)
    if (this.mediaSource.readyState === 'open') {
      try {
        if (this.sb.updating) {
          this.sb.abort();
          await this._waitUntilNotUpdating();
        } else {
          this.sb.abort();
        }
      } catch {
        await this._waitUntilNotUpdating();
      }
    } else {
      await this._waitUntilNotUpdating();
    }

    if (!this.isOpen()) return;

    // Remove all buffered ranges cleanly
    const buffered = this.sb.buffered;
    if (buffered && buffered.length > 0) {
      const start = buffered.start(0);
      const end = buffered.end(buffered.length - 1);
      if (end > start) {
        try {
          await this._runSbMutation((sb) => sb.remove(start, end + 0.5));
        } catch {
          // Best-effort clear
        }
      }
    }

    this.segments = [];
    this.trackedBytes = 0;

    if (changeMimeType && changeMimeType !== this.mimeType && this.isOpen()) {
      if (typeof this.sb.changeType === 'function') {
        await this._waitUntilNotUpdating();
        if (this.isOpen()) {
          this.sb.changeType(changeMimeType);
          this.mimeType = changeMimeType;
        }
      }
    }
  }

  async _evictBehind(cutoffTime) {
    if (!this.isOpen() || !Number.isFinite(cutoffTime) || cutoffTime <= 0.5) return false;
    const buffered = this.sb.buffered;
    if (!buffered || buffered.length === 0) return false;

    const rangeStart = buffered.start(0);
    if (rangeStart >= cutoffTime - 0.5) return false;

    const removeEnd = Math.min(cutoffTime, buffered.end(buffered.length - 1));
    if (removeEnd <= rangeStart + 0.1) return false;

    await this._runSbMutation((sb) => sb.remove(rangeStart, removeEnd));
    this._pruneTrackedSegments(rangeStart, removeEnd);
    return true;
  }

  async _evictAhead(keepUntilTime) {
    if (!this.isOpen() || !Number.isFinite(keepUntilTime)) return false;
    const buffered = this.sb.buffered;
    if (!buffered || buffered.length === 0) return false;

    const rangeEnd = buffered.end(buffered.length - 1);
    if (rangeEnd <= keepUntilTime + 2) return false;

    await this._runSbMutation((sb) => sb.remove(keepUntilTime, rangeEnd + 0.5));
    this._pruneTrackedSegments(keepUntilTime, rangeEnd + 0.5);
    return true;
  }

  _pruneTrackedSegments(removeStart, removeEnd) {
    const remaining = [];
    let bytes = 0;
    for (const seg of this.segments) {
      if (seg.end <= removeStart || seg.start >= removeEnd) {
        remaining.push(seg);
        bytes += seg.bytes;
      } else if (seg.start < removeStart && seg.end > removeEnd) {
        const span = Math.max(0.001, seg.end - seg.start);
        const keptFraction = ((removeStart - seg.start) + (seg.end - removeEnd)) / span;
        const keptBytes = Math.round(seg.bytes * Math.max(0, Math.min(1, keptFraction)));
        remaining.push({ start: seg.start, end: seg.end, bytes: keptBytes });
        bytes += keptBytes;
      } else if (seg.start < removeStart) {
        const span = Math.max(0.001, seg.end - seg.start);
        const keptBytes = Math.round(seg.bytes * ((removeStart - seg.start) / span));
        remaining.push({ start: seg.start, end: removeStart, bytes: keptBytes });
        bytes += keptBytes;
      } else if (seg.end > removeEnd) {
        const span = Math.max(0.001, seg.end - seg.start);
        const keptBytes = Math.round(seg.bytes * ((seg.end - removeEnd) / span));
        remaining.push({ start: removeEnd, end: seg.end, bytes: keptBytes });
        bytes += keptBytes;
      }
    }
    this.segments = remaining;
    this.trackedBytes = bytes;
  }

  _reconcileTrackedSegments() {
    if (!this.sb) return;
    let buffered;
    try {
      buffered = this.sb.buffered;
    } catch {
      return;
    }
    if (!buffered || buffered.length === 0) {
      this.segments = [];
      this.trackedBytes = 0;
      return;
    }
    const minStart = buffered.start(0);
    const maxEnd = buffered.end(buffered.length - 1);
    const kept = [];
    let total = 0;
    for (const seg of this.segments) {
      if (seg.end >= minStart - 0.5 && seg.start <= maxEnd + 0.5) {
        kept.push(seg);
        total += seg.bytes;
      }
    }
    this.segments = kept;
    this.trackedBytes = total;
  }

  async _execAppendWithEviction(task) {
    if (!this.isOpen() || task.generation !== this.generation) return;

    const currentTime = this.getCurrentTime();
    const incomingBytes = task.bytes.byteLength;

    // Proactive byte-budget sliding-window eviction before appending media fragments
    if (!task.isInit && this.trackedBytes + incomingBytes > this.maxBytes) {
      const cutoff = Math.max(0, currentTime - MSE_DEFAULTS.BACK_BUFFER_RETENTION_SEC);
      await this._evictBehind(cutoff);
      if (!this.isOpen() || task.generation !== this.generation) return;
    }

    // Attempt append with progressive QuotaExceededError shrink-and-retry.
    // Never evict forward ranges before `task.endTime + 1` to avoid punching permanent gaps!
    const minForwardEvict = !task.isInit && Number.isFinite(task.endTime) && task.endTime > 0
      ? task.endTime + 1
      : Infinity;
    const retryStrategies = [
      async () => {
        await this._evictBehind(Math.max(0, this.getCurrentTime() - 5));
      },
      async () => {
        const t = this.getCurrentTime();
        await this._evictBehind(Math.max(0, t - 1));
        if (Number.isFinite(minForwardEvict)) {
          await this._evictAhead(Math.max(t + 20, minForwardEvict));
        }
      },
      async () => {
        const t = this.getCurrentTime();
        await this._evictBehind(Math.max(0, t - 0.5));
        if (Number.isFinite(minForwardEvict)) {
          await this._evictAhead(Math.max(t + 10, minForwardEvict));
        }
      },
    ];

    for (let attempt = 0; attempt <= retryStrategies.length; attempt++) {
      if (!this.isOpen() || task.generation !== this.generation) return;
      try {
        await this._runSbMutation((sb) => sb.appendBuffer(task.bytes));
        if (!task.isInit) {
          this.segments.push({
            start: task.startTime,
            end: Math.max(task.startTime, task.endTime),
            bytes: incomingBytes,
          });
          this.trackedBytes += incomingBytes;
        }
        return;
      } catch (err) {
        if (err?.name === 'QuotaExceededError' && attempt < retryStrategies.length) {
          try {
            await retryStrategies[attempt]();
          } catch {
            // Continue to next eviction strategy
          }
          continue;
        }
        throw err;
      }
    }
  }
}

// ============================================================================
// StreamingEngine Main Class
// ============================================================================

export class StreamingEngine {
  /**
   * @param {HTMLVideoElement} videoElement
   * @param {{
   *   gpuRenderer?: any,
   *   gpuRendererFactory?: (() => Promise<any> | any) | null,
   *   onStatus?: (status: { level: string, message: string, code?: string | null }) => void,
   *   onProgress?: (progress: { stage: string, ratio?: number }) => void,
   *   onSubtitlePacket?: (packet: import('../contracts.js').SubtitlePacket) => void,
   *   onStats?: (stats: import('../contracts.js').EngineStats) => void,
   *   onTracksUpdated?: (info: { probe: any, plan: any, tier: string }) => void,
   *   onTimeUpdate?: (timeSec: number) => void,
   *   onPlayStateChange?: (paused: boolean) => void,
   *   onEnded?: () => void,
   *   onBufferingChange?: (buffering: boolean) => void,
   *   onError?: (err: { code: string, message: string, plan?: any, probe?: any }) => void
   * }} [callbacks]
   */
  constructor(videoElement, callbacks = {}) {
    this.video = videoElement;
    this.callbacks = callbacks || {};

    this._worker = null;
    this._caps = null;
    this._file = null;
    this._probe = null;
    this._plan = null;
    this._tier = PLAYBACK_TIER.UNSUPPORTED;
    this._decodingInfo = null;

    // Phase 3 unified Tier 2/3 state
    this._gpuRenderer = callbacks?.gpuRenderer || null;
    this._gpuRendererFactory = typeof callbacks?.gpuRendererFactory === 'function'
      ? callbacks.gpuRendererFactory
      : null;
    this._webCodecsEngine = null;
    this._preferredEngine = 'auto';
    this._volume = Number.isFinite(videoElement?.volume) ? videoElement.volume : 1;
    this._muted = Boolean(videoElement?.muted);
    this._playbackRate = Number.isFinite(videoElement?.playbackRate) && videoElement.playbackRate > 0
      ? videoElement.playbackRate
      : 1;
    this._audioDsp = null;

    this._loadId = 0;
    this._streamId = 0;
    this._streamGeneration = 0;
    this._audioGeneration = 0;
    this._subtitleGeneration = 0;
    this._requestCounter = 0;
    this._pendingRequests = new Map();

    // Direct Tier 0 resources
    this._directBlobUrl = null;

    // Tier 1 MSE / ManagedMediaSource resources
    this._mediaSource = null;
    this._mseObjectUrl = null;
    this._useManagedMediaSource = false;
    this._mmsStreamingAllowed = true;
    /** @type {SourceBufferQueue | null} */
    this._videoQueue = null;
    /** @type {SourceBufferQueue | null} */
    this._audioQueue = null;

    this._videoEof = false;
    this._audioEof = false;
    this._endOfStreamCalled = false;
    this._videoPullRequestedTarget = -Infinity;
    this._audioPullRequestedTarget = -Infinity;

    // Subtitle streaming state (works across all 4 tiers)
    this._activeSubtitleTrackId = null;
    this._lastSubtitleWindowTarget = -Infinity;

    // Serialized seek state
    this._seekInProgress = false;
    this._queuedSeekTime = null;
    this._pendingInitialStartTime = null;
    this._needsInitialAlign = false;

    // Bound event listeners
    this._boundVideoListeners = null;
    this._boundMsListeners = null;
    this._destroyed = false;
  }

  // --------------------------------------------------------------------------
  // Public Getters & Unified 4-Tier Control Facade
  // --------------------------------------------------------------------------

  setGpuRenderer(gpuRenderer) {
    this._gpuRenderer = gpuRenderer || null;
  }

  /**
   * Register a lazy async factory that creates/initializes `GpuVideoRenderer`
   * on demand when entering Tier 2/3, keeping `gpu-renderer.js` out of the
   * main entry bundle for default Tier 0/1 playback.
   *
   * @param {(() => Promise<any> | any) | null} factoryFn
   */
  setGpuRendererFactory(factoryFn) {
    this._gpuRendererFactory = typeof factoryFn === 'function' ? factoryFn : null;
  }

  getGpuRenderer() {
    return this._gpuRenderer;
  }

  getEngineMode() {
    return this._preferredEngine;
  }

  /**
   * Returns `true` when playback is driven by Tier 2 (`WEBCODECS_GPU`) or
   * Tier 3 (`WASM_SW_VIDEO`) custom clock + GPU canvas rather than `<video>`.
   * @returns {boolean}
   */
  isCustomClockTier() {
    return this._tier === PLAYBACK_TIER.WEBCODECS_GPU || this._tier === PLAYBACK_TIER.WASM_SW_VIDEO;
  }

  async play() {
    if (this._destroyed) return;
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      await this._webCodecsEngine.play();
      return;
    }
    if (this.video) {
      await this.video.play();
    }
  }

  pause() {
    if (this._destroyed) return;
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      this._webCodecsEngine.pause();
      return;
    }
    if (this.video) {
      this.video.pause();
    }
  }

  isPaused() {
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      return this._webCodecsEngine.isPaused();
    }
    return Boolean(!this.video || this.video.paused);
  }

  getCurrentTime() {
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      return this._webCodecsEngine.getCurrentTime();
    }
    return Number.isFinite(this.video?.currentTime) ? this.video.currentTime : 0;
  }

  getDuration() {
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      const d = this._webCodecsEngine.getDuration();
      return Number.isFinite(d) && d > 0 ? d : (this._probe?.duration || 0);
    }
    const vd = this.video?.duration;
    if (Number.isFinite(vd) && vd > 0) return vd;
    return Number.isFinite(this._probe?.duration) && this._probe.duration > 0 ? this._probe.duration : 0;
  }

  async seek(timeSeconds) {
    if (this._destroyed) return;
    const dur = this.getDuration();
    const clamped = Math.max(
      0,
      dur > 0 ? Math.min(dur, Number.isFinite(timeSeconds) ? timeSeconds : 0) : Math.max(0, Number.isFinite(timeSeconds) ? timeSeconds : 0),
    );

    if (this.isCustomClockTier() && this._webCodecsEngine) {
      if (this._activeSubtitleTrackId != null && this._worker) {
        this._subtitleGeneration += 1;
        this._lastSubtitleWindowTarget = clamped + 90;
        this._worker.postMessage({
          type: MEDIA_WORKER_CMD.SEEK_SUBTITLES,
          time: clamped,
          generation: this._subtitleGeneration,
        });
      }
      await this._webCodecsEngine.seek(clamped);
      return;
    }

    if (this.video) {
      try {
        this.video.currentTime = clamped;
      } catch {
        // Ignore seek before metadata ready
      }
    }
  }

  /**
   * Frame-accurate step (`+1` next frame, `-1` previous frame) across all 4 tiers.
   * @param {1 | -1} direction
   * @returns {Promise<number>}
   */
  async stepFrame(direction) {
    if (this._destroyed) return 0;
    const dir = direction < 0 ? -1 : 1;

    if (this.isCustomClockTier() && this._webCodecsEngine) {
      const nextPts = await this._webCodecsEngine.stepFrame(dir);
      if (this._activeSubtitleTrackId != null && this._worker) {
        this._subtitleGeneration += 1;
        this._lastSubtitleWindowTarget = nextPts + 90;
        this._worker.postMessage({
          type: MEDIA_WORKER_CMD.SEEK_SUBTITLES,
          time: nextPts,
          generation: this._subtitleGeneration,
        });
      }
      return nextPts;
    }

    // Tier 0 / Tier 1 `<video>` frame step
    if (!this.video) return 0;
    this.video.pause();
    const activeVideo = this._probe?.videoTracks?.find((t) => t.id === this._plan?.videoTrackId)
      || this._probe?.videoTracks?.[0]
      || null;
    const fps = Number.isFinite(activeVideo?.fps) && activeVideo.fps > 0 && activeVideo.fps < 240
      ? activeVideo.fps
      : 24;
    const stepSec = 1 / fps;
    const cur = this.getCurrentTime();
    const dur = this.getDuration();
    const nextTime = Math.max(0, dur > 0 ? Math.min(dur, cur + dir * stepSec) : Math.max(0, cur + dir * stepSec));
    try {
      this.video.currentTime = nextTime;
    } catch {
      // ignore
    }
    return nextTime;
  }

  setVolume(volume) {
    const v = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    this._volume = v;
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      this._webCodecsEngine.setVolume(v);
    } else if (this.video) {
      this.video.volume = v;
    }
  }

  setMuted(muted) {
    const m = Boolean(muted);
    this._muted = m;
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      this._webCodecsEngine.setMuted(m);
    } else if (this.video) {
      this.video.muted = m;
    }
  }

  setPlaybackRate(rate) {
    const r = Math.max(0.25, Math.min(4, Number.isFinite(rate) ? rate : 1));
    this._playbackRate = r;
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      this._webCodecsEngine.setPlaybackRate(r);
    } else if (this.video) {
      this.video.playbackRate = r;
    }
  }

  setAudioDsp(dsp) {
    this._audioDsp = dsp || null;
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      this._webCodecsEngine.setAudioDsp(this._audioDsp);
    }
  }

  rerenderCurrentFrame() {
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      this._webCodecsEngine.rerenderCurrentFrame();
    }
  }

  getProbe() {
    return this._probe;
  }

  getPlan() {
    return this._plan;
  }

  getCurrentTier() {
    return this._tier;
  }

  /**
   * Build an `EngineStats` snapshot aligned with `src/contracts.js` across all 4 tiers.
   * @returns {import('../contracts.js').EngineStats & { clockDriftMs?: number }}
   */
  getStats() {
    const probe = this._probe;
    const plan = this._plan;
    const video = this.video;
    const wcStats = this.isCustomClockTier() && this._webCodecsEngine
      ? this._webCodecsEngine.getStats()
      : null;

    const videoTrack = probe?.videoTracks?.find((t) => t.id === plan?.videoTrackId)
      || probe?.videoTracks?.[0]
      || null;
    const audioTrack = probe?.audioTracks?.find((t) => t.id === plan?.audioTrackId)
      || probe?.audioTracks?.[0]
      || null;

    let tierLabel = 'Idle';
    if (this._tier === PLAYBACK_TIER.DIRECT) {
      tierLabel = 'Tier 0 (Direct)';
    } else if (this._tier === PLAYBACK_TIER.MSE_REMUX) {
      tierLabel = this._useManagedMediaSource ? 'Tier 1 (ManagedMediaSource)' : 'Tier 1 (MSE fMP4)';
    } else if (this._tier === PLAYBACK_TIER.WEBCODECS_GPU) {
      tierLabel = 'Tier 2 (WebCodecs GPU)';
    } else if (this._tier === PLAYBACK_TIER.WASM_SW_VIDEO) {
      tierLabel = 'Tier 3 (WASM SW Video)';
    } else if (probe) {
      tierLabel = 'Unsupported';
    }

    let videoCodecStr = 'None';
    if (videoTrack) {
      const name = (videoTrack.codec || videoTrack.internalCodecId || 'unknown').toString().toUpperCase();
      videoCodecStr = videoTrack.codecString ? `${name} (${videoTrack.codecString})` : name;
    }

    let decodeMode = 'N/A';
    if (this._tier === PLAYBACK_TIER.DIRECT) {
      decodeMode = 'Native Direct';
    } else if (this._tier === PLAYBACK_TIER.MSE_REMUX) {
      const hwHint = this._decodingInfo?.powerEfficient ? 'Hardware' : 'MSE';
      decodeMode = `${hwHint} (fMP4 Copy)`;
    } else if (this._tier === PLAYBACK_TIER.WEBCODECS_GPU) {
      decodeMode = 'Hardware (WebCodecs GPU)';
    } else if (this._tier === PLAYBACK_TIER.WASM_SW_VIDEO) {
      const threads = wcStats?.wasmThreads || 1;
      const simdTag = wcStats?.wasmSimd ? ', SIMD' : '';
      decodeMode = `Software WASM (${threads}T${simdTag})`;
    }

    let resolutionStr = 'Audio Only';
    if (videoTrack && videoTrack.codedWidth > 0) {
      const dims = `${videoTrack.codedWidth}x${videoTrack.codedHeight}`;
      const fpsStr = videoTrack.fps ? ` @ ${videoTrack.fps} fps` : '';
      let hdrTag = '';
      if (videoTrack.colorSpace?.hdrFormat === 'dolby-vision') {
        const p = probe?.dolbyVision?.profile;
        hdrTag = p ? ` (Dolby Vision P${p})` : ' (Dolby Vision)';
      } else if (videoTrack.colorSpace?.hdrFormat === 'hdr10') {
        hdrTag = ' (HDR10)';
      } else if (videoTrack.colorSpace?.hdrFormat === 'hlg') {
        hdrTag = ' (HLG)';
      }
      resolutionStr = `${dims}${fpsStr}${hdrTag}`;
    }

    let audioPipelineStr = 'None';
    if (audioTrack && plan) {
      const srcCodec = (audioTrack.codec || 'unknown').toUpperCase();
      const srcLayout = formatChannelLayout(audioTrack.channels);
      if (plan.audioPipeline === AUDIO_PIPELINE.NATIVE) {
        audioPipelineStr = `${srcCodec} ${srcLayout} (Native)`.trim();
      } else if (plan.audioPipeline === AUDIO_PIPELINE.FMP4_COPY) {
        audioPipelineStr = `${srcCodec} ${srcLayout} (MSE Copy)`.trim();
      } else if (plan.audioPipeline === AUDIO_PIPELINE.HYBRID_AAC || plan.audioPipeline === AUDIO_PIPELINE.HYBRID_OPUS) {
        const tgtCodec = (plan.audioTargetCodec || 'aac').toUpperCase();
        const tgtLayout = formatChannelLayout(plan.audioTargetChannels || 2);
        const encTag = plan.requiresWasmAacEncoder ? 'WASM' : 'WebCodecs';
        audioPipelineStr = `${srcCodec} ${srcLayout} → ${tgtCodec} ${tgtLayout} (Hybrid ${encTag})`;
      } else if (plan.audioPipeline === AUDIO_PIPELINE.AUDIOWORKLET_PCM) {
        const tgtLayout = formatChannelLayout(wcStats?.audioChannels || plan.audioWorkletChannels || 2);
        const transport = wcStats?.audioTransport || (this._caps?.crossOriginIsolated ? 'SAB' : 'Port');
        audioPipelineStr = `${srcCodec} ${srcLayout} → PCM ${tgtLayout} (AudioWorklet ${transport})`;
      } else if (plan.audioPipeline === AUDIO_PIPELINE.UNSUPPORTED) {
        audioPipelineStr = `${srcCodec} (Unsupported)`;
      }
    }

    let droppedFrames = 0;
    let totalFrames = 0;
    let bufferAheadSec = 0;
    let bufferedBytes = 0;
    if (wcStats) {
      droppedFrames = wcStats.droppedFrames || 0;
      totalFrames = wcStats.totalFrames || 0;
      bufferAheadSec = wcStats.bufferAheadSec || 0;
      bufferedBytes = wcStats.bufferedBytes || 0;
    } else {
      if (video && typeof video.getVideoPlaybackQuality === 'function') {
        const q = video.getVideoPlaybackQuality();
        droppedFrames = q?.droppedVideoFrames || 0;
        totalFrames = q?.totalVideoFrames || 0;
      }
      const currentTime = Number.isFinite(video?.currentTime) ? video.currentTime : 0;
      const bufferedEnd = findBufferedEnd(video?.buffered, currentTime);
      bufferAheadSec = Math.max(0, Math.round((bufferedEnd - currentTime) * 100) / 100);
      bufferedBytes = (this._videoQueue?.trackedBytes || 0) + (this._audioQueue?.trackedBytes || 0);
    }

    const activeSubTrack = this._activeSubtitleTrackId
      ? probe?.subtitleTracks?.find((t) => t.id === this._activeSubtitleTrackId)
      : null;

    const boostPercent = Number.isFinite(this._audioDsp?.boostPercent) ? this._audioDsp.boostPercent : 100;

    return {
      tier: tierLabel,
      container: (probe?.container || 'unknown').toUpperCase(),
      videoCodec: videoCodecStr,
      decodeMode,
      resolution: resolutionStr,
      droppedFrames,
      totalFrames,
      bufferAheadSec,
      bufferedBytes,
      audioPipeline: audioPipelineStr,
      subtitleStatus: activeSubTrack ? activeSubTrack.label : 'Off',
      playbackRate: wcStats ? wcStats.playbackRate : (video?.playbackRate || this._playbackRate || 1),
      audioBoost: Math.round(boostPercent) / 100,
      crossOriginIsolated: Boolean(this._caps?.crossOriginIsolated),
      managedMediaSource: this._useManagedMediaSource,
      gpuBackend: wcStats?.gpuBackend || this._gpuRenderer?.getBackend?.() || GPU_BACKEND.NONE,
      wasmThreads: wcStats?.wasmThreads || 0,
      clockDriftMs: wcStats?.clockDriftMs || 0,
    };
  }

  // --------------------------------------------------------------------------
  // Public Lifecycle & Control Methods
  // --------------------------------------------------------------------------

  /**
   * Load and probe a local media `File`, compute the optimal 4-tier playback
   * plan, and start playback readiness.
   *
   * @param {File} file
   * @param {{
   *   videoTrackId?: number | null,
   *   audioTrackId?: number | null,
   *   subtitleTrackId?: string | number | null,
   *   forceMse?: boolean,
   *   startTime?: number,
   *   preferredEngine?: 'auto' | 'native' | 'webcodecs' | 'wasm',
   *   audioDsp?: import('../contracts.js').AudioDspSettings | null,
   *   videoFilters?: import('../contracts.js').VideoFilterSettings | null,
   *   volume?: number,
   *   muted?: boolean,
   *   playbackRate?: number
   * }} [opts]
   * @returns {Promise<{ probe: any, plan: any, tier: string }>}
   */
  async loadFile(file, opts = {}) {
    if (this._destroyed) {
      throw new Error('StreamingEngine has been destroyed.');
    }

    if (opts.preferredEngine) {
      this._preferredEngine = opts.preferredEngine;
    }
    if (opts.audioDsp !== undefined) {
      this._audioDsp = opts.audioDsp;
    }
    if (Number.isFinite(opts.volume)) this._volume = opts.volume;
    if (typeof opts.muted === 'boolean') this._muted = opts.muted;
    if (Number.isFinite(opts.playbackRate) && opts.playbackRate > 0) this._playbackRate = opts.playbackRate;

    const loadId = ++this._loadId;
    await this._resetMediaSession();
    if (loadId !== this._loadId || this._destroyed) {
      return { probe: null, plan: null, tier: PLAYBACK_TIER.UNSUPPORTED };
    }

    this._file = file;
    this._emitProgress('probing', 0.1);

    if (!this._caps) {
      this._caps = await detectBrowserCapabilities();
      if (loadId !== this._loadId || this._destroyed) {
        return { probe: null, plan: null, tier: PLAYBACK_TIER.UNSUPPORTED };
      }
    }

    this._ensureWorker();

    // Probe file metadata, tracks, subtitles, chapters, cues, fonts (<10 ms)
    let probe;
    try {
      probe = await this._sendWorkerRequest(MEDIA_WORKER_CMD.PROBE, { file });
    } catch (err) {
      if (loadId !== this._loadId || this._destroyed) {
        return { probe: null, plan: null, tier: PLAYBACK_TIER.UNSUPPORTED };
      }
      this._emitError(ERROR_CODE.UNSUPPORTED_FORMAT, `Could not parse media file: ${err?.message || err}`);
      throw err;
    }

    if (loadId !== this._loadId || this._destroyed) {
      return { probe: null, plan: null, tier: PLAYBACK_TIER.UNSUPPORTED };
    }

    // Annotate browser-specific MP4 pass-through vs WASM decode flags on audio tracks
    probe.audioTracks = annotateAudioTracksForBrowser(probe.audioTracks, this._caps);
    this._probe = probe;

    const effectiveOpts = {
      ...opts,
      preferredEngine: opts.preferredEngine || this._preferredEngine || 'auto',
    };
    const plan = planPlayback(probe, this._caps, effectiveOpts);
    this._plan = plan;
    this._tier = plan.tier;

    // Query decodingInfo asynchronously for Stats for Nerds (non-blocking)
    const primaryVideo = probe.videoTracks?.find((t) => t.id === plan.videoTrackId) || null;
    if (primaryVideo && plan.videoMimeType) {
      queryMediaCapabilities(primaryVideo, plan.videoMimeType)
        .then((info) => {
          if (loadId === this._loadId) this._decodingInfo = info;
        })
        .catch(() => {});
    }

    if (plan.warningMessage) {
      this._emitStatus(STATUS_LEVEL.WARNING, plan.warningMessage, plan.warningCode);
    }

    if (plan.tier === PLAYBACK_TIER.UNSUPPORTED) {
      this._emitError(
        plan.errorCode || ERROR_CODE.UNSUPPORTED_FORMAT,
        plan.userHint || 'This media file cannot be played on this browser.',
        plan,
        probe,
      );
      return { probe, plan, tier: PLAYBACK_TIER.UNSUPPORTED };
    }

    if (plan.tier === PLAYBACK_TIER.DIRECT) {
      const ok = await this._startDirectTier0(file, loadId, opts.startTime || 0);
      if (loadId !== this._loadId || this._destroyed) {
        return { probe, plan, tier: this._tier };
      }
      if (!ok) {
        if (this._directBlobUrl) {
          URL.revokeObjectURL(this._directBlobUrl);
          this._directBlobUrl = null;
        }
        // Automatic Tier 0 -> Tier 1 MSE (or Tier 2/3 if MSE unavailable) fallback!
        const fallbackPlan = planPlayback(probe, this._caps, { ...effectiveOpts, forceMse: true });
        if (fallbackPlan.tier === PLAYBACK_TIER.MSE_REMUX) {
          this._emitStatus(
            STATUS_LEVEL.INFO,
            'Direct browser playback failed — switching automatically to Tier 1 streaming remux.',
          );
          this._plan = fallbackPlan;
          this._tier = PLAYBACK_TIER.MSE_REMUX;

          const fallbackVideo = probe.videoTracks?.find((t) => t.id === fallbackPlan.videoTrackId) || null;
          if (fallbackVideo && fallbackPlan.videoMimeType) {
            queryMediaCapabilities(fallbackVideo, fallbackPlan.videoMimeType)
              .then((info) => {
                if (loadId === this._loadId) this._decodingInfo = info;
              })
              .catch(() => {});
          }

          await this._startMseTier1(fallbackPlan, loadId, opts.startTime || 0);
        } else if (
          fallbackPlan.tier === PLAYBACK_TIER.WEBCODECS_GPU
          || fallbackPlan.tier === PLAYBACK_TIER.WASM_SW_VIDEO
        ) {
          this._emitStatus(
            STATUS_LEVEL.INFO,
            'Direct browser playback failed — switching automatically to GPU/WASM decode engine.',
          );
          this._plan = fallbackPlan;
          this._tier = fallbackPlan.tier;
          await this._startCustomEngineTier23(fallbackPlan, loadId, opts.startTime || 0);
        } else {
          this._emitError(
            fallbackPlan.errorCode || ERROR_CODE.UNSUPPORTED_FORMAT,
            fallbackPlan.userHint || 'Browser could not decode this media file.',
            fallbackPlan,
            probe,
          );
          this._plan = fallbackPlan;
          this._tier = PLAYBACK_TIER.UNSUPPORTED;
          return { probe, plan: fallbackPlan, tier: PLAYBACK_TIER.UNSUPPORTED };
        }
      }
    } else if (
      plan.tier === PLAYBACK_TIER.WEBCODECS_GPU
      || plan.tier === PLAYBACK_TIER.WASM_SW_VIDEO
    ) {
      await this._startCustomEngineTier23(plan, loadId, opts.startTime || 0);
    } else {
      await this._startMseTier1(plan, loadId, opts.startTime || 0);
    }

    if (loadId === this._loadId && !this._destroyed) {
      this._emitProgress('ready', 1);
      if (opts.subtitleTrackId != null) {
        await this.selectSubtitleTrack(opts.subtitleTrackId);
      }
      this.callbacks.onTracksUpdated?.({ probe: this._probe, plan: this._plan, tier: this._tier });
    }

    return { probe: this._probe, plan: this._plan, tier: this._tier };
  }

  /**
   * Hot-switch playback engine mode (`'auto' | 'native' | 'webcodecs' | 'wasm'`)
   * at the exact current playback timestamp without losing playback state,
   * active tracks, volume, speed, or audio DSP.
   *
   * @param {'auto' | 'native' | 'webcodecs' | 'wasm'} mode
   * @returns {Promise<{ plan: any, tier: string }>}
   */
  async switchEngineMode(mode) {
    const validModes = ['auto', 'native', 'webcodecs', 'wasm'];
    const nextMode = validModes.includes(mode) ? mode : 'auto';
    this._preferredEngine = nextMode;

    if (this._destroyed || !this._file || !this._probe || !this._caps) {
      return { plan: this._plan, tier: this._tier };
    }

    const loadId = this._loadId;
    const currentTime = this.getCurrentTime();
    const wasPlaying = !this.isPaused();
    const activeSubId = this._activeSubtitleTrackId;
    const videoTrackId = this._plan?.videoTrackId ?? null;
    const audioTrackId = this._plan?.audioTrackId ?? null;

    const newPlan = planPlayback(this._probe, this._caps, {
      videoTrackId,
      audioTrackId,
      subtitleTrackId: activeSubId,
      preferredEngine: nextMode,
    });

    if (newPlan.tier === PLAYBACK_TIER.UNSUPPORTED) {
      this._emitStatus(
        STATUS_LEVEL.WARNING,
        newPlan.userHint || `Engine mode "${nextMode}" is not supported for this file.`,
        newPlan.errorCode || null,
      );
      return { plan: this._plan, tier: this._tier };
    }

    if (newPlan.tier === this._tier) {
      this._plan = newPlan;
      this.callbacks.onTracksUpdated?.({ probe: this._probe, plan: this._plan, tier: this._tier });
      return { plan: this._plan, tier: this._tier };
    }

    this._emitStatus(STATUS_LEVEL.INFO, `Switching playback engine to ${newPlan.tier}...`);
    await this._resetMediaSession({ keepWorkerInput: true, keepSubtitles: true });
    if (loadId !== this._loadId || this._destroyed) {
      return { plan: this._plan, tier: this._tier };
    }

    this._plan = newPlan;
    this._tier = newPlan.tier;

    if (newPlan.tier === PLAYBACK_TIER.DIRECT) {
      const ok = await this._startDirectTier0(this._file, loadId, currentTime);
      if (loadId !== this._loadId || this._destroyed) return { plan: this._plan, tier: this._tier };
      if (!ok) {
        const msePlan = planPlayback(this._probe, this._caps, {
          videoTrackId,
          audioTrackId,
          subtitleTrackId: activeSubId,
          forceMse: true,
          preferredEngine: 'native',
        });
        this._plan = msePlan;
        this._tier = msePlan.tier;
        if (msePlan.tier === PLAYBACK_TIER.MSE_REMUX) {
          await this._startMseTier1(msePlan, loadId, currentTime);
        }
      }
    } else if (newPlan.tier === PLAYBACK_TIER.MSE_REMUX) {
      await this._startMseTier1(newPlan, loadId, currentTime);
    } else if (
      newPlan.tier === PLAYBACK_TIER.WEBCODECS_GPU
      || newPlan.tier === PLAYBACK_TIER.WASM_SW_VIDEO
    ) {
      await this._startCustomEngineTier23(newPlan, loadId, currentTime);
    }

    if (loadId !== this._loadId || this._destroyed) {
      return { plan: this._plan, tier: this._tier };
    }

    // Restore persisted audio/rate settings & playback state seamlessly
    this.setVolume(this._volume);
    this.setMuted(this._muted);
    this.setPlaybackRate(this._playbackRate);
    if (this._audioDsp) {
      this.setAudioDsp(this._audioDsp);
    }
    if (activeSubId != null) {
      this._activeSubtitleTrackId = activeSubId;
    }

    if (wasPlaying) {
      this.play().catch(() => {});
    }

    this.callbacks.onTracksUpdated?.({ probe: this._probe, plan: this._plan, tier: this._tier });
    return { plan: this._plan, tier: this._tier };
  }

  /**
   * Switch active audio track.
   * - In Tier 2/3: hot-swaps `AudioSampleSink` + flushes `AudioMasterClock` in <50ms without disturbing video!
   * - In Tier 1: flushes and replaces ONLY the audio `SourceBuffer` (video never stutters!).
   * - In Tier 0: transparently promotes to Tier 1 MSE at the current playback timestamp.
   *
   * @param {number} trackId
   * @returns {Promise<{ plan: any, tier: string }>}
   */
  async switchAudioTrack(trackId) {
    if (this._destroyed || !this._probe || !this._caps) {
      return { plan: this._plan, tier: this._tier };
    }

    const loadId = this._loadId;

    // Tier 2 / Tier 3 instant <50ms audio hot-swap (zero video disruption!)
    if (this.isCustomClockTier() && this._webCodecsEngine) {
      const customPlan = planPlayback(this._probe, this._caps, {
        videoTrackId: this._plan?.videoTrackId,
        audioTrackId: trackId,
        preferredEngine: this._tier === PLAYBACK_TIER.WASM_SW_VIDEO ? 'wasm' : 'webcodecs',
      });
      if (customPlan.audioPipeline === AUDIO_PIPELINE.UNSUPPORTED) {
        this._emitError(
          ERROR_CODE.UNSUPPORTED_AUDIO_CODEC,
          customPlan.warningMessage || 'Selected audio track is not supported on this browser.',
          customPlan,
          this._probe,
        );
        return { plan: this._plan, tier: this._tier };
      }

      const swapped = await this._webCodecsEngine.switchAudioTrack(trackId);
      if (swapped && loadId === this._loadId && !this._destroyed) {
        this._plan = { ...this._plan, ...customPlan, tier: this._tier };
        this.callbacks.onTracksUpdated?.({ probe: this._probe, plan: this._plan, tier: this._tier });
      }
      return { plan: this._plan, tier: this._tier };
    }

    const currentTime = Number.isFinite(this.video?.currentTime) ? this.video.currentTime : 0;
    const wasPlaying = Boolean(this.video && !this.video.paused && !this.video.ended);
    const playbackRate = this.video?.playbackRate || 1;

    const newPlan = planPlayback(this._probe, this._caps, {
      videoTrackId: this._plan?.videoTrackId,
      audioTrackId: trackId,
      forceMse: true,
      preferredEngine: this._preferredEngine === 'native' ? 'native' : 'auto',
    });

    if (newPlan.tier === PLAYBACK_TIER.UNSUPPORTED) {
      this._emitError(
        newPlan.errorCode || ERROR_CODE.UNSUPPORTED_AUDIO_CODEC,
        newPlan.userHint || 'Selected audio track is not supported on this browser.',
        newPlan,
        this._probe,
      );
      return { plan: this._plan, tier: this._tier };
    }

    if (newPlan.warningMessage && newPlan.warningMessage !== this._plan?.warningMessage) {
      this._emitStatus(STATUS_LEVEL.WARNING, newPlan.warningMessage, newPlan.warningCode);
    }

    // Case A: Promote Tier 0 Direct -> Tier 1 MSE (or Tier 2/3 if MSE unavailable) seamlessly at currentTime
    const msAttached = Boolean(
      this._mediaSource
      && (this._mediaSource.readyState === 'open' || this._mediaSource.readyState === 'ended'),
    );
    if (this._tier !== PLAYBACK_TIER.MSE_REMUX || !msAttached || newPlan.tier !== PLAYBACK_TIER.MSE_REMUX) {
      this._emitStatus(STATUS_LEVEL.INFO, 'Promoting playback engine for audio track switch...');
      const activeSubId = this._activeSubtitleTrackId;
      await this._resetMediaSession({ keepWorkerInput: true, keepSubtitles: true });
      if (loadId !== this._loadId || this._destroyed) return { plan: this._plan, tier: this._tier };

      this._plan = newPlan;
      this._tier = newPlan.tier;
      if (newPlan.tier === PLAYBACK_TIER.WEBCODECS_GPU || newPlan.tier === PLAYBACK_TIER.WASM_SW_VIDEO) {
        await this._startCustomEngineTier23(newPlan, loadId, currentTime);
      } else {
        await this._startMseTier1(newPlan, loadId, currentTime);
      }
      if (loadId !== this._loadId || this._destroyed) return { plan: this._plan, tier: this._tier };

      this.setPlaybackRate(playbackRate);
      if (wasPlaying) {
        this.play().catch(() => {});
      }
      if (activeSubId != null) {
        this._activeSubtitleTrackId = activeSubId;
      }
      this.callbacks.onTracksUpdated?.({ probe: this._probe, plan: this._plan, tier: this._tier });
      return { plan: this._plan, tier: this._tier };
    }

    // Case B: Already in Tier 1 MSE — replace ONLY the audio SourceBuffer!
    const needMimeChange = Boolean(
      this._audioQueue && newPlan.audioMimeType && this._audioQueue.mimeType !== newPlan.audioMimeType,
    );
    const canHotSwap = Boolean(
      this._audioQueue
      && newPlan.audioMimeType
      && (!needMimeChange || typeof this._audioQueue.sb?.changeType === 'function'),
    );

    if (canHotSwap) {
      this._plan = newPlan;
      this._audioGeneration += 1;
      this._audioEof = false;
      this._endOfStreamCalled = false;
      this._audioPullRequestedTarget = -Infinity;

      await this._audioQueue.resetForSeekOrSwitch({
        newGeneration: this._audioGeneration,
        changeMimeType: needMimeChange ? newPlan.audioMimeType : null,
      });
      if (loadId !== this._loadId || this._destroyed) return { plan: this._plan, tier: this._tier };

      this._worker.postMessage({
        type: MEDIA_WORKER_CMD.SWITCH_AUDIO,
        plan: newPlan,
        startTime: currentTime,
        generation: this._streamGeneration,
        audioGeneration: this._audioGeneration,
        streamId: this._streamId,
      });

      this.callbacks.onTracksUpdated?.({ probe: this._probe, plan: this._plan, tier: this._tier });
      return { plan: this._plan, tier: this._tier };
    }

    // Fallback when browser lacks SourceBuffer.changeType or previously had no audio SourceBuffer
    await this._resetMediaSession({ keepWorkerInput: true, keepSubtitles: true });
    if (loadId !== this._loadId || this._destroyed) return { plan: this._plan, tier: this._tier };

    this._plan = newPlan;
    this._tier = PLAYBACK_TIER.MSE_REMUX;
    await this._startMseTier1(newPlan, loadId, currentTime);
    if (loadId !== this._loadId || this._destroyed) return { plan: this._plan, tier: this._tier };

    this.video.playbackRate = playbackRate;
    if (wasPlaying) {
      this.video.play().catch(() => {});
    }
    this.callbacks.onTracksUpdated?.({ probe: this._probe, plan: this._plan, tier: this._tier });
    return { plan: this._plan, tier: this._tier };
  }

  /**
   * Select or disable embedded MKV subtitle streaming from `media-worker.js`.
   * Streams directly from `mkv-ebml.js` in Worker in BOTH Tier 0 Direct AND
   * Tier 1 MSE without interrupting video playback!
   *
   * @param {string | number | null} trackId - Embedded subtitle track ID (`'mkv-3'`), trackNumber, or `null` to stop
   */
  async selectSubtitleTrack(trackId) {
    if (this._destroyed) return;

    this._subtitleGeneration += 1;
    const subGen = this._subtitleGeneration;

    if (trackId == null) {
      this._activeSubtitleTrackId = null;
      this._lastSubtitleWindowTarget = -Infinity;
      if (this._worker) {
        this._worker.postMessage({
          type: MEDIA_WORKER_CMD.LOAD_SUBTITLE_TRACK,
          trackId: null,
          generation: subGen,
        });
      }
      return;
    }

    const track = this._probe?.subtitleTracks?.find(
      (t) => t.id === trackId || t.trackNumber === trackId,
    );
    if (!track || track.source !== 'embedded') {
      // External track (managed directly by SubtitleManager); ensure embedded worker stream is stopped
      this._activeSubtitleTrackId = null;
      if (this._worker) {
        this._worker.postMessage({
          type: MEDIA_WORKER_CMD.LOAD_SUBTITLE_TRACK,
          trackId: null,
          generation: subGen,
        });
      }
      return;
    }

    this._activeSubtitleTrackId = track.id;
    const currentTime = this.getCurrentTime();
    this._lastSubtitleWindowTarget = currentTime + 90;

    this._ensureWorker();
    this._worker.postMessage({
      type: MEDIA_WORKER_CMD.LOAD_SUBTITLE_TRACK,
      trackId: track.id,
      startTime: currentTime,
      generation: subGen,
    });
  }

  /**
   * Extract embedded MKV font attachments (returns cached probe fonts or queries worker).
   * @returns {Promise<import('../contracts.js').FontAttachment[]>}
   */
  async extractFonts() {
    if (this._destroyed) return [];
    if (Array.isArray(this._probe?.fonts) && this._probe.fonts.length > 0) {
      return this._probe.fonts;
    }
    if (!this._worker) return [];
    return this._sendWorkerRequest(MEDIA_WORKER_CMD.EXTRACT_FONTS, {});
  }

  /**
   * Cleanly tear down all MSE/MediaSource objects, object URLs, listeners, and Worker.
   */
  async destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._loadId += 1;

    await this._resetMediaSession();

    for (const { reject } of this._pendingRequests.values()) {
      reject(new Error('StreamingEngine destroyed'));
    }
    this._pendingRequests.clear();

    if (this._worker) {
      try {
        this._worker.postMessage({ type: MEDIA_WORKER_CMD.STOP, disposeInput: true, stopSubtitles: true });
      } catch { /* ignore */ }
      this._worker.terminate();
      this._worker = null;
    }

    if (this.video) {
      try {
        this.video.pause();
        this.video.srcObject = null;
        this.video.removeAttribute('src');
        this.video.load();
      } catch { /* ignore */ }
    }

    this._file = null;
    this._probe = null;
    this._plan = null;
    this._gpuRendererFactory = null;
    this._tier = PLAYBACK_TIER.UNSUPPORTED;
  }

  // --------------------------------------------------------------------------
  // Tier 2 (WebCodecs HW) & Tier 3 (WASM SW Video) Custom Engine Setup
  // --------------------------------------------------------------------------

  async _startCustomEngineTier23(plan, loadId, startTime) {
    // Pause and detach `<video>` so it releases hardware decoders & buffers cleanly
    if (this.video) {
      try {
        this.video.pause();
        this.video.srcObject = null;
        this.video.removeAttribute('src');
        this.video.load();
      } catch { /* ignore */ }
    }

    // Strictly lazy dynamic import keeps Tier 0/1 main bundle completely free of Tier 2/3 & GPU shader code!
    let WebCodecsEngine;
    try {
      const [wcModule, resolvedRenderer] = await Promise.all([
        import('../engine/webcodecs-engine.js'),
        !this._gpuRenderer && typeof this._gpuRendererFactory === 'function'
          ? Promise.resolve(this._gpuRendererFactory())
          : Promise.resolve(this._gpuRenderer),
      ]);
      if (loadId !== this._loadId || this._destroyed) return;
      if (!this._gpuRenderer && resolvedRenderer) {
        this._gpuRenderer = resolvedRenderer;
      }
      WebCodecsEngine = wcModule.WebCodecsEngine;
    } catch (initErr) {
      if (loadId !== this._loadId || this._destroyed) return;
      this._emitError(
        ERROR_CODE.GPU_RENDER_ERROR,
        `Failed to initialize GPU/WebCodecs renderer: ${initErr?.message || initErr}`,
        plan,
        this._probe,
      );
      this._tier = PLAYBACK_TIER.UNSUPPORTED;
      return;
    }

    const buildAndLoadEngine = async (activePlan) => {
      const engine = new WebCodecsEngine({
        gpuRenderer: this._gpuRenderer,
        volume: this._volume,
        muted: this._muted,
        playbackRate: this._playbackRate,
        audioDsp: this._audioDsp,
        onTimeUpdate: (t) => {
          if (loadId !== this._loadId || this._destroyed) return;
          // Advance worker MKV subtitle window seamlessly during Tier 2/3 playback
          if (this._activeSubtitleTrackId != null && this._worker && t + 45 > this._lastSubtitleWindowTarget) {
            this._lastSubtitleWindowTarget = t + 90;
            this._worker.postMessage({
              type: MEDIA_WORKER_CMD.PULL_SEGMENT,
              subtitleTargetTime: this._lastSubtitleWindowTarget,
            });
          }
          this.callbacks.onTimeUpdate?.(t);
        },
        onPlayStateChange: (paused) => {
          if (loadId === this._loadId && !this._destroyed) {
            this.callbacks.onPlayStateChange?.(paused);
          }
        },
        onEnded: () => {
          if (loadId === this._loadId && !this._destroyed) {
            this.callbacks.onEnded?.();
          }
        },
        onBufferingChange: (buffering) => {
          if (loadId === this._loadId && !this._destroyed) {
            this.callbacks.onBufferingChange?.(buffering);
          }
        },
        onStatus: (st) => {
          if (loadId === this._loadId && !this._destroyed) {
            this._emitStatus(st.level || STATUS_LEVEL.INFO, st.message, st.code || null);
          }
        },
        onSubtitlePacket: (pkt) => {
          if (loadId === this._loadId && !this._destroyed) {
            this.callbacks.onSubtitlePacket?.(pkt);
          }
        },
        onError: (err) => {
          if (loadId !== this._loadId || this._destroyed) return;
          // Automatic runtime Tier 2 WebCodecs -> Tier 3 WASM SW fallback if recoverable
          if (
            err?.recoverable
            && this._tier === PLAYBACK_TIER.WEBCODECS_GPU
            && this._caps?.wasmVideoDecoder
          ) {
            const videoTrack = this._probe?.videoTracks?.find((t) => t.id === this._plan?.videoTrackId)
              || this._probe?.videoTracks?.[0]
              || null;
            if (resolveWasmVideoCodec(videoTrack)) {
              this._emitStatus(
                STATUS_LEVEL.WARNING,
                'WebCodecs hardware decoder failed — falling back to Tier 3 WASM software video decoder.',
              );
              this.switchEngineMode('wasm').catch(() => {});
              return;
            }
          }
          this._emitError(err?.code || ERROR_CODE.INTERNAL_ERROR, err?.message || 'Playback engine error');
        },
      });

      this._webCodecsEngine = engine;
      await engine.load({
        file: this._file,
        probe: this._probe,
        plan: activePlan,
        startTime,
        volume: this._volume,
        muted: this._muted,
        playbackRate: this._playbackRate,
        audioDsp: this._audioDsp,
      });
    };

    try {
      await buildAndLoadEngine(plan);
    } catch (err) {
      if (loadId !== this._loadId || this._destroyed) return;

      // Clean up failed Tier 2 engine instance
      if (this._webCodecsEngine) {
        try { await this._webCodecsEngine.destroy(); } catch { /* ignore */ }
        this._webCodecsEngine = null;
      }

      // Automatic startup Tier 2 -> Tier 3 WASM fallback if codec is supported by Tier 3
      const videoTrack = this._probe?.videoTracks?.find((t) => t.id === plan.videoTrackId)
        || this._probe?.videoTracks?.[0]
        || null;
      const wasmCodec = resolveWasmVideoCodec(videoTrack);
      if (plan.tier === PLAYBACK_TIER.WEBCODECS_GPU && wasmCodec && this._caps?.wasmVideoDecoder) {
        const wasmPlan = planPlayback(this._probe, this._caps, {
          videoTrackId: plan.videoTrackId,
          audioTrackId: plan.audioTrackId,
          preferredEngine: 'wasm',
        });
        if (wasmPlan.tier === PLAYBACK_TIER.WASM_SW_VIDEO) {
          this._emitStatus(
            STATUS_LEVEL.WARNING,
            `Hardware WebCodecs initialization failed (${err?.message || err}) — switching automatically to Tier 3 WASM software decoder.`,
          );
          this._plan = wasmPlan;
          this._tier = PLAYBACK_TIER.WASM_SW_VIDEO;
          await buildAndLoadEngine(wasmPlan);
          return;
        }
      }

      this._emitError(
        plan.tier === PLAYBACK_TIER.WASM_SW_VIDEO
          ? ERROR_CODE.WASM_VIDEO_DECODE_ERROR
          : ERROR_CODE.WEBCODECS_DECODE_ERROR,
        err?.message || 'Failed to initialize playback engine.',
        plan,
        this._probe,
      );
      this._tier = PLAYBACK_TIER.UNSUPPORTED;
    }
  }

  // --------------------------------------------------------------------------
  // Tier 0 Direct `<video>` Setup
  // --------------------------------------------------------------------------

  async _startDirectTier0(file, loadId, startTime) {
    const video = this.video;
    this._directBlobUrl = URL.createObjectURL(file);
    try {
      video.disableRemotePlayback = false;
    } catch { /* ignore */ }
    video.srcObject = null;
    video.src = this._directBlobUrl;
    video.load();

    const loaded = await new Promise((resolve) => {
      const cleanup = () => {
        video.removeEventListener('loadedmetadata', onLoaded);
        video.removeEventListener('canplay', onLoaded);
        video.removeEventListener('error', onError);
      };
      const onLoaded = () => {
        cleanup();
        resolve(true);
      };
      const onError = () => {
        cleanup();
        resolve(false);
      };
      video.addEventListener('loadedmetadata', onLoaded);
      video.addEventListener('canplay', onLoaded);
      video.addEventListener('error', onError);
    });

    if (!loaded || loadId !== this._loadId || this._destroyed) {
      return false;
    }

    if (startTime > 0 && Number.isFinite(startTime)) {
      try { video.currentTime = startTime; } catch { /* ignore */ }
    }

    this._attachVideoListenersForTier0();
    return true;
  }

  _attachVideoListenersForTier0() {
    this._detachVideoListeners();
    const video = this.video;

    const onTimeUpdate = () => {
      if (this._activeSubtitleTrackId != null && this._worker) {
        const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        if (t + 45 > this._lastSubtitleWindowTarget) {
          this._lastSubtitleWindowTarget = t + 90;
          this._worker.postMessage({
            type: MEDIA_WORKER_CMD.PULL_SEGMENT,
            subtitleTargetTime: this._lastSubtitleWindowTarget,
          });
        }
      }
    };

    const onSeeking = () => {
      if (this._activeSubtitleTrackId != null && this._worker) {
        const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        this._subtitleGeneration += 1;
        this._lastSubtitleWindowTarget = t + 90;
        this._worker.postMessage({
          type: MEDIA_WORKER_CMD.SEEK_SUBTITLES,
          time: t,
          generation: this._subtitleGeneration,
        });
      }
    };

    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('seeking', onSeeking);
    this._boundVideoListeners = { onTimeUpdate, onSeeking };
  }

  // --------------------------------------------------------------------------
  // Tier 1 Streaming fMP4 MSE / ManagedMediaSource Setup
  // --------------------------------------------------------------------------

  async _startMseTier1(plan, loadId, startTime) {
    const video = this.video;
    const useMms = Boolean(
      plan.useManagedMediaSource && typeof globalThis.ManagedMediaSource !== 'undefined',
    );
    const MseCtor = useMms ? globalThis.ManagedMediaSource : globalThis.MediaSource;
    if (!MseCtor) {
      throw new Error('MediaSource / ManagedMediaSource is unavailable.');
    }

    this._useManagedMediaSource = useMms;
    this._mmsStreamingAllowed = true;
    const ms = new MseCtor();
    this._mediaSource = ms;

    const streamId = ++this._streamId;
    this._streamGeneration += 1;
    this._audioGeneration += 1;
    const gen = this._streamGeneration;
    const audioGen = this._audioGeneration;

    this._videoEof = !plan.videoMimeType;
    this._audioEof = !plan.audioMimeType;
    this._endOfStreamCalled = false;
    this._videoPullRequestedTarget = -Infinity;
    this._audioPullRequestedTarget = -Infinity;
    this._pendingInitialStartTime = Number.isFinite(startTime) && startTime > 0 ? startTime : null;
    this._needsInitialAlign = true;

    // Wait for `sourceopen`
    const openPromise = new Promise((resolve, reject) => {
      const cleanup = () => {
        ms.removeEventListener('sourceopen', onOpen);
        ms.removeEventListener('sourceclose', onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error('MediaSource closed before opening.'));
      };
      ms.addEventListener('sourceopen', onOpen);
      ms.addEventListener('sourceclose', onClose);
    });

    if (useMms) {
      // Required by Apple ManagedMediaSource spec (iOS Safari 17.1+)
      video.disableRemotePlayback = true;
      video.removeAttribute('src');
      try {
        video.srcObject = ms;
      } catch {
        this._mseObjectUrl = URL.createObjectURL(ms);
        video.src = this._mseObjectUrl;
      }
    } else {
      try { video.disableRemotePlayback = false; } catch { /* ignore */ }
      video.srcObject = null;
      this._mseObjectUrl = URL.createObjectURL(ms);
      video.src = this._mseObjectUrl;
    }

    await openPromise;
    if (loadId !== this._loadId || streamId !== this._streamId || this._destroyed || ms.readyState !== 'open') {
      return;
    }

    // Set known duration on MediaSource
    if (Number.isFinite(this._probe?.duration) && this._probe.duration > 0) {
      try {
        ms.duration = this._probe.duration;
      } catch { /* ignore if duration cannot be set yet */ }
    }

    // Compute per-track byte budgets (~90 MB desktop / ~30 MB iOS)
    const isIOS = Boolean(this._caps?.isIOS || useMms);
    const totalBudget = isIOS ? 30 * 1024 * 1024 : 90 * 1024 * 1024;
    const hasVideo = Boolean(plan.videoMimeType);
    const hasAudio = Boolean(plan.audioMimeType);
    const videoBudget = hasVideo && hasAudio ? Math.round(totalBudget * 0.84) : totalBudget;
    const audioBudget = hasVideo && hasAudio ? Math.round(totalBudget * 0.16) : totalBudget;

    if (hasVideo) {
      const videoSb = ms.addSourceBuffer(plan.videoMimeType);
      this._videoQueue = new SourceBufferQueue({
        sourceBuffer: videoSb,
        mediaSource: ms,
        kind: 'video',
        mimeType: plan.videoMimeType,
        maxBytes: videoBudget,
        getCurrentTime: () => (Number.isFinite(this.video?.currentTime) ? this.video.currentTime : 0),
        onQuotaError: () => {
          this._emitError(ERROR_CODE.MSE_QUOTA_EXCEEDED, 'Browser MediaSource buffer quota exceeded.');
        },
        onError: (err) => {
          this._emitError(ERROR_CODE.MSE_DECODE_ERROR, `Video SourceBuffer error: ${err?.message || err}`);
        },
        onIdle: () => {
          this._alignInitialTimestampIfNeeded();
          this._checkEndOfStream();
          this._schedulePull();
        },
      });
      this._videoQueue.generation = gen;
    }

    if (hasAudio) {
      const audioSb = ms.addSourceBuffer(plan.audioMimeType);
      this._audioQueue = new SourceBufferQueue({
        sourceBuffer: audioSb,
        mediaSource: ms,
        kind: 'audio',
        mimeType: plan.audioMimeType,
        maxBytes: audioBudget,
        getCurrentTime: () => (Number.isFinite(this.video?.currentTime) ? this.video.currentTime : 0),
        onQuotaError: () => {
          this._emitError(ERROR_CODE.MSE_QUOTA_EXCEEDED, 'Browser audio MediaSource buffer quota exceeded.');
        },
        onError: (err) => {
          this._emitError(ERROR_CODE.AUDIO_DECODE_ERROR, `Audio SourceBuffer error: ${err?.message || err}`);
        },
        onIdle: () => {
          this._alignInitialTimestampIfNeeded();
          this._checkEndOfStream();
          this._schedulePull();
        },
      });
      this._audioQueue.generation = audioGen;
    }

    // Attach iOS Safari ManagedMediaSource streaming throttle signals
    if (useMms) {
      const onStartStreaming = () => {
        this._mmsStreamingAllowed = true;
        this._schedulePull();
      };
      const onEndStreaming = () => {
        this._mmsStreamingAllowed = false;
      };
      ms.addEventListener('startstreaming', onStartStreaming);
      ms.addEventListener('endstreaming', onEndStreaming);
      this._boundMsListeners = { ms, onStartStreaming, onEndStreaming };
    }

    this._attachVideoListenersForTier1();

    // Launch worker streaming at `startTime`
    this._ensureWorker();
    this._worker.postMessage({
      type: MEDIA_WORKER_CMD.START_STREAM,
      plan,
      startTime,
      streamId,
      generation: gen,
      audioGeneration: audioGen,
    });
  }

  _attachVideoListenersForTier1() {
    this._detachVideoListeners();
    const video = this.video;

    const onTimeUpdate = () => {
      this._schedulePull();
    };

    const onWaiting = () => {
      this._schedulePull(true);
    };

    const onSeeking = () => {
      const targetTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      this._handleSeekRequest(targetTime);
    };

    const onLoadedMetadata = () => {
      this._alignInitialTimestampIfNeeded();
    };

    const onError = () => {
      const mediaErr = video.error;
      if (mediaErr) {
        this._emitError(
          ERROR_CODE.MSE_DECODE_ERROR,
          `Video element playback error (code ${mediaErr.code}): ${mediaErr.message || 'Decode error'}`,
        );
      }
    };

    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('error', onError);
    this._boundVideoListeners = { onTimeUpdate, onWaiting, onSeeking, onLoadedMetadata, onError };
  }

  // --------------------------------------------------------------------------
  // Instant Seek Handling (Latest-Seek-Wins Serialized Pipeline)
  // --------------------------------------------------------------------------

  _alignInitialTimestampIfNeeded() {
    if (!this._needsInitialAlign || !this.video) return;
    if (this.video.readyState < 1) return; // Wait for HAVE_METADATA before setting currentTime

    const primaryQueue = this._videoQueue || this._audioQueue;
    if (!primaryQueue) return;

    let buffered;
    try {
      buffered = primaryQueue.sb?.buffered;
    } catch {
      return;
    }
    if (!buffered || buffered.length === 0) return;

    const firstStart = buffered.start(0);
    const firstEnd = buffered.end(buffered.length - 1);

    if (this._pendingInitialStartTime !== null) {
      let target = this._pendingInitialStartTime;
      if (target < firstStart) {
        target = firstStart;
      } else if (firstEnd > firstStart && target > firstEnd) {
        target = Math.max(firstStart, firstEnd - 0.05);
      }
      this._needsInitialAlign = false;
      if (Math.abs(this.video.currentTime - target) > 0.25) {
        // Keep _pendingInitialStartTime equal to target so _handleSeekRequest suppresses redundant worker SEEK
        this._pendingInitialStartTime = target;
        try {
          this.video.currentTime = target;
        } catch { /* ignore */ }
      } else {
        this._pendingInitialStartTime = null;
      }
      return;
    }

    this._needsInitialAlign = false;
    if (firstStart > 0.02 && firstStart <= 2.0 && this.video.currentTime < firstStart - 0.01) {
      this._pendingInitialStartTime = firstStart;
      try {
        this.video.currentTime = firstStart;
      } catch { /* ignore */ }
    }
  }

  _handleSeekRequest(targetTime) {
    if (this._destroyed || this._tier !== PLAYBACK_TIER.MSE_REMUX) return;

    // Avoid redundant abort+re-seek when setting initial startTime right after START_STREAM
    if (
      this._pendingInitialStartTime !== null
      && Math.abs(targetTime - this._pendingInitialStartTime) < 0.5
    ) {
      this._pendingInitialStartTime = null;
      return;
    }
    this._pendingInitialStartTime = null;
    this._needsInitialAlign = false;

    // Fast path: if `targetTime` is already buffered in ALL active SourceBuffers, seek is instant!
    const videoReady = !this._videoQueue || isTimeBuffered(this._videoQueue.sb?.buffered, targetTime, 0.15);
    const audioReady = !this._audioQueue || isTimeBuffered(this._audioQueue.sb?.buffered, targetTime, 0.15);
    if (videoReady && audioReady) {
      if (this._activeSubtitleTrackId != null && this._worker) {
        this._subtitleGeneration += 1;
        this._lastSubtitleWindowTarget = targetTime + 90;
        this._worker.postMessage({
          type: MEDIA_WORKER_CMD.SEEK_SUBTITLES,
          time: targetTime,
          generation: this._subtitleGeneration,
        });
      }
      this._schedulePull();
      return;
    }

    // Cache-miss seek: abort in-flight generation immediately and coalesce rapid scrubs
    this._streamGeneration += 1;
    this._audioGeneration += 1;
    this._queuedSeekTime = targetTime;

    if (this._seekInProgress) {
      return;
    }

    this._seekInProgress = true;
    this._processQueuedSeeks().finally(() => {
      this._seekInProgress = false;
    });
  }

  async _processQueuedSeeks() {
    while (this._queuedSeekTime !== null && !this._destroyed && this._tier === PLAYBACK_TIER.MSE_REMUX) {
      const targetTime = this._queuedSeekTime;
      this._queuedSeekTime = null;

      const gen = this._streamGeneration;
      const audioGen = this._audioGeneration;
      const sid = this._streamId;

      this._videoEof = !this._videoQueue;
      this._audioEof = !this._audioQueue;
      this._endOfStreamCalled = false;
      this._videoPullRequestedTarget = -Infinity;
      this._audioPullRequestedTarget = -Infinity;

      // Flush both SourceBuffers cleanly
      const resets = [];
      if (this._videoQueue) resets.push(this._videoQueue.resetForSeekOrSwitch({ newGeneration: gen }));
      if (this._audioQueue) resets.push(this._audioQueue.resetForSeekOrSwitch({ newGeneration: audioGen }));
      await Promise.all(resets);

      if (this._destroyed || sid !== this._streamId) return;
      // If a newer seek arrived while resetting, loop immediately without firing stale worker seek
      if (this._queuedSeekTime !== null || gen !== this._streamGeneration) {
        continue;
      }

      let subGen = this._subtitleGeneration;
      if (this._activeSubtitleTrackId != null) {
        this._subtitleGeneration += 1;
        subGen = this._subtitleGeneration;
        this._lastSubtitleWindowTarget = targetTime + 90;
      }

      this._worker.postMessage({
        type: MEDIA_WORKER_CMD.SEEK,
        time: targetTime,
        generation: gen,
        audioGeneration: audioGen,
        subtitleGeneration: subGen,
        streamId: sid,
      });
    }
  }

  // --------------------------------------------------------------------------
  // Pull-Based Backpressure Controller
  // --------------------------------------------------------------------------

  _schedulePull(urgent = false) {
    if (this._destroyed || this._tier !== PLAYBACK_TIER.MSE_REMUX || !this._worker) return;
    if (this._seekInProgress || !this._mmsStreamingAllowed) return;
    const msState = this._mediaSource?.readyState;
    if (msState !== 'open' && !(msState === 'ended' && !this._endOfStreamCalled)) return;

    const currentTime = Number.isFinite(this.video?.currentTime) ? this.video.currentTime : 0;
    const threshold = urgent ? MSE_DEFAULTS.TARGET_BUFFER_AHEAD_SEC : MSE_DEFAULTS.REBUFFER_THRESHOLD_SEC;
    const targetAhead = currentTime + MSE_DEFAULTS.TARGET_BUFFER_AHEAD_SEC;

    let videoTargetTime;
    if (this._videoQueue && !this._videoEof && this._videoQueue.queue.length < 4) {
      const vEnd = findBufferedEnd(this._videoQueue.sb?.buffered, currentTime);
      const vAhead = vEnd - currentTime;
      const underBudget = this._videoQueue.trackedBytes < this._videoQueue.maxBytes * 0.9 || vAhead < 6;
      if (underBudget && vAhead < threshold && targetAhead > this._videoPullRequestedTarget + 1.5) {
        videoTargetTime = targetAhead;
        this._videoPullRequestedTarget = targetAhead;
      }
    }

    let audioTargetTime;
    if (this._audioQueue && !this._audioEof && this._audioQueue.queue.length < 4) {
      const aEnd = findBufferedEnd(this._audioQueue.sb?.buffered, currentTime);
      const aAhead = aEnd - currentTime;
      const underBudget = this._audioQueue.trackedBytes < this._audioQueue.maxBytes * 0.9 || aAhead < 6;
      if (underBudget && aAhead < threshold && targetAhead > this._audioPullRequestedTarget + 1.5) {
        audioTargetTime = targetAhead;
        this._audioPullRequestedTarget = targetAhead;
      }
    }

    let subtitleTargetTime;
    if (this._activeSubtitleTrackId != null && currentTime + 45 > this._lastSubtitleWindowTarget) {
      subtitleTargetTime = currentTime + 90;
      this._lastSubtitleWindowTarget = subtitleTargetTime;
    }

    if (videoTargetTime !== undefined || audioTargetTime !== undefined || subtitleTargetTime !== undefined) {
      this._worker.postMessage({
        type: MEDIA_WORKER_CMD.PULL_SEGMENT,
        videoTargetTime,
        audioTargetTime,
        subtitleTargetTime,
        generation: this._streamGeneration,
        streamId: this._streamId,
      });
    }
  }

  _checkEndOfStream() {
    if (this._endOfStreamCalled || !this._videoEof || !this._audioEof) return;
    if (!this._mediaSource || this._mediaSource.readyState !== 'open') return;

    const vBusy = Boolean(this._videoQueue && (this._videoQueue.processing || this._videoQueue.queue.length > 0 || this._videoQueue.sb?.updating));
    const aBusy = Boolean(this._audioQueue && (this._audioQueue.processing || this._audioQueue.queue.length > 0 || this._audioQueue.sb?.updating));
    if (vBusy || aBusy) return;

    this._endOfStreamCalled = true;
    try {
      this._mediaSource.endOfStream();
    } catch {
      // Ignore if MediaSource transitioned concurrently
    }
  }

  // --------------------------------------------------------------------------
  // Worker Management & Message Dispatch
  // --------------------------------------------------------------------------

  _ensureWorker() {
    if (this._worker) return;
    this._worker = new Worker(new URL('./media-worker.js', import.meta.url), { type: 'module' });
    this._worker.addEventListener('message', (ev) => this._onWorkerMessage(ev.data));
    this._worker.addEventListener('error', (ev) => {
      const msg = ev?.message || 'Media worker crashed unexpectedly.';
      for (const { reject } of this._pendingRequests.values()) {
        reject(new Error(msg));
      }
      this._pendingRequests.clear();
      this._emitError(ERROR_CODE.INTERNAL_ERROR, msg);
    });
  }

  _sendWorkerRequest(cmdType, payload) {
    this._ensureWorker();
    const requestId = ++this._requestCounter;
    return new Promise((resolve, reject) => {
      this._pendingRequests.set(requestId, { resolve, reject });
      this._worker.postMessage({ type: cmdType, requestId, ...payload });
    });
  }

  _onWorkerMessage(msg) {
    if (!msg || !msg.type || this._destroyed) return;

    switch (msg.type) {
      case MEDIA_WORKER_EVENT.PROBE_RESULT: {
        const pending = this._pendingRequests.get(msg.requestId);
        if (pending) {
          this._pendingRequests.delete(msg.requestId);
          pending.resolve(msg.probe);
        }
        break;
      }

      case MEDIA_WORKER_EVENT.FONTS_RESULT: {
        const pending = this._pendingRequests.get(msg.requestId);
        if (pending) {
          this._pendingRequests.delete(msg.requestId);
          pending.resolve(msg.fonts || []);
        }
        break;
      }

      case MEDIA_WORKER_EVENT.INIT_SEGMENT: {
        if (msg.streamId !== this._streamId || msg.generation !== this._streamGeneration) return;
        if (msg.track === 'video' && this._videoQueue) {
          this._videoQueue.enqueueAppend(msg.buffer, {
            isInit: true,
            generation: msg.generation,
          });
        } else if (msg.track === 'audio' && this._audioQueue && msg.audioGeneration === this._audioGeneration) {
          this._audioQueue.enqueueAppend(msg.buffer, {
            isInit: true,
            generation: msg.audioGeneration,
          });
        }
        break;
      }

      case MEDIA_WORKER_EVENT.MEDIA_SEGMENT: {
        if (msg.streamId !== this._streamId || msg.generation !== this._streamGeneration) return;
        if (msg.track === 'video' && this._videoQueue) {
          this._videoQueue.enqueueAppend(msg.buffer, {
            isInit: false,
            startTime: msg.startTime,
            endTime: msg.endTime,
            generation: msg.generation,
          });
        } else if (msg.track === 'audio' && this._audioQueue && msg.audioGeneration === this._audioGeneration) {
          this._audioQueue.enqueueAppend(msg.buffer, {
            isInit: false,
            startTime: msg.startTime,
            endTime: msg.endTime,
            generation: msg.audioGeneration,
          });
        }
        break;
      }

      case MEDIA_WORKER_EVENT.STREAM_EOF: {
        if (msg.streamId !== this._streamId || msg.generation !== this._streamGeneration) return;
        if (msg.track === 'video') {
          this._videoEof = true;
        } else if (msg.track === 'audio' && msg.audioGeneration === this._audioGeneration) {
          this._audioEof = true;
        }
        this._checkEndOfStream();
        break;
      }

      case MEDIA_WORKER_EVENT.SUBTITLE_PACKET: {
        const packet = msg.packet;
        if (!packet || packet.generation !== this._subtitleGeneration) return;
        this.callbacks.onSubtitlePacket?.(packet);
        break;
      }

      case MEDIA_WORKER_EVENT.STATUS: {
        this._emitStatus(msg.level || STATUS_LEVEL.INFO, msg.message, msg.code || null);
        break;
      }

      case MEDIA_WORKER_EVENT.ERROR: {
        if (msg.requestId && this._pendingRequests.has(msg.requestId)) {
          const pending = this._pendingRequests.get(msg.requestId);
          this._pendingRequests.delete(msg.requestId);
          pending.reject(new Error(msg.message || 'Worker request error'));
          return;
        }
        if (msg.streamId && msg.streamId !== this._streamId) return;
        this._emitError(msg.code || ERROR_CODE.INTERNAL_ERROR, msg.message || 'Media engine error');
        break;
      }

      default:
        break;
    }
  }

  // --------------------------------------------------------------------------
  // Internal Cleanup & Callback Emitters
  // --------------------------------------------------------------------------

  _detachVideoListeners() {
    if (!this._boundVideoListeners || !this.video) return;
    const v = this.video;
    const b = this._boundVideoListeners;
    if (b.onTimeUpdate) v.removeEventListener('timeupdate', b.onTimeUpdate);
    if (b.onWaiting) v.removeEventListener('waiting', b.onWaiting);
    if (b.onSeeking) v.removeEventListener('seeking', b.onSeeking);
    if (b.onLoadedMetadata) v.removeEventListener('loadedmetadata', b.onLoadedMetadata);
    if (b.onError) v.removeEventListener('error', b.onError);
    this._boundVideoListeners = null;
  }

  async _resetMediaSession({ keepWorkerInput = false, keepSubtitles = false } = {}) {
    this._streamId += 1;
    this._streamGeneration += 1;
    this._audioGeneration += 1;
    this._queuedSeekTime = null;
    this._pendingInitialStartTime = null;
    this._needsInitialAlign = false;
    this._decodingInfo = null;

    if (!keepSubtitles) {
      this._subtitleGeneration += 1;
      this._activeSubtitleTrackId = null;
      this._lastSubtitleWindowTarget = -Infinity;
    }

    this._detachVideoListeners();

    if (this._webCodecsEngine) {
      const wc = this._webCodecsEngine;
      this._webCodecsEngine = null;
      try {
        await wc.destroy();
      } catch { /* ignore */ }
    }

    if (this._boundMsListeners) {
      const { ms, onStartStreaming, onEndStreaming } = this._boundMsListeners;
      try {
        ms.removeEventListener('startstreaming', onStartStreaming);
        ms.removeEventListener('endstreaming', onEndStreaming);
      } catch { /* ignore */ }
      this._boundMsListeners = null;
    }

    if (this._videoQueue) {
      this._videoQueue.dispose();
      this._videoQueue = null;
    }
    if (this._audioQueue) {
      this._audioQueue.dispose();
      this._audioQueue = null;
    }

    this._mediaSource = null;
    this._useManagedMediaSource = false;
    this._mmsStreamingAllowed = true;
    this._videoEof = false;
    this._audioEof = false;
    this._endOfStreamCalled = false;

    if (this._directBlobUrl) {
      URL.revokeObjectURL(this._directBlobUrl);
      this._directBlobUrl = null;
    }
    if (this._mseObjectUrl) {
      URL.revokeObjectURL(this._mseObjectUrl);
      this._mseObjectUrl = null;
    }

    if (this._worker) {
      this._worker.postMessage({
        type: MEDIA_WORKER_CMD.STOP,
        disposeInput: !keepWorkerInput,
        stopSubtitles: !keepSubtitles,
      });
    }

    if (!keepWorkerInput) {
      this._probe = null;
      this._plan = null;
      this._tier = PLAYBACK_TIER.UNSUPPORTED;
    }
  }

  _emitStatus(level, message, code = null) {
    this.callbacks.onStatus?.({ level, message, code });
  }

  _emitProgress(stage, ratio) {
    this.callbacks.onProgress?.({ stage, ratio });
  }

  _emitError(code, message, plan = this._plan, probe = this._probe) {
    this.callbacks.onError?.({ code, message, plan, probe });
  }
}
