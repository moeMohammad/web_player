/**
 * Studio-clean Web Audio DSP processing chain:
 * - 10-band Graphic Equalizer (`32 Hz` lowshelf, 8 peaking bands `Q=1.4`, `16 kHz` highshelf, `-12..+12 dB`)
 * - Dialogue Clarity (`85 Hz` rumble high-pass + `+4.5 dB @ 2.5 kHz, Q=0.9` vocal presence)
 * - Night Mode DRC (`threshold -28 dB, knee 24, ratio 8, attack 5 ms, release 250 ms` + `+4 dB` makeup gain)
 * - Transparent `-4 dB` safety soft-limiter when boost > 100% and Night Mode is off
 * - Clean Mono Downmix (`channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers'`)
 * - Smooth Gain Boost (`100..300%`, `setTargetAtTime` `tau = 0.025s`)
 *
 * Supports two integration modes:
 * 1. `connectWorklet(audioContext, workletNode, destination)` — always active for Tier 2/3 `AudioMasterClock`.
 * 2. `attachToMediaElement(videoElement)` — strictly lazy for Tier 0/1 `<video>` (0% Web Audio overhead
 *    until `setDsp(dsp)` receives `!isAudioDspNeutral(dsp)`).
 */

import {
  DEFAULT_AUDIO_DSP,
  EQ_BAND_FREQUENCIES,
  EQ_PRESETS,
  isAudioDspNeutral,
} from '../contracts.js';

export const DSP_BOOST_MIN = 100;
export const DSP_BOOST_MAX = 300;
export const DSP_EQ_GAIN_MIN_DB = -12;
export const DSP_EQ_GAIN_MAX_DB = 12;
export const DSP_AV_SYNC_MIN_MS = -5000;
export const DSP_AV_SYNC_MAX_MS = 5000;

const RAMP_TIME_CONSTANT_SEC = 0.025;
const EQ_PEAKING_Q = 1.4;
const DIALOGUE_HP_ACTIVE_HZ = 85;
const DIALOGUE_HP_BYPASS_HZ = 10;
const DIALOGUE_HP_Q = 0.707;
const DIALOGUE_PRESENCE_HZ = 2500;
const DIALOGUE_PRESENCE_Q = 0.9;
const DIALOGUE_PRESENCE_GAIN_DB = 4.5;
const NIGHT_MAKEUP_LINEAR = Math.pow(10, 4 / 20); // +4 dB (~1.5849x)

/**
 * Clamp a numeric value into `[min, max]` with fallback when non-finite.
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampFinite(value, min, max, fallback) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return num < min ? min : num > max ? max : num;
}

/**
 * Compute normalized 10-band EQ gains (in dB, clamped to `[-12, +12]`) from partial
 * or full `AudioDspSettings`, honoring named `EQ_PRESETS` cleanly.
 *
 * @param {Partial<import('../contracts.js').AudioDspSettings> | null | undefined} dsp
 * @returns {number[]}
 */
export function computeEqBandGains(dsp) {
  const bandCount = EQ_BAND_FREQUENCIES.length;
  const presetKey = typeof dsp?.eqPreset === 'string' && Object.prototype.hasOwnProperty.call(EQ_PRESETS, dsp.eqPreset)
    ? dsp.eqPreset
    : DEFAULT_AUDIO_DSP.eqPreset;

  const hasBandsArray = Array.isArray(dsp?.eqBands) && dsp.eqBands.length > 0;
  let allBandsZero = true;
  if (hasBandsArray) {
    for (let i = 0; i < Math.min(bandCount, dsp.eqBands.length); i++) {
      const val = Number(dsp.eqBands[i]);
      if (Number.isFinite(val) && Math.abs(val) >= 1e-4) {
        allBandsZero = false;
        break;
      }
    }
  }

  // If a named non-flat/non-custom preset is requested and bands were omitted or still all-zero,
  // resolve directly to the preset's curve.
  const usePresetCurve = (
    presetKey !== 'custom'
    && presetKey !== 'flat'
    && (!hasBandsArray || allBandsZero)
  );

  const source = usePresetCurve
    ? EQ_PRESETS[presetKey]
    : (hasBandsArray ? dsp.eqBands : (EQ_PRESETS[presetKey] || EQ_PRESETS.flat));

  /** @type {number[]} */
  const gains = new Array(bandCount);
  for (let i = 0; i < bandCount; i++) {
    gains[i] = clampFinite(source[i], DSP_EQ_GAIN_MIN_DB, DSP_EQ_GAIN_MAX_DB, 0);
  }
  return gains;
}

