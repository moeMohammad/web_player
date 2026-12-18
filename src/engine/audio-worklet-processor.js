/**
 * Standalone hardware-clock PCM AudioWorkletProcessor (`'web-player-pcm-processor'`).
 *
 * Intentionally self-contained (zero relative ES imports) so Vite's static asset URL
 * emission (`new URL('./audio-worklet-processor.js', import.meta.url)`) works identically
 * in Vite dev, production `dist/assets/` builds, and Node.js unit tests without unresolved
 * relative import paths inside `AudioWorkletGlobalScope`.
 *
 * Designed for zero heap allocations inside `process(inputs, outputs)`:
 * - Lock-free `SharedArrayBuffer` SPSC consumer (`SabWorkletRingBuffer.fromDescriptor`)
 *   matching the exact 64-byte `SAB_HEADER_BYTES` / `SAB_CTRL` layout in `sab-ring-buffer.js`.
 * - Transferable `MessagePort` fallback mode with a pre-allocated circular chunk ring.
 * - Click-free 64-sample linear fade-out / fade-in transitions on pause, flush/seek,
 *   and buffer underrun/recovery using last-sample DC decay (zero pops or clicks).
 * - Fractional linear-interpolated resampling (`0.25x–4.0x` playback rate plus automatic
 *   media-to-DAC sample-rate mismatch compensation) with exact `playedMediaFrames` accounting.
 */

export const WORKLET_PROCESSOR_NAME = 'web-player-pcm-processor';

