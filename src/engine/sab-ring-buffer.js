/**
 * Lock-free Single-Producer Single-Consumer (SPSC) planar Float32 audio ring buffer
 * backed by `SharedArrayBuffer`, with automatic `MessagePort` transferable-chunk fallback
 * when `crossOriginIsolated` or `SharedArrayBuffer` is unavailable.
 *
 * Pure ESM with zero DOM dependencies so it can run identically on the main thread,
 * inside an `AudioWorkletProcessor`, in Web Workers, and in Node.js unit tests.
 */

/** Byte size of the Int32 atomic control header (16 Int32 slots = 64-byte cache line). */
export const SAB_HEADER_BYTES = 64;

/**
 * Atomic Int32 control-header slot indices at byte offset 0 of the `SharedArrayBuffer`.
 *
 * Core SPSC indices & counters:
 * - `WRITE_INDEX`: producer write cursor in `[0, ringSize)`
 * - `READ_INDEX`: consumer read cursor in `[0, ringSize)`
 * - `DROPPED_FRAMES`: cumulative dropped frames counter
 * - `UNDERRUN_COUNT`: cumulative audio-thread underrun counter
 * - `TOTAL_PLAYED_LOW` / `TOTAL_PLAYED_HIGH`: 64-bit cumulative frames read by consumer
 * - `FLUSH_EPOCH`: monotonically incremented on every `clear()` / flush
 * - `PAUSED_FLAG`: `0` = running, `1` = paused
 */
export const SAB_CTRL = Object.freeze({
  WRITE_INDEX: 0,
  READ_INDEX: 1,
  DROPPED_FRAMES: 2,
  UNDERRUN_COUNT: 3,
  TOTAL_PLAYED_LOW: 4,
  TOTAL_PLAYED_HIGH: 5,
  FLUSH_EPOCH: 6,
  PAUSED_FLAG: 7,
  ACK_FLUSH_EPOCH: 8,
  FLUSHING: 9,
  TOTAL_PLAYED_SEQ: 10,
  MEDIA_PLAYED_LOW: 11,
  MEDIA_PLAYED_HIGH: 12,
  MEDIA_PLAYED_SEQ: 13,
  MEDIA_PLAYED_FRAC: 14,
  PLAYBACK_RATE_MILLI: 15,
});

const UINT32_MOD = 0x100000000;
const FRAC_SCALE = 1_000_000;
const RATE_SCALE = 1_000_000;
const DEFAULT_CHANNELS = 2;
const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_CAPACITY_MS = 240;
const MIN_CHANNELS = 1;
const MAX_CHANNELS = 8;

/**
 * Clamp and sanitize channel count.
 * @param {number | undefined} channels
 * @returns {number}
 */
function normalizeChannels(channels) {
  const n = Number(channels);
  if (!Number.isFinite(n)) return DEFAULT_CHANNELS;
  return Math.min(MAX_CHANNELS, Math.max(MIN_CHANNELS, Math.floor(n)));
}

/**
 * Clamp and sanitize sample rate in Hz.
 * @param {number | undefined} sampleRate
 * @returns {number}
 */
function normalizeSampleRate(sampleRate) {
  const n = Number(sampleRate);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SAMPLE_RATE;
  return Math.max(8000, Math.min(384000, Math.round(n)));
}

/**
 * Resolve frame capacity from explicit `capacityFrames` or `capacityMs`.
 * @param {number} sampleRate
 * @param {number | undefined} capacityFrames
 * @param {number | undefined} capacityMs
 * @returns {number}
 */
function normalizeCapacityFrames(sampleRate, capacityFrames, capacityMs) {
  if (capacityFrames !== undefined && capacityFrames !== null) {
    const f = Number(capacityFrames);
    if (Number.isFinite(f) && f >= 1) {
      return Math.floor(f);
    }
  }
  const ms = Number.isFinite(Number(capacityMs)) && Number(capacityMs) > 0
    ? Number(capacityMs)
    : DEFAULT_CAPACITY_MS;
  return Math.max(256, Math.ceil((sampleRate * ms) / 1000));
}

/**
 * Zero-fill a range across an array of planar `Float32Array` channels without allocations.
 * @param {Float32Array[]} planes
 * @param {number} offset
 * @param {number} count
 */
function zeroFillPlanes(planes, offset, count) {
  if (count <= 0) return;
  const end = offset + count;
  for (let ch = 0; ch < planes.length; ch++) {
    const dst = planes[ch];
    if (!dst) continue;
    const limit = end < dst.length ? end : dst.length;
    for (let i = offset; i < limit; i++) {
      dst[i] = 0;
    }
  }
}

