/**
 * Hardware-DAC Master Audio Clock (`AudioMasterClock`) for Tier 2/3 lossless PCM playback.
 *
 * Wraps:
 * - `AudioContext` + `AudioWorkletNode('web-player-pcm-processor')`
 * - `SabAudioRingBuffer` (lock-free SPSC `SharedArrayBuffer`) with automatic `MessagePort` fallback
 * - `AudioDspChain` (10-band EQ, Dialogue Clarity, Night Mode DRC, Mono Downmix, Gain Boost)
 * - Master output `GainNode` (volume + mute)
 *
 * Computes sub-millisecond presented media timestamps using `audioContext.getOutputTimestamp()`
 * DAC latency compensation + exact frames consumed by the AudioWorklet + `avSyncOffsetMs / 1000`,
 * falling back smoothly to `baseLatency`/`outputLatency` and monotonic `performance.now()` when
 * `getOutputTimestamp()` returns 0 (before first quantum or on older WebKit).
 */

import { DEFAULT_AUDIO_DSP } from '../contracts.js';
import { AudioDspChain, clampDspSettings } from './audio-dsp-chain.js';
import { createRingBufferTransport } from './sab-ring-buffer.js';

const WORKLET_PROCESSOR_NAME = 'web-player-pcm-processor';

const VOLUME_RAMP_TAU_SEC = 0.015;
const MIN_PLAYBACK_RATE = 0.25;
const MAX_PLAYBACK_RATE = 4.0;
const MAX_DAC_LATENCY_SEC = 0.5;
const MAX_WALL_EXTRAPOLATION_SEC = 0.25;
const MAX_FALLBACK_INTERP_SEC = 0.15;

/**
 * Safely ramp an `AudioParam` smoothly with direct `.value` fallback.
 * @param {AudioParam | null | undefined} param
 * @param {number} value
 * @param {number} now
 * @param {number} [tau=VOLUME_RAMP_TAU_SEC]
 */
function setParamSmooth(param, value, now, tau = VOLUME_RAMP_TAU_SEC) {
  if (!param) return;
  try {
    if (typeof param.setTargetAtTime === 'function' && Number.isFinite(now)) {
      param.setTargetAtTime(value, now, tau);
      return;
    }
  } catch {
    // Fall back to direct assignment below.
  }
  try {
    param.value = value;
  } catch {
    // Ignore read-only / closed context param errors.
  }
}

/**
 * Clamp playback rate into `[0.25, 4.0]`.
 * @param {number} rate
 * @returns {number}
 */
function clampRate(rate) {
  const num = Number(rate);
  if (!Number.isFinite(num) || num <= 0) return 1.0;
  return num < MIN_PLAYBACK_RATE
    ? MIN_PLAYBACK_RATE
    : num > MAX_PLAYBACK_RATE
      ? MAX_PLAYBACK_RATE
      : num;
}

/**
 * Get current monotonic high-resolution timestamp in milliseconds.
 * @returns {number}
 */
function getNowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/**
 * Pure helper computing the exact hardware-DAC-compensated media presentation timestamp
 * in seconds. Zero DOM dependencies — fully unit-testable in Node.
 *
 * Math:
 * - Rendered cursor at AudioWorklet quantum head: `renderedSec = consumedMediaFrames / sampleRate`
 * - Hardware DAC presentation cursor via `getOutputTimestamp()`:
 *   `dacContextTime = outputTimestamp.contextTime + (nowMs - outputTimestamp.performanceTime) / 1000`
 * - Pipeline latency between AudioWorklet render cursor and acoustic speaker output:
 *   `dacLatencySec = clamp(contextCurrentTime - dacContextTime, 0, 0.5)`
 * - Presented media time:
 *   `baseMediaTime + max(0, renderedSec - dacLatencySec * playbackRate) + avSyncOffsetMs / 1000`
 *
 * Because `dacContextTime` advances smoothly with `nowMs` between 2.67 ms render quanta while
 * `contextCurrentTime` and `consumedMediaFrames` step together at each quantum boundary, the
 * two steps cancel out — yielding continuous, jitter-free, DAC-compensated playback time.
 *
 * @param {{
 *   baseMediaTime?: number,
 *   consumedMediaFrames?: number,
 *   sampleRate?: number,
 *   playbackRate?: number,
 *   avSyncOffsetMs?: number,
 *   paused?: boolean,
 *   contextCurrentTime?: number,
 *   outputTimestamp?: { contextTime?: number, performanceTime?: number } | null,
 *   nowMs?: number,
 *   baseLatency?: number,
 *   outputLatency?: number,
 *   fallbackElapsedSec?: number,
 * }} [params]
 * @returns {number} Presented media time in seconds (`>= 0`)
 */
