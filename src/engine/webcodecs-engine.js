/**
 * Unified Tier 2 (Hardware WebCodecs `VideoDecoder`) + Tier 3 (Multi-Threaded
 * SIMD LGPL WASM `sw-video-worker.js`) Media Playback Engine.
 *
 * Responsibilities:
 * - Zero-copy container packet & audio sample streaming via `mediabunny`
 *   (`Input` + `BlobSource` + `EncodedPacketSink` + `AudioSampleSink`)
 * - Lossless Float32 planar PCM audio decoding (AAC, Opus, FLAC, MP3, Vorbis,
 *   PCM, plus lazy `@mediabunny/{ac3,dts,truehd}`) with ITU-R BS.775 5.1/7.1→2.0
 *   downmix, synced directly to hardware DAC via `AudioMasterClock`
 * - Bounded, zero-leak video frame queue (`VideoFrame.close()` guaranteed on
 *   every consumed, dropped, evicted, flushed, or destroyed frame)
 * - Coalesced latest-seek-wins keyframe seeking with exact pre-roll frame display
 * - Frame-accurate forward (`+1`) and backward (`-1`) stepping
 * - Sub-50ms audio track hot-swapping without disturbing video playback
 * - Windowed MKV embedded subtitle packet streaming via `mkv-ebml.js`
 */

import {
  ALL_FORMATS,
  AudioSampleSink,
  BlobSource,
  EncodedPacketSink,
  Input,
} from 'mediabunny';

import {
  AUDIO_PIPELINE,
  CONTAINER_TYPE,
  ERROR_CODE,
  GPU_BACKEND,
  PLAYBACK_TIER,
  STATUS_LEVEL,
  SW_VIDEO_CMD,
  SW_VIDEO_EVENT,
} from '../contracts.js';

import {
  normalizeVideoCodecForMse,
  resolveWasmVideoCodec,
} from '../media/capabilities.js';

import {
  probeMkvExtras,
  streamMkvSubtitlePackets,
} from '../media/mkv-ebml.js';

import { AudioMasterClock } from './audio-clock.js';

// ============================================================================
// Lazy On-Demand WASM Audio Decoder Registration
// ============================================================================

const registeredAudioDecoders = {
  ac3: false,
  dts: false,
  truehd: false,
};

function getWasmAudioDecoderKind(codec) {
  if (codec === 'ac3' || codec === 'eac3') return 'ac3';
  if (codec === 'dts') return 'dts';
  if (codec === 'truehd') return 'truehd';
  return null;
}

async function ensureWasmAudioDecoder(codec, onStatus) {
  const kind = getWasmAudioDecoderKind(codec);
  if (!kind || registeredAudioDecoders[kind]) return;

  if (kind === 'ac3') {
    onStatus?.({ level: STATUS_LEVEL.INFO, message: 'Loading AC-3 / E-AC-3 WASM audio decoder...' });
    const { registerAc3Decoder } = await import('@mediabunny/ac3');
    registerAc3Decoder();
    registeredAudioDecoders.ac3 = true;
  } else if (kind === 'dts') {
    onStatus?.({ level: STATUS_LEVEL.INFO, message: 'Loading DTS WASM audio decoder...' });
    const { registerDtsDecoder } = await import('@mediabunny/dts');
    registerDtsDecoder();
    registeredAudioDecoders.dts = true;
  } else if (kind === 'truehd') {
    onStatus?.({ level: STATUS_LEVEL.INFO, message: 'Loading Dolby TrueHD WASM audio decoder...' });
    const { registerTrueHdDecoder } = await import('@mediabunny/truehd');
    registerTrueHdDecoder();
    registeredAudioDecoders.truehd = true;
  }
}

// ============================================================================
// Pure Audio Downmix, Resample & Queue Helpers (Node-Testable)
// ============================================================================

const SQRT1_2 = Math.SQRT1_2;

function softLimit(x) {
  if (x > 0.95) return 0.95 + 0.05 * Math.tanh((x - 0.95) / 0.05);
  if (x < -0.95) return -0.95 + 0.05 * Math.tanh((x + 0.95) / 0.05);
  return x;
}

/**
 * Downmix interleaved Float32 PCM (>2ch via ITU-R BS.775) or expand mono/stereo
 * into independent planar `Float32Array[]` buffers (each channel owns a distinct
 * `ArrayBuffer` for zero-copy `MessagePort` transfers), optionally resampling
 * to `targetSampleRate`.
 *
 * @param {Float32Array} interleaved
 * @param {number} srcChannels
 * @param {number} srcFrames
 * @param {number} srcSampleRate
 * @param {number} [targetChannels=2]
 * @param {number} [targetSampleRate=srcSampleRate]
 * @returns {{ planes: Float32Array[], frameCount: number, sampleRate: number }}
 */
export function downmixAndResamplePlanar(
  interleaved,
  srcChannels,
  srcFrames,
  srcSampleRate,
  targetChannels = 2,
  targetSampleRate = srcSampleRate,
) {
  const outCh = Math.max(1, targetChannels);
  if (srcFrames <= 0 || srcChannels <= 0) {
    return {
      planes: Array.from({ length: outCh }, () => new Float32Array(0)),
      frameCount: 0,
      sampleRate: targetSampleRate || srcSampleRate || 48000,
    };
  }

  let planes;
  if (outCh === 2) {
    const left = new Float32Array(srcFrames);
    const right = new Float32Array(srcFrames);

    if (srcChannels === 1) {
      for (let i = 0; i < srcFrames; i++) {
        const s = interleaved[i];
        left[i] = s;
        right[i] = s;
      }
    } else if (srcChannels === 2) {
      for (let i = 0; i < srcFrames; i++) {
        left[i] = interleaved[i * 2];
        right[i] = interleaved[i * 2 + 1];
      }
    } else if (srcChannels === 6) {
      // ITU-R BS.775 5.1 SMPTE: L(0), R(1), C(2), LFE(3), SL(4), SR(5)
      const norm = 0.58;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 6;
        const c = interleaved[b + 2] * SQRT1_2;
        left[i] = softLimit((interleaved[b] + c + interleaved[b + 4] * SQRT1_2) * norm);
        right[i] = softLimit((interleaved[b + 1] + c + interleaved[b + 5] * SQRT1_2) * norm);
      }
    } else if (srcChannels === 8) {
      // ITU-R BS.775 7.1 SMPTE: L(0), R(1), C(2), LFE(3), BL(4), BR(5), SL(6), SR(7)
      const norm = 0.52;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 8;
        const c = interleaved[b + 2] * SQRT1_2;
        left[i] = softLimit((interleaved[b] + c + interleaved[b + 4] * 0.5 + interleaved[b + 6] * 0.5) * norm);
        right[i] = softLimit((interleaved[b + 1] + c + interleaved[b + 5] * 0.5 + interleaved[b + 7] * 0.5) * norm);
      }
    } else if (srcChannels === 5) {
      // 5.0: L(0), R(1), C(2), SL(3), SR(4)
      const norm = 0.58;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 5;
        const c = interleaved[b + 2] * SQRT1_2;
        left[i] = softLimit((interleaved[b] + c + interleaved[b + 3] * SQRT1_2) * norm);
        right[i] = softLimit((interleaved[b + 1] + c + interleaved[b + 4] * SQRT1_2) * norm);
      }
    } else if (srcChannels === 4) {
      // 4.0 Quad: L(0), R(1), SL(2), SR(3)
      const norm = 0.65;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 4;
        left[i] = softLimit((interleaved[b] + interleaved[b + 2] * SQRT1_2) * norm);
        right[i] = softLimit((interleaved[b + 1] + interleaved[b + 3] * SQRT1_2) * norm);
      }
    } else if (srcChannels === 3) {
      // 3.0: L(0), R(1), C(2)
      const norm = 0.70;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 3;
        const c = interleaved[b + 2] * SQRT1_2;
        left[i] = softLimit((interleaved[b] + c) * norm);
        right[i] = softLimit((interleaved[b + 1] + c) * norm);
      }
    } else {
      // Generic >2ch downmix
      const norm = 1 / Math.sqrt(srcChannels / 2);
      for (let i = 0; i < srcFrames; i++) {
        const b = i * srcChannels;
        let l = interleaved[b];
        let r = interleaved[b + 1];
        for (let ch = 2; ch < srcChannels; ch++) {
          if (ch === 2) {
            const c = interleaved[b + ch] * SQRT1_2;
            l += c;
            r += c;
          } else if (ch % 2 === 0) {
            l += interleaved[b + ch] * 0.5;
          } else {
            r += interleaved[b + ch] * 0.5;
          }
        }
        left[i] = softLimit(l * norm);
        right[i] = softLimit(r * norm);
      }
    }
    planes = [left, right];
  } else if (outCh === 1) {
    const mono = new Float32Array(srcFrames);
    const inv = 1 / srcChannels;
    for (let i = 0; i < srcFrames; i++) {
      let sum = 0;
      const b = i * srcChannels;
      for (let ch = 0; ch < srcChannels; ch++) sum += interleaved[b + ch];
      mono[i] = softLimit(sum * inv);
    }
    planes = [mono];
  } else {
    planes = Array.from({ length: outCh }, () => new Float32Array(srcFrames));
    for (let i = 0; i < srcFrames; i++) {
      const b = i * srcChannels;
      for (let ch = 0; ch < outCh; ch++) {
        planes[ch][i] = ch < srcChannels ? interleaved[b + ch] : 0;
      }
    }
  }

  let finalRate = srcSampleRate || 48000;
  let finalFrames = srcFrames;

  if (targetSampleRate > 0 && srcSampleRate > 0 && srcSampleRate !== targetSampleRate) {
    const ratio = srcSampleRate / targetSampleRate;
    const outFrames = Math.max(1, Math.round(srcFrames / ratio));
    const maxIdx = srcFrames - 1;
    const resampledPlanes = planes.map((srcPlane) => {
      const dst = new Float32Array(outFrames);
      for (let o = 0; o < outFrames; o++) {
        const pos = o * ratio;
        const i0 = Math.min(Math.floor(pos), maxIdx);
        const i1 = Math.min(i0 + 1, maxIdx);
        const frac = pos - i0;
        dst[o] = srcPlane[i0] + (srcPlane[i1] - srcPlane[i0]) * frac;
      }
      return dst;
    });
    planes = resampledPlanes;
    finalFrames = outFrames;
    finalRate = targetSampleRate;
  }

  return { planes, frameCount: finalFrames, sampleRate: finalRate };
}