/**
 * Lock-free SPSC planar `Float32Array` ring buffer backed by `SharedArrayBuffer`.
 *
 * Internally allocates `capacityFrames + 1` ring slots per channel so the full
 * requested `capacityFrames` are usable without ambiguity between full and empty states.
 */
export class SabAudioRingBuffer {
  /**
   * @param {{
   *   channels?: number,
   *   sampleRate?: number,
   *   capacityMs?: number,
   *   capacityFrames?: number,
   *   sab?: SharedArrayBuffer,
   * }} [options]
   */
  constructor(options = {}) {
    if (typeof SharedArrayBuffer === 'undefined') {
      throw new Error('SharedArrayBuffer is not available in this environment.');
    }

    this.type = 'sab';
    this._channels = normalizeChannels(options.channels);
    this._sampleRate = normalizeSampleRate(options.sampleRate);
    this._capacityFrames = normalizeCapacityFrames(
      this._sampleRate,
      options.capacityFrames,
      options.capacityMs,
    );
    this._ringSize = this._capacityFrames + 1;

    const planeBytes = this._ringSize * Float32Array.BYTES_PER_ELEMENT;
    const requiredBytes = SAB_HEADER_BYTES + this._channels * planeBytes;

    const isExisting = Boolean(options.sab);
    if (isExisting) {
      if (
        !(options.sab instanceof SharedArrayBuffer)
        && !(typeof options.sab === 'object' && typeof options.sab.byteLength === 'number')
      ) {
        throw new TypeError('SabAudioRingBuffer: options.sab must be a SharedArrayBuffer.');
      }
      if (options.sab.byteLength < requiredBytes) {
        throw new RangeError(
          `SabAudioRingBuffer: SharedArrayBuffer too small (${options.sab.byteLength} < ${requiredBytes}).`,
        );
      }
      this._sab = options.sab;
    } else {
      this._sab = new SharedArrayBuffer(requiredBytes);
    }

    this._ctrl = new Int32Array(this._sab, 0, SAB_HEADER_BYTES / Int32Array.BYTES_PER_ELEMENT);
    /** @type {Float32Array[]} */
    this._planes = new Array(this._channels);
    for (let ch = 0; ch < this._channels; ch++) {
      this._planes[ch] = new Float32Array(
        this._sab,
        SAB_HEADER_BYTES + ch * planeBytes,
        this._ringSize,
      );
    }

    if (!isExisting) {
      Atomics.store(this._ctrl, SAB_CTRL.PLAYBACK_RATE_MILLI, RATE_SCALE);
    }
  }

  /** @returns {number} */
  get channels() {
    return this._channels;
  }

  /** @returns {number} */
  get sampleRate() {
    return this._sampleRate;
  }

  /** @returns {number} */
  get capacityFrames() {
    return this._capacityFrames;
  }

  /** @returns {SharedArrayBuffer} */
  get sab() {
    return this._sab;
  }

  /** @returns {Int32Array} */
  get ctrl() {
    return this._ctrl;
  }

  /**
   * Number of planar audio frames currently queued and ready to read.
   * @returns {number}
   */
  availableRead() {
    if (Atomics.load(this._ctrl, SAB_CTRL.FLUSHING) !== 0) {
      return 0;
    }
    const read = Atomics.load(this._ctrl, SAB_CTRL.READ_INDEX);
    const write = Atomics.load(this._ctrl, SAB_CTRL.WRITE_INDEX);
    return write >= read ? write - read : this._ringSize - read + write;
  }

  /**
   * Number of free planar audio frames available for writing without overwriting unread data.
   * @returns {number}
   */
  availableWrite() {
    if (Atomics.load(this._ctrl, SAB_CTRL.FLUSHING) !== 0) {
      return 0;
    }
    const read = Atomics.load(this._ctrl, SAB_CTRL.READ_INDEX);
    const write = Atomics.load(this._ctrl, SAB_CTRL.WRITE_INDEX);
    const used = write >= read ? write - read : this._ringSize - read + write;
    return this._capacityFrames - used;
  }