export function computeClockMediaTime(params = {}) {
  const baseMediaTime = Number.isFinite(params.baseMediaTime) ? params.baseMediaTime : 0;
  const consumedMediaFrames = (
    Number.isFinite(params.consumedMediaFrames) && params.consumedMediaFrames > 0
      ? params.consumedMediaFrames
      : 0
  );
  const sampleRate = (
    Number.isFinite(params.sampleRate) && params.sampleRate > 0
      ? params.sampleRate
      : 48000
  );
  const playbackRate = clampRate(params.playbackRate ?? 1.0);
  const avSyncOffsetSec = Number.isFinite(params.avSyncOffsetMs)
    ? params.avSyncOffsetMs / 1000
    : 0;
  const paused = Boolean(params.paused);

  let renderedSec = consumedMediaFrames / sampleRate;

  const fallbackElapsedSec = (
    !paused
    && consumedMediaFrames > 0
    && Number.isFinite(params.fallbackElapsedSec)
    && params.fallbackElapsedSec > 0
  )
    ? Math.min(MAX_FALLBACK_INTERP_SEC, params.fallbackElapsedSec)
    : 0;

  const ctxTime = params.contextCurrentTime;
  const ts = params.outputTimestamp;
  const hasValidOutputTimestamp = Boolean(
    ts
    && Number.isFinite(ts.contextTime)
    && ts.contextTime > 0
    && Number.isFinite(ts.performanceTime)
    && ts.performanceTime > 0
    && Number.isFinite(ctxTime)
    && ctxTime > 0,
  );

  let dacLatencySec = 0;
  if (hasValidOutputTimestamp) {
    let dacContextTime = ts.contextTime;
    if (!paused && Number.isFinite(params.nowMs)) {
      const rawDeltaSec = (params.nowMs - ts.performanceTime) / 1000;
      const clampedDeltaSec = Math.max(
        -MAX_WALL_EXTRAPOLATION_SEC,
        Math.min(MAX_WALL_EXTRAPOLATION_SEC, rawDeltaSec),
      );
      dacContextTime += clampedDeltaSec;
    }
    dacLatencySec = Math.max(0, Math.min(MAX_DAC_LATENCY_SEC, ctxTime - dacContextTime));
    if (fallbackElapsedSec > 0) {
      renderedSec += fallbackElapsedSec * playbackRate;
    }
  } else {
    const baseLat = Number.isFinite(params.baseLatency) && params.baseLatency > 0
      ? params.baseLatency
      : 0;
    const outLat = Number.isFinite(params.outputLatency) && params.outputLatency > 0
      ? params.outputLatency
      : 0;
    dacLatencySec = Math.max(0, Math.min(MAX_DAC_LATENCY_SEC, baseLat + outLat));
    if (fallbackElapsedSec > 0) {
      renderedSec += fallbackElapsedSec * playbackRate;
    }
  }

  const effectivePlayedSec = consumedMediaFrames > 0
    ? Math.max(0, renderedSec - dacLatencySec * playbackRate)
    : 0;

  return Math.max(0, baseMediaTime + effectivePlayedSec + avSyncOffsetSec);
}