/**
 * Normalize and clamp any partial `AudioDspSettings` object into a safe, complete settings object.
 *
 * @param {Partial<import('../contracts.js').AudioDspSettings> | null | undefined} dsp
 * @returns {import('../contracts.js').AudioDspSettings}
 */
export function clampDspSettings(dsp) {
  const src = dsp && typeof dsp === 'object' ? dsp : DEFAULT_AUDIO_DSP;
  const boostPercent = Math.round(
    clampFinite(src.boostPercent, DSP_BOOST_MIN, DSP_BOOST_MAX, DEFAULT_AUDIO_DSP.boostPercent),
  );
  const avSyncOffsetMs = Math.round(
    clampFinite(src.avSyncOffsetMs, DSP_AV_SYNC_MIN_MS, DSP_AV_SYNC_MAX_MS, DEFAULT_AUDIO_DSP.avSyncOffsetMs),
  );
  const eqPreset = typeof src.eqPreset === 'string' && Object.prototype.hasOwnProperty.call(EQ_PRESETS, src.eqPreset)
    ? src.eqPreset
    : DEFAULT_AUDIO_DSP.eqPreset;
  const eqBands = computeEqBandGains({ eqPreset, eqBands: src.eqBands });

  return {
    boostPercent,
    avSyncOffsetMs,
    nightMode: Boolean(src.nightMode),
    dialogueBoost: Boolean(src.dialogueBoost),
    monoDownmix: Boolean(src.monoDownmix),
    eqPreset,
    eqBands,
  };
}

/**
 * Smoothly ramp an `AudioParam` with `setTargetAtTime` (`tau = 0.025s`), falling back to
 * direct `.value` assignment on mock or non-standard contexts.
 * @param {AudioParam | null | undefined} param
 * @param {number} value
 * @param {number} now
 * @param {number} [tau=RAMP_TIME_CONSTANT_SEC]
 */
function setParamSmooth(param, value, now, tau = RAMP_TIME_CONSTANT_SEC) {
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
    // Ignore read-only / closed context param writes.
  }
}

/**
 * Safely disconnect an AudioNode without throwing if already disconnected.
 * @param {AudioNode | null | undefined} node
 */
function safeDisconnect(node) {
  if (!node || typeof node.disconnect !== 'function') return;
  try {
    node.disconnect();
  } catch {
    // Ignore disconnect errors on already detached/closed nodes.
  }
}

export class AudioDspChain {
  /**
   * @param {{
   *   initialDsp?: Partial<import('../contracts.js').AudioDspSettings>,
   *   onWarning?: (message: string) => void,
   *   AudioContextCtor?: typeof AudioContext,
   * }} [options]
   */
  constructor(options = {}) {
    this._onWarning = typeof options.onWarning === 'function' ? options.onWarning : null;
    this._AudioContextCtor = options.AudioContextCtor || null;

    this._dsp = clampDspSettings(options.initialDsp || DEFAULT_AUDIO_DSP);

    /** @type {'none' | 'worklet' | 'media-element'} */
    this._mode = 'none';
    /** @type {HTMLMediaElement | null} */
    this._mediaElement = null;
    /** @type {AudioContext | null} */
    this._ctx = null;
    this._ownsContext = false;

    /** @type {AudioNode | null} */
    this._sourceNode = null;
    /** @type {AudioNode | null} */
    this._destinationNode = null;

    /** @type {GainNode | null} */
    this._downmixNode = null;
    /** @type {BiquadFilterNode[]} */
    this._eqFilters = [];
    /** @type {BiquadFilterNode | null} */
    this._dialogueHp = null;
    /** @type {BiquadFilterNode | null} */
    this._dialoguePeak = null;
    /** @type {GainNode | null} */
    this._boostGain = null;
    /** @type {DynamicsCompressorNode | null} */
    this._compressor = null;
    /** @type {GainNode | null} */
    this._makeupGain = null;
    /** @type {DelayNode | null} */
    this._delayNode = null;

    this._attached = false;
    this._supported = true;
    this._warnedUnsupported = false;
    this._destroyed = false;
  }