  /**
   * Producer-thread write of planar Float32 PCM frames.
   * Backpressure-friendly: writes up to `min(frameCount, availableWrite())` and returns
   * the actual number of frames written without overwriting unread samples.
   *
   * @param {readonly Float32Array[] | Float32Array[]} planes
   * @param {number} frameCount
   * @param {number} [srcOffset=0]
   * @returns {number} Actual frames written
   */
  writePlanar(planes, frameCount, srcOffset = 0) {
    if (!planes || planes.length === 0 || frameCount <= 0) {
      return 0;
    }
    if (Atomics.load(this._ctrl, SAB_CTRL.FLUSHING) !== 0) {
      return 0;
    }

    const srcChannels = planes.length;
    const firstPlane = planes[0];
    if (!firstPlane || srcOffset < 0 || srcOffset >= firstPlane.length) {
      return 0;
    }

    const maxSrc = firstPlane.length - srcOffset;
    const wanted = frameCount < maxSrc ? Math.floor(frameCount) : maxSrc;
    if (wanted <= 0) {
      return 0;
    }

    const write = Atomics.load(this._ctrl, SAB_CTRL.WRITE_INDEX);
    const read = Atomics.load(this._ctrl, SAB_CTRL.READ_INDEX);
    const availWrite = read > write
      ? read - write - 1
      : this._ringSize - write + read - 1;

    const toWrite = wanted < availWrite ? wanted : availWrite;
    if (toWrite <= 0) {
      return 0;
    }

    const ringSize = this._ringSize;
    const firstPart = toWrite <= ringSize - write ? toWrite : ringSize - write;
    const secondPart = toWrite - firstPart;

    for (let ch = 0; ch < this._channels; ch++) {
      const src = planes[ch < srcChannels ? ch : 0];
      const dst = this._planes[ch];
      if (!src || src.length < srcOffset + toWrite) {
        for (let i = 0; i < firstPart; i++) dst[write + i] = 0;
        for (let i = 0; i < secondPart; i++) dst[i] = 0;
      } else {
        for (let i = 0; i < firstPart; i++) {
          dst[write + i] = src[srcOffset + i];
        }
        if (secondPart > 0) {
          const off2 = srcOffset + firstPart;
          for (let i = 0; i < secondPart; i++) {
            dst[i] = src[off2 + i];
          }
        }
      }
    }

    let nextWrite = write + toWrite;
    if (nextWrite >= ringSize) {
      nextWrite -= ringSize;
    }
    Atomics.store(this._ctrl, SAB_CTRL.WRITE_INDEX, nextWrite);
    return toWrite;
  }

  /**
   * Consumer-thread zero-allocation read of planar Float32 PCM frames.
   * Zero-fills any unread tail `[dstOffset + read .. dstOffset + frameCount)` on underrun,
   * increments `totalPlayed` atomically, and increments `underrunCount` when starved.
   *
   * @param {Float32Array[]} outputPlanes
   * @param {number} frameCount
   * @param {number} [dstOffset=0]
   * @param {boolean} [trackUnderrun=true]
   * @returns {number} Actual valid frames read
   */
  readPlanar(outputPlanes, frameCount, dstOffset = 0, trackUnderrun = true) {
    if (!outputPlanes || outputPlanes.length === 0 || frameCount <= 0) {
      return 0;
    }

    const ctrl = this._ctrl;
    if (Atomics.load(ctrl, SAB_CTRL.FLUSHING) !== 0) {
      zeroFillPlanes(outputPlanes, dstOffset, frameCount);
      return 0;
    }

    const epochBefore = Atomics.load(ctrl, SAB_CTRL.FLUSH_EPOCH);
    const read = Atomics.load(ctrl, SAB_CTRL.READ_INDEX);
    const write = Atomics.load(ctrl, SAB_CTRL.WRITE_INDEX);
    const ringSize = this._ringSize;

    const availRead = write >= read ? write - read : ringSize - read + write;
    const toRead = availRead < frameCount ? availRead : frameCount;

    if (toRead > 0) {
      const firstPart = toRead <= ringSize - read ? toRead : ringSize - read;
      const secondPart = toRead - firstPart;
      const outChannels = outputPlanes.length;

      for (let ch = 0; ch < outChannels; ch++) {
        const dst = outputPlanes[ch];
        if (!dst) continue;
        const src = this._planes[ch < this._channels ? ch : 0];
        for (let i = 0; i < firstPart; i++) {
          dst[dstOffset + i] = src[read + i];
        }
        if (secondPart > 0) {
          const dstOff2 = dstOffset + firstPart;
          for (let i = 0; i < secondPart; i++) {
            dst[dstOff2 + i] = src[i];
          }
        }
      }

      if (
        Atomics.load(ctrl, SAB_CTRL.FLUSHING) !== 0
        || Atomics.load(ctrl, SAB_CTRL.FLUSH_EPOCH) !== epochBefore
      ) {
        zeroFillPlanes(outputPlanes, dstOffset, frameCount);
        return 0;
      }

      let nextRead = read + toRead;
      if (nextRead >= ringSize) {
        nextRead -= ringSize;
      }

      const prevRead = Atomics.compareExchange(ctrl, SAB_CTRL.READ_INDEX, read, nextRead);
      if (prevRead !== read) {
        zeroFillPlanes(outputPlanes, dstOffset, frameCount);
        return 0;
      }

      // Guard against the tiny ABA window where clear() reset READ_INDEX=0 when read===0.
      if (Atomics.load(ctrl, SAB_CTRL.FLUSH_EPOCH) !== epochBefore) {
        Atomics.compareExchange(ctrl, SAB_CTRL.READ_INDEX, nextRead, 0);
        zeroFillPlanes(outputPlanes, dstOffset, frameCount);
        return 0;
      }

      this._addTotalPlayedFrames(toRead);
    }

    if (toRead < frameCount) {
      zeroFillPlanes(outputPlanes, dstOffset + toRead, frameCount - toRead);
      if (trackUnderrun && Atomics.load(ctrl, SAB_CTRL.PAUSED_FLAG) === 0) {
        Atomics.add(ctrl, SAB_CTRL.UNDERRUN_COUNT, 1);
      }
    }

    return toRead;
  }