// Must remain byte-for-byte identical to `SAB_HEADER_BYTES` and `SAB_CTRL` in `sab-ring-buffer.js`.
const SAB_HEADER_BYTES = 64;
const SAB_CTRL = Object.freeze({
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

const FADE_SAMPLES = 64;
const FADE_STEP = 1 / FADE_SAMPLES;

const STATE_SILENT = 0;
const STATE_FADE_IN = 1;
const STATE_PLAYING = 2;
const STATE_FADE_OUT = 3;

const SCRATCH_CAPACITY = 2048;
const PORT_CHUNK_RING_SIZE = 256;
const MIN_RATE = 0.25;
const MAX_RATE = 4.0;
const MIN_EFFECTIVE_RATE = 0.05;
const MAX_EFFECTIVE_RATE = 16.0;
const STATS_INTERVAL_QUANTA_PORT = 12; // ~32ms at 48kHz / 128 frames
const STATS_INTERVAL_QUANTA_SAB = 48;  // ~128ms heartbeat (SAB header updates every 2.67ms)

const BaseAudioWorkletProcessor = typeof AudioWorkletProcessor !== 'undefined'
  ? AudioWorkletProcessor
  : class FallbackAudioWorkletProcessor {
      constructor() {
        this.port = {
          onmessage: null,
          postMessage() {},
        };
      }
    };

/**
 * Zero-allocation range zero-fill across planar output channels.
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
 * Consumer-side lock-free `SharedArrayBuffer` SPSC planar ring buffer view.
 * Byte-compatible with `SabAudioRingBuffer` in `sab-ring-buffer.js`.
 */
class SabWorkletRingBuffer {
  /**
   * @param {{ sab: SharedArrayBuffer, channels: number, sampleRate: number, capacityFrames: number }} desc
   */
  constructor(desc) {
    this.channels = Math.max(1, Math.min(8, Math.floor(Number(desc.channels) || 2)));
    this.sampleRate = Number.isFinite(desc.sampleRate) && desc.sampleRate > 0
      ? Math.round(desc.sampleRate)
      : 48000;
    this.capacityFrames = Math.max(1, Math.floor(Number(desc.capacityFrames) || 1024));
    this._ringSize = this.capacityFrames + 1;
    this._sab = desc.sab;

    const planeBytes = this._ringSize * Float32Array.BYTES_PER_ELEMENT;
    this._ctrl = new Int32Array(this._sab, 0, SAB_HEADER_BYTES / Int32Array.BYTES_PER_ELEMENT);
    /** @type {Float32Array[]} */
    this._planes = new Array(this.channels);
    for (let ch = 0; ch < this.channels; ch++) {
      this._planes[ch] = new Float32Array(
        this._sab,
        SAB_HEADER_BYTES + ch * planeBytes,
        this._ringSize,
      );
    }
  }

  /**
   * @param {{ sab: SharedArrayBuffer, channels: number, sampleRate: number, capacityFrames: number }} desc
   * @returns {SabWorkletRingBuffer}
   */
  static fromDescriptor(desc) {
    if (!desc || !desc.sab) {
      throw new TypeError('SabWorkletRingBuffer.fromDescriptor: invalid descriptor.');
    }
    return new SabWorkletRingBuffer(desc);
  }

  availableRead() {
    if (Atomics.load(this._ctrl, SAB_CTRL.FLUSHING) !== 0) return 0;
    const read = Atomics.load(this._ctrl, SAB_CTRL.READ_INDEX);
    const write = Atomics.load(this._ctrl, SAB_CTRL.WRITE_INDEX);
    return write >= read ? write - read : this._ringSize - read + write;
  }

  /**
   * Zero-allocation SPSC consumer read with flush-epoch & CAS safety.
   * @param {Float32Array[]} outputPlanes
   * @param {number} frameCount
   * @param {number} [dstOffset=0]
   * @param {boolean} [trackUnderrun=true]
   * @returns {number}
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
        const src = this._planes[ch < this.channels ? ch : 0];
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
      if (nextRead >= ringSize) nextRead -= ringSize;

      const prevRead = Atomics.compareExchange(ctrl, SAB_CTRL.READ_INDEX, read, nextRead);
      if (prevRead !== read) {
        zeroFillPlanes(outputPlanes, dstOffset, frameCount);
        return 0;
      }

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

  getTotalPlayedFrames() {
    const ctrl = this._ctrl;
    const lo = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_LOW) >>> 0;
    const hi = Atomics.load(ctrl, SAB_CTRL.TOTAL_PLAYED_HIGH) >>> 0;
    return hi * UINT32_MOD + lo;
  }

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

  getFlushEpoch() {
    return Atomics.load(this._ctrl, SAB_CTRL.FLUSH_EPOCH);
  }

  setAckFlushEpoch(epoch) {
    Atomics.store(this._ctrl, SAB_CTRL.ACK_FLUSH_EPOCH, epoch | 0);
  }

  isPaused() {
    return Atomics.load(this._ctrl, SAB_CTRL.PAUSED_FLAG) !== 0;
  }

  getPlaybackRate() {
    const milli = Atomics.load(this._ctrl, SAB_CTRL.PLAYBACK_RATE_MILLI);
    return milli > 0 ? milli / RATE_SCALE : 1.0;
  }

  getUnderrunCount() {
    return Atomics.load(this._ctrl, SAB_CTRL.UNDERRUN_COUNT) >>> 0;
  }

  recordUnderrun() {
    Atomics.add(this._ctrl, SAB_CTRL.UNDERRUN_COUNT, 1);
  }
}

/**
 * Clamp user playback rate into `[0.25, 4.0]`.
 * @param {number} rate
 * @returns {number}
 */
function clampPlaybackRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0) return 1.0;
  return rate < MIN_RATE ? MIN_RATE : rate > MAX_RATE ? MAX_RATE : rate;
}

/**
 * Clamp effective resampling ratio (`playbackRate * mediaSampleRate / contextSampleRate`).
 * @param {number} rate
 * @returns {number}
 */
function clampEffectiveRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0) return 1.0;
  return rate < MIN_EFFECTIVE_RATE
    ? MIN_EFFECTIVE_RATE
    : rate > MAX_EFFECTIVE_RATE
      ? MAX_EFFECTIVE_RATE
      : rate;
}