  /**
   * Resolve the browser's `AudioContext` constructor safely.
   * @returns {typeof AudioContext | null}
   */
  _resolveAudioContextCtor() {
    if (this._AudioContextCtor) return this._AudioContextCtor;
    if (typeof globalThis === 'undefined') return null;
    return globalThis.AudioContext || globalThis.webkitAudioContext || null;
  }

  /**
   * Emit a single clear warning when Web Audio DSP cannot attach.
   * @param {string} reason
   * @param {unknown} [err]
   */
  _warnOnce(reason, err) {
    if (this._warnedUnsupported) return;
    this._warnedUnsupported = true;
    if (err) {
      console.warn(`[AudioDspChain] ${reason}`, err);
    } else {
      console.warn(`[AudioDspChain] ${reason}`);
    }
    if (this._onWarning) {
      try {
        this._onWarning(reason);
      } catch {
        // Ignore callback failures.
      }
    }
  }

  /**
   * Disconnect and release all internal DSP nodes without changing `_dsp` state.
   */
  _teardownNodes() {
    if (this._mode === 'media-element') {
      safeDisconnect(this._sourceNode);
    }
    safeDisconnect(this._downmixNode);
    for (let i = 0; i < this._eqFilters.length; i++) {
      safeDisconnect(this._eqFilters[i]);
    }
    safeDisconnect(this._dialogueHp);
    safeDisconnect(this._dialoguePeak);
    safeDisconnect(this._boostGain);
    safeDisconnect(this._compressor);
    safeDisconnect(this._makeupGain);
    safeDisconnect(this._delayNode);

    this._sourceNode = null;
    this._destinationNode = null;
    this._downmixNode = null;
    this._eqFilters = [];
    this._dialogueHp = null;
    this._dialoguePeak = null;
    this._boostGain = null;
    this._compressor = null;
    this._makeupGain = null;
    this._delayNode = null;
    this._attached = false;

    const ctx = this._ctx;
    const ownsCtx = this._ownsContext;
    this._ctx = null;
    this._ownsContext = false;

    if (ownsCtx && ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
      try {
        const p = ctx.close();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {});
        }
      } catch {
        // Ignore AudioContext close errors.
      }
    }
  }

  /**
   * Construct and connect the full studio DSP graph between `sourceNode` and `destinationNode`.
   * @param {AudioContext} ctx
   * @param {AudioNode} sourceNode
   * @param {AudioNode} destinationNode
   * @param {boolean} includeDelayNode
   */
  _buildGraph(ctx, sourceNode, destinationNode, includeDelayNode) {
    /** @type {AudioNode[]} */
    const chain = [];

    // 1. Mono Downmix / Stereo Routing stage
    const downmixNode = ctx.createGain();
    downmixNode.gain.value = 1;
    downmixNode.channelCount = this._dsp.monoDownmix ? 1 : 2;
    downmixNode.channelCountMode = 'explicit';
    downmixNode.channelInterpretation = 'speakers';
    chain.push(downmixNode);

    // 2. 10-band Graphic Equalizer
    /** @type {BiquadFilterNode[]} */
    const eqFilters = [];
    if (typeof ctx.createBiquadFilter === 'function') {
      const bandGains = computeEqBandGains(this._dsp);
      const lastIndex = EQ_BAND_FREQUENCIES.length - 1;
      for (let i = 0; i < EQ_BAND_FREQUENCIES.length; i++) {
        const filter = ctx.createBiquadFilter();
        if (i === 0) {
          filter.type = 'lowshelf';
        } else if (i === lastIndex) {
          filter.type = 'highshelf';
        } else {
          filter.type = 'peaking';
          filter.Q.value = EQ_PEAKING_Q;
        }
        filter.frequency.value = EQ_BAND_FREQUENCIES[i];
        filter.gain.value = bandGains[i];
        eqFilters.push(filter);
        chain.push(filter);
      }
    }

    // 3. Dialogue Clarity (85 Hz rumble high-pass + +4.5 dB @ 2.5 kHz presence peak)
    let dialogueHp = null;
    let dialoguePeak = null;
    if (typeof ctx.createBiquadFilter === 'function') {
      dialogueHp = ctx.createBiquadFilter();
      dialogueHp.type = 'highpass';
      dialogueHp.frequency.value = this._dsp.dialogueBoost
        ? DIALOGUE_HP_ACTIVE_HZ
        : DIALOGUE_HP_BYPASS_HZ;
      dialogueHp.Q.value = DIALOGUE_HP_Q;
      chain.push(dialogueHp);

      dialoguePeak = ctx.createBiquadFilter();
      dialoguePeak.type = 'peaking';
      dialoguePeak.frequency.value = DIALOGUE_PRESENCE_HZ;
      dialoguePeak.Q.value = DIALOGUE_PRESENCE_Q;
      dialoguePeak.gain.value = this._dsp.dialogueBoost ? DIALOGUE_PRESENCE_GAIN_DB : 0;
      chain.push(dialoguePeak);
    }

    // 4. Boost Gain Stage (100..300%)
    const boostGain = ctx.createGain();
    boostGain.gain.value = this._dsp.boostPercent / 100;
    chain.push(boostGain);

    // 5. Night Mode DRC / Safety Soft-Limiter Compressor
    let compressor = null;
    if (typeof ctx.createDynamicsCompressor === 'function') {
      compressor = ctx.createDynamicsCompressor();
      chain.push(compressor);
    }

    // 6. Night Mode Makeup Gain (+4 dB when Night Mode active, unity otherwise)
    const makeupGain = ctx.createGain();
    makeupGain.gain.value = this._dsp.nightMode ? NIGHT_MAKEUP_LINEAR : 1;
    chain.push(makeupGain);

    // 7. Optional positive A/V sync DelayNode for Tier 0/1 MediaElement mode
    let delayNode = null;
    if (includeDelayNode && typeof ctx.createDelay === 'function') {
      delayNode = ctx.createDelay(5.0);
      const delaySec = this._dsp.avSyncOffsetMs > 0
        ? Math.min(5.0, this._dsp.avSyncOffsetMs / 1000)
        : 0;
      delayNode.delayTime.value = delaySec;
      chain.push(delayNode);
    }

    // Connect entire chain cleanly: sourceNode -> chain[0] -> ... -> chain[n-1] -> destinationNode
    let prev = sourceNode;
    for (let i = 0; i < chain.length; i++) {
      prev.connect(chain[i]);
      prev = chain[i];
    }
    prev.connect(destinationNode);

    this._sourceNode = sourceNode;
    this._destinationNode = destinationNode;
    this._downmixNode = downmixNode;
    this._eqFilters = eqFilters;
    this._dialogueHp = dialogueHp;
    this._dialoguePeak = dialoguePeak;
    this._boostGain = boostGain;
    this._compressor = compressor;
    this._makeupGain = makeupGain;
    this._delayNode = delayNode;
    this._attached = true;

    this._applyParametersToGraph(true);
  }

  /**
   * Apply current `this._dsp` values to all live Web Audio nodes smoothly.
   * @param {boolean} [immediate=false]
   */
  _applyParametersToGraph(immediate = false) {
    if (!this._attached || !this._ctx) return;

    const now = this._ctx.currentTime ?? 0;
    const apply = (param, value) => {
      if (!param) return;
      if (immediate) {
        try {
          param.value = value;
        } catch {
          // Ignore read-only param errors.
        }
      } else {
        setParamSmooth(param, value, now, RAMP_TIME_CONSTANT_SEC);
      }
    };

    // 1. Mono Downmix / Stereo Channel Configuration
    if (this._downmixNode) {
      try {
        this._downmixNode.channelCount = this._dsp.monoDownmix ? 1 : 2;
        this._downmixNode.channelCountMode = 'explicit';
        this._downmixNode.channelInterpretation = 'speakers';
      } catch {
        // Ignore channel configuration errors on restricted AudioNode implementations.
      }
    }

    // 2. 10-band Graphic EQ
    const bandGains = computeEqBandGains(this._dsp);
    for (let i = 0; i < this._eqFilters.length; i++) {
      apply(this._eqFilters[i]?.gain, bandGains[i] ?? 0);
    }

    // 3. Dialogue Clarity
    if (this._dialogueHp) {
      apply(
        this._dialogueHp.frequency,
        this._dsp.dialogueBoost ? DIALOGUE_HP_ACTIVE_HZ : DIALOGUE_HP_BYPASS_HZ,
      );
    }
    if (this._dialoguePeak) {
      apply(
        this._dialoguePeak.gain,
        this._dsp.dialogueBoost ? DIALOGUE_PRESENCE_GAIN_DB : 0,
      );
    }

    // 4. Gain Boost (100..300%)
    if (this._boostGain) {
      apply(this._boostGain.gain, this._dsp.boostPercent / 100);
    }

    // 5. Night Mode DRC vs Safety Soft-Limiter vs Transparent Bypass
    if (this._compressor) {
      if (this._dsp.nightMode) {
        apply(this._compressor.threshold, -28);
        apply(this._compressor.knee, 24);
        apply(this._compressor.ratio, 8);
        apply(this._compressor.attack, 0.005);
        apply(this._compressor.release, 0.25);
      } else if (this._dsp.boostPercent > DSP_BOOST_MIN) {
        // Transparent safety soft-limiter at -4 dB only when boost > 100%.
        apply(this._compressor.threshold, -4);
        apply(this._compressor.knee, 6);
        apply(this._compressor.ratio, 12);
        apply(this._compressor.attack, 0.003);
        apply(this._compressor.release, 0.15);
      } else {
        // Unity 1:1 transparent bypass.
        apply(this._compressor.threshold, 0);
        apply(this._compressor.knee, 0);
        apply(this._compressor.ratio, 1);
        apply(this._compressor.attack, 0.005);
        apply(this._compressor.release, 0.25);
      }
    }

    // 6. Night Mode Makeup Gain (+4 dB)
    if (this._makeupGain) {
      apply(this._makeupGain.gain, this._dsp.nightMode ? NIGHT_MAKEUP_LINEAR : 1);
    }

    // 7. MediaElement positive A/V sync offset delay
    if (this._delayNode) {
      const delaySec = this._dsp.avSyncOffsetMs > 0
        ? Math.min(5.0, this._dsp.avSyncOffsetMs / 1000)
        : 0;
      apply(this._delayNode.delayTime, delaySec);
    }
  }

  /**
   * Lazily instantiate `AudioContext` + `MediaElementAudioSourceNode` + DSP chain
   * for Tier 0/1 `<video>` playback. Only called once DSP becomes non-neutral.
   * @returns {boolean}
   */
  _ensureMediaElementGraph() {
    if (this._destroyed) return false;
    if (this._attached) return true;
    if (!this._supported) return false;

    if (!this._mediaElement) {
      this._supported = false;
      this._warnOnce('Audio DSP is unavailable because no media element is attached.');
      return false;
    }

    const Ctor = this._resolveAudioContextCtor();
    if (!Ctor) {
      this._supported = false;
      this._warnOnce('Audio DSP is unavailable because Web Audio API is not supported in this browser.');
      return false;
    }

    let ctx = null;
    let source = null;
    try {
      ctx = new Ctor();
      if (typeof ctx.createMediaElementSource !== 'function') {
        throw new Error('createMediaElementSource is not available');
      }
      source = ctx.createMediaElementSource(this._mediaElement);
      this._ctx = ctx;
      this._ownsContext = true;
      this._buildGraph(ctx, source, ctx.destination, true);
      return true;
    } catch (err) {
      safeDisconnect(source);
      this._teardownNodes();
      if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
        try {
          const p = ctx.close();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          // Ignore close errors.
        }
      }
      this._supported = false;
      this._warnOnce(
        'Audio DSP could not attach to this browser media element pipeline. Continuing with native audio.',
        err,
      );
      return false;
    }
  }

  /**
   * Integration Mode 1 (Tier 2/3): Always-active Web Audio DSP chain wired between an
   * `AudioWorkletNode` and a destination node (e.g. master volume `GainNode` or `ctx.destination`).
   * Does not take ownership of `audioContext`.
   *
   * @param {AudioContext} audioContext
   * @param {AudioNode} workletNode
   * @param {AudioNode} [destination]
   * @returns {boolean}
   */
  connectWorklet(audioContext, workletNode, destination) {
    if (this._destroyed || !audioContext || !workletNode) {
      return false;
    }

    this._teardownNodes();
    this._mode = 'worklet';
    this._mediaElement = null;
    this._ctx = audioContext;
    this._ownsContext = false;

    try {
      const dest = destination || audioContext.destination;
      this._buildGraph(audioContext, workletNode, dest, false);
      return true;
    } catch (err) {
      this._teardownNodes();
      this._warnOnce('Failed to connect AudioWorklet DSP graph.', err);
      return false;
    }
  }

  /**
   * Integration Mode 2 (Tier 0/1 `<video>`): Strictly lazy attachment.
   * Stores the `<video>` reference without creating an `AudioContext` or calling
   * `createMediaElementSource()` until `setDsp()` receives non-neutral settings.
   *
   * @param {HTMLMediaElement | null} videoElement
   * @returns {boolean} True if currently attached to Web Audio, false while lazy/neutral.
   */
  attachToMediaElement(videoElement) {
    if (this._destroyed) return false;
    if (this._mode === 'media-element' && this._mediaElement === videoElement) {
      return this._attached;
    }

    this._teardownNodes();
    this._mode = 'media-element';
    this._mediaElement = videoElement || null;

    if (this._mediaElement && !isAudioDspNeutral(this._dsp)) {
      const ok = this._ensureMediaElementGraph();
      if (ok) {
        this.resumeIfNeeded();
      }
      return ok;
    }

    return false;
  }

  /**
   * Update DSP settings (10-band EQ, Night Mode, Dialogue Clarity, Mono Downmix, Boost, A/V Sync).
   * In Tier 0/1 `media-element` mode, stays 100% lazy while `isAudioDspNeutral(dsp)` is true.
   *
   * @param {Partial<import('../contracts.js').AudioDspSettings>} dspSettings
   * @returns {import('../contracts.js').AudioDspSettings}
   */
  setDsp(dspSettings) {
    if (this._destroyed) {
      return this.getDsp();
    }

    const normalized = clampDspSettings(dspSettings);
    this._dsp = normalized;

    if (this._mode === 'media-element') {
      if (!this._attached) {
        if (isAudioDspNeutral(normalized)) {
          // Stay completely lazy: 0% Web Audio overhead on default neutral playback.
          return this.getDsp();
        }
        if (!this._ensureMediaElementGraph()) {
          return this.getDsp();
        }
      }
      this._applyParametersToGraph(false);
      this.resumeIfNeeded();
      return this.getDsp();
    }

    if (this._attached) {
      this._applyParametersToGraph(false);
    }

    return this.getDsp();
  }

  /**
   * Return a defensive copy of the current normalized DSP settings.
   * @returns {import('../contracts.js').AudioDspSettings}
   */
  getDsp() {
    return {
      ...this._dsp,
      eqBands: [...this._dsp.eqBands],
    };
  }

  /**
   * True when the Web Audio DSP graph is currently built and active.
   * @returns {boolean}
   */
  isAttached() {
    return this._attached && !this._destroyed;
  }

  /**
   * True unless Web Audio attachment previously failed on an unsupported browser/session.
   * @returns {boolean}
   */
  isSupported() {
    return this._supported && !this._destroyed;
  }

  /**
   * Resume a `'suspended'` or Safari `'interrupted'` AudioContext on a user gesture.
   * Safe no-op while lazy / unattached.
   * @returns {Promise<boolean>}
   */
  async resumeIfNeeded() {
    if (this._destroyed || !this._attached || !this._ctx) {
      return false;
    }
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
   * Disconnect all DSP nodes and close owned `AudioContext` (media-element mode only).
   */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._teardownNodes();
    this._mediaElement = null;
    this._mode = 'none';
    this._dsp = clampDspSettings(DEFAULT_AUDIO_DSP);
  }
}