  /**
   * Consumer-only tear-free atomic increment of the 64-bit `totalPlayed` counter.
   * @param {number} delta
   */
  _addTotalPlayedFrames(delta) {
    if (delta <= 0) return;
    const ctrl = this._ctrl;
    const oldLo = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_LOW) >>> 0;
    const sumLo = oldLo + delta;
    const newLo = (sumLo >>> 0) | 0;
    if (sumLo >= UINT32_MOD) {
      const oldHi = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_HIGH) >>> 0;
      const carry = Math.floor(sumLo / UINT32_MOD);
      const newHi = ((oldHi + carry) >>> 0) | 0;
      Atomics.add(ctrl, SAB_CTRL.TOTAL_PLAYED_SEQ, 1);
      Atomics.store(ctrl, SAB_CTRL.TOTAL_PLAYED_LOW, newLo);
      Atomics.store(ctrl, SAB_CTRL.TOTAL_PLAYED_HIGH, newHi);
      Atomics.add(ctrl, SAB_CTRL.TOTAL_PLAYED_SEQ, 1);
    } else {
      Atomics.store(ctrl, SAB_CTRL.TOTAL_PLAYED_LOW, newLo);
    }
  }

  /**
   * Producer-thread flush: resets read/write pointers to 0 and increments `flushEpoch`
   * safely with a lock-free flushing guard so concurrent consumer reads discard cleanly.
   * @returns {number} New `flushEpoch`
   */
  clear() {
    const ctrl = this._ctrl;
    Atomics.store(ctrl, SAB_CTRL.FLUSHING, 1);
    const nextEpoch = (Atomics.add(ctrl, SAB_CTRL.FLUSH_EPOCH, 1) + 1) | 0;
    Atomics.store(ctrl, SAB_CTRL.WRITE_INDEX, 0);
    Atomics.store(ctrl, SAB_CTRL.READ_INDEX, 0);
    Atomics.store(ctrl, SAB_CTRL.FLUSHING, 0);
    return nextEpoch;
  }

  /**
   * Tear-free 64-bit read of cumulative frames read by the consumer.
   * @returns {number}
   */
  getTotalPlayedFrames() {
    const ctrl = this._ctrl;
    for (let i = 0; i < 16; i++) {
      const seq1 = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_SEQ);
      if ((seq1 & 1) !== 0) continue;
      const lo = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_LOW) >>> 0;
      const hi = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_HIGH) >>> 0;
      const seq2 = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_SEQ);
      if (seq1 === seq2) {
        return hi * UINT32_MOD + lo;
      }
    }
    const lo = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_LOW) >>> 0;
    const hi = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_HIGH) >>> 0;
    return hi * UINT32_MOD + lo;
  }

  /**
   * Consumer-only atomic publication of exact rate-adjusted media frames consumed
   * since the last acknowledged flush (integer + fractional remainder).
   * @param {number} wholeFrames
   * @param {number} [fracFrames=0] - Fractional remainder in `[0, 1)`
   */
  setMediaPlayedFrames(wholeFrames, fracFrames = 0) {
    const ctrl = this._ctrl;
    const safeWhole = wholeFrames > 0 ? Math.floor(wholeFrames) : 0;
    const hi = Math.floor(safeWhole / UINT32_MOD) >>> 0;
    const lo = (safeWhole - hi * UINT32_MOD) >>> 0;
    const fracMicros = fracFrames > 0
      ? Math.min(FRAC_SCALE - 1, Math.floor(fracFrames * FRAC_SCALE))
      : 0;

    Atomics.add(ctrl, SAB_CTRL.MEDIA_PLAYED_SEQ, 1);
    Atomics.store(ctrl, SAB_CTRL.MEDIA_PLAYED_LOW, lo | 0);
    Atomics.store(ctrl, SAB_CTRL.MEDIA_PLAYED_HIGH, hi | 0);
    Atomics.store(ctrl, SAB_CTRL.MEDIA_PLAYED_FRAC, fracMicros | 0);
    Atomics.add(ctrl, SAB_CTRL.MEDIA_PLAYED_SEQ, 1);
  }

  /**
   * Tear-free read of exact rate-adjusted media frames consumed since last flush.
   * @returns {number}
   */
  getMediaPlayedFrames() {
    const ctrl = this._ctrl;
    for (let i = 0; i < 16; i++) {
      const seq1 = Atomics.load(ctrl, SAB_CTRL.MEDIA_PLAYED_SEQ);
      if ((seq1 & 1) !== 0) continue;
      const lo = Atomics.load(ctrl, SAB_CTRL.MEDIA_PLAYED_LOW) >>> 0;
      const hi = Atomics.load(ctrl, SAB_CTRL.MEDIA_PLAYED_HIGH) >>> 0;
      const frac = Atomics.load(ctrl, SAB_CTRL.MEDIA_PLAYED_FRAC) >>> 0;
      const seq2 = Atomics.load(ctrl, SAB_CTRL.MEDIA_PLAYED_SEQ);
      if (seq1 === seq2) {
        return hi * UINT32_MOD + lo + frac / FRAC_SCALE;
      }
    }
    const lo = Atomics.load(ctrl, SAB_CTRL.MEDIA_PLAYED_LOW) >>> 0;
    const hi = Atomics.load(ctrl, SAB_CTRL.MEDIA_PLAYED_HIGH) >>> 0;
    const frac = Atomics.load(ctrl, SAB_CTRL.MEDIA_PLAYED_FRAC) >>> 0;
    return hi * UINT32_MOD + lo + frac / FRAC_SCALE;
  }

  /** @returns {number} */
  getFlushEpoch() {
    return Atomics.load(this._ctrl, SAB_CTRL.FLUSH_EPOCH);
  }

  /** @returns {number} */
  getAckFlushEpoch() {
    return Atomics.load(this._ctrl, SAB_CTRL.ACK_FLUSH_EPOCH);
  }

  /** @param {number} epoch */
  setAckFlushEpoch(epoch) {
    Atomics.store(this._ctrl, SAB_CTRL.ACK_FLUSH_EPOCH, epoch | 0);
  }

  /** @param {boolean} paused */
  setPaused(paused) {
    Atomics.store(this._ctrl, SAB_CTRL.PAUSED_FLAG, paused ? 1 : 0);
  }

  /** @returns {boolean} */
  isPaused() {
    return Atomics.load(this._ctrl, SAB_CTRL.PAUSED_FLAG) !== 0;
  }

  /** @param {number} rate */
  setPlaybackRate(rate) {
    const clamped = Number.isFinite(rate)
      ? Math.max(0.05, Math.min(16.0, rate))
      : 1.0;
    Atomics.store(this._ctrl, SAB_CTRL.PLAYBACK_RATE_MILLI, Math.round(clamped * RATE_SCALE));
  }

  /** @returns {number} */
  getPlaybackRate() {
    const milli = Atomics.load(this._ctrl, SAB_CTRL.PLAYBACK_RATE_MILLI);
    return milli > 0 ? milli / RATE_SCALE : 1.0;
  }

  /** @returns {number} */
  getDroppedFrames() {
    return Atomics.load(this._ctrl, SAB_CTRL.DROPPED_FRAMES) >>> 0;
  }

  /** @param {number} count */
  recordDroppedFrames(count) {
    if (count > 0) {
      Atomics.add(this._ctrl, SAB_CTRL.DROPPED_FRAMES, count | 0);
    }
  }

  /** @returns {number} */
  getUnderrunCount() {
    return Atomics.load(this._ctrl, SAB_CTRL.UNDERRUN_COUNT) >>> 0;
  }

  /** Increment underrun counter atomically (e.g. from resampled worklet path). */
  recordUnderrun() {
    Atomics.add(this._ctrl, SAB_CTRL.UNDERRUN_COUNT, 1);
  }

  /**
   * Produce a structured-cloneable descriptor to pass into `AudioWorkletNode`
   * `processorOptions` or a Web Worker.
   * @returns {{
   *   type: 'sab',
   *   sab: SharedArrayBuffer,
   *   channels: number,
   *   sampleRate: number,
   *   capacityFrames: number,
   *   ringSize: number,
   *   headerBytes: number,
   * }}
   */
  getDescriptor() {
    return {
      type: 'sab',
      sab: this._sab,
      channels: this._channels,
      sampleRate: this._sampleRate,
      capacityFrames: this._capacityFrames,
      ringSize: this._ringSize,
      headerBytes: SAB_HEADER_BYTES,
    };
  }

  /**
   * Reconstruct a `SabAudioRingBuffer` view onto an existing `SharedArrayBuffer`
   * descriptor inside an `AudioWorkletProcessor` or Web Worker.
   * @param {{ sab: SharedArrayBuffer, channels: number, sampleRate: number, capacityFrames: number }} desc
   * @returns {SabAudioRingBuffer}
   */
  static fromDescriptor(desc) {
    if (!desc || !desc.sab) {
      throw new TypeError('SabAudioRingBuffer.fromDescriptor: invalid descriptor.');
    }
    return new SabAudioRingBuffer({
      sab: desc.sab,
      channels: desc.channels,
      sampleRate: desc.sampleRate,
      capacityFrames: desc.capacityFrames,
    });
  }
}

