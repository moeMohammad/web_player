/**
 * Lazy Web Audio gain booster (100%–300%) with gentle dynamic range protection.
 *
 * Keeps default 100% playback completely on the zero-overhead native browser
 * audio pipeline by deferring `AudioContext` and `MediaElementAudioSourceNode`
 * creation until the user actually requests boost > 100%.
 */

export const AUDIO_BOOST_MIN = 100;
export const AUDIO_BOOST_MAX = 300;

/**
 * Clamp boost percentage to `[100, 300]`.
 * @param {number} percent
 * @returns {number}
 */
export function clampBoostPercent(percent) {
  const num = typeof percent === 'number' ? percent : Number(percent);
  if (!Number.isFinite(num)) return AUDIO_BOOST_MIN;
  return Math.round(Math.min(AUDIO_BOOST_MAX, Math.max(AUDIO_BOOST_MIN, num)));
}

/**
 * Safely apply a target value to an AudioParam with smooth exponential ramp.
 * @param {AudioParam | undefined | null} param
 * @param {number} value
 * @param {number} now
 * @param {number} [timeConstant=0.02]
 */
function setAudioParamSmooth(param, value, now, timeConstant = 0.02) {
  if (!param) return;
  try {
    if (typeof param.setTargetAtTime === 'function' && Number.isFinite(now)) {
      param.setTargetAtTime(value, now, timeConstant);
      return;
    }
  } catch {
    // Fall back to direct value assignment below.
  }
  try {
    param.value = value;
  } catch {
    // Ignore read-only / closed context param errors.
  }
}

export class AudioBooster {
  /**
   * @param {HTMLMediaElement | null} videoElement
   * @param {{ onWarning?: (message: string) => void, AudioContextCtor?: typeof AudioContext }} [options]
   */
  constructor(videoElement, options = {}) {
    this._video = videoElement || null;
    this._onWarning = typeof options.onWarning === 'function' ? options.onWarning : null;
    this._AudioContextCtor = options.AudioContextCtor || null;

    /** @type {AudioContext | null} */
    this._ctx = null;
    /** @type {MediaElementAudioSourceNode | null} */
    this._source = null;
    /** @type {GainNode | null} */
    this._gain = null;
    /** @type {DynamicsCompressorNode | null} */
    this._compressor = null;

    this._boostPercent = AUDIO_BOOST_MIN;
    this._initialized = false;
    this._supported = true;
    this._warnedUnsupported = false;
    this._destroyed = false;
  }

  /**
   * Resolve the browser's AudioContext constructor safely.
   * @returns {typeof AudioContext | null}
   */
  _resolveAudioContextCtor() {
    if (this._AudioContextCtor) return this._AudioContextCtor;
    if (typeof globalThis === 'undefined') return null;
    return globalThis.AudioContext || globalThis.webkitAudioContext || null;
  }

  /**
   * Emit a single clear warning when Web Audio boost cannot be enabled.
   * @param {string} reason
   * @param {unknown} [err]
   */
  _warnOnce(reason, err) {
    if (this._warnedUnsupported) return;
    this._warnedUnsupported = true;
    if (err) {
      console.warn(`[AudioBooster] ${reason}`, err);
    } else {
      console.warn(`[AudioBooster] ${reason}`);
    }
    if (this._onWarning) {
      try {
        this._onWarning(reason);
      } catch {
        // Ignore UI callback failures.
      }
    }
  }