export class AudioMasterClock {
  /**
   * @param {{
   *   sampleRate?: number,
   *   channels?: number,
   *   capacityMs?: number,
   *   dspSettings?: Partial<import('../contracts.js').AudioDspSettings>,
   *   onUnderrun?: (info: { underrunCount: number, mediaTime: number }) => void,
   *   AudioContextCtor?: typeof AudioContext,
   *   AudioWorkletNodeCtor?: typeof AudioWorkletNode,
   *   workletUrl?: string | URL,
   *   forceTransportMode?: 'sab' | 'messageport',
   * }} [options]
   */
  constructor(options = {}) {
    this._sampleRate = Number.isFinite(options.sampleRate) && options.sampleRate > 0
      ? Math.round(options.sampleRate)
      : 48000;
    this._contextSampleRate = this._sampleRate;
    this._channels = Number.isFinite(options.channels) && options.channels > 0
      ? Math.min(8, Math.max(1, Math.floor(options.channels)))
      : 2;
    this._capacityMs = Number.isFinite(options.capacityMs) && options.capacityMs > 0
      ? options.capacityMs
      : 240;

    this._dspSettings = clampDspSettings(options.dspSettings || DEFAULT_AUDIO_DSP);
    this._onUnderrun = typeof options.onUnderrun === 'function' ? options.onUnderrun : null;

    this._AudioContextCtor = options.AudioContextCtor || null;
    this._AudioWorkletNodeCtor = options.AudioWorkletNodeCtor || null;
    this._workletUrl = options.workletUrl || null;
    this._forceTransportMode = options.forceTransportMode;

    /** @type {AudioContext | null} */
    this._ctx = null;
    /** @type {AudioWorkletNode | null} */
    this._workletNode = null;
    /** @type {GainNode | null} */
    this._masterGain = null;
    /** @type {AudioDspChain | null} */
    this._dspChain = null;
    /** @type {import('./sab-ring-buffer.js').SabAudioRingBuffer | import('./sab-ring-buffer.js').MessagePortAudioQueue | null} */
    this._transport = null;

    this._initialized = false;
    this._initPromise = null;
    this._destroyed = false;

    this._paused = true;
    this._volume = 1.0;
    this._muted = false;
    this._playbackRate = 1.0;

    this._baseMediaTime = 0;
    this._mediaFrameOffset = 0;
    this._pushedSinceFlush = 0;
    this._awaitingFirstPcm = true;
    this._frozenBaseTimeSec = null;
    this._lastStatsPerfMs = 0;
    this._lastUnderrunNotified = 0;
  }

  /**
   * @returns {typeof AudioContext | null}
   */
  _resolveAudioContextCtor() {
    if (this._AudioContextCtor) return this._AudioContextCtor;
    if (typeof globalThis === 'undefined') return null;
    return globalThis.AudioContext || globalThis.webkitAudioContext || null;
  }

  /**
   * Compute effective worklet resampling ratio compensating both user playbackRate
   * and any mismatch between media sampleRate and AudioContext DAC sampleRate.
   * @returns {number}
   */
  _computeEffectiveRate() {
    const ratio = this._contextSampleRate > 0
      ? this._sampleRate / this._contextSampleRate
      : 1.0;
    return this._playbackRate * ratio;
  }

  /**
   * Initialize `AudioContext`, register `AudioWorkletProcessor`, wire `SabAudioRingBuffer`
   * (or `MessagePort` fallback), connect `AudioDspChain` -> master `GainNode` -> `destination`.
   * @returns {Promise<void>}
   */
  async init() {
    if (this._destroyed) {
      throw new Error('AudioMasterClock has already been destroyed.');
    }
    if (this._initialized) {
      return;
    }
    if (this._initPromise) {
      return this._initPromise;
    }

    this._initPromise = this._doInit();
    try {
      await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  async _doInit() {
    const Ctor = this._resolveAudioContextCtor();
    if (!Ctor) {
      throw new Error('AudioContext is not supported in this environment.');
    }

    let ctx = null;
    try {
      ctx = new Ctor({
        sampleRate: this._sampleRate,
        latencyHint: 'interactive',
      });
    } catch {
      ctx = new Ctor();
    }

    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
      try {
        if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
          await ctx.close();
        }
      } catch {
        // Ignore cleanup errors.
      }
      throw new Error('AudioWorklet API is unavailable (requires a secure HTTPS/localhost context).');
    }

    this._contextSampleRate = Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0
      ? ctx.sampleRate
      : this._sampleRate;

    const transport = createRingBufferTransport({
      channels: this._channels,
      sampleRate: this._sampleRate,
      capacityMs: this._capacityMs,
      forceMode: this._forceTransportMode,
    });
    transport.setPaused(this._paused);
    transport.setPlaybackRate(this._computeEffectiveRate());

    let workletNode = null;
    let masterGain = null;
    let dspChain = null;

    try {
      const moduleUrl = this._workletUrl
        || new URL('./audio-worklet-processor.js', import.meta.url);
      await ctx.audioWorklet.addModule(moduleUrl);

      if (this._destroyed) {
        if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
          await ctx.close().catch(() => {});
        }
        return;
      }

      const WorkletNodeCtor = this._AudioWorkletNodeCtor || globalThis.AudioWorkletNode;
      if (!WorkletNodeCtor) {
        throw new Error('AudioWorkletNode constructor is not available.');
      }

      workletNode = new WorkletNodeCtor(ctx, WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [this._channels],
        processorOptions: {
          channels: this._channels,
          sampleRate: this._sampleRate,
          contextSampleRate: this._contextSampleRate,
          sabDescriptor: transport.type === 'sab' ? transport.getDescriptor() : null,
          playbackRate: this._playbackRate,
          paused: this._paused,
        },
      });