/**
 * Fallback planar Float32 audio queue using transferable `Float32Array` chunks over
 * `MessagePort` (or an internal bounded ring of planar chunks when no port is attached).
 *
 * Exposes the exact same transport surface as `SabAudioRingBuffer` so `AudioMasterClock`
 * operates identically when `crossOriginIsolated` / `SharedArrayBuffer` is unavailable.
 */
export class MessagePortAudioQueue {
  /**
   * @param {{
   *   channels?: number,
   *   sampleRate?: number,
   *   capacityMs?: number,
   *   capacityFrames?: number,
   *   maxChunks?: number,
   *   port?: MessagePort | null,
   * }} [options]
   */
  constructor(options = {}) {
    this.type = 'messageport';
    this._channels = normalizeChannels(options.channels);
    this._sampleRate = normalizeSampleRate(options.sampleRate);
    this._capacityFrames = normalizeCapacityFrames(
      this._sampleRate,
      options.capacityFrames,
      options.capacityMs,
    );

    this._port = options.port || null;

    // Pre-allocated bounded circular queue for local / consumer reads (zero allocation on read).
    this._maxChunks = Math.max(16, Math.floor(Number(options.maxChunks) || 256));
    /** @type {(Float32Array[] | null)[]} */
    this._chunks = new Array(this._maxChunks).fill(null);
    this._chunkLengths = new Int32Array(this._maxChunks);
    this._head = 0;
    this._tail = 0;
    this._chunkCount = 0;
    this._headOffset = 0;
    this._queuedFrames = 0;

    // Remote producer tracking when attached to an AudioWorkletNode MessagePort.
    this._sentSinceFlushFrames = 0;
    this._remoteConsumedSinceFlushFrames = 0;
    this._remoteBufferedFrames = 0;
    this._hasRemoteStats = false;

    this._totalPlayedFrames = 0;
    this._mediaPlayedFrames = 0;
    this._droppedFrames = 0;
    this._underrunCount = 0;
    this._flushEpoch = 0;
    this._ackFlushEpoch = 0;
    this._paused = false;
    this._playbackRate = 1.0;
  }