  /**
   * Lazily build `MediaElementSource -> GainNode -> DynamicsCompressor -> destination`.
   * Only invoked when boost > 100%.
   * @returns {boolean}
   */
  _ensureGraph() {
    if (this._destroyed) return false;
    if (this._initialized) return true;
    if (!this._supported) return false;

    if (!this._video) {
      this._supported = false;
      this._warnOnce('Audio boost is unavailable because no media element is attached.');
      return false;
    }

    const Ctor = this._resolveAudioContextCtor();
    if (!Ctor) {
      this._supported = false;
      this._warnOnce('Audio boost (>100%) is unavailable because Web Audio API is not supported in this browser.');
      return false;
    }

    let ctx = null;
    let source = null;
    let gain = null;
    let compressor = null;

    try {
      ctx = new Ctor();
      if (typeof ctx.createMediaElementSource !== 'function') {
        throw new Error('createMediaElementSource is not available');
      }

      source = ctx.createMediaElementSource(this._video);
      gain = ctx.createGain();
      gain.gain.value = 1;

      if (typeof ctx.createDynamicsCompressor === 'function') {
        compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -6;
        compressor.knee.value = 12;
        compressor.ratio.value = 8;
        compressor.attack.value = 0.005;
        compressor.release.value = 0.15;

        source.connect(gain);
        gain.connect(compressor);
        compressor.connect(ctx.destination);
      } else {
        source.connect(gain);
        gain.connect(ctx.destination);
      }

      this._ctx = ctx;
      this._source = source;
      this._gain = gain;
      this._compressor = compressor;
      this._initialized = true;
      return true;
    } catch (err) {
      // Clean up any partially created nodes/context so native audio isn't left stranded.
      try { source?.disconnect(); } catch { /* noop */ }
      try { gain?.disconnect(); } catch { /* noop */ }
      try { compressor?.disconnect(); } catch { /* noop */ }
      try {
        if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
          ctx.close().catch(() => {});
        }
      } catch { /* noop */ }

      this._supported = false;
      this._warnOnce(
        'Audio boost (>100%) could not attach to this browser audio pipeline (common on restricted iOS Safari sessions). Using standard 100% audio.',
        err,
      );
      return false;
    }
  }

  /**
   * Set audio boost percentage (`100` to `300`).
   * At `100%`, stays completely lazy if the Web Audio graph has not been created yet.
   * @param {number} percent
   * @returns {{ boostPercent: number, gain: number, active: boolean, supported: boolean }}
   */
  setBoostPercent(percent) {
    if (this._destroyed) {
      return {
        boostPercent: AUDIO_BOOST_MIN,
        gain: 1,
        active: false,
        supported: false,
      };
    }

    const clamped = clampBoostPercent(percent);
    this._boostPercent = clamped;

    // Stay completely on the native browser pipeline while at 100% and uninitialized.
    if (clamped <= AUDIO_BOOST_MIN && !this._initialized) {
      return {
        boostPercent: AUDIO_BOOST_MIN,
        gain: 1,
        active: false,
        supported: this._supported,
      };
    }

    if (!this._ensureGraph()) {
      this._boostPercent = AUDIO_BOOST_MIN;
      return {
        boostPercent: AUDIO_BOOST_MIN,
        gain: 1,
        active: false,
        supported: false,
      };
    }

    const targetGain = clamped / 100;
    const now = this._ctx?.currentTime ?? 0;

    setAudioParamSmooth(this._gain?.gain, targetGain, now, 0.02);

    if (this._compressor) {
      if (clamped > AUDIO_BOOST_MIN) {
        setAudioParamSmooth(this._compressor.threshold, -6, now, 0.02);
        setAudioParamSmooth(this._compressor.knee, 12, now, 0.02);
        setAudioParamSmooth(this._compressor.ratio, 8, now, 0.02);
      } else {
        // Unity 1:1 pass-through when dialed back down to 100%.
        setAudioParamSmooth(this._compressor.threshold, 0, now, 0.02);
        setAudioParamSmooth(this._compressor.knee, 0, now, 0.02);
        setAudioParamSmooth(this._compressor.ratio, 1, now, 0.02);
      }
    }

    // Attempt to wake suspended/interrupted context (best effort; user gestures also call resumeIfNeeded).
    this.resumeIfNeeded();

    return {
      boostPercent: clamped,
      gain: targetGain,
      active: clamped > AUDIO_BOOST_MIN,
      supported: this._supported,
    };
  }

  /**
   * Resume a suspended or iOS-interrupted AudioContext during a user gesture.
   * Safe no-op when boost graph has not been lazily created.
   * @returns {Promise<boolean>}
   */
  async resumeIfNeeded() {
    if (this._destroyed || !this._initialized || !this._ctx) {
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
   * @returns {number} Boost percentage in `[100, 300]`
   */
  getBoostPercent() {
    return this._boostPercent;
  }

  /**
   * @returns {number} Linear gain multiplier in `[1.0, 3.0]`
   */
  getGainMultiplier() {
    return this._boostPercent / 100;
  }

  /**
   * True once the lazy Web Audio graph has been instantiated and not destroyed.
   * @returns {boolean}
   */
  isGraphInitialized() {
    return this._initialized && !this._destroyed;
  }

  /**
   * @returns {boolean}
   */
  isSupported() {
    return this._supported;
  }

  /**
   * Disconnect nodes and close AudioContext cleanly.
   */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;

    try { this._source?.disconnect(); } catch { /* noop */ }
    try { this._gain?.disconnect(); } catch { /* noop */ }
    try { this._compressor?.disconnect(); } catch { /* noop */ }

    const ctx = this._ctx;
    this._source = null;
    this._gain = null;
    this._compressor = null;
    this._ctx = null;
    this._initialized = false;
    this._boostPercent = AUDIO_BOOST_MIN;

    if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
      try {
        const p = ctx.close();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {});
        }
      } catch {
        // Ignore close errors.
      }
    }
  }
}