export class WebPlayerPcmProcessor extends BaseAudioWorkletProcessor {
  /**
   * @param {{ processorOptions?: {
   *   channels?: number,
   *   sampleRate?: number,
   *   contextSampleRate?: number,
   *   sabDescriptor?: { sab: SharedArrayBuffer, channels: number, sampleRate: number, capacityFrames: number } | null,
   *   playbackRate?: number,
   *   paused?: boolean,
   * } }} [options]
   */
  constructor(options = {}) {
    super();

    const opts = options?.processorOptions || {};
    this._channels = Math.max(1, Math.min(8, Math.floor(Number(opts.channels) || 2)));
    this._mediaSampleRate = Number.isFinite(opts.sampleRate) && opts.sampleRate > 0
      ? opts.sampleRate
      : (typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000);
    this._contextSampleRate = Number.isFinite(opts.contextSampleRate) && opts.contextSampleRate > 0
      ? opts.contextSampleRate
      : (typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : this._mediaSampleRate);

    this._playbackRate = clampPlaybackRate(opts.playbackRate ?? 1.0);
    this._effectiveRate = clampEffectiveRate(
      this._playbackRate * (this._mediaSampleRate / this._contextSampleRate),
    );
    this._paused = Boolean(opts.paused);
    this._shutdown = false;

    /** @type {SabWorkletRingBuffer | null} */
    this._sabRing = null;
    if (opts.sabDescriptor && opts.sabDescriptor.sab) {
      this._sabRing = SabWorkletRingBuffer.fromDescriptor(opts.sabDescriptor);
      this._channels = this._sabRing.channels;
      this._mediaSampleRate = this._sabRing.sampleRate;
      this._effectiveRate = clampEffectiveRate(
        this._playbackRate * (this._mediaSampleRate / this._contextSampleRate),
      );
      this._lastFlushEpoch = this._sabRing.getFlushEpoch();
      this._sabRing.setAckFlushEpoch(this._lastFlushEpoch);
    } else {
      this._lastFlushEpoch = 0;
    }

    // Pre-allocated MessagePort fallback chunk ring (zero allocation in process()).
    /** @type {(Float32Array[] | null)[]} */
    this._chunkPlanes = new Array(PORT_CHUNK_RING_SIZE).fill(null);
    this._chunkLengths = new Int32Array(PORT_CHUNK_RING_SIZE);
    this._chunkHead = 0;
    this._chunkTail = 0;
    this._chunkCount = 0;
    this._chunkOffset = 0;
    this._portBufferedFrames = 0;

    // Pre-allocated scratch planar buffer for fractional resampling (zero allocation in process()).
    /** @type {Float32Array[]} */
    this._scratchPlanes = new Array(this._channels);
    for (let ch = 0; ch < this._channels; ch++) {
      this._scratchPlanes[ch] = new Float32Array(SCRATCH_CAPACITY);
    }
    this._scratchCount = 0;
    this._scratchPos = 0;

    // Click-free 64-sample fade state & DC-hold last sample per channel.
    this._fadeState = STATE_SILENT;
    this._fadeGain = 0;
    this._lastSample = new Float32Array(this._channels);

    // Exact media-frame consumption tracking (integer + fractional remainder).
    this._mediaFramesInt = 0;
    this._mediaFramesFrac = 0;
    this._consumedSinceFlushFrames = 0;
    this._portTotalPlayedFrames = 0;
    this._portUnderrunCount = 0;
    this._lastReportedUnderrunCount = 0;
    this._quantaSinceStats = 0;

    // Reusable outbound message payloads (avoids per-quantum object allocation).
    this._statsMsg = {
      type: 'stats',
      bufferedFrames: 0,
      totalPlayedFrames: 0,
      mediaPlayedFrames: 0,
      consumedSinceFlushFrames: 0,
      underrunCount: 0,
      ackFlushEpoch: this._lastFlushEpoch,
    };
    this._flushAckMsg = {
      type: 'flushed',
      flushEpoch: 0,
      totalPlayedFrames: 0,
    };
    this._underrunMsg = {
      type: 'underrun',
      underrunCount: 0,
    };

    if (this.port) {
      this.port.onmessage = (event) => this._handleMessage(event?.data);
    }
  }