  /** @returns {number} */
  get channels() {
    return this._channels;
  }

  /** @returns {number} */
  get sampleRate() {
    return this._sampleRate;
  }

  /** @returns {number} */
  get capacityFrames() {
    return this._capacityFrames;
  }

  /**
   * Attach an `AudioWorkletNode.port` (or compatible `MessagePort`) for producer streaming.
   * @param {MessagePort | null} port
   */
  attachPort(port) {
    this._port = port || null;
  }

  /** Detach the underlying `MessagePort`. */
  detachPort() {
    this._port = null;
  }

  /**
   * Update producer-side backpressure & playback telemetry from a worklet stats post.
   * @param {{
   *   bufferedFrames?: number,
   *   totalPlayedFrames?: number,
   *   mediaPlayedFrames?: number,
   *   consumedSinceFlushFrames?: number,
   *   underrunCount?: number,
   *   ackFlushEpoch?: number,
   * }} stats
   */
  syncRemoteStats(stats) {
    if (!stats || typeof stats !== 'object') return;
    if (Number.isFinite(stats.ackFlushEpoch)) {
      this._ackFlushEpoch = stats.ackFlushEpoch | 0;
    }
    if (Number.isFinite(stats.totalPlayedFrames)) {
      this._totalPlayedFrames = Math.max(this._totalPlayedFrames, stats.totalPlayedFrames);
    }
    if (Number.isFinite(stats.underrunCount)) {
      this._underrunCount = Math.max(this._underrunCount, stats.underrunCount);
    }
    if (this._ackFlushEpoch === this._flushEpoch) {
      if (Number.isFinite(stats.mediaPlayedFrames)) {
        this._mediaPlayedFrames = Math.max(0, stats.mediaPlayedFrames);
      }
      if (Number.isFinite(stats.consumedSinceFlushFrames)) {
        this._remoteConsumedSinceFlushFrames = Math.max(0, stats.consumedSinceFlushFrames);
      }
      if (Number.isFinite(stats.bufferedFrames)) {
        this._remoteBufferedFrames = Math.max(0, stats.bufferedFrames);
        this._hasRemoteStats = true;
      }
    }
  }