/**
 * Extract planar Float32 PCM arrays from a Mediabunny `AudioSample` (handling
 * 1ch, 2ch, and surround 5.1/7.1 downmix + optional rate conversion).
 * Caller MUST still call `sample.close()` in a `finally` block.
 *
 * @param {import('mediabunny').AudioSample} sample
 * @param {number} targetChannels
 * @param {number} targetSampleRate
 */
function extractPlanarPcmFromSample(sample, targetChannels, targetSampleRate) {
  const srcChannels = sample.numberOfChannels;
  const srcFrames = sample.numberOfFrames;
  const srcRate = sample.sampleRate;

  if (srcFrames <= 0 || srcChannels <= 0) {
    return { planes: [], frameCount: 0, sampleRate: targetSampleRate };
  }

  // Fast path: 2ch stereo at matching sample rate — direct planar copy!
  if (srcChannels === 2 && targetChannels === 2 && srcRate === targetSampleRate) {
    const left = new Float32Array(srcFrames);
    const right = new Float32Array(srcFrames);
    sample.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
    sample.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
    return { planes: [left, right], frameCount: srcFrames, sampleRate: srcRate };
  }

  // Fast path: 1ch mono at matching sample rate -> independent L/R planes
  if (srcChannels === 1 && targetChannels === 2 && srcRate === targetSampleRate) {
    const left = new Float32Array(srcFrames);
    sample.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
    const right = left.slice(); // Distinct ArrayBuffer for MessagePort transfer safety
    return { planes: [left, right], frameCount: srcFrames, sampleRate: srcRate };
  }

  const interleaved = new Float32Array(srcFrames * srcChannels);
  sample.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
  return downmixAndResamplePlanar(interleaved, srcChannels, srcFrames, srcRate, targetChannels, targetSampleRate);
}

/**
 * Insert a queued video frame in ascending PTS order (O(1) fast-path for
 * already-ordered streams).
 *
 * @template {{ pts: number }} T
 * @param {T[]} queue
 * @param {T} item
 */
export function insertFrameSortedByPts(queue, item) {
  if (queue.length === 0 || queue[queue.length - 1].pts <= item.pts) {
    queue.push(item);
    return;
  }
  let idx = queue.length - 1;
  while (idx > 0 && queue[idx - 1].pts > item.pts) {
    idx -= 1;
  }
  queue.splice(idx, 0, item);
}

/**
 * Compute safe bounded frame queue depth for flat RAM usage across 1080p & 4K.
 *
 * @param {string} tier
 * @param {number} [codedWidth=1920]
 * @returns {{ maxFrames: number, lowWaterFrames: number }}
 */
export function computeMaxVideoQueueDepth(tier, codedWidth = 1920) {
  if (tier === PLAYBACK_TIER.WASM_SW_VIDEO) {
    // 4K YUV420P10LE frames are ~18-24 MB each; bound strictly to keep RAM flat
    if (codedWidth >= 3000) {
      return { maxFrames: 5, lowWaterFrames: 2 };
    }
    return { maxFrames: 8, lowWaterFrames: 3 };
  }
  // Tier 2 WebCodecs GPU VideoFrames
  return { maxFrames: 12, lowWaterFrames: 5 };
}