  /**
   * Handle control & fallback PCM chunk messages arriving from the main thread.
   * @param {any} msg
   */
  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'pcm-chunk': {
        if (this._sabRing) return;
        const epoch = Number.isFinite(msg.flushEpoch) ? (msg.flushEpoch | 0) : this._lastFlushEpoch;
        if (epoch !== this._lastFlushEpoch) {
          return; // Drop stale chunk from before a flush.
        }
        const planes = msg.planes;
        const frameCount = msg.frameCount | 0;
        if (!planes || planes.length === 0 || frameCount <= 0) return;

        if (this._chunkCount >= PORT_CHUNK_RING_SIZE) {
          const oldLen = this._chunkLengths[this._chunkHead] - this._chunkOffset;
          this._portBufferedFrames = Math.max(0, this._portBufferedFrames - oldLen);
          this._chunkPlanes[this._chunkHead] = null;
          this._chunkLengths[this._chunkHead] = 0;
          this._chunkHead = (this._chunkHead + 1) % PORT_CHUNK_RING_SIZE;
          this._chunkOffset = 0;
          this._chunkCount--;
        }

        this._chunkPlanes[this._chunkTail] = planes;
        this._chunkLengths[this._chunkTail] = frameCount;
        this._chunkTail = (this._chunkTail + 1) % PORT_CHUNK_RING_SIZE;
        this._chunkCount++;
        this._portBufferedFrames += frameCount;
        break;
      }

      case 'pause': {
        this._paused = Boolean(msg.paused);
        break;
      }

      case 'rate': {
        if (Number.isFinite(msg.playbackRate)) {
          this._playbackRate = clampPlaybackRate(msg.playbackRate);
        }
        if (Number.isFinite(msg.effectiveRate)) {
          this._effectiveRate = clampEffectiveRate(msg.effectiveRate);
        } else {
          this._effectiveRate = clampEffectiveRate(
            this._playbackRate * (this._mediaSampleRate / this._contextSampleRate),
          );
        }
        break;
      }

      case 'flush': {
        const nextEpoch = Number.isFinite(msg.flushEpoch)
          ? (msg.flushEpoch | 0)
          : ((this._lastFlushEpoch + 1) | 0);
        this._applyFlush(nextEpoch);
        break;
      }

      case 'shutdown': {
        this._shutdown = true;
        this._clearPortChunks();
        break;
      }