  /**
   * Frames currently queued (local mode) or estimated in-flight/buffered on the worklet (port mode).
   * @returns {number}
   */
  availableRead() {
    if (this._port) {
      const inFlight = Math.max(0, this._sentSinceFlushFrames - this._remoteConsumedSinceFlushFrames);
      return this._hasRemoteStats ? Math.max(this._remoteBufferedFrames, inFlight) : inFlight;
    }
    return this._queuedFrames;
  }

  /**
   * Available write headroom in frames (backpressure-friendly).
   * @returns {number}
   */
  availableWrite() {
    return Math.max(0, this._capacityFrames - this.availableRead());
  }

  /**
   * Write planar Float32 frames into the queue (or transfer them over `MessagePort`).
   * @param {readonly Float32Array[] | Float32Array[]} planes
   * @param {number} frameCount
   * @param {number} [srcOffset=0]
   * @returns {number} Actual frames written
   */
  writePlanar(planes, frameCount, srcOffset = 0) {
    if (!planes || planes.length === 0 || frameCount <= 0) {
      return 0;
    }
    const firstPlane = planes[0];
    if (!firstPlane || srcOffset < 0 || srcOffset >= firstPlane.length) {
      return 0;
    }

    const maxSrc = firstPlane.length - srcOffset;
    const wanted = frameCount < maxSrc ? Math.floor(frameCount) : maxSrc;
    const avail = this.availableWrite();
    const toWrite = wanted < avail ? wanted : avail;
    if (toWrite <= 0) {
      return 0;
    }

    if (!this._port && this._chunkCount >= this._maxChunks) {
      return 0;
    }

    const srcChannels = planes.length;
    /** @type {Float32Array[]} */
    const copiedPlanes = new Array(this._channels);
    /** @type {ArrayBuffer[]} */
    const transferList = new Array(this._channels);

    for (let ch = 0; ch < this._channels; ch++) {
      const src = planes[ch < srcChannels ? ch : 0];
      const copy = new Float32Array(toWrite);
      if (src && src.length >= srcOffset + toWrite) {
        copy.set(src.subarray(srcOffset, srcOffset + toWrite));
      }
      copiedPlanes[ch] = copy;
      transferList[ch] = copy.buffer;
    }

    if (this._port) {
      this._port.postMessage(
        {
          type: 'pcm-chunk',
          planes: copiedPlanes,
          frameCount: toWrite,
          flushEpoch: this._flushEpoch,
        },
        transferList,
      );
      this._sentSinceFlushFrames += toWrite;
      this._remoteBufferedFrames += toWrite;
      return toWrite;
    }

    this._chunks[this._tail] = copiedPlanes;
    this._chunkLengths[this._tail] = toWrite;
    this._tail = (this._tail + 1) % this._maxChunks;
    this._chunkCount++;
    this._queuedFrames += toWrite;
    return toWrite;
  }

  /**
   * Read planar Float32 frames from the local chunk queue without allocating on the read path.
   * @param {Float32Array[]} outputPlanes
   * @param {number} frameCount
   * @param {number} [dstOffset=0]
   * @param {boolean} [trackUnderrun=true]
   * @returns {number} Actual frames read
   */
  readPlanar(outputPlanes, frameCount, dstOffset = 0, trackUnderrun = true) {
    if (!outputPlanes || outputPlanes.length === 0 || frameCount <= 0) {
      return 0;
    }

    let totalRead = 0;
    const outChannels = outputPlanes.length;

    while (totalRead < frameCount && this._chunkCount > 0) {
      const chunk = this._chunks[this._head];
      const chunkLen = this._chunkLengths[this._head];
      const remainingInChunk = chunkLen - this._headOffset;
      const needed = frameCount - totalRead;
      const toCopy = remainingInChunk < needed ? remainingInChunk : needed;

      if (chunk && toCopy > 0) {
        const outStart = dstOffset + totalRead;
        const inStart = this._headOffset;
        for (let ch = 0; ch < outChannels; ch++) {
          const dst = outputPlanes[ch];
          if (!dst) continue;
          const src = chunk[ch < chunk.length ? ch : 0];
          for (let i = 0; i < toCopy; i++) {
            dst[outStart + i] = src[inStart + i];
          }
        }
      }

      totalRead += toCopy;
      this._headOffset += toCopy;
      this._queuedFrames -= toCopy;

      if (this._headOffset >= chunkLen) {
        this._chunks[this._head] = null;
        this._chunkLengths[this._head] = 0;
        this._head = (this._head + 1) % this._maxChunks;
        this._chunkCount--;
        this._headOffset = 0;
      }
    }

    this._totalPlayedFrames += totalRead;

    if (totalRead < frameCount) {
      zeroFillPlanes(outputPlanes, dstOffset + totalRead, frameCount - totalRead);
      if (trackUnderrun && !this._paused) {
        this._underrunCount++;
      }
    }

    return totalRead;
  }