      if (transport.type === 'messageport' && typeof transport.attachPort === 'function') {
        transport.attachPort(workletNode.port);
      }

      if (workletNode.port) {
        workletNode.port.onmessage = (event) => this._handleWorkletMessage(event?.data);
      }

      masterGain = ctx.createGain();
      masterGain.gain.value = this._muted ? 0 : this._volume;

      dspChain = new AudioDspChain({ initialDsp: this._dspSettings });
      dspChain.connectWorklet(ctx, workletNode, masterGain);
      masterGain.connect(ctx.destination);

      this._ctx = ctx;
      this._transport = transport;
      this._workletNode = workletNode;
      this._masterGain = masterGain;
      this._dspChain = dspChain;
      this._initialized = true;

      if (!this._paused) {
        await this._resumeContextIfNeeded();
      }
    } catch (err) {
      try { workletNode?.disconnect(); } catch { /* noop */ }
      try { dspChain?.destroy(); } catch { /* noop */ }
      try { masterGain?.disconnect(); } catch { /* noop */ }
      try {
        if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
          await ctx.close();
        }
      } catch {
        // Ignore cleanup errors.
      }
      throw err;
    }
  }

  /**
   * Handle telemetry, flush acknowledgements, and underrun notifications from the worklet.
   * @param {any} msg
   */
  _handleWorkletMessage(msg) {
    if (this._destroyed || !msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'stats': {
        this._lastStatsPerfMs = getNowMs();
        if (this._transport && typeof this._transport.syncRemoteStats === 'function') {
          this._transport.syncRemoteStats(msg);
        }
        break;
      }

      case 'flushed': {
        this._lastStatsPerfMs = getNowMs();
        if (this._transport && typeof this._transport.setAckFlushEpoch === 'function') {
          const epoch = Number.isFinite(msg.flushEpoch) ? (msg.flushEpoch | 0) : this._transport.getFlushEpoch();
          this._transport.setAckFlushEpoch(epoch);
        }
        break;
      }

      case 'underrun': {
        const count = Number.isFinite(msg.underrunCount)
          ? msg.underrunCount
          : (this._transport?.getUnderrunCount() ?? 0);
        if (count > this._lastUnderrunNotified) {
          this._lastUnderrunNotified = count;
          if (this._onUnderrun) {
            try {
              this._onUnderrun({
                underrunCount: count,
                mediaTime: this.getCurrentTime(),
              });
            } catch {
              // Ignore listener errors.
            }
          }
        }
        break;
      }

      default:
        break;
    }
  }

  /**
   * Resume a `'suspended'` or Safari `'interrupted'` AudioContext.
   * @returns {Promise<boolean>}
   */
  async _resumeContextIfNeeded() {
    if (this._destroyed || !this._ctx) return false;
    const state = this._ctx.state;
    if (state === 'suspended' || state === 'interrupted') {
      try {
        await this._ctx.resume();
        return this._ctx?.state === 'running';
      } catch {
        return false;
      }
    }
    return state === 'running';
  }

  /**
   * Read raw consumed media frames since last acknowledged flush (0 if flush is still pending ack).
   * @returns {number}
   */
  _getConsumedMediaFramesSinceAnchor() {
    if (!this._transport) return 0;
    const flushEpoch = this._transport.getFlushEpoch();
    const ackEpoch = this._transport.getAckFlushEpoch();
    if (ackEpoch !== flushEpoch) {
      return 0;
    }
    const raw = this._transport.getMediaPlayedFrames();
    return Math.max(0, raw - this._mediaFrameOffset);
  }

  /**
   * Compute live un-offset media time (without `avSyncOffsetMs`).
   * @param {boolean} forcePaused
   * @returns {number}
   */
  _computeBaseClockTime(forcePaused) {
    const consumedMediaFrames = this._getConsumedMediaFramesSinceAnchor();
    const nowMs = getNowMs();
    const isEffectivelyPaused = forcePaused || this._paused || this._ctx?.state !== 'running';

    let outputTimestamp = null;
    if (this._ctx && typeof this._ctx.getOutputTimestamp === 'function') {
      try {
        outputTimestamp = this._ctx.getOutputTimestamp();
      } catch {
        outputTimestamp = null;
      }
    }

    // In MessagePort mode, stats arrive every ~32 ms, so smoothly interpolate between stat packets.
    const isPortMode = this._transport?.type === 'messageport';
    const bufferedFrames = this._transport ? this._transport.availableRead() : 0;
    const fallbackElapsedSec = (
      isPortMode
      && !isEffectivelyPaused
      && consumedMediaFrames > 0
      && bufferedFrames > 0
      && this._lastStatsPerfMs > 0
    )
      ? Math.max(0, (nowMs - this._lastStatsPerfMs) / 1000)
      : 0;

    return computeClockMediaTime({
      baseMediaTime: this._baseMediaTime,
      consumedMediaFrames,
      sampleRate: this._sampleRate,
      playbackRate: this._playbackRate,
      avSyncOffsetMs: 0,
      paused: isEffectivelyPaused,
      contextCurrentTime: this._ctx?.currentTime ?? 0,
      outputTimestamp,
      nowMs,
      baseLatency: this._ctx?.baseLatency ?? 0,
      outputLatency: this._ctx?.outputLatency ?? 0,
      fallbackElapsedSec,
    });
  }

  /**
   * Push planar Float32 PCM frames into the ring buffer / MessagePort transport.
   * Returns the actual number of frames written (backpressure-friendly).
   *
   * @param {readonly Float32Array[] | Float32Array[]} planes
   * @param {number} frameCount
   * @param {number} [timestampSec]
   * @returns {number} Actual frames written
   */
  pushPlanarPcm(planes, frameCount, timestampSec) {
    if (this._destroyed || !this._initialized || !this._transport) {
      return 0;
    }
    if (!planes || planes.length === 0 || frameCount <= 0) {
      return 0;
    }

    const written = this._transport.writePlanar(planes, frameCount);
    if (written > 0) {
      if (this._awaitingFirstPcm && this._pushedSinceFlush === 0 && Number.isFinite(timestampSec)) {
        this._baseMediaTime = Math.max(0, timestampSec);
        if (this._paused && this._frozenBaseTimeSec === null) {
          this._frozenBaseTimeSec = this._baseMediaTime;
        }
      }
      this._pushedSinceFlush += written;
      this._awaitingFirstPcm = false;
    }
    return written;
  }

  /**
   * Number of free planar frames currently available to write without blocking.
   * @returns {number}
   */
  getAvailableWriteFrames() {
    if (!this._transport || this._destroyed) return 0;
    return this._transport.availableWrite();
  }

  /**
   * Seconds of PCM audio currently queued ahead of the AudioWorklet consumer.
   * @returns {number}
   */
  getBufferedSeconds() {
    if (!this._transport || this._destroyed || this._sampleRate <= 0) return 0;
    return this._transport.availableRead() / this._sampleRate;
  }

  /**
   * Anchor the master clock's media timestamp without clearing buffered audio.
   * @param {number} timeSec
   */
  setPlaybackPosition(timeSec) {
    const safeTime = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0;
    this._baseMediaTime = safeTime;
    if (this._transport && this._transport.getAckFlushEpoch() === this._transport.getFlushEpoch()) {
      this._mediaFrameOffset = this._transport.getMediaPlayedFrames();
    } else {
      this._mediaFrameOffset = 0;
    }
    this._awaitingFirstPcm = (this._transport?.availableRead() ?? 0) === 0;
    this._pushedSinceFlush = 0;
    if (this._paused) {
      this._frozenBaseTimeSec = safeTime;
    }
  }

  /**
   * Resume audio playback (wakes suspended/interrupted `AudioContext` and triggers
   * click-free 64-sample fade-in in the AudioWorklet).
   * @returns {Promise<void>}
   */
  async play() {
    if (this._destroyed) return;
    this._paused = false;
    this._frozenBaseTimeSec = null;

    if (this._transport) {
      this._transport.setPaused(false);
    }
    if (this._workletNode?.port) {
      this._workletNode.port.postMessage({ type: 'pause', paused: false });
    }
    await this._resumeContextIfNeeded();
  }

  /**
   * Pause audio playback cleanly (triggers click-free 64-sample fade-out in the AudioWorklet
   * and freezes `getCurrentTime()` cleanly without wall-clock drift).
   */
  pause() {
    if (this._destroyed) return;
    if (!this._paused) {
      this._frozenBaseTimeSec = this._computeBaseClockTime(false);
    }
    this._paused = true;

    if (this._transport) {
      this._transport.setPaused(true);
    }
    if (this._workletNode?.port) {
      this._workletNode.port.postMessage({ type: 'pause', paused: true });
    }
  }

  /**
   * Flush all buffered PCM audio (e.g. on seek or audio track switch) and re-anchor
   * the clock at `newTimeSec`. Triggers click-free fade-out/fade-in in the AudioWorklet.
   * @param {number} [newTimeSec]
   */
  flush(newTimeSec) {
    if (this._destroyed) return;
    const safeTime = Number.isFinite(newTimeSec) ? Math.max(0, newTimeSec) : this._baseMediaTime;

    let epoch = 0;
    if (this._transport) {
      epoch = this._transport.clear();
    }
    if (this._workletNode?.port) {
      this._workletNode.port.postMessage({ type: 'flush', flushEpoch: epoch });
    }

    this._baseMediaTime = safeTime;
    this._mediaFrameOffset = 0;
    this._pushedSinceFlush = 0;
    this._awaitingFirstPcm = true;
    this._lastStatsPerfMs = 0;
    if (this._paused) {
      this._frozenBaseTimeSec = safeTime;
    }
  }

  /**
   * Set master output volume (`0..1`) with smooth anti-zipper ramping.
   * @param {number} volume
   */
  setVolume(volume) {
    const num = Number(volume);
    const clamped = Number.isFinite(num) ? Math.min(1, Math.max(0, num)) : 1;
    this._volume = clamped;
    if (this._masterGain && this._ctx) {
      setParamSmooth(
        this._masterGain.gain,
        this._muted ? 0 : this._volume,
        this._ctx.currentTime ?? 0,
        VOLUME_RAMP_TAU_SEC,
      );
    }
  }

  /**
   * Set master mute state with smooth anti-zipper ramping.
   * @param {boolean} muted
   */
  setMuted(muted) {
    this._muted = Boolean(muted);
    if (this._masterGain && this._ctx) {
      setParamSmooth(
        this._masterGain.gain,
        this._muted ? 0 : this._volume,
        this._ctx.currentTime ?? 0,
        VOLUME_RAMP_TAU_SEC,
      );
    }
  }

  /**
   * Set playback rate (`0.25x–4.0x`). Updates the AudioWorklet resampler atomically and
   * over `MessagePort`, preserving exact media-frame timing.
   * @param {number} rate
   */
  setPlaybackRate(rate) {
    const clamped = clampRate(rate);
    this._playbackRate = clamped;
    const effectiveRate = this._computeEffectiveRate();

    if (this._transport) {
      this._transport.setPlaybackRate(effectiveRate);
    }
    if (this._workletNode?.port) {
      this._workletNode.port.postMessage({
        type: 'rate',
        playbackRate: clamped,
        effectiveRate,
      });
    }
  }

  /**
   * Apply live Audio DSP settings (10-band EQ, Night Mode DRC, Dialogue Clarity,
   * Mono Downmix, Gain Boost, and A/V Sync Offset).
   * @param {Partial<import('../contracts.js').AudioDspSettings>} dspSettings
   * @returns {import('../contracts.js').AudioDspSettings}
   */
  setDsp(dspSettings) {
    const normalized = clampDspSettings(dspSettings);
    this._dspSettings = normalized;
    if (this._dspChain) {
      this._dspChain.setDsp(normalized);
    }
    return this.getDsp();
  }

  /**
   * Return a copy of current normalized DSP settings.
   * @returns {import('../contracts.js').AudioDspSettings}
   */
  getDsp() {
    return {
      ...this._dspSettings,
      eqBands: [...this._dspSettings.eqBands],
    };
  }

  /**
   * Compute exact hardware-DAC-compensated media presentation timestamp in seconds.
   * @returns {number}
   */
  getCurrentTime() {
    const offsetSec = (this._dspSettings?.avSyncOffsetMs || 0) / 1000;
    if (this._paused && this._frozenBaseTimeSec !== null) {
      return Math.max(0, this._frozenBaseTimeSec + offsetSec);
    }
    const baseClock = this._computeBaseClockTime(false);
    return Math.max(0, baseClock + offsetSec);
  }

  /**
   * Compute signed drift in milliseconds between a candidate media timestamp (e.g. video PTS)
   * and the live hardware-DAC master audio clock:
   * - Positive: `mediaTimeSec` is ahead of audio (wait before presenting).
   * - Negative: `mediaTimeSec` is behind audio (present immediately or drop if very late).
   *
   * @param {number} mediaTimeSec
   * @returns {number} Drift in milliseconds
   */
  getDriftMs(mediaTimeSec) {
    if (!Number.isFinite(mediaTimeSec)) return 0;
    return (mediaTimeSec - this.getCurrentTime()) * 1000;
  }

  /**
   * Return detailed live audio clock, buffer, latency, and underrun telemetry.
   */
  getStats() {
    let dacLatencyMs = 0;
    if (this._ctx) {
      let ts = null;
      if (typeof this._ctx.getOutputTimestamp === 'function') {
        try {
          ts = this._ctx.getOutputTimestamp();
        } catch {
          ts = null;
        }
      }
      if (
        ts
        && Number.isFinite(ts.contextTime)
        && ts.contextTime > 0
        && Number.isFinite(ts.performanceTime)
        && ts.performanceTime > 0
        && Number.isFinite(this._ctx.currentTime)
        && this._ctx.currentTime > 0
      ) {
        const deltaSec = Math.max(
          -MAX_WALL_EXTRAPOLATION_SEC,
          Math.min(MAX_WALL_EXTRAPOLATION_SEC, (getNowMs() - ts.performanceTime) / 1000),
        );
        const latSec = Math.max(
          0,
          Math.min(MAX_DAC_LATENCY_SEC, this._ctx.currentTime - (ts.contextTime + deltaSec)),
        );
        dacLatencyMs = Math.round(latSec * 1000 * 10) / 10;
      } else {
        const latSec = Math.max(
          0,
          Math.min(
            MAX_DAC_LATENCY_SEC,
            (this._ctx.baseLatency || 0) + (this._ctx.outputLatency || 0),
          ),
        );
        dacLatencyMs = Math.round(latSec * 1000 * 10) / 10;
      }
    }

    return {
      initialized: this._initialized,
      transportMode: this._transport ? this._transport.type : 'none',
      sampleRate: this._sampleRate,
      contextSampleRate: this._contextSampleRate,
      channels: this._channels,
      bufferedSeconds: this.getBufferedSeconds(),
      bufferedFrames: this._transport ? this._transport.availableRead() : 0,
      capacityFrames: this._transport ? this._transport.capacityFrames : 0,
      totalPlayedFrames: this._transport ? this._transport.getTotalPlayedFrames() : 0,
      consumedMediaFrames: this._getConsumedMediaFramesSinceAnchor(),
      underrunCount: this._transport ? this._transport.getUnderrunCount() : 0,
      droppedFrames: this._transport ? this._transport.getDroppedFrames() : 0,
      currentTime: this.getCurrentTime(),
      playbackRate: this._playbackRate,
      avSyncOffsetMs: this._dspSettings.avSyncOffsetMs,
      dacLatencyMs,
      contextState: this._ctx?.state || 'closed',
      paused: this._paused,
    };
  }

  /**
   * Cleanly shut down the AudioWorkletProcessor, disconnect DSP/master gain nodes,
   * and close the `AudioContext`.
   * @returns {Promise<void>}
   */
  async destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._initialized = false;
    this._paused = true;

    if (this._transport) {
      this._transport.setPaused(true);
      this._transport.clear();
      if (typeof this._transport.detachPort === 'function') {
        this._transport.detachPort();
      }
    }

    if (this._workletNode) {
      try {
        if (this._workletNode.port) {
          this._workletNode.port.postMessage({ type: 'shutdown' });
          this._workletNode.port.onmessage = null;
        }
      } catch {
        // Ignore closed port errors.
      }
      try {
        this._workletNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }

    if (this._dspChain) {
      this._dspChain.destroy();
    }

    if (this._masterGain) {
      try {
        this._masterGain.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }

    const ctx = this._ctx;
    this._ctx = null;
    this._workletNode = null;
    this._masterGain = null;
    this._dspChain = null;
    this._transport = null;

    if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
      try {
        await ctx.close();
      } catch {
        // Ignore AudioContext close errors.
      }
    }
  }
}