      default:
        break;
    }
  }

  /** Release all queued MessagePort chunks without allocating. */
  _clearPortChunks() {
    for (let i = 0; i < PORT_CHUNK_RING_SIZE; i++) {
      this._chunkPlanes[i] = null;
      this._chunkLengths[i] = 0;
    }
    this._chunkHead = 0;
    this._chunkTail = 0;
    this._chunkCount = 0;
    this._chunkOffset = 0;
    this._portBufferedFrames = 0;
  }

  /**
   * Apply a flush epoch cleanly: reset resampler & media counters, trigger fade-out if audible,
   * update SAB ack epoch, and emit a flush acknowledgement over `this.port`.
   * @param {number} epoch
   */
  _applyFlush(epoch) {
    if (epoch === this._lastFlushEpoch) {
      return;
    }

    this._lastFlushEpoch = epoch;
    this._clearPortChunks();
    this._scratchCount = 0;
    this._scratchPos = 0;
    this._mediaFramesInt = 0;
    this._mediaFramesFrac = 0;
    this._consumedSinceFlushFrames = 0;

    if (this._fadeGain > 0) {
      this._fadeState = STATE_FADE_OUT;
    } else {
      this._fadeState = STATE_SILENT;
      this._fadeGain = 0;
    }

    if (this._sabRing) {
      this._sabRing.setMediaPlayedFrames(0, 0);
      this._sabRing.setAckFlushEpoch(epoch);
    }

    if (this.port) {
      this._flushAckMsg.flushEpoch = epoch;
      this._flushAckMsg.totalPlayedFrames = this._sabRing
        ? this._sabRing.getTotalPlayedFrames()
        : this._portTotalPlayedFrames;
      this.port.postMessage(this._flushAckMsg);
    }
  }

  /**
   * Total buffered input frames immediately available from SAB or MessagePort ring.
   * @returns {number}
   */
  _sourceAvailableFrames() {
    return this._sabRing ? this._sabRing.availableRead() : this._portBufferedFrames;
  }

  /**
   * Zero-allocation read from either SAB ring buffer or MessagePort chunk ring.
   * @param {Float32Array[]} targetPlanes
   * @param {number} frameCount
   * @param {number} dstOffset
   * @param {boolean} trackUnderrun
   * @returns {number}
   */
  _readSource(targetPlanes, frameCount, dstOffset, trackUnderrun) {
    if (this._sabRing) {
      return this._sabRing.readPlanar(targetPlanes, frameCount, dstOffset, trackUnderrun);
    }

    let totalRead = 0;
    const outChCount = targetPlanes.length;

    while (totalRead < frameCount && this._chunkCount > 0) {
      const chunk = this._chunkPlanes[this._chunkHead];
      const chunkLen = this._chunkLengths[this._chunkHead];
      const remaining = chunkLen - this._chunkOffset;
      const needed = frameCount - totalRead;
      const toCopy = remaining < needed ? remaining : needed;

      if (chunk && toCopy > 0) {
        const outStart = dstOffset + totalRead;
        const inStart = this._chunkOffset;
        const srcChCount = chunk.length;
        for (let ch = 0; ch < outChCount; ch++) {
          const dst = targetPlanes[ch];
          if (!dst) continue;
          const src = chunk[ch < srcChCount ? ch : 0];
          for (let i = 0; i < toCopy; i++) {
            dst[outStart + i] = src[inStart + i];
          }
        }
      }

      totalRead += toCopy;
      this._chunkOffset += toCopy;
      this._portBufferedFrames -= toCopy;

      if (this._chunkOffset >= chunkLen) {
        this._chunkPlanes[this._chunkHead] = null;
        this._chunkLengths[this._chunkHead] = 0;
        this._chunkHead = (this._chunkHead + 1) % PORT_CHUNK_RING_SIZE;
        this._chunkCount--;
        this._chunkOffset = 0;
      }
    }

    this._portTotalPlayedFrames += totalRead;
    if (totalRead < frameCount) {
      zeroFillPlanes(targetPlanes, dstOffset + totalRead, frameCount - totalRead);
      if (trackUnderrun && !this._paused) {
        this._portUnderrunCount++;
      }
    }

    return totalRead;
  }

  /** Record an underrun once for the current render quantum. */
  _recordUnderrun() {
    if (this._sabRing) {
      this._sabRing.recordUnderrun();
    } else {
      this._portUnderrunCount++;
    }
  }

  /**
   * Zero-fill output channels from `start` to `end`.
   * @param {Float32Array[]} output
   * @param {number} start
   * @param {number} end
   */
  _zeroOutput(output, start, end) {
    const outChCount = output.length;
    for (let ch = 0; ch < outChCount; ch++) {
      const dst = output[ch];
      if (!dst) continue;
      for (let i = start; i < end; i++) {
        dst[i] = 0;
      }
    }
  }

  /**
   * Decay `_lastSample` smoothly down to zero over remaining fade samples (zero-pop transition).
   * @param {Float32Array[]} output
   * @param {number} startIndex
   * @param {number} frameCount
   */
  _renderDecayTail(output, startIndex, frameCount) {
    const outChCount = output.length;
    const lastSample = this._lastSample;
    const maxCh = lastSample.length;
    let gain = this._fadeGain;

    let i = startIndex;
    for (; i < frameCount; i++) {
      if (gain <= 0) {
        gain = 0;
        break;
      }
      gain -= FADE_STEP;
      if (gain < 0) gain = 0;
      for (let ch = 0; ch < outChCount; ch++) {
        const dst = output[ch];
        if (!dst) continue;
        const hold = ch < maxCh ? lastSample[ch] : lastSample[0];
        dst[i] = hold * gain;
      }
    }

    if (i < frameCount) {
      this._zeroOutput(output, i, frameCount);
    }

    this._fadeGain = gain;
    if (gain <= 0) {
      this._fadeState = STATE_SILENT;
      for (let ch = 0; ch < maxCh; ch++) {
        lastSample[ch] = 0;
      }
    }
  }

  /**
   * Advance exact integer + fractional media frame counters.
   * @param {number} deltaFrames
   */
  _advanceMediaFrames(deltaFrames) {
    if (deltaFrames <= 0) return;
    const total = this._mediaFramesFrac + deltaFrames;
    const whole = Math.floor(total);
    this._mediaFramesInt += whole;
    this._mediaFramesFrac = total - whole;
  }

  /**
   * Bit-exact 1:1 fast path when `effectiveRate === 1.0` and scratch buffer is empty.
   * @param {Float32Array[]} output
   * @param {number} frameCount
   * @param {boolean} fadingOutOnPause
   */
  _processDirect(output, frameCount, fadingOutOnPause) {
    const outChCount = output.length;
    const lastSample = this._lastSample;
    const maxCh = lastSample.length;

    let toRequest = frameCount;
    if (fadingOutOnPause) {
      const stepsRemaining = Math.ceil(this._fadeGain / FADE_STEP);
      if (stepsRemaining <= 0) {
        this._fadeGain = 0;
        this._fadeState = STATE_SILENT;
        this._zeroOutput(output, 0, frameCount);
        return;
      }
      toRequest = stepsRemaining < frameCount ? stepsRemaining : frameCount;
    }

    const read = this._readSource(output, toRequest, 0, !fadingOutOnPause);
    this._consumedSinceFlushFrames += read;
    this._advanceMediaFrames(read);

    let gain = this._fadeGain;
    let state = this._fadeState;

    if (read > 0) {
      if (state === STATE_FADE_IN) {
        for (let i = 0; i < read; i++) {
          gain += FADE_STEP;
          if (gain >= 1) {
            gain = 1;
            state = STATE_PLAYING;
            break;
          }
          for (let ch = 0; ch < outChCount; ch++) {
            const dst = output[ch];
            if (dst) dst[i] *= gain;
          }
        }
      } else if (state === STATE_FADE_OUT) {
        for (let i = 0; i < read; i++) {
          gain -= FADE_STEP;
          if (gain <= 0) {
            gain = 0;
            state = STATE_SILENT;
            this._zeroOutput(output, i, frameCount);
            this._fadeGain = 0;
            this._fadeState = STATE_SILENT;
            for (let ch = 0; ch < maxCh; ch++) lastSample[ch] = 0;
            return;
          }
          for (let ch = 0; ch < outChCount; ch++) {
            const dst = output[ch];
            if (dst) dst[i] *= gain;
          }
        }
      }

      const lastIdx = read - 1;
      for (let ch = 0; ch < maxCh; ch++) {
        const dst = ch < outChCount ? output[ch] : output[0];
        lastSample[ch] = dst ? dst[lastIdx] : 0;
      }
      if (gain > 1e-5 && gain < 1) {
        const invGain = 1 / gain;
        for (let ch = 0; ch < maxCh; ch++) {
          lastSample[ch] *= invGain;
        }
      }
    }

    this._fadeGain = gain;
    this._fadeState = state;

    if (read < toRequest) {
      if (this._fadeGain > 0) {
        this._fadeState = STATE_FADE_OUT;
        this._renderDecayTail(output, read, frameCount);
      } else {
        this._fadeState = STATE_SILENT;
        this._zeroOutput(output, read, frameCount);
      }
    } else if (toRequest < frameCount) {
      this._fadeGain = 0;
      this._fadeState = STATE_SILENT;
      for (let ch = 0; ch < maxCh; ch++) lastSample[ch] = 0;
      this._zeroOutput(output, toRequest, frameCount);
    }
  }

  /**
   * Fractional linear-interpolated resampling path for `playbackRate !== 1.0` or
   * media-vs-DAC sample-rate conversion (`0.25x–4.0x`).
   * @param {Float32Array[]} output
   * @param {number} frameCount
   * @param {boolean} fadingOutOnPause
   */
  _processResampled(output, frameCount, fadingOutOnPause) {
    const rate = this._effectiveRate;
    const outChCount = output.length;
    const scratch = this._scratchPlanes;
    const scratchChCount = scratch.length;
    const lastSample = this._lastSample;
    const maxCh = lastSample.length;

    let outTarget = frameCount;
    if (fadingOutOnPause) {
      const stepsRemaining = Math.ceil(this._fadeGain / FADE_STEP);
      if (stepsRemaining <= 0) {
        this._fadeGain = 0;
        this._fadeState = STATE_SILENT;
        this._zeroOutput(output, 0, frameCount);
        return;
      }
      outTarget = stepsRemaining < frameCount ? stepsRemaining : frameCount;
    }

    const dropInt = Math.floor(this._scratchPos);
    if (dropInt > 0 && this._scratchCount > 0) {
      const actualDrop = dropInt < this._scratchCount ? dropInt : this._scratchCount;
      const remaining = this._scratchCount - actualDrop;
      if (remaining > 0) {
        for (let ch = 0; ch < scratchChCount; ch++) {
          const buf = scratch[ch];
          for (let i = 0; i < remaining; i++) {
            buf[i] = buf[actualDrop + i];
          }
        }
      }
      this._scratchCount = remaining;
      this._scratchPos -= actualDrop;
    }

    const neededScratch = Math.floor(this._scratchPos + outTarget * rate) + 2;
    const targetFill = neededScratch < SCRATCH_CAPACITY ? neededScratch : SCRATCH_CAPACITY;
    if (this._scratchCount < targetFill) {
      const toPull = targetFill - this._scratchCount;
      const pulled = this._readSource(scratch, toPull, this._scratchCount, false);
      this._scratchCount += pulled;
      this._consumedSinceFlushFrames += pulled;
    }

    let gain = this._fadeGain;
    let state = this._fadeState;
    let produced = 0;
    let starved = false;

    for (let i = 0; i < outTarget; i++) {
      const pos = this._scratchPos;
      const idx = Math.floor(pos);
      if (idx + 1 >= this._scratchCount) {
        starved = true;
        break;
      }

      const frac = pos - idx;
      const invFrac = 1 - frac;

      if (state === STATE_FADE_IN) {
        gain += FADE_STEP;
        if (gain >= 1) {
          gain = 1;
          state = STATE_PLAYING;
        }
      } else if (state === STATE_FADE_OUT) {
        gain -= FADE_STEP;
        if (gain <= 0) {
          gain = 0;
          state = STATE_SILENT;
          this._zeroOutput(output, i, frameCount);
          this._fadeGain = 0;
          this._fadeState = STATE_SILENT;
          for (let ch = 0; ch < maxCh; ch++) lastSample[ch] = 0;
          return;
        }
      }

      for (let ch = 0; ch < outChCount; ch++) {
        const dst = output[ch];
        if (!dst) continue;
        const src = scratch[ch < scratchChCount ? ch : 0];
        const raw = src[idx] * invFrac + src[idx + 1] * frac;
        dst[i] = raw * gain;
        if (ch < maxCh) {
          lastSample[ch] = raw;
        }
      }

      this._scratchPos += rate;
      this._advanceMediaFrames(rate);
      produced++;
    }

    if (Math.abs(rate - 1.0) < 1e-6 && this._scratchCount - Math.floor(this._scratchPos) <= 1) {
      this._scratchCount = 0;
      this._scratchPos = 0;
    }

    this._fadeGain = gain;
    this._fadeState = state;

    if (starved) {
      if (!fadingOutOnPause) {
        this._recordUnderrun();
      }
      if (this._fadeGain > 0) {
        this._fadeState = STATE_FADE_OUT;
        this._renderDecayTail(output, produced, frameCount);
      } else {
        this._fadeState = STATE_SILENT;
        this._zeroOutput(output, produced, frameCount);
      }
    } else if (produced < frameCount) {
      this._fadeGain = 0;
      this._fadeState = STATE_SILENT;
      for (let ch = 0; ch < maxCh; ch++) lastSample[ch] = 0;
      this._zeroOutput(output, produced, frameCount);
    }
  }

  /** Publish atomic media-frame progress and periodic telemetry. */
  _publishProgress() {
    let underrunCount = this._portUnderrunCount;

    if (this._sabRing) {
      this._sabRing.setMediaPlayedFrames(this._mediaFramesInt, this._mediaFramesFrac);
      underrunCount = this._sabRing.getUnderrunCount();
    }

    if (underrunCount > this._lastReportedUnderrunCount) {
      this._lastReportedUnderrunCount = underrunCount;
      if (this.port) {
        this._underrunMsg.underrunCount = underrunCount;
        this.port.postMessage(this._underrunMsg);
      }
    }

    this._quantaSinceStats++;
    const interval = this._sabRing ? STATS_INTERVAL_QUANTA_SAB : STATS_INTERVAL_QUANTA_PORT;
    if (this.port && this._quantaSinceStats >= interval) {
      this._quantaSinceStats = 0;
      this._statsMsg.bufferedFrames = this._sourceAvailableFrames();
      this._statsMsg.totalPlayedFrames = this._sabRing
        ? this._sabRing.getTotalPlayedFrames()
        : this._portTotalPlayedFrames;
      this._statsMsg.mediaPlayedFrames = this._mediaFramesInt + this._mediaFramesFrac;
      this._statsMsg.consumedSinceFlushFrames = this._consumedSinceFlushFrames;
      this._statsMsg.underrunCount = underrunCount;
      this._statsMsg.ackFlushEpoch = this._lastFlushEpoch;
      this.port.postMessage(this._statsMsg);
    }
  }

  /**
   * Real-time audio render callback (128-sample quantum). Zero heap allocations.
   * @param {Float32Array[][]} _inputs
   * @param {Float32Array[][]} outputs
   * @returns {boolean}
   */
  process(_inputs, outputs) {
    if (this._shutdown) {
      return false;
    }

    const output = outputs && outputs[0];
    if (!output || output.length === 0 || !output[0]) {
      return true;
    }
    const frameCount = output[0].length;
    if (frameCount <= 0) {
      return true;
    }

    if (this._sabRing) {
      const flushEpoch = this._sabRing.getFlushEpoch();
      if (flushEpoch !== this._lastFlushEpoch) {
        this._applyFlush(flushEpoch);
      }
      this._paused = this._sabRing.isPaused();
      const sabRate = this._sabRing.getPlaybackRate();
      if (Math.abs(sabRate - this._effectiveRate) > 1e-7) {
        this._effectiveRate = clampEffectiveRate(sabRate);
      }
    }

    if (this._fadeState === STATE_FADE_OUT && this._paused) {
      const avail = this._sourceAvailableFrames();
      if (avail > 0) {
        if (Math.abs(this._effectiveRate - 1.0) < 1e-6 && this._scratchCount === 0) {
          this._processDirect(output, frameCount, true);
        } else {
          this._processResampled(output, frameCount, true);
        }
      } else {
        this._renderDecayTail(output, 0, frameCount);
      }
      this._publishProgress();
      return true;
    }

    if (this._paused) {
      if (this._fadeGain > 0) {
        this._fadeState = STATE_FADE_OUT;
        const avail = this._sourceAvailableFrames();
        if (avail > 0) {
          if (Math.abs(this._effectiveRate - 1.0) < 1e-6 && this._scratchCount === 0) {
            this._processDirect(output, frameCount, true);
          } else {
            this._processResampled(output, frameCount, true);
          }
        } else {
          this._renderDecayTail(output, 0, frameCount);
        }
      } else {
        this._fadeState = STATE_SILENT;
        this._zeroOutput(output, 0, frameCount);
      }
      this._publishProgress();
      return true;
    }

    if (this._fadeState === STATE_FADE_OUT) {
      this._renderDecayTail(output, 0, frameCount);
      this._publishProgress();
      return true;
    }

    const useDirect = Math.abs(this._effectiveRate - 1.0) < 1e-6 && this._scratchCount === 0;
    const totalAvail = this._sourceAvailableFrames()
      + Math.max(0, this._scratchCount - Math.floor(this._scratchPos));
    const minNeeded = useDirect ? 1 : 2;

    if (this._fadeState === STATE_SILENT) {
      if (totalAvail < minNeeded) {
        this._zeroOutput(output, 0, frameCount);
        this._publishProgress();
        return true;
      }
      this._fadeState = STATE_FADE_IN;
      this._fadeGain = 0;
    }

    if (useDirect) {
      this._processDirect(output, frameCount, false);
    } else {
      this._processResampled(output, frameCount, false);
    }

    this._publishProgress();
    return true;
  }
}

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  registerProcessor(WORKLET_PROCESSOR_NAME, WebPlayerPcmProcessor);
}