  /**
   * Clear all queued chunks and bump `flushEpoch`.
   * @returns {number} New `flushEpoch`
   */
  clear() {
    for (let i = 0; i < this._maxChunks; i++) {
      this._chunks[i] = null;
      this._chunkLengths[i] = 0;
    }
    this._head = 0;
    this._tail = 0;
    this._chunkCount = 0;
    this._headOffset = 0;
    this._queuedFrames = 0;

    this._sentSinceFlushFrames = 0;
    this._remoteConsumedSinceFlushFrames = 0;
    this._remoteBufferedFrames = 0;
    this._hasRemoteStats = false;
    this._mediaPlayedFrames = 0;

    this._flushEpoch = (this._flushEpoch + 1) | 0;
    if (!this._port) {
      this._ackFlushEpoch = this._flushEpoch;
    }
    return this._flushEpoch;
  }

  /** @returns {number} */
  getTotalPlayedFrames() {
    return this._totalPlayedFrames;
  }

  /** @returns {number} */
  getMediaPlayedFrames() {
    return this._mediaPlayedFrames;
  }

  /**
   * @param {number} wholeFrames
   * @param {number} [fracFrames=0]
   */
  setMediaPlayedFrames(wholeFrames, fracFrames = 0) {
    this._mediaPlayedFrames = Math.max(0, wholeFrames + fracFrames);
  }

  /** @returns {number} */
  getFlushEpoch() {
    return this._flushEpoch;
  }

  /** @returns {number} */
  getAckFlushEpoch() {
    return this._ackFlushEpoch;
  }

  /** @param {number} epoch */
  setAckFlushEpoch(epoch) {
    this._ackFlushEpoch = epoch | 0;
  }

  /** @param {boolean} paused */
  setPaused(paused) {
    this._paused = Boolean(paused);
  }

  /** @returns {boolean} */
  isPaused() {
    return this._paused;
  }

  /** @param {number} rate */
  setPlaybackRate(rate) {
    this._playbackRate = Number.isFinite(rate)
      ? Math.max(0.05, Math.min(16.0, rate))
      : 1.0;
  }

  /** @returns {number} */
  getPlaybackRate() {
    return this._playbackRate;
  }

  /** @returns {number} */
  getDroppedFrames() {
    return this._droppedFrames;
  }

  /** @param {number} count */
  recordDroppedFrames(count) {
    if (count > 0) {
      this._droppedFrames += Math.floor(count);
    }
  }

  /** @returns {number} */
  getUnderrunCount() {
    return this._underrunCount;
  }

  /** Increment underrun counter. */
  recordUnderrun() {
    this._underrunCount++;
  }

  /**
   * @returns {{ type: 'messageport', channels: number, sampleRate: number, capacityFrames: number }}
   */
  getDescriptor() {
    return {
      type: 'messageport',
      channels: this._channels,
      sampleRate: this._sampleRate,
      capacityFrames: this._capacityFrames,
    };
  }
}

/**
 * Automatically create the optimal planar PCM transport for the current browser environment:
 * selects lock-free `SabAudioRingBuffer` when `crossOriginIsolated` and `SharedArrayBuffer`
 * are available, falling back cleanly to `MessagePortAudioQueue` otherwise.
 *
 * @param {{
 *   channels?: number,
 *   sampleRate?: number,
 *   capacityMs?: number,
 *   capacityFrames?: number,
 *   forceMode?: 'sab' | 'messageport',
 * }} [options]
 * @returns {SabAudioRingBuffer | MessagePortAudioQueue}
 */
export function createRingBufferTransport(options = {}) {
  const {
    channels = DEFAULT_CHANNELS,
    sampleRate = DEFAULT_SAMPLE_RATE,
    capacityMs = DEFAULT_CAPACITY_MS,
    capacityFrames,
    forceMode,
  } = options;

  const canUseSab = Boolean(
    typeof SharedArrayBuffer !== 'undefined'
    && (forceMode === 'sab' || (forceMode !== 'messageport' && globalThis.crossOriginIsolated)),
  );

  if (canUseSab) {
    try {
      return new SabAudioRingBuffer({
        channels,
        sampleRate,
        capacityMs,
        capacityFrames,
      });
    } catch {
      // Fall back cleanly if SharedArrayBuffer allocation is restricted.
    }
  }

  return new MessagePortAudioQueue({
    channels,
    sampleRate,
    capacityMs,
    capacityFrames,
  });
}