function closeQueuedFrame(item) {
  if (!item) return;
  if (item.kind === 'videoFrame' && item.frame && typeof item.frame.close === 'function') {
    try {
      item.frame.close();
    } catch {
      // Ignore already-closed VideoFrame
    }
  }
  item.frame = null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// WebCodecsEngine Class (Tier 2 WebCodecs HW + Tier 3 WASM SW)
// ============================================================================

export class WebCodecsEngine {
  /**
   * @param {{
   *   gpuRenderer: {
   *     init: () => Promise<string>,
   *     getBackend: () => string,
   *     setColorInfo: (info: any) => void,
   *     renderVideoFrame: (frame: VideoFrame) => void,
   *     renderYuvFrame: (frame: import('../contracts.js').DecodedYuvFrame) => void,
   *     clear: () => void,
   *   },
   *   onTimeUpdate?: (timeSec: number) => void,
   *   onPlayStateChange?: (paused: boolean) => void,
   *   onEnded?: () => void,
   *   onBufferingChange?: (buffering: boolean) => void,
   *   onStatus?: (status: { level: string, message: string, code?: string | null }) => void,
   *   onSubtitlePacket?: (packet: import('../contracts.js').SubtitlePacket) => void,
   *   onStats?: (stats: any) => void,
   *   onError?: (err: { code: string, message: string, recoverable?: boolean }) => void,
   *   volume?: number,
   *   muted?: boolean,
   *   playbackRate?: number,
   *   audioDsp?: import('../contracts.js').AudioDspSettings | null,
   * }} options
   */
  constructor(options = {}) {
    this._gpuRenderer = options.gpuRenderer || null;
    this.callbacks = {
      onTimeUpdate: options.onTimeUpdate || null,
      onPlayStateChange: options.onPlayStateChange || null,
      onEnded: options.onEnded || null,
      onBufferingChange: options.onBufferingChange || null,
      onStatus: options.onStatus || null,
      onSubtitlePacket: options.onSubtitlePacket || null,
      onStats: options.onStats || null,
      onError: options.onError || null,
    };

    // Media & plan state
    this._file = null;
    this._probe = null;
    this._plan = null;
    this._tier = PLAYBACK_TIER.WEBCODECS_GPU;
    /** @type {Input | null} */
    this._input = null;
    this._videoTracks = [];
    this._audioTracks = [];
    this._activeVideoTrack = null;
    this._activeAudioTrack = null;
    this._activeVideoTrackInfo = null;
    this._activeAudioTrackInfo = null;
    this._videoSink = null;
    this._duration = 0;
    this._fps = 24;
    this._estimatedFrameDuration = 1 / 24;

    // Tier 2 WebCodecs decoder state
    /** @type {VideoDecoder | null} */
    this._videoDecoder = null;
    this._decoderConfig = null;

    // Tier 3 WASM SW decoder worker state
    /** @type {Worker | null} */
    this._swWorker = null;
    this._swPendingRequests = new Map();
    this._swRequestCounter = 0;
    this._swInflightPackets = 0;
    this._wasmThreads = 0;
    this._wasmSimd = false;
    this._wasmCodec = null;

    // Video frame queue & presentation state
    this._maxQueueFrames = 12;
    this._lowWaterFrames = 5;
    /** @type {Array<{ kind: 'videoFrame' | 'yuv', frame: any, pts: number, duration: number }>} */
    this._frameQueue = [];
    /** @type {{ kind: 'videoFrame' | 'yuv', frame: any, pts: number, duration: number } | null} */
    this._currentRenderedFrame = null;
    this._lastPresentedPts = 0;

    // Video pump & seek state
    this._seekGeneration = 0;
    this._seekInFlight = false;
    this._pendingSeekTarget = null;
    this._videoIterator = null;
    this._videoPumpActive = false;
    this._videoPumpWake = null;
    this._videoEof = false;
    this._videoDecoderFlushedAtEof = false;
    this._videoNeedsSeekResumeAt = null;

    // Pre-roll seek & frame-step capture hooks
    this._seekTargetPts = null;
    this._seekBestPreFrame = null;
    this._seekReadyResolver = null;
    this._stepFrameWaiter = null;
    this._stepBackBeforePts = null;
    this._stepBackBestFrame = null;
    this._stepInFlight = false;

    // Audio master clock & pump state
    /** @type {AudioMasterClock | null} */
    this._audioClock = null;
    this._audioClockSampleRate = 48000;
    this._audioClockChannels = 2;
    this._audioGeneration = 0;
    this._audioIterator = null;
    this._audioPumpActive = false;
    this._audioPumpWake = null;
    this._audioEof = false;
    this._audioNeedsResyncAt = null;

    // Video-only fallback monotonic clock (used when file has no audio track)
    this._fallbackClockBaseMedia = 0;
    this._fallbackClockBasePerf = 0;

    // Playback controls & DSP settings
    this._paused = true;
    this._ended = false;
    this._buffering = false;
    this._volume = Number.isFinite(options.volume) ? options.volume : 1;
    this._muted = Boolean(options.muted);
    this._playbackRate = Number.isFinite(options.playbackRate) && options.playbackRate > 0 ? options.playbackRate : 1;
    this._audioDsp = options.audioDsp || null;

    // rAF render loop
    this._rafId = null;

    // Telemetry / Stats for Nerds
    this._presentedFrames = 0;
    this._droppedFrames = 0;
    this._clockDriftMs = 0;
    this._underrunCount = 0;

    // Standalone MKV subtitle streaming state
    this._mkvExtras = null;
    this._activeSubtitleTrackId = null;
    this._subtitleGeneration = 0;
    this._subtitleAbort = null;
    this._subtitleTargetTime = 90;
    this._subtitleDemandWake = null;

    this._destroyed = false;
  }

  // --------------------------------------------------------------------------
  // Public Lifecycle
  // --------------------------------------------------------------------------

  /**
   * Initialize decoders, GPU renderer, AudioMasterClock, and paint the first
   * frame at `startTime`.
   *
   * @param {{
   *   file: File,
   *   probe: import('../contracts.js').MediaProbeResult & { dolbyVision?: any },
   *   plan: import('../contracts.js').PlaybackPlan,
   *   startTime?: number,
   *   volume?: number,
   *   muted?: boolean,
   *   playbackRate?: number,
   *   audioDsp?: import('../contracts.js').AudioDspSettings | null,
   * }} params
   */
  async load(params) {
    if (this._destroyed) {
      throw new Error('WebCodecsEngine has been destroyed.');
    }

    const {
      file,
      probe,
      plan,
      startTime = 0,
      volume,
      muted,
      playbackRate,
      audioDsp,
    } = params;

    if (Number.isFinite(volume)) this._volume = volume;
    if (typeof muted === 'boolean') this._muted = muted;
    if (Number.isFinite(playbackRate) && playbackRate > 0) this._playbackRate = playbackRate;
    if (audioDsp !== undefined) this._audioDsp = audioDsp;

    this._file = file;
    this._probe = probe;
    this._plan = plan;
    this._tier = plan?.tier === PLAYBACK_TIER.WASM_SW_VIDEO
      ? PLAYBACK_TIER.WASM_SW_VIDEO
      : PLAYBACK_TIER.WEBCODECS_GPU;
    this._duration = Number.isFinite(probe?.duration) && probe.duration > 0 ? probe.duration : 0;

    // Open Mediabunny Input backed by zero-RAM BlobSource
    this._input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(file, { maxCacheSize: 8 * 1024 * 1024 }),
    });

    const [videoTracks, audioTracks] = await Promise.all([
      this._input.getVideoTracks().catch(() => []),
      this._input.getAudioTracks().catch(() => []),
    ]);

    if (this._destroyed) return;

    this._videoTracks = videoTracks;
    this._audioTracks = audioTracks;

    this._activeVideoTrack = plan?.videoTrackId != null
      ? (videoTracks.find((t) => t.id === plan.videoTrackId) || videoTracks[0] || null)
      : (videoTracks[0] || null);
    this._activeVideoTrackInfo = probe?.videoTracks?.find((t) => t.id === this._activeVideoTrack?.id)
      || probe?.videoTracks?.[0]
      || null;

    const shouldPlayAudio = plan?.audioPipeline !== AUDIO_PIPELINE.NONE
      && plan?.audioPipeline !== AUDIO_PIPELINE.UNSUPPORTED;
    this._activeAudioTrack = shouldPlayAudio && audioTracks.length > 0
      ? (audioTracks.find((t) => t.id === plan?.audioTrackId) || audioTracks[0] || null)
      : null;
    this._activeAudioTrackInfo = this._activeAudioTrack
      ? (probe?.audioTracks?.find((t) => t.id === this._activeAudioTrack.id) || probe?.audioTracks?.[0] || null)
      : null;

    if (!this._duration) {
      const metaDur = await this._input.getDurationFromMetadata().catch(() => 0);
      if (Number.isFinite(metaDur) && metaDur > 0) this._duration = metaDur;
    }

    const fps = this._activeVideoTrackInfo?.fps;
    if (Number.isFinite(fps) && fps > 0 && fps < 240) {
      this._fps = fps;
      this._estimatedFrameDuration = 1 / fps;
    }

    const codedWidth = this._activeVideoTrackInfo?.codedWidth || 1920;
    const queueBounds = computeMaxVideoQueueDepth(this._tier, codedWidth);
    this._maxQueueFrames = queueBounds.maxFrames;
    this._lowWaterFrames = queueBounds.lowWaterFrames;

    // Initialize GPU renderer & propagate color space / HDR / Dolby Vision metadata
    if (this._gpuRenderer) {
      if (typeof this._gpuRenderer.init === 'function') {
        await this._gpuRenderer.init();
      }
      if (this._destroyed) return;
      if (typeof this._gpuRenderer.setColorInfo === 'function') {
        const cs = this._activeVideoTrackInfo?.colorSpace || {};
        this._gpuRenderer.setColorInfo({
          ...cs,
          codecString: this._activeVideoTrackInfo?.codecString || null,
          dolbyVision: probe?.dolbyVision || null,
          dvProfile: probe?.dolbyVision?.profile ?? null,
        });
      }
    }

    // Initialize Video Decoder (Tier 2 WebCodecs HW OR Tier 3 WASM SW Worker)
    if (this._activeVideoTrack) {
      this._videoSink = new EncodedPacketSink(this._activeVideoTrack);
      if (this._tier === PLAYBACK_TIER.WASM_SW_VIDEO) {
        await this._initTier3SwDecoder();
      } else {
        await this._initTier2WebCodecsDecoder();
      }
      if (this._destroyed) return;
    } else {
      this._videoEof = true;
    }

    // Initialize Lossless PCM AudioMasterClock (if audio track present)
    if (this._activeAudioTrack) {
      await this._initAudioMasterClock(startTime);
      if (this._destroyed) return;
    } else {
      this._audioEof = true;
      this._fallbackClockBaseMedia = Math.max(0, startTime);
      this._fallbackClockBasePerf = performance.now();
    }

    // Seek to initial startTime so the exact opening frame renders immediately!
    const safeStart = Math.max(0, Number.isFinite(startTime) ? startTime : 0);
    await this.seek(safeStart);
  }

  async _initTier2WebCodecsDecoder() {
    if (typeof globalThis.VideoDecoder === 'undefined') {
      throw new Error('WebCodecs VideoDecoder API is not available in this browser.');
    }

    const rawConfig = await this._activeVideoTrack.getDecoderConfig();
    if (!rawConfig || !rawConfig.codec) {
      throw new Error('Could not obtain WebCodecs VideoDecoderConfig for video track.');
    }

    // Normalize DV / HEVC codec string if needed while keeping AVCC/HVCC description intact
    const normalized = normalizeVideoCodecForMse(this._activeVideoTrackInfo, this._probe?.dolbyVision || null);
    const baseConfig = {
      ...rawConfig,
      hardwareAcceleration: 'prefer-hardware',
    };

    if (
      normalized.codecString
      && /^(?:dvh1|dvhe|hev1)\./i.test(baseConfig.codec)
    ) {
      baseConfig.codec = normalized.codecString;
    }

    let chosenConfig = baseConfig;
    let support = await VideoDecoder.isConfigSupported(chosenConfig).catch(() => ({ supported: false }));
    if (!support?.supported) {
      // Retry without strict hardwareAcceleration preference
      const softConfig = { ...baseConfig, hardwareAcceleration: 'no-preference' };
      support = await VideoDecoder.isConfigSupported(softConfig).catch(() => ({ supported: false }));
      if (support?.supported) {
        chosenConfig = softConfig;
      } else if (rawConfig.codec !== baseConfig.codec) {
        // Retry original container codec string
        const origConfig = { ...rawConfig, hardwareAcceleration: 'no-preference' };
        support = await VideoDecoder.isConfigSupported(origConfig).catch(() => ({ supported: false }));
        if (support?.supported) {
          chosenConfig = origConfig;
        }
      }
    }

    if (!support?.supported) {
      throw new Error(`WebCodecs VideoDecoder rejected configuration for "${chosenConfig.codec}".`);
    }

    this._decoderConfig = chosenConfig;
    this._createWebCodecsDecoderInstance();
  }

  _createWebCodecsDecoderInstance() {
    if (this._videoDecoder) {
      try {
        if (this._videoDecoder.state !== 'closed') {
          this._videoDecoder.close();
        }
      } catch {
        // ignore
      }
      this._videoDecoder = null;
    }

    const dec = new VideoDecoder({
      output: (videoFrame) => this._onDecodedVideoFrame(videoFrame),
      error: (err) => this._onVideoDecoderError(err),
    });
    dec.configure(this._decoderConfig);
    this._videoDecoder = dec;
  }

  async _initTier3SwDecoder() {
    const codecKey = this._plan?.requiresWasmVideoDecoder
      || resolveWasmVideoCodec(this._activeVideoTrackInfo);
    if (!codecKey) {
      throw new Error(`No Tier 3 WASM software decoder available for "${this._activeVideoTrackInfo?.codec || 'unknown'}".`);
    }

    const rawConfig = await this._activeVideoTrack.getDecoderConfig().catch(() => null);
    let extradata = null;
    if (rawConfig?.description) {
      if (rawConfig.description instanceof Uint8Array) {
        extradata = rawConfig.description.slice();
      } else if (rawConfig.description instanceof ArrayBuffer) {
        extradata = new Uint8Array(rawConfig.description).slice();
      } else if (ArrayBuffer.isView(rawConfig.description)) {
        extradata = new Uint8Array(
          rawConfig.description.buffer,
          rawConfig.description.byteOffset,
          rawConfig.description.byteLength,
        ).slice();
      }
    }

    const worker = new Worker(new URL('./sw-video-worker.js', import.meta.url), { type: 'module' });
    this._swWorker = worker;
    worker.addEventListener('message', (ev) => this._onSwWorkerMessage(ev.data));
    worker.addEventListener('error', (ev) => {
      const msg = ev?.message || 'Tier 3 software video worker crashed.';
      for (const { reject } of this._swPendingRequests.values()) {
        reject(new Error(msg));
      }
      this._swPendingRequests.clear();
      this.callbacks.onError?.({
        code: ERROR_CODE.WASM_VIDEO_DECODE_ERROR,
        message: msg,
        recoverable: false,
      });
    });

    const width = this._activeVideoTrackInfo?.codedWidth || rawConfig?.codedWidth || 0;
    const height = this._activeVideoTrackInfo?.codedHeight || rawConfig?.codedHeight || 0;

    const ready = await this._sendSwRequest(SW_VIDEO_CMD.INIT, {
      codec: codecKey,
      codecString: this._activeVideoTrackInfo?.codecString || rawConfig?.codec || null,
      internalCodecId: this._activeVideoTrackInfo?.internalCodecId || null,
      extradata,
      width,
      height,
      fps: this._fps,
      generation: this._seekGeneration,
    });

    this._wasmCodec = ready.codec || codecKey;
    this._wasmThreads = ready.threads || 1;
    this._wasmSimd = Boolean(ready.useSimd);
    this.callbacks.onStatus?.({
      level: STATUS_LEVEL.INFO,
      message: `Tier 3 WASM software decoder active (${this._wasmCodec.toUpperCase()}, ${this._wasmThreads} thread${this._wasmThreads > 1 ? 's' : ''}${this._wasmSimd ? ', SIMD' : ''})`,
    });
  }

  async _initAudioMasterClock(startTime) {
    const codec = this._activeAudioTrackInfo?.codec || await this._activeAudioTrack.getCodec().catch(() => null);
    if (codec) {
      await ensureWasmAudioDecoder(codec, this.callbacks.onStatus);
    }

    const srcRate = this._activeAudioTrackInfo?.sampleRate || 48000;
    const preferredRate = (srcRate >= 8000 && srcRate <= 96000) ? srcRate : 48000;

    this._audioClockChannels = 2;
    this._audioClock = new AudioMasterClock({
      sampleRate: preferredRate,
      channels: this._audioClockChannels,
      dspSettings: this._audioDsp || undefined,
      onUnderrun: () => {
        this._underrunCount += 1;
        this._wakeAudioPump();
      },
    });

    await this._audioClock.init();
    if (this._destroyed) return;

    // Query actual AudioContext sampleRate in case OS locked hardware DAC rate (e.g. 48kHz)
    const clockStats = typeof this._audioClock.getStats === 'function' ? this._audioClock.getStats() : null;
    this._audioClockSampleRate = (clockStats?.sampleRate > 0) ? clockStats.sampleRate : preferredRate;

    this._audioClock.setVolume(this._volume);
    this._audioClock.setMuted(this._muted);
    this._audioClock.setPlaybackRate(this._playbackRate);
    if (this._audioDsp) {
      this._audioClock.setDsp(this._audioDsp);
    }
    this._audioClock.setPlaybackPosition(Math.max(0, startTime));
  }

  // --------------------------------------------------------------------------
  // Playback Controls (Uniform Facade)
  // --------------------------------------------------------------------------

  async play() {
    if (this._destroyed) return;

    // If playback reached EOF, restart cleanly from 0
    if (this._ended) {
      this._ended = false;
      await this.seek(0);
    }

    // If a backward frame-step left video or audio paused post-flush, resync seamlessly at current frame!
    if (this._videoNeedsSeekResumeAt !== null) {
      const resumeAt = Number.isFinite(this._lastPresentedPts)
        ? this._lastPresentedPts
        : this._videoNeedsSeekResumeAt;
      this._videoNeedsSeekResumeAt = null;
      this._audioNeedsResyncAt = null;
      await this.seek(resumeAt);
    } else if (this._audioNeedsResyncAt !== null && this._activeAudioTrack && this._audioClock) {
      const audioAt = Number.isFinite(this._lastPresentedPts)
        ? this._lastPresentedPts
        : this._audioNeedsResyncAt;
      this._audioNeedsResyncAt = null;
      this._restartAudioPumpAt(audioAt);
    }

    if (!this._paused) return;
    this._paused = false;
    this._ended = false;

    if (this._audioClock) {
      await Promise.resolve(this._audioClock.play());
    } else {
      this._fallbackClockBasePerf = performance.now();
    }

    this._wakeVideoPump();
    this._wakeAudioPump();
    this._startRenderLoop();
    this.callbacks.onPlayStateChange?.(false);
  }

  pause() {
    if (this._destroyed || this._paused) return;
    const now = this.getCurrentTime();
    this._paused = true;

    if (this._audioClock) {
      this._audioClock.pause();
    } else {
      this._fallbackClockBaseMedia = now;
      this._fallbackClockBasePerf = performance.now();
    }

    this._stopRenderLoop();
    this.callbacks.onPlayStateChange?.(true);
  }

  isPaused() {
    return this._paused;
  }

  getCurrentTime() {
    if (this._audioClock) {
      const t = this._audioClock.getCurrentTime();
      if (Number.isFinite(t) && t >= 0) {
        return this._duration > 0 ? Math.min(this._duration, t) : t;
      }
    }
    if (this._paused) {
      return Math.max(0, this._fallbackClockBaseMedia);
    }
    const elapsedSec = Math.max(0, (performance.now() - this._fallbackClockBasePerf) / 1000);
    const t = this._fallbackClockBaseMedia + elapsedSec * this._playbackRate;
    return this._duration > 0 ? Math.min(this._duration, t) : t;
  }

  getDuration() {
    return this._duration;
  }

  setVolume(volume) {
    const v = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    this._volume = v;
    this._audioClock?.setVolume(v);
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    this._audioClock?.setMuted(this._muted);
  }

  setPlaybackRate(rate) {
    const r = Math.max(0.25, Math.min(4, Number.isFinite(rate) ? rate : 1));
    if (!this._audioClock && !this._paused) {
      this._fallbackClockBaseMedia = this.getCurrentTime();
      this._fallbackClockBasePerf = performance.now();
    }
    this._playbackRate = r;
    this._audioClock?.setPlaybackRate(r);
  }

  setAudioDsp(dspSettings) {
    this._audioDsp = dspSettings;
    this._audioClock?.setDsp(dspSettings);
  }

  /**
   * Re-render the most recently displayed frame (e.g. when the user adjusts
   * GPU video shaders, HDR tone-mapping, or window size while paused).
   */
  rerenderCurrentFrame() {
    if (this._destroyed || !this._gpuRenderer || !this._currentRenderedFrame) return;
    this._renderItemOnGpu(this._currentRenderedFrame);
  }

  // --------------------------------------------------------------------------
  // Coalesced Latest-Seek-Wins Seek Pipeline
  // --------------------------------------------------------------------------

  /**
   * Seek accurately to `timeSeconds`: cancels in-flight decode loops, flushes
   * video decoder + `AudioMasterClock`, seeks `EncodedPacketSink` to keyframe
   * `<= timeSeconds`, decodes cleanly up to `timeSeconds`, and paints the exact
   * target frame immediately without artifacts.
   *
   * @param {number} timeSeconds
   * @returns {Promise<void>}
   */
  async seek(timeSeconds) {
    if (this._destroyed) return;
    const clamped = Math.max(
      0,
      this._duration > 0 ? Math.min(this._duration, timeSeconds) : Math.max(0, timeSeconds),
    );

    this._pendingSeekTarget = clamped;
    this._seekGeneration += 1;
    this._audioGeneration += 1;
    this._videoNeedsSeekResumeAt = null;
    this._audioNeedsResyncAt = null;

    // Wake any waiters from the superseded seek immediately
    this._resolveSeekReady();
    this._resolveStepFrameWaiter(null);
    this._wakeVideoPump();
    this._wakeAudioPump();

    if (this._seekInFlight) {
      // Coalesce: wait until the active seek loop drains our latest target
      while (this._seekInFlight && !this._destroyed) {
        await sleep(5);
      }
      return;
    }

    this._seekInFlight = true;
    try {
      while (this._pendingSeekTarget !== null && !this._destroyed) {
        const target = this._pendingSeekTarget;
        this._pendingSeekTarget = null;
        const gen = this._seekGeneration;
        const audioGen = this._audioGeneration;
        await this._executeSingleSeek(target, gen, audioGen);
      }
    } finally {
      this._seekInFlight = false;
    }
  }

  async _executeSingleSeek(targetTime, gen, audioGen) {
    const wasPlaying = !this._paused;
    this._ended = false;
    this._setBuffering(true);

    // 1. Cancel existing packet & audio iterators
    await Promise.all([
      this._cancelVideoIterator(),
      this._cancelAudioIterator(),
    ]);
    if (this._destroyed || gen !== this._seekGeneration) return;

    // 2. Clear queued frames (closing every VideoFrame!) and flush decoder
    this._clearFrameQueue();
    this._clearSeekBestPreFrame();
    this._seekTargetPts = targetTime;
    this._videoEof = !this._activeVideoTrack;
    this._videoDecoderFlushedAtEof = false;
    this._swInflightPackets = 0;

    if (this._activeVideoTrack) {
      await this._resetVideoDecoderForSeek(gen);
    }
    if (this._destroyed || gen !== this._seekGeneration) return;

    // 3. Flush AudioMasterClock or reset video-only monotonic clock
    if (this._audioClock) {
      if (wasPlaying) {
        this._audioClock.pause();
      }
      this._audioClock.flush(targetTime);
    } else {
      this._fallbackClockBaseMedia = targetTime;
      this._fallbackClockBasePerf = performance.now();
    }

    // 4. Re-seek standalone MKV subtitle stream if active
    if (this._activeSubtitleTrackId != null) {
      this._startSubtitleStream(this._activeSubtitleTrackId, targetTime);
    }

    // 5. Start audio pump at targetTime
    if (this._activeAudioTrack && this._audioClock) {
      this._audioEof = false;
      const sampleSink = new AudioSampleSink(this._activeAudioTrack);
      this._audioIterator = sampleSink.samples(targetTime);
      this._startAudioPumpLoop(gen, audioGen);
    }

    // 6. Seek EncodedPacketSink to keyframe <= targetTime and decode to exact target frame
    if (this._activeVideoTrack && this._videoSink) {
      let keyPacket = null;
      if (targetTime <= 0.05) {
        keyPacket = await this._videoSink.getFirstKeyPacket({ verifyKeyPackets: true });
        if (!keyPacket) keyPacket = await this._videoSink.getFirstPacket();
      } else {
        keyPacket = await this._videoSink.getKeyPacket(targetTime, { verifyKeyPackets: true });
        if (!keyPacket) keyPacket = await this._videoSink.getFirstKeyPacket({ verifyKeyPackets: true });
        if (!keyPacket) keyPacket = await this._videoSink.getFirstPacket();
      }

      if (this._destroyed || gen !== this._seekGeneration) return;

      if (keyPacket) {
        this._videoIterator = this._videoSink.packets(keyPacket);
        const readyPromise = new Promise((resolve) => {
          this._seekReadyResolver = resolve;
        });

        this._startVideoPumpLoop(gen);

        // Wait for the exact target frame to be decoded & painted (or cancel on newer seek)
        await readyPromise;
      } else {
        this._videoEof = true;
        this._seekTargetPts = null;
      }
    }

    if (this._destroyed || gen !== this._seekGeneration) return;

    // Brief audio pre-roll check before unpausing so playback starts smoothly without underrun
    if (wasPlaying && this._audioClock && this._activeAudioTrack && !this._audioEof) {
      const preRollDeadline = performance.now() + 180;
      while (
        !this._destroyed
        && gen === this._seekGeneration
        && !this._audioEof
        && this._audioClock.getBufferedSeconds() < 0.08
        && performance.now() < preRollDeadline
      ) {
        await sleep(8);
      }
    }

    if (this._destroyed || gen !== this._seekGeneration) return;

    this._setBuffering(false);

    if (wasPlaying) {
      if (this._audioClock) {
        await Promise.resolve(this._audioClock.play());
      } else {
        this._fallbackClockBaseMedia = targetTime;
        this._fallbackClockBasePerf = performance.now();
      }
      this._startRenderLoop();
    }

    this.callbacks.onTimeUpdate?.(this.getCurrentTime());
  }

  async _resetVideoDecoderForSeek(gen) {
    if (this._tier === PLAYBACK_TIER.WEBCODECS_GPU) {
      if (this._videoDecoder) {
        try {
          if (this._videoDecoder.state === 'configured') {
            this._videoDecoder.reset();
            this._videoDecoder.configure(this._decoderConfig);
          } else {
            this._createWebCodecsDecoderInstance();
          }
        } catch {
          this._createWebCodecsDecoderInstance();
        }
      }
    } else if (this._swWorker) {
      await this._sendSwRequest(SW_VIDEO_CMD.FLUSH, {
        generation: gen,
        dropOutput: true,
      });
      this._swInflightPackets = 0;
    }
  }

  // --------------------------------------------------------------------------
  // Frame-Accurate Stepping (`+1` / `-1`)
  // --------------------------------------------------------------------------

  /**
   * Pause playback and step by exactly `+1` (next frame) or `-1` (previous frame).
   *
   * @param {1 | -1} direction
   * @returns {Promise<number>} New presented timestamp in seconds
   */
  async stepFrame(direction) {
    if (this._destroyed || !this._activeVideoTrack || !this._videoSink) {
      return this.getCurrentTime();
    }
    const dir = direction < 0 ? -1 : 1;

    // Wait for any active seek or step to settle
    while ((this._seekInFlight || this._stepInFlight) && !this._destroyed) {
      await sleep(5);
    }
    if (this._destroyed) return this.getCurrentTime();

    this._stepInFlight = true;
    try {
      this.pause();
      if (dir > 0) {
        return await this._stepFrameForward();
      }
      return await this._stepFrameBackward();
    } finally {
      this._stepInFlight = false;
    }
  }

  async _stepFrameForward() {
    const curPts = this._currentRenderedFrame?.pts ?? this._lastPresentedPts ?? this.getCurrentTime();

    // If a previous backward step flushed the decoder and our buffered forward queue is empty,
    // resync cleanly at curPts so we never feed delta frames post-flush!
    if (this._videoNeedsSeekResumeAt !== null && this._frameQueue.length === 0) {
      this._videoNeedsSeekResumeAt = null;
      await this.seek(curPts);
    }

    // Fast path: next frame is already decoded in `_frameQueue`!
    while (this._frameQueue.length > 0) {
      const next = this._frameQueue.shift();
      if (next.pts > curPts + 0.0005) {
        this._presentSteppedFrame(next);
        this._wakeVideoPump();
        return next.pts;
      }
      closeQueuedFrame(next);
    }

    if (this._videoEof && this._videoDecoderFlushedAtEof) {
      return curPts;
    }

    // Pump decoder until one frame strictly > curPts arrives (or EOF drains)
    const gen = this._seekGeneration;
    const nextFrame = await new Promise((resolve) => {
      this._stepFrameWaiter = {
        afterPts: curPts + 0.0005,
        resolve,
      };
      this._wakeVideoPump();
      // Safety timeout so corrupt/EOF streams never hang stepFrame
      setTimeout(() => {
        if (this._stepFrameWaiter?.resolve === resolve) {
          this._stepFrameWaiter = null;
          resolve(null);
        }
      }, 2500);
    });

    if (this._destroyed || gen !== this._seekGeneration) {
      if (nextFrame) closeQueuedFrame(nextFrame);
      return this.getCurrentTime();
    }

    if (nextFrame) {
      this._presentSteppedFrame(nextFrame);
      this._wakeVideoPump();
      return nextFrame.pts;
    }

    return curPts;
  }

  async _stepFrameBackward() {
    const curPts = this._currentRenderedFrame?.pts ?? this._lastPresentedPts ?? this.getCurrentTime();
    if (curPts <= 0.001) {
      return 0;
    }

    const gen = ++this._seekGeneration;
    this._audioGeneration += 1;
    await Promise.all([
      this._cancelVideoIterator(),
      this._cancelAudioIterator(),
    ]);
    if (this._destroyed || gen !== this._seekGeneration) return this.getCurrentTime();

    this._clearFrameQueue();
    this._clearSeekBestPreFrame();
    this._clearStepBackBestFrame();
    this._seekTargetPts = null;
    this._videoEof = false;
    this._videoDecoderFlushedAtEof = false;

    // Find the keyframe strictly covering the frame before `curPts`
    let keyPacket = await this._videoSink.getKeyPacket(Math.max(0, curPts - 0.002), { verifyKeyPackets: true });
    if (keyPacket && keyPacket.timestamp >= curPts - 0.001 && keyPacket.timestamp > 0) {
      const earlierKey = await this._videoSink.getKeyPacket(Math.max(0, keyPacket.timestamp - 0.002), { verifyKeyPackets: true });
      if (earlierKey) keyPacket = earlierKey;
    }
    if (!keyPacket) {
      keyPacket = await this._videoSink.getFirstKeyPacket({ verifyKeyPackets: true })
        || await this._videoSink.getFirstPacket();
    }
    if (!keyPacket || this._destroyed || gen !== this._seekGeneration) {
      return curPts;
    }

    await this._resetVideoDecoderForSeek(gen);
    if (this._destroyed || gen !== this._seekGeneration) return curPts;

    // Capture the single highest-PTS frame strictly `< curPts - 0.001` (O(1) VRAM!)
    // Any frames `>= curPts - 0.001` drained during flush go into `_frameQueue` for instant `+1`!
    this._stepBackBeforePts = curPts - 0.001;
    this._stepBackBestFrame = null;

    const iter = this._videoSink.packets(keyPacket);
    const stopPts = curPts + this._estimatedFrameDuration * 6;
    let fedPackets = 0;

    try {
      while (!this._destroyed && gen === this._seekGeneration) {
        const { value: packet, done } = await iter.next();
        if (done || !packet) break;
        if (this._destroyed || gen !== this._seekGeneration) break;

        this._feedPacketToDecoder(packet, gen);
        fedPackets += 1;

        // Yield periodically so decoder output callbacks fire & backpressure stays sane
        if (fedPackets % 8 === 0) {
          await sleep(0);
        }

        if (packet.timestamp > stopPts && fedPackets >= 2) {
          break;
        }
      }
    } finally {
      try { await iter.return(); } catch { /* ignore */ }
    }

    if (this._destroyed || gen !== this._seekGeneration) {
      this._stepBackBeforePts = null;
      this._clearStepBackBestFrame();
      return this.getCurrentTime();
    }

    // Flush decoder to drain all B-frames in the GOP up to `curPts`
    await this._flushVideoDecoderKeepOutput(gen);

    this._stepBackBeforePts = null;
    const bestPrev = this._stepBackBestFrame;
    this._stepBackBestFrame = null;

    if (this._destroyed || gen !== this._seekGeneration) {
      if (bestPrev) closeQueuedFrame(bestPrev);
      return this.getCurrentTime();
    }

    if (bestPrev) {
      // Mark video/audio for clean keyframe resync on next play() or queue drain
      this._videoNeedsSeekResumeAt = bestPrev.pts;
      this._audioNeedsResyncAt = bestPrev.pts;
      this._presentSteppedFrame(bestPrev);
      return bestPrev.pts;
    }

    return curPts;
  }

  _presentSteppedFrame(item) {
    this._renderItemOnGpu(item);
    this._swapCurrentRenderedFrame(item);
    this._lastPresentedPts = item.pts;
    this._presentedFrames += 1;
    this._ended = false;

    if (this._audioClock) {
      this._audioClock.flush(item.pts);
      this._audioNeedsResyncAt = item.pts;
    } else {
      this._fallbackClockBaseMedia = item.pts;
      this._fallbackClockBasePerf = performance.now();
    }

    this.callbacks.onTimeUpdate?.(item.pts);
  }

  // --------------------------------------------------------------------------
  // Audio Hot-Swap (<50 ms, Zero Video Disruption)
  // --------------------------------------------------------------------------

  /**
   * Switch active audio track without disturbing video decoding or GPU rendering.
   *
   * @param {number} trackId
   * @returns {Promise<boolean>}
   */
  async switchAudioTrack(trackId) {
    if (this._destroyed || !this._input) return false;
    const nextTrack = this._audioTracks.find((t) => t.id === trackId);
    if (!nextTrack) return false;

    const nextInfo = this._probe?.audioTracks?.find((t) => t.id === trackId) || null;
    const gen = this._seekGeneration;
    const audioGen = ++this._audioGeneration;

    await this._cancelAudioIterator();
    if (this._destroyed || gen !== this._seekGeneration || audioGen !== this._audioGeneration) {
      return false;
    }

    const codec = nextInfo?.codec || await nextTrack.getCodec().catch(() => null);
    if (codec) {
      await ensureWasmAudioDecoder(codec, this.callbacks.onStatus);
    }
    if (this._destroyed || gen !== this._seekGeneration || audioGen !== this._audioGeneration) {
      return false;
    }

    this._activeAudioTrack = nextTrack;
    this._activeAudioTrackInfo = nextInfo;

    const currentTime = this.getCurrentTime();
    const wasPlaying = !this._paused;

    if (!this._audioClock) {
      await this._initAudioMasterClock(currentTime);
      if (this._destroyed || audioGen !== this._audioGeneration) return false;
      if (wasPlaying) {
        await Promise.resolve(this._audioClock.play());
      }
    } else {
      this._audioClock.flush(currentTime);
    }

    this._audioEof = false;
    this._audioNeedsResyncAt = null;
    const sampleSink = new AudioSampleSink(nextTrack);
    this._audioIterator = sampleSink.samples(currentTime);
    this._startAudioPumpLoop(gen, audioGen);

    return true;
  }

  // --------------------------------------------------------------------------
  // Standalone MKV Embedded Subtitle Streaming
  // --------------------------------------------------------------------------

  /**
   * Stream embedded MKV subtitle packets directly via `mkv-ebml.js` synced to seeks.
   * @param {string | number | null} trackId
   */
  async selectSubtitleTrack(trackId) {
    this._stopSubtitleStream();
    if (trackId == null || this._destroyed || !this._file) {
      this._activeSubtitleTrackId = null;
      return;
    }

    const isMkvLike = this._probe?.container === CONTAINER_TYPE.MKV
      || this._probe?.container === CONTAINER_TYPE.WEBM;
    if (!isMkvLike) {
      this._activeSubtitleTrackId = null;
      return;
    }

    if (!this._mkvExtras) {
      this._mkvExtras = await probeMkvExtras(this._file).catch(() => null);
      if (this._destroyed) return;
    }

    const tracks = this._mkvExtras?.subtitleTracks || [];
    const track = tracks.find((t) => t.id === trackId || t.trackNumber === trackId);
    if (!track) {
      this._activeSubtitleTrackId = null;
      return;
    }

    this._activeSubtitleTrackId = track.id;
    this._startSubtitleStream(track.id, this.getCurrentTime());
  }

  _stopSubtitleStream() {
    this._subtitleGeneration += 1;
    if (this._subtitleAbort) {
      this._subtitleAbort.abort();
      this._subtitleAbort = null;
    }
    if (this._subtitleDemandWake) {
      const wake = this._subtitleDemandWake;
      this._subtitleDemandWake = null;
      wake();
    }
  }

  _advanceSubtitleWindow(targetTime) {
    if (!Number.isFinite(targetTime)) return;
    if (targetTime > this._subtitleTargetTime) {
      this._subtitleTargetTime = targetTime;
      if (this._subtitleDemandWake) {
        const wake = this._subtitleDemandWake;
        this._subtitleDemandWake = null;
        wake();
      }
    }
  }

  _startSubtitleStream(trackId, startTime = 0) {
    this._stopSubtitleStream();
    if (!this._file || !this._mkvExtras) return;

    const track = this._mkvExtras.subtitleTracks?.find((t) => t.id === trackId || t.trackNumber === trackId);
    if (!track) return;

    const myGen = this._subtitleGeneration;
    const controller = new AbortController();
    this._subtitleAbort = controller;
    this._subtitleTargetTime = Math.max(0, startTime) + 90;

    (async () => {
      try {
        const gen = streamMkvSubtitlePackets(this._file, {
          trackNumber: track.trackNumber,
          trackId: track.id,
          codecId: track.codecId,
          format: track.format,
          contentEncoding: track.contentEncoding,
          contentEncodings: track.contentEncodings,
          timecodeScale: this._mkvExtras.timecodeScale,
          segmentDataOffset: this._mkvExtras.segmentDataOffset,
          segmentEndOffset: this._mkvExtras.segmentEndOffset,
          firstClusterOffset: this._mkvExtras.firstClusterOffset,
          cues: this._mkvExtras.cues,
          startTime: Math.max(0, startTime),
          generation: myGen,
          signal: controller.signal,
        });

        for await (const packet of gen) {
          if (controller.signal.aborted || this._destroyed) return;
          while (!controller.signal.aborted && !this._destroyed && packet.pts > this._subtitleTargetTime) {
            await new Promise((resolve) => {
              this._subtitleDemandWake = resolve;
              controller.signal.addEventListener('abort', resolve, { once: true });
            });
          }
          if (controller.signal.aborted || this._destroyed) return;
          this.callbacks.onSubtitlePacket?.(packet);
        }
      } catch {
        // Ignore aborted or non-fatal subtitle stream errors
      }
    })();
  }

  // --------------------------------------------------------------------------
  // Video Decode Pump & Decoder Callbacks
  // --------------------------------------------------------------------------

  _startVideoPumpLoop(gen) {
    if (this._videoPumpActive) {
      this._wakeVideoPump();
      return;
    }
    this._videoPumpActive = true;
    this._runVideoPumpLoop(gen).finally(() => {
      this._videoPumpActive = false;
      // If a newer generation is active and needs pumping, restart cleanly
      if (!this._destroyed && this._videoIterator && gen !== this._seekGeneration) {
        this._startVideoPumpLoop(this._seekGeneration);
      }
    });
  }

  async _runVideoPumpLoop(gen) {
    while (!this._destroyed && gen === this._seekGeneration && this._videoIterator) {
      // Backpressure gate: pause packet reads once frame queue is full (unless seeking or stepping!)
      const isPreRolling = this._seekTargetPts !== null || this._stepFrameWaiter !== null;
      if (!isPreRolling) {
        const queueFull = this._frameQueue.length >= this._maxQueueFrames;
        const decoderFull = this._tier === PLAYBACK_TIER.WEBCODECS_GPU
          ? (this._videoDecoder && this._videoDecoder.decodeQueueSize >= 8)
          : (this._swInflightPackets >= 12);

        if (queueFull || decoderFull) {
          await this._waitVideoPumpWake(gen, this._paused ? 250 : 25);
          continue;
        }
      } else {
        // Even during seek pre-roll, keep decoder queue bounded so memory stays flat
        const preRollBusy = this._tier === PLAYBACK_TIER.WEBCODECS_GPU
          ? (this._videoDecoder && this._videoDecoder.decodeQueueSize >= 12)
          : (this._swInflightPackets >= 16);
        if (preRollBusy) {
          await sleep(4);
          continue;
        }
      }

      const iter = this._videoIterator;
      let nextRes;
      try {
        nextRes = await iter.next();
      } catch (err) {
        if (!this._destroyed && gen === this._seekGeneration) {
          this.callbacks.onError?.({
            code: this._tier === PLAYBACK_TIER.WASM_SW_VIDEO
              ? ERROR_CODE.WASM_VIDEO_DECODE_ERROR
              : ERROR_CODE.WEBCODECS_DECODE_ERROR,
            message: `Video packet read error: ${err?.message || err}`,
            recoverable: false,
          });
        }
        return;
      }

      if (this._destroyed || gen !== this._seekGeneration) return;

      const { value: packet, done } = nextRes;
      if (done || !packet) {
        this._videoEof = true;
        this._videoIterator = null;
        if (!this._videoDecoderFlushedAtEof) {
          this._videoDecoderFlushedAtEof = true;
          await this._flushVideoDecoderKeepOutput(gen);
          if (this._destroyed || gen !== this._seekGeneration) return;
          // If seeking near EOF and no frame >= targetPts arrived, show last decoded frame!
          if (this._seekTargetPts !== null) {
            this._finishSeekWithBestPreFrame();
          }
          if (this._stepFrameWaiter) {
            this._resolveStepFrameWaiter(null);
          }
        }
        return;
      }

      this._feedPacketToDecoder(packet, gen);
    }
  }

  _feedPacketToDecoder(packet, gen) {
    if (this._tier === PLAYBACK_TIER.WEBCODECS_GPU) {
      if (!this._videoDecoder || this._videoDecoder.state !== 'configured') return;
      const chunk = packet.toEncodedVideoChunk();
      this._videoDecoder.decode(chunk);
    } else if (this._swWorker) {
      const pktBytes = packet.data.slice();
      const ptsUs = Math.round(packet.timestamp * 1_000_000);
      const durUs = Math.round((packet.duration || this._estimatedFrameDuration) * 1_000_000);
      this._swInflightPackets += 1;
      this._swWorker.postMessage(
        {
          type: SW_VIDEO_CMD.DECODE,
          data: pktBytes.buffer,
          ptsUs,
          dtsUs: ptsUs,
          durationUs: durUs,
          isKey: packet.type === 'key',
          generation: gen,
        },
        [pktBytes.buffer],
      );
    }
  }

  async _flushVideoDecoderKeepOutput(gen) {
    if (this._tier === PLAYBACK_TIER.WEBCODECS_GPU) {
      if (this._videoDecoder && this._videoDecoder.state === 'configured') {
        try {
          await this._videoDecoder.flush();
        } catch {
          // Ignore flush error on aborted/reset decoder
        }
      }
    } else if (this._swWorker) {
      try {
        await this._sendSwRequest(SW_VIDEO_CMD.FLUSH, {
          generation: gen,
          dropOutput: false,
        });
      } catch {
        // Ignore flush error on teardown
      }
      this._swInflightPackets = 0;
    }
  }

  _onDecodedVideoFrame(videoFrame) {
    if (this._destroyed) {
      try { videoFrame.close(); } catch { /* ignore */ }
      return;
    }

    const pts = (videoFrame.timestamp || 0) / 1_000_000;
    const duration = videoFrame.duration > 0
      ? videoFrame.duration / 1_000_000
      : this._estimatedFrameDuration;

    this._handleIncomingDecodedItem({
      kind: 'videoFrame',
      frame: videoFrame,
      pts,
      duration,
    });
  }

  _onSwWorkerMessage(msg) {
    if (!msg || !msg.type || this._destroyed) return;

    switch (msg.type) {
      case SW_VIDEO_EVENT.READY:
      case SW_VIDEO_EVENT.CONFIGURED:
      case SW_VIDEO_EVENT.FLUSHED: {
        const pending = msg.requestId != null ? this._swPendingRequests.get(msg.requestId) : null;
        if (pending) {
          this._swPendingRequests.delete(msg.requestId);
          pending.resolve(msg);
        }
        break;
      }

      case SW_VIDEO_EVENT.FRAME: {
        this._swInflightPackets = Math.max(0, this._swInflightPackets - 1);
        if (Number.isFinite(msg.generation) && msg.generation !== this._seekGeneration) {
          return;
        }
        const yuv = msg.frame;
        if (!yuv) return;
        const pts = (yuv.ptsUs || 0) / 1_000_000;
        const duration = yuv.durationUs > 0
          ? yuv.durationUs / 1_000_000
          : this._estimatedFrameDuration;

        this._handleIncomingDecodedItem({
          kind: 'yuv',
          frame: yuv,
          pts,
          duration,
        });
        break;
      }

      case SW_VIDEO_EVENT.STATS: {
        if (Number.isFinite(msg.threads)) this._wasmThreads = msg.threads;
        break;
      }

      case SW_VIDEO_EVENT.ERROR: {
        const pending = msg.requestId != null ? this._swPendingRequests.get(msg.requestId) : null;
        if (pending) {
          this._swPendingRequests.delete(msg.requestId);
          pending.reject(new Error(msg.message || 'Tier 3 WASM video error'));
          return;
        }
        this.callbacks.onError?.({
          code: msg.code || ERROR_CODE.WASM_VIDEO_DECODE_ERROR,
          message: msg.message || 'Tier 3 WASM software decoder error.',
          recoverable: false,
        });
        break;
      }

      default:
        break;
    }
  }

  _handleIncomingDecodedItem(item) {
    if (this._destroyed) {
      closeQueuedFrame(item);
      return;
    }

    if (item.duration > 0.004 && item.duration < 0.2) {
      this._estimatedFrameDuration = item.duration;
    }

    // Mode A: Backward frame-step capture — keep ONLY max PTS strictly `< _stepBackBeforePts`
    if (this._stepBackBeforePts !== null) {
      if (item.pts < this._stepBackBeforePts) {
        if (!this._stepBackBestFrame || item.pts >= this._stepBackBestFrame.pts) {
          closeQueuedFrame(this._stepBackBestFrame);
          this._stepBackBestFrame = item;
        } else {
          closeQueuedFrame(item);
        }
      } else {
        // Buffer post-target frames for instant subsequent `+1` stepping (bounded)
        if (this._frameQueue.length < this._maxQueueFrames) {
          insertFrameSortedByPts(this._frameQueue, item);
        } else {
          closeQueuedFrame(item);
        }
      }
      return;
    }

    // Mode B: Seek pre-roll — discard early GOP frames while retaining closest frame <= targetTime
    if (this._seekTargetPts !== null) {
      const target = this._seekTargetPts;
      const tolerance = Math.min(0.015, this._estimatedFrameDuration * 0.45);

      if (item.pts < target - tolerance) {
        if (!this._seekBestPreFrame || item.pts >= this._seekBestPreFrame.pts) {
          closeQueuedFrame(this._seekBestPreFrame);
          this._seekBestPreFrame = item;
        } else {
          closeQueuedFrame(item);
        }
        return;
      }

      // First frame at or after targetTime arrived!
      this._seekTargetPts = null;
      const pre = this._seekBestPreFrame;
      this._seekBestPreFrame = null;

      if (pre && (item.pts - target) > (target - pre.pts) && (item.pts - target) > tolerance) {
        // `pre` is closer to requested seek timestamp; paint `pre` and queue `item`
        this._renderItemOnGpu(pre);
        this._swapCurrentRenderedFrame(pre);
        this._lastPresentedPts = pre.pts;
        this._presentedFrames += 1;
        insertFrameSortedByPts(this._frameQueue, item);
      } else {
        closeQueuedFrame(pre);
        this._renderItemOnGpu(item);
        this._swapCurrentRenderedFrame(item);
        this._lastPresentedPts = item.pts;
        this._presentedFrames += 1;
      }

      this._resolveSeekReady();
      return;
    }

    // Mode C: Forward frame-step waiter
    if (this._stepFrameWaiter) {
      if (item.pts > this._stepFrameWaiter.afterPts) {
        this._resolveStepFrameWaiter(item);
      } else {
        closeQueuedFrame(item);
      }
      return;
    }

    // Mode D: Normal playback — insert sorted into bounded frame queue
    insertFrameSortedByPts(this._frameQueue, item);
    while (this._frameQueue.length > this._maxQueueFrames + 4) {
      const oldest = this._frameQueue.shift();
      closeQueuedFrame(oldest);
      this._droppedFrames += 1;
    }
  }

  _finishSeekWithBestPreFrame() {
    this._seekTargetPts = null;
    const pre = this._seekBestPreFrame;
    this._seekBestPreFrame = null;
    if (pre) {
      this._renderItemOnGpu(pre);
      this._swapCurrentRenderedFrame(pre);
      this._lastPresentedPts = pre.pts;
      this._presentedFrames += 1;
    }
    this._resolveSeekReady();
  }

  _onVideoDecoderError(err) {
    if (this._destroyed) return;
    this._resolveSeekReady();
    this._resolveStepFrameWaiter(null);
    this.callbacks.onError?.({
      code: ERROR_CODE.WEBCODECS_DECODE_ERROR,
      message: `WebCodecs VideoDecoder error: ${err?.message || err}`,
      recoverable: true,
    });
  }

  // --------------------------------------------------------------------------
  // Audio Sample Decode Pump (Lossless Float32 PCM -> AudioMasterClock)
  // --------------------------------------------------------------------------

  _restartAudioPumpAt(startTime) {
    if (!this._activeAudioTrack || !this._audioClock) return;
    const gen = this._seekGeneration;
    const audioGen = ++this._audioGeneration;
    this._cancelAudioIterator().then(() => {
      if (this._destroyed || gen !== this._seekGeneration || audioGen !== this._audioGeneration) return;
      this._audioEof = false;
      this._audioClock.flush(startTime);
      const sampleSink = new AudioSampleSink(this._activeAudioTrack);
      this._audioIterator = sampleSink.samples(startTime);
      this._startAudioPumpLoop(gen, audioGen);
    });
  }

  _startAudioPumpLoop(gen, audioGen) {
    if (this._audioPumpActive) {
      this._wakeAudioPump();
      return;
    }
    this._audioPumpActive = true;
    this._runAudioPumpLoop(gen, audioGen).finally(() => {
      this._audioPumpActive = false;
      if (
        !this._destroyed
        && this._audioIterator
        && (gen !== this._seekGeneration || audioGen !== this._audioGeneration)
      ) {
        this._startAudioPumpLoop(this._seekGeneration, this._audioGeneration);
      }
    });
  }

  async _runAudioPumpLoop(gen, audioGen) {
    while (
      !this._destroyed
      && gen === this._seekGeneration
      && audioGen === this._audioGeneration
      && this._audioIterator
      && this._audioClock
    ) {
      // Throttle when ring buffer has healthy headroom (~160ms paused / ~220ms playing)
      const highWaterSec = this._paused ? 0.16 : 0.22;
      if (this._audioClock.getBufferedSeconds() >= highWaterSec) {
        await this._waitAudioPumpWake(gen, audioGen, this._paused ? 400 : 18);
        continue;
      }

      const iter = this._audioIterator;
      let nextRes;
      try {
        nextRes = await iter.next();
      } catch (err) {
        if (!this._destroyed && gen === this._seekGeneration && audioGen === this._audioGeneration) {
          this.callbacks.onError?.({
            code: ERROR_CODE.AUDIO_DECODE_ERROR,
            message: `Audio decode error: ${err?.message || err}`,
            recoverable: false,
          });
        }
        return;
      }

      if (this._destroyed || gen !== this._seekGeneration || audioGen !== this._audioGeneration) {
        if (nextRes?.value && typeof nextRes.value.close === 'function') {
          try { nextRes.value.close(); } catch { /* ignore */ }
        }
        return;
      }

      const { value: sample, done } = nextRes;
      if (done || !sample) {
        this._audioEof = true;
        this._audioIterator = null;
        return;
      }

      // ALWAYS close every AudioSample in a `finally` block!
      let extracted;
      let sampleTs = 0;
      try {
        sampleTs = Number.isFinite(sample.timestamp) ? sample.timestamp : 0;
        extracted = extractPlanarPcmFromSample(
          sample,
          this._audioClockChannels,
          this._audioClockSampleRate,
        );
      } finally {
        try { sample.close(); } catch { /* ignore */ }
      }

      if (!extracted || extracted.frameCount <= 0) continue;

      // Push planar PCM into AudioMasterClock with clean chunked backpressure
      const { planes, frameCount, sampleRate } = extracted;
      let offset = 0;
      while (
        offset < frameCount
        && !this._destroyed
        && gen === this._seekGeneration
        && audioGen === this._audioGeneration
        && this._audioClock
      ) {
        const avail = this._audioClock.getAvailableWriteFrames();
        if (avail <= 0) {
          await this._waitAudioPumpWake(gen, audioGen, 12);
          continue;
        }

        const chunkLen = Math.min(avail, frameCount - offset);
        const chunkPlanes = offset === 0 && chunkLen === frameCount
          ? planes
          : planes.map((p) => p.slice(offset, offset + chunkLen));
        const chunkTs = sampleTs + offset / (sampleRate || 48000);

        const written = this._audioClock.pushPlanarPcm(chunkPlanes, chunkLen, chunkTs);
        if (written > 0) {
          offset += written;
        } else {
          await this._waitAudioPumpWake(gen, audioGen, 12);
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Presentation Loop (rAF Synced to Hardware DAC Clock)
  // --------------------------------------------------------------------------

  _startRenderLoop() {
    if (this._rafId !== null || this._destroyed || this._paused) return;
    if (typeof globalThis.requestAnimationFrame !== 'function') return;

    const tick = () => {
      this._rafId = null;
      if (this._destroyed || this._paused) return;
      this._presentTick();
      if (!this._destroyed && !this._paused) {
        this._rafId = globalThis.requestAnimationFrame(tick);
      }
    };
    this._rafId = globalThis.requestAnimationFrame(tick);
  }

  _stopRenderLoop() {
    if (this._rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  _presentTick() {
    const nowSec = this.getCurrentTime();
    this.callbacks.onTimeUpdate?.(nowSec);

    if (this._activeSubtitleTrackId != null && nowSec + 45 > this._subtitleTargetTime) {
      this._advanceSubtitleWindow(nowSec + 90);
    }

    // Drop late frames gracefully whenever a newer frame is already due
    while (this._frameQueue.length > 1 && this._frameQueue[1].pts <= nowSec + 0.004) {
      const late = this._frameQueue.shift();
      closeQueuedFrame(late);
      this._droppedFrames += 1;
    }

    // Present next frame when within half-vsync lead window (+8ms)
    if (this._frameQueue.length > 0 && this._frameQueue[0].pts <= nowSec + 0.008) {
      const next = this._frameQueue.shift();
      this._renderItemOnGpu(next);
      this._swapCurrentRenderedFrame(next);
      this._lastPresentedPts = next.pts;
      this._presentedFrames += 1;
      if (this._audioClock && typeof this._audioClock.getDriftMs === 'function') {
        this._clockDriftMs = this._audioClock.getDriftMs(next.pts);
      } else {
        this._clockDriftMs = (nowSec - next.pts) * 1000;
      }
      if (this._buffering) {
        this._setBuffering(false);
      }
    } else if (
      this._frameQueue.length === 0
      && this._activeVideoTrack
      && !this._videoEof
      && !this._seekInFlight
    ) {
      if (!this._buffering) {
        this._setBuffering(true);
      }
    }

    // Wake decode pumps if buffers dipped below low-water mark
    if (this._frameQueue.length <= this._lowWaterFrames && !this._videoEof) {
      this._wakeVideoPump();
    }
    if (this._audioClock && !this._audioEof && this._audioClock.getBufferedSeconds() < 0.14) {
      this._wakeAudioPump();
    }

    // Check clean End-Of-Stream completion
    const videoDone = !this._activeVideoTrack || (this._videoEof && this._frameQueue.length === 0);
    const audioDone = !this._activeAudioTrack || (
      this._audioEof && (!this._audioClock || this._audioClock.getBufferedSeconds() <= 0.02)
    );
    if (videoDone && audioDone && !this._seekInFlight) {
      const reachedEnd = this._duration <= 0
        || nowSec >= this._duration - 0.06
        || (this._activeVideoTrack && nowSec >= this._lastPresentedPts + this._estimatedFrameDuration);
      if (reachedEnd) {
        this._ended = true;
        this.pause();
        this.callbacks.onTimeUpdate?.(this._duration > 0 ? this._duration : nowSec);
        this.callbacks.onEnded?.();
      }
    }
  }

  _renderItemOnGpu(item) {
    if (!this._gpuRenderer || !item || !item.frame) return;
    if (item.kind === 'videoFrame') {
      this._gpuRenderer.renderVideoFrame(item.frame);
    } else if (item.kind === 'yuv') {
      this._gpuRenderer.renderYuvFrame(item.frame);
    }
  }

  _swapCurrentRenderedFrame(nextItem) {
    const prev = this._currentRenderedFrame;
    this._currentRenderedFrame = nextItem;
    if (prev && prev !== nextItem) {
      closeQueuedFrame(prev);
    }
  }

  // --------------------------------------------------------------------------
  // Telemetry & Stats
  // --------------------------------------------------------------------------

  getStats() {
    const audioStats = this._audioClock?.getStats?.() || null;
    const queuedVideoSec = this._frameQueue.reduce((sum, f) => sum + (f.duration || this._estimatedFrameDuration), 0);
    const queuedAudioSec = this._audioClock ? this._audioClock.getBufferedSeconds() : 0;

    let estimatedQueueBytes = 0;
    for (const item of this._frameQueue) {
      if (item.kind === 'yuv' && Array.isArray(item.frame?.planes)) {
        for (const p of item.frame.planes) {
          estimatedQueueBytes += p?.byteLength || 0;
        }
      } else if (item.kind === 'videoFrame' && item.frame) {
        estimatedQueueBytes += (item.frame.codedWidth || 1920) * (item.frame.codedHeight || 1080) * 1.5;
      }
    }

    return {
      tier: this._tier,
      gpuBackend: this._gpuRenderer?.getBackend?.() || GPU_BACKEND.NONE,
      wasmCodec: this._wasmCodec,
      wasmThreads: this._tier === PLAYBACK_TIER.WASM_SW_VIDEO ? this._wasmThreads : 0,
      wasmSimd: this._wasmSimd,
      presentedFrames: this._presentedFrames,
      droppedFrames: this._droppedFrames,
      totalFrames: this._presentedFrames + this._droppedFrames,
      queuedVideoFrames: this._frameQueue.length,
      bufferAheadSec: Math.round(Math.max(queuedVideoSec, queuedAudioSec) * 100) / 100,
      bufferedBytes: Math.round(estimatedQueueBytes),
      clockDriftMs: Math.round((this._clockDriftMs || 0) * 10) / 10,
      audioSampleRate: this._audioClockSampleRate,
      audioChannels: this._audioClockChannels,
      audioTransport: audioStats?.transportMode === 'sab'
        ? 'SAB'
        : audioStats?.transportMode === 'messageport'
          ? 'MessagePort'
          : (globalThis.crossOriginIsolated ? 'SAB' : 'MessagePort'),
      audioUnderruns: audioStats?.underrunCount ?? this._underrunCount,
      dacLatencyMs: audioStats?.dacLatencyMs ?? 0,
      playbackRate: this._playbackRate,
    };
  }

  // --------------------------------------------------------------------------
  // Internal Worker RPC & Cleanup Helpers
  // --------------------------------------------------------------------------

  _sendSwRequest(type, payload, transfer = []) {
    if (!this._swWorker) {
      return Promise.reject(new Error('Tier 3 software video worker is not running.'));
    }
    const requestId = ++this._swRequestCounter;
    return new Promise((resolve, reject) => {
      this._swPendingRequests.set(requestId, { resolve, reject });
      this._swWorker.postMessage({ type, requestId, ...payload }, transfer);
    });
  }

  _waitVideoPumpWake(gen, delayMs = 25) {
    return new Promise((resolve) => {
      if (this._destroyed || gen !== this._seekGeneration) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        if (this._videoPumpWake === done) this._videoPumpWake = null;
        resolve();
      }, delayMs);
      const done = () => {
        clearTimeout(timer);
        if (this._videoPumpWake === done) this._videoPumpWake = null;
        resolve();
      };
      this._videoPumpWake = done;
    });
  }

  _wakeVideoPump() {
    if (this._videoPumpWake) {
      const wake = this._videoPumpWake;
      this._videoPumpWake = null;
      wake();
    }
  }

  _waitAudioPumpWake(gen, audioGen, delayMs = 15) {
    return new Promise((resolve) => {
      if (this._destroyed || gen !== this._seekGeneration || audioGen !== this._audioGeneration) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        if (this._audioPumpWake === done) this._audioPumpWake = null;
        resolve();
      }, delayMs);
      const done = () => {
        clearTimeout(timer);
        if (this._audioPumpWake === done) this._audioPumpWake = null;
        resolve();
      };
      this._audioPumpWake = done;
    });
  }

  _wakeAudioPump() {
    if (this._audioPumpWake) {
      const wake = this._audioPumpWake;
      this._audioPumpWake = null;
      wake();
    }
  }

  _resolveSeekReady() {
    if (this._seekReadyResolver) {
      const r = this._seekReadyResolver;
      this._seekReadyResolver = null;
      r();
    }
  }

  _resolveStepFrameWaiter(frameItem) {
    if (this._stepFrameWaiter) {
      const r = this._stepFrameWaiter.resolve;
      this._stepFrameWaiter = null;
      r(frameItem);
    }
  }

  _setBuffering(flag) {
    if (this._buffering === flag) return;
    this._buffering = flag;
    this.callbacks.onBufferingChange?.(flag);
  }

  _clearFrameQueue() {
    while (this._frameQueue.length > 0) {
      closeQueuedFrame(this._frameQueue.shift());
    }
  }

  _clearSeekBestPreFrame() {
    if (this._seekBestPreFrame) {
      closeQueuedFrame(this._seekBestPreFrame);
      this._seekBestPreFrame = null;
    }
  }

  _clearStepBackBestFrame() {
    if (this._stepBackBestFrame) {
      closeQueuedFrame(this._stepBackBestFrame);
      this._stepBackBestFrame = null;
    }
  }

  async _cancelVideoIterator() {
    const it = this._videoIterator;
    this._videoIterator = null;
    if (it && typeof it.return === 'function') {
      try { await it.return(); } catch { /* ignore */ }
    }
  }

  async _cancelAudioIterator() {
    const it = this._audioIterator;
    this._audioIterator = null;
    if (it && typeof it.return === 'function') {
      try { await it.return(); } catch { /* ignore */ }
    }
  }

  /**
   * Release all `VideoFrame`s, flush & close `VideoDecoder` / `sw-video-worker`,
   * tear down `AudioMasterClock`, cancel all iterators, and dispose Mediabunny `Input`.
   */
  async destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._paused = true;
    this._seekGeneration += 1;
    this._audioGeneration += 1;

    this._stopRenderLoop();
    this._stopSubtitleStream();
    this._resolveSeekReady();
    this._resolveStepFrameWaiter(null);
    this._wakeVideoPump();
    this._wakeAudioPump();

    await Promise.all([
      this._cancelVideoIterator(),
      this._cancelAudioIterator(),
    ]);

    this._clearFrameQueue();
    this._clearSeekBestPreFrame();
    this._clearStepBackBestFrame();
    if (this._currentRenderedFrame) {
      closeQueuedFrame(this._currentRenderedFrame);
      this._currentRenderedFrame = null;
    }

    if (this._videoDecoder) {
      try {
        if (this._videoDecoder.state !== 'closed') {
          this._videoDecoder.close();
        }
      } catch {
        // ignore
      }
      this._videoDecoder = null;
    }

    for (const { reject } of this._swPendingRequests.values()) {
      reject(new Error('WebCodecsEngine destroyed'));
    }
    this._swPendingRequests.clear();

    if (this._swWorker) {
      try {
        this._swWorker.postMessage({ type: SW_VIDEO_CMD.CLOSE });
      } catch {
        // ignore
      }
      this._swWorker.terminate();
      this._swWorker = null;
    }

    if (this._audioClock) {
      try {
        await this._audioClock.destroy();
      } catch {
        // ignore
      }
      this._audioClock = null;
    }

    if (this._input) {
      try {
        this._input.dispose();
      } catch {
        // ignore
      }
      this._input = null;
    }

    try {
      this._gpuRenderer?.clear?.();
    } catch {
      // ignore
    }

    this._file = null;
    this._probe = null;
    this._plan = null;
    this._videoTracks = [];
    this._audioTracks = [];
    this._activeVideoTrack = null;
    this._activeAudioTrack = null;
    this._videoSink = null;
    this._mkvExtras = null;
  }
}
