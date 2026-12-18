/**
 * Dedicated ES Module Media Engine Worker.
 *
 * Responsibilities:
 * - Fast (<10 ms) media probing via `mediabunny` + `mkv-ebml.js` (subtitles, chapters, cues, DV, fonts)
 * - Separate single-track fragmented MP4 (`Mp4OutputFormat({ fastStart: 'fragmented' })`) streaming
 *   for Video (zero-transcode `EncodedVideoPacketSource`) and Audio (pass-through `EncodedAudioPacketSource`
 *   OR Hybrid WASM decode -> ITU-R BS.775 stereo downmix -> `AudioSampleSource` AAC/Opus fMP4)
 * - Lazy on-demand dynamic loading of `@mediabunny/{ac3,dts,truehd,aac-encoder}`
 * - Pull-based backpressure for flat memory on 20-80 GB local files
 * - Windowed, cue-seekable MKV subtitle packet streaming (`mkv-ebml.js`)
 */

import {
  ALL_FORMATS,
  AttachedFile,
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  BlobSource,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MATROSKA,
  MP4,
  MPEG_TS,
  Mp4OutputFormat,
  NullTarget,
  OGG,
  Output,
  QTFF,
  Quality,
  WEBM,
  canEncodeAudio,
} from 'mediabunny';

import {
  AUDIO_PIPELINE,
  CONTAINER_TYPE,
  ERROR_CODE,
  HDR_TRANSFER_FUNCTIONS,
  MEDIA_WORKER_CMD,
  MEDIA_WORKER_EVENT,
  MSE_DEFAULTS,
  STATUS_LEVEL,
  WASM_AUDIO_DECODER_CODECS,
  createDefaultDisposition,
  formatTrackLabel,
} from '../contracts.js';

import {
  probeMkvExtras,
  probeMp4DolbyVision,
  streamMkvSubtitlePackets,
} from './mkv-ebml.js';

// ============================================================================
// Lazy On-Demand WASM Codec Registration
// ============================================================================

const registeredDecoders = {
  ac3: false,
  dts: false,
  truehd: false,
};
let registeredAacEncoder = false;

async function ensureWasmAudioDecoder(kind) {
  if (!kind || registeredDecoders[kind]) return;

  if (kind === 'ac3') {
    postStatus(STATUS_LEVEL.INFO, 'Loading AC-3 / E-AC-3 WASM audio decoder...');
    const { registerAc3Decoder } = await import('@mediabunny/ac3');
    registerAc3Decoder();
    registeredDecoders.ac3 = true;
  } else if (kind === 'dts') {
    postStatus(STATUS_LEVEL.INFO, 'Loading DTS WASM audio decoder...');
    const { registerDtsDecoder } = await import('@mediabunny/dts');
    registerDtsDecoder();
    registeredDecoders.dts = true;
  } else if (kind === 'truehd') {
    postStatus(STATUS_LEVEL.INFO, 'Loading Dolby TrueHD WASM audio decoder...');
    const { registerTrueHdDecoder } = await import('@mediabunny/truehd');
    registerTrueHdDecoder();
    registeredDecoders.truehd = true;
  }
}

async function ensureAacEncoderIfNeeded(forceWasm = false) {
  if (registeredAacEncoder) return;
  let nativeSupported = false;
  if (!forceWasm) {
    try {
      nativeSupported = await canEncodeAudio('aac');
    } catch {
      nativeSupported = false;
    }
  }
  if (forceWasm || !nativeSupported) {
    postStatus(STATUS_LEVEL.INFO, 'Loading AAC WASM audio encoder...');
    const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
    registerAacEncoder();
    registeredAacEncoder = true;
  }
}

// ============================================================================
// Audio DSP: ITU-R BS.775 Surround Downmix + Zero-Latency Linear Resampler
// ============================================================================

const SQRT1_2 = Math.SQRT1_2;

function softLimit(x) {
  if (x > 0.95) return 0.95 + 0.05 * Math.tanh((x - 0.95) / 0.05);
  if (x < -0.95) return -0.95 + 0.05 * Math.tanh((x + 0.95) / 0.05);
  return x;
}

/**
 * Downmix >2ch audio using ITU-R BS.775 coefficients (5.1/7.1/5.0/4.0/3.0 -> 2.0)
 * and/or resample sample rate into a fresh interleaved `f32` `AudioSample`.
 * Caller is responsible for calling `.close()` on both input and returned samples.
 *
 * @param {AudioSample} sample
 * @param {number} targetChannels
 * @param {number} targetSampleRate
 * @returns {AudioSample}
 */
function processAudioSampleForHybrid(sample, targetChannels, targetSampleRate) {
  const srcChannels = sample.numberOfChannels;
  const srcRate = sample.sampleRate;
  const srcFrames = sample.numberOfFrames;

  const srcInterleaved = new Float32Array(srcFrames * srcChannels);
  sample.copyTo(srcInterleaved, { planeIndex: 0, format: 'f32' });

  // Step 1: Channel downmix (ITU-R BS.775)
  let mixedData = srcInterleaved;
  let mixedChannels = srcChannels;

  if (srcChannels > targetChannels && targetChannels === 2) {
    const out = new Float32Array(srcFrames * 2);
    if (srcChannels === 6) {
      // 5.1 SMPTE order: L(0), R(1), C(2), LFE(3), SL(4), SR(5)
      const norm = 0.58;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 6;
        const c = srcInterleaved[b + 2] * SQRT1_2;
        out[i * 2] = softLimit((srcInterleaved[b] + c + srcInterleaved[b + 4] * SQRT1_2) * norm);
        out[i * 2 + 1] = softLimit((srcInterleaved[b + 1] + c + srcInterleaved[b + 5] * SQRT1_2) * norm);
      }
    } else if (srcChannels === 8) {
      // 7.1 SMPTE order: L(0), R(1), C(2), LFE(3), BL(4), BR(5), SL(6), SR(7)
      const norm = 0.52;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 8;
        const c = srcInterleaved[b + 2] * SQRT1_2;
        out[i * 2] = softLimit((srcInterleaved[b] + c + srcInterleaved[b + 4] * 0.5 + srcInterleaved[b + 6] * 0.5) * norm);
        out[i * 2 + 1] = softLimit((srcInterleaved[b + 1] + c + srcInterleaved[b + 5] * 0.5 + srcInterleaved[b + 7] * 0.5) * norm);
      }
    } else if (srcChannels === 5) {
      // 5.0: L(0), R(1), C(2), SL(3), SR(4)
      const norm = 0.58;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 5;
        const c = srcInterleaved[b + 2] * SQRT1_2;
        out[i * 2] = softLimit((srcInterleaved[b] + c + srcInterleaved[b + 3] * SQRT1_2) * norm);
        out[i * 2 + 1] = softLimit((srcInterleaved[b + 1] + c + srcInterleaved[b + 4] * SQRT1_2) * norm);
      }
    } else if (srcChannels === 4) {
      // 4.0 Quad: L(0), R(1), SL(2), SR(3)
      const norm = 0.65;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 4;
        out[i * 2] = softLimit((srcInterleaved[b] + srcInterleaved[b + 2] * SQRT1_2) * norm);
        out[i * 2 + 1] = softLimit((srcInterleaved[b + 1] + srcInterleaved[b + 3] * SQRT1_2) * norm);
      }
    } else if (srcChannels === 3) {
      // 3.0: L(0), R(1), C(2)
      const norm = 0.70;
      for (let i = 0; i < srcFrames; i++) {
        const b = i * 3;
        const c = srcInterleaved[b + 2] * SQRT1_2;
        out[i * 2] = softLimit((srcInterleaved[b] + c) * norm);
        out[i * 2 + 1] = softLimit((srcInterleaved[b + 1] + c) * norm);
      }
    } else {
      // Generic >2ch downmix
      const norm = 1 / Math.sqrt(srcChannels / 2);
      for (let i = 0; i < srcFrames; i++) {
        const b = i * srcChannels;
        let l = srcInterleaved[b];
        let r = srcInterleaved[b + 1];
        for (let ch = 2; ch < srcChannels; ch++) {
          if (ch === 2) {
            const c = srcInterleaved[b + ch] * SQRT1_2;
            l += c;
            r += c;
          } else if (ch % 2 === 0) {
            l += srcInterleaved[b + ch] * 0.5;
          } else {
            r += srcInterleaved[b + ch] * 0.5;
          }
        }
        out[i * 2] = softLimit(l * norm);
        out[i * 2 + 1] = softLimit(r * norm);
      }
    }
    mixedData = out;
    mixedChannels = 2;
  } else if (srcChannels > targetChannels && targetChannels === 1) {
    const out = new Float32Array(srcFrames);
    const inv = 1 / srcChannels;
    for (let i = 0; i < srcFrames; i++) {
      let sum = 0;
      const b = i * srcChannels;
      for (let ch = 0; ch < srcChannels; ch++) sum += srcInterleaved[b + ch];
      out[i] = softLimit(sum * inv);
    }
    mixedData = out;
    mixedChannels = 1;
  }

  // Step 2: Sample rate conversion (if needed, e.g. 44.1kHz -> 48kHz for Opus or 96kHz -> 48kHz for AAC)
  let finalData = mixedData;
  let finalRate = srcRate;
  if (targetSampleRate && targetSampleRate > 0 && srcRate !== targetSampleRate && srcFrames > 0) {
    const ratio = srcRate / targetSampleRate;
    const outFrames = Math.max(1, Math.round(srcFrames / ratio));
    const resampled = new Float32Array(outFrames * mixedChannels);
    const maxSrcIdx = srcFrames - 1;

    for (let o = 0; o < outFrames; o++) {
      const srcPos = o * ratio;
      const i0 = Math.min(Math.floor(srcPos), maxSrcIdx);
      const i1 = Math.min(i0 + 1, maxSrcIdx);
      const frac = srcPos - i0;
      const oBase = o * mixedChannels;
      const b0 = i0 * mixedChannels;
      const b1 = i1 * mixedChannels;
      for (let ch = 0; ch < mixedChannels; ch++) {
        const s0 = mixedData[b0 + ch];
        const s1 = mixedData[b1 + ch];
        resampled[oBase + ch] = s0 + (s1 - s0) * frac;
      }
    }
    finalData = resampled;
    finalRate = targetSampleRate;
  }

  return new AudioSample({
    data: finalData,
    format: 'f32',
    numberOfChannels: mixedChannels,
    sampleRate: finalRate,
    timestamp: sample.timestamp,
  });
}

// ============================================================================
// Worker Global State
// ============================================================================

let currentFile = null;
/** @type {Input | null} */
let currentInput = null;
let currentMkvExtras = null;
let currentVideoTracks = [];
let currentAudioTracks = [];

let currentStreamId = 0;
let currentGeneration = 0;
let currentAudioGeneration = 0;
let currentPlan = null;

/** @type {VideoTrackSession | null} */
let videoSession = null;
/** @type {AudioTrackSession | null} */
let audioSession = null;

// Subtitle streaming state
let subtitleGeneration = 0;
/** @type {AbortController | null} */
let subtitleAbortController = null;
let subtitleTargetTime = 90;
let subtitleDemandResolver = null;
let activeSubtitleTrackId = null;

// ============================================================================
// Utilities
// ============================================================================

function concatUint8Arrays(a, b) {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function toStandaloneBuffer(u8) {
  if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
    return u8.buffer;
  }
  return u8.slice().buffer;
}

function postStatus(level, message, code = null) {
  self.postMessage({
    type: MEDIA_WORKER_EVENT.STATUS,
    level,
    message,
    code,
  });
}

function postError(code, message, generation = currentGeneration, streamId = currentStreamId, details = null, requestId = null) {
  self.postMessage({
    type: MEDIA_WORKER_EVENT.ERROR,
    code,
    message,
    generation,
    streamId,
    details,
    requestId,
  });
}

function mapInputFormatToContainer(format, fileName = '') {
  if (format === WEBM) return CONTAINER_TYPE.WEBM;
  if (format === MATROSKA) return CONTAINER_TYPE.MKV;
  if (format === MP4) return CONTAINER_TYPE.MP4;
  if (format === QTFF) return CONTAINER_TYPE.MOV;
  if (format === MPEG_TS) return CONTAINER_TYPE.MPEG_TS;
  if (format === OGG) return CONTAINER_TYPE.OGG;

  const lower = (fileName || '').toLowerCase();
  if (lower.endsWith('.mkv')) return CONTAINER_TYPE.MKV;
  if (lower.endsWith('.webm')) return CONTAINER_TYPE.WEBM;
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return CONTAINER_TYPE.MP4;
  if (lower.endsWith('.mov')) return CONTAINER_TYPE.MOV;
  if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) return CONTAINER_TYPE.MPEG_TS;
  if (lower.endsWith('.ogv') || lower.endsWith('.ogg')) return CONTAINER_TYPE.OGG;
  return CONTAINER_TYPE.UNKNOWN;
}

function isFontAttachment(name = '', mimeType = '') {
  const m = (mimeType || '').toLowerCase();
  const n = (name || '').toLowerCase();
  if (
    m.startsWith('font/')
    || m.includes('truetype')
    || m.includes('opentype')
    || m.includes('font-sfnt')
    || m.includes('font-woff')
    || m.includes('ms-fontobject')
    || m.includes('vnd.ms-opentype')
  ) {
    return true;
  }
  return /\.(?:ttf|otf|ttc|woff2?|fon)$/i.test(n);
}

function extractFontsFromTags(tags) {
  const fonts = [];
  if (!tags || !tags.raw || typeof tags.raw !== 'object') return fonts;

  for (const [uid, value] of Object.entries(tags.raw)) {
    if (value instanceof AttachedFile && value.data instanceof Uint8Array && value.data.byteLength > 0) {
      if (isFontAttachment(value.name, value.mimeType)) {
        fonts.push({
          name: value.name || `font-${fonts.length + 1}.ttf`,
          mimeType: value.mimeType || 'font/ttf',
          data: value.data.slice(),
          uid,
        });
      }
    }
  }
  return fonts;
}

function normalizeDecoderConfigForMuxer(decoderConfig, codec, planVideoMime = null) {
  if (!decoderConfig) return null;
  const copy = { ...decoderConfig };

  if (codec === 'hevc' && typeof copy.codec === 'string') {
    if (/^(?:dvh1|dvhe)\./i.test(copy.codec)) {
      // Extract normalized hvc1 codec string from plan MIME if available
      const m = planVideoMime && /codecs="([^"]+)"/i.exec(planVideoMime);
      copy.codec = (m && /^hvc1\./i.test(m[1])) ? m[1] : 'hvc1.2.4.L150.B0';
    } else if (/^hev1\./i.test(copy.codec)) {
      copy.codec = copy.codec.replace(/^hev1\./i, 'hvc1.');
    }
  }
  return copy;
}

// ============================================================================
// Single-Track Video fMP4 Session (Zero-Transcode Copy)
// ============================================================================

class VideoTrackSession {
  constructor({ track, plan, generation, streamId }) {
    this.track = track;
    this.plan = plan;
    this.generation = generation;
    this.streamId = streamId;
    this.output = null;
    this.source = null;
    this.iterator = null;
    this.decoderConfig = null;
    this.codec = null;

    this.ftypData = null;
    this.moovSent = false;
    this.pendingMoof = null;
    this.pendingMoofTs = 0;

    this.actualStartTime = 0;
    this.lastPushedEndTime = 0;
    this.lastEmittedEndTime = -Infinity;
    this.emittedFragmentCount = 0;
    this.sentFirstPacket = false;
    this.eof = false;
    this.canceled = false;
    this.pullChain = Promise.resolve();
  }

  isActive() {
    return !this.canceled && this.generation === currentGeneration && this.streamId === currentStreamId;
  }

  async init(startTime) {
    this.codec = await this.track.getCodec();
    const rawConfig = await this.track.getDecoderConfig();
    this.decoderConfig = normalizeDecoderConfigForMuxer(rawConfig, this.codec, this.plan?.videoMimeType);
    const rotation = await this.track.getRotation().catch(() => 0);

    const sink = new EncodedPacketSink(this.track);
    const firstTs = await this.track.getFirstTimestamp().catch(() => 0);

    let startPacket = null;
    if (startTime <= firstTs + 0.05) {
      startPacket = await sink.getFirstKeyPacket({ verifyKeyPackets: true });
      if (!startPacket) startPacket = await sink.getFirstPacket();
    } else {
      startPacket = await sink.getKeyPacket(startTime, { verifyKeyPackets: true });
      if (!startPacket) startPacket = await sink.getFirstKeyPacket({ verifyKeyPackets: true });
      if (!startPacket) startPacket = await sink.getFirstPacket();
    }

    if (!startPacket) {
      this.eof = true;
      return;
    }

    this.actualStartTime = Math.max(0, startPacket.timestamp);
    this.lastPushedEndTime = startPacket.timestamp;
    this.iterator = sink.packets(startPacket);

    const format = new Mp4OutputFormat({
      fastStart: 'fragmented',
      minimumFragmentDuration: MSE_DEFAULTS.FRAGMENT_DURATION_SEC,
      onFtyp: (data) => {
        this.ftypData = data;
      },
      onMoov: (data) => {
        if (!this.isActive() || this.moovSent || !this.ftypData) return;
        this.moovSent = true;
        const initBytes = concatUint8Arrays(this.ftypData, data);
        const buf = toStandaloneBuffer(initBytes);
        self.postMessage(
          {
            type: MEDIA_WORKER_EVENT.INIT_SEGMENT,
            track: 'video',
            buffer: buf,
            generation: this.generation,
            streamId: this.streamId,
            actualStartTime: this.actualStartTime,
          },
          [buf],
        );
      },
      onMoof: (data, _pos, timestamp) => {
        this.pendingMoof = data;
        this.pendingMoofTs = timestamp;
      },
      onMdat: (data) => {
        if (!this.isActive() || !this.pendingMoof) {
          this.pendingMoof = null;
          return;
        }
        const segBytes = concatUint8Arrays(this.pendingMoof, data);
        const startTs = this.pendingMoofTs;
        const endTs = Math.max(startTs, this.lastPushedEndTime);
        this.pendingMoof = null;
        this.emittedFragmentCount += 1;
        this.lastEmittedEndTime = Math.max(this.lastEmittedEndTime, endTs);

        const buf = toStandaloneBuffer(segBytes);
        self.postMessage(
          {
            type: MEDIA_WORKER_EVENT.MEDIA_SEGMENT,
            track: 'video',
            buffer: buf,
            startTime: startTs,
            endTime: endTs,
            generation: this.generation,
            streamId: this.streamId,
          },
          [buf],
        );
      },
    });

    this.source = new EncodedVideoPacketSource(this.codec);
    this.output = new Output({ format, target: new NullTarget() });
    this.output.addVideoTrack(this.source, { rotation });
    await this.output.start();
  }

  pullUntil(targetTime) {
    this.pullChain = this.pullChain.then(() => this._doPullUntil(targetTime)).catch((err) => {
      if (this.isActive()) {
        postError(ERROR_CODE.MSE_DECODE_ERROR, `Video streaming failed: ${err?.message || err}`, this.generation, this.streamId);
      }
    });
    return this.pullChain;
  }

  async _doPullUntil(targetTime) {
    if (!this.isActive() || this.eof || !this.iterator || !this.source) return;

    while (this.isActive() && !this.eof) {
      // Stop once we have emitted fragments covering targetTime (always emit at least 1 fragment after start/seek)
      if (this.emittedFragmentCount > 0 && this.lastEmittedEndTime >= targetTime) {
        break;
      }
      // Guard against extraordinarily long GOPs once at least one fragment has already been emitted
      if (this.emittedFragmentCount > 0 && this.lastPushedEndTime >= targetTime + 15) {
        break;
      }

      const { value: packet, done } = await this.iterator.next();
      if (!this.isActive()) return;

      if (done || !packet) {
        this.eof = true;
        this.source.close();
        await this.output.finalize();
        if (this.isActive()) {
          self.postMessage({
            type: MEDIA_WORKER_EVENT.STREAM_EOF,
            track: 'video',
            generation: this.generation,
            streamId: this.streamId,
          });
        }
        break;
      }

      const meta = !this.sentFirstPacket ? { decoderConfig: this.decoderConfig } : undefined;
      this.sentFirstPacket = true;
      await this.source.add(packet, meta);
      this.lastPushedEndTime = Math.max(this.lastPushedEndTime, packet.timestamp + (packet.duration || 0));
    }
  }

  async cancel() {
    this.canceled = true;
    const it = this.iterator;
    this.iterator = null;
    const out = this.output;
    this.output = null;
    this.source = null;

    if (it && typeof it.return === 'function') {
      try { await it.return(); } catch { /* ignore */ }
    }
    if (out && out.state === 'started') {
      try { await out.cancel(); } catch { /* ignore */ }
    }
  }
}

// ============================================================================
// Single-Track Audio fMP4 Session (Pass-Through Copy OR Hybrid WASM Re-encode)
// ============================================================================

class AudioTrackSession {
  constructor({ track, plan, generation, audioGeneration, streamId }) {
    this.track = track;
    this.plan = plan;
    this.generation = generation;
    this.audioGeneration = audioGeneration;
    this.streamId = streamId;
    this.isHybrid = plan.audioPipeline === AUDIO_PIPELINE.HYBRID_AAC
      || plan.audioPipeline === AUDIO_PIPELINE.HYBRID_OPUS;

    this.output = null;
    this.source = null;
    this.iterator = null;
    this.decoderConfig = null;
    this.codec = null;

    this.ftypData = null;
    this.moovSent = false;
    this.pendingMoof = null;
    this.pendingMoofTs = 0;

    this.lastPushedEndTime = 0;
    this.lastEmittedEndTime = -Infinity;
    this.emittedFragmentCount = 0;
    this.sentFirstPacket = false;
    this.eof = false;
    this.canceled = false;
    this.pullChain = Promise.resolve();
  }

  isActive() {
    return !this.canceled
      && this.generation === currentGeneration
      && this.audioGeneration === currentAudioGeneration
      && this.streamId === currentStreamId;
  }

  async init(startTime) {
    this.codec = await this.track.getCodec();
    const safeStart = Math.max(0, startTime);

    const format = new Mp4OutputFormat({
      fastStart: 'fragmented',
      minimumFragmentDuration: MSE_DEFAULTS.FRAGMENT_DURATION_SEC,
      onFtyp: (data) => {
        this.ftypData = data;
      },
      onMoov: (data) => {
        if (!this.isActive() || this.moovSent || !this.ftypData) return;
        this.moovSent = true;
        const initBytes = concatUint8Arrays(this.ftypData, data);
        const buf = toStandaloneBuffer(initBytes);
        self.postMessage(
          {
            type: MEDIA_WORKER_EVENT.INIT_SEGMENT,
            track: 'audio',
            buffer: buf,
            generation: this.generation,
            audioGeneration: this.audioGeneration,
            streamId: this.streamId,
          },
          [buf],
        );
      },
      onMoof: (data, _pos, timestamp) => {
        this.pendingMoof = data;
        this.pendingMoofTs = timestamp;
      },
      onMdat: (data) => {
        if (!this.isActive() || !this.pendingMoof) {
          this.pendingMoof = null;
          return;
        }
        const segBytes = concatUint8Arrays(this.pendingMoof, data);
        const startTs = this.pendingMoofTs;
        const endTs = Math.max(startTs, this.lastPushedEndTime);
        this.pendingMoof = null;
        this.emittedFragmentCount += 1;
        this.lastEmittedEndTime = Math.max(this.lastEmittedEndTime, endTs);

        const buf = toStandaloneBuffer(segBytes);
        self.postMessage(
          {
            type: MEDIA_WORKER_EVENT.MEDIA_SEGMENT,
            track: 'audio',
            buffer: buf,
            startTime: startTs,
            endTime: endTs,
            generation: this.generation,
            audioGeneration: this.audioGeneration,
            streamId: this.streamId,
          },
          [buf],
        );
      },
    });

    if (this.isHybrid) {
      // Lazy-load required WASM decoder & optional WASM AAC encoder ONLY on demand
      if (this.plan.requiresWasmAudioDecoder) {
        await ensureWasmAudioDecoder(this.plan.requiresWasmAudioDecoder);
      }
      if (!this.isActive()) return;

      const targetCodec = this.plan.audioTargetCodec || 'aac';
      if (targetCodec === 'aac') {
        await ensureAacEncoderIfNeeded(Boolean(this.plan.requiresWasmAacEncoder));
      }
      if (!this.isActive()) return;

      const targetBitrate = this.plan.audioTargetBitrate || MSE_DEFAULTS.HYBRID_AUDIO_BITRATE_STEREO;
      const sampleSink = new AudioSampleSink(this.track);
      this.iterator = sampleSink.samples(safeStart);
      this.source = new AudioSampleSource({
        codec: targetCodec,
        quality: new Quality({ bitrate: targetBitrate }),
      });
    } else {
      // Zero-transcode audio copy into fMP4
      this.decoderConfig = await this.track.getDecoderConfig();
      const sink = new EncodedPacketSink(this.track);
      const firstTs = await this.track.getFirstTimestamp().catch(() => 0);
      let startPacket = null;
      if (safeStart <= firstTs + 0.05) {
        startPacket = await sink.getFirstPacket();
      } else {
        startPacket = await sink.getKeyPacket(safeStart) || await sink.getPacket(safeStart) || await sink.getFirstPacket();
      }
      if (!startPacket) {
        this.eof = true;
        return;
      }
      this.lastPushedEndTime = startPacket.timestamp;
      this.iterator = sink.packets(startPacket);
      this.source = new EncodedAudioPacketSource(this.codec);
    }

    this.output = new Output({ format, target: new NullTarget() });
    this.output.addAudioTrack(this.source);
    await this.output.start();
  }

  pullUntil(targetTime) {
    this.pullChain = this.pullChain.then(() => this._doPullUntil(targetTime)).catch((err) => {
      if (this.isActive()) {
        postError(
          ERROR_CODE.AUDIO_DECODE_ERROR,
          `Audio streaming failed: ${err?.message || err}`,
          this.generation,
          this.streamId,
        );
      }
    });
    return this.pullChain;
  }

  async _doPullUntil(targetTime) {
    if (!this.isActive() || this.eof || !this.iterator || !this.source) return;

    const targetChannels = this.plan.audioTargetChannels || 2;
    const targetSampleRate = this.plan.audioTargetSampleRate || 48000;

    while (this.isActive() && !this.eof) {
      if (this.emittedFragmentCount > 0 && this.lastEmittedEndTime >= targetTime) {
        break;
      }
      if (this.emittedFragmentCount > 0 && this.lastPushedEndTime >= targetTime + 8) {
        break;
      }

      const { value: item, done } = await this.iterator.next();
      if (!this.isActive()) {
        if (this.isHybrid && item && typeof item.close === 'function') {
          try { item.close(); } catch { /* ignore */ }
        }
        return;
      }

      if (done || !item) {
        this.eof = true;
        this.source.close();
        await this.output.finalize();
        if (this.isActive()) {
          self.postMessage({
            type: MEDIA_WORKER_EVENT.STREAM_EOF,
            track: 'audio',
            generation: this.generation,
            audioGeneration: this.audioGeneration,
            streamId: this.streamId,
          });
        }
        break;
      }

      if (this.isHybrid) {
        // Hybrid path: ALWAYS close every AudioSample in finally blocks!
        const decodedSample = item;
        let outSample = decodedSample;
        let ownedOut = false;
        try {
          if (decodedSample.numberOfFrames <= 0) {
            continue;
          }
          const needsDownmix = decodedSample.numberOfChannels > targetChannels;
          const needsResample = targetSampleRate > 0 && decodedSample.sampleRate !== targetSampleRate;
          if (needsDownmix || needsResample) {
            outSample = processAudioSampleForHybrid(decodedSample, targetChannels, targetSampleRate);
            ownedOut = true;
          }
          try {
            const endTs = outSample.timestamp + (outSample.duration || 0);
            await this.source.add(outSample);
            this.lastPushedEndTime = Math.max(this.lastPushedEndTime, endTs);
          } finally {
            if (ownedOut && outSample !== decodedSample) {
              outSample.close();
            }
          }
        } finally {
          decodedSample.close();
        }
      } else {
        const packet = item;
        const meta = !this.sentFirstPacket ? { decoderConfig: this.decoderConfig } : undefined;
        this.sentFirstPacket = true;
        await this.source.add(packet, meta);
        this.lastPushedEndTime = Math.max(this.lastPushedEndTime, packet.timestamp + (packet.duration || 0));
      }
    }
  }

  async cancel() {
    this.canceled = true;
    const it = this.iterator;
    this.iterator = null;
    const out = this.output;
    this.output = null;
    this.source = null;

    if (it && typeof it.return === 'function') {
      try { await it.return(); } catch { /* ignore */ }
    }
    if (out && out.state === 'started') {
      try { await out.cancel(); } catch { /* ignore */ }
    }
  }
}

// ============================================================================
// Windowed MKV Subtitle Streaming Controller
// ============================================================================

function stopSubtitleStream() {
  subtitleGeneration += 1;
  if (subtitleAbortController) {
    subtitleAbortController.abort();
    subtitleAbortController = null;
  }
  if (subtitleDemandResolver) {
    const resolve = subtitleDemandResolver;
    subtitleDemandResolver = null;
    resolve();
  }
}

function advanceSubtitleWindow(targetTime) {
  if (!Number.isFinite(targetTime)) return;
  if (targetTime > subtitleTargetTime) {
    subtitleTargetTime = targetTime;
    if (subtitleDemandResolver) {
      const resolve = subtitleDemandResolver;
      subtitleDemandResolver = null;
      resolve();
    }
  }
}

function waitForSubtitleDemand(signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      if (subtitleDemandResolver === done) subtitleDemandResolver = null;
      resolve();
    };
    const done = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    subtitleDemandResolver = done;
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function startSubtitleStream(trackId, startTime = 0, clientGeneration = null) {
  stopSubtitleStream();

  if (trackId == null) {
    activeSubtitleTrackId = null;
    return;
  }

  if (!currentFile || !currentMkvExtras || !Array.isArray(currentMkvExtras.subtitleTracks)) {
    activeSubtitleTrackId = null;
    return;
  }

  const track = currentMkvExtras.subtitleTracks.find(
    (t) => t.id === trackId || t.trackNumber === trackId,
  );
  if (!track) {
    activeSubtitleTrackId = null;
    return;
  }

  activeSubtitleTrackId = track.id;
  const myGen = clientGeneration != null ? clientGeneration : subtitleGeneration;
  const controller = new AbortController();
  subtitleAbortController = controller;
  subtitleTargetTime = Math.max(0, startTime) + 90;

  self.postMessage({
    type: MEDIA_WORKER_EVENT.SUBTITLE_HEADER,
    trackId: track.id,
    format: track.format,
    codecId: track.codecId,
    codecPrivate: track.codecPrivate,
    generation: myGen,
  });

  try {
    let emittedSinceYield = 0;
    const gen = streamMkvSubtitlePackets(currentFile, {
      trackNumber: track.trackNumber,
      trackId: track.id,
      codecId: track.codecId,
      format: track.format,
      contentEncoding: track.contentEncoding,
      contentEncodings: track.contentEncodings,
      timecodeScale: currentMkvExtras.timecodeScale,
      segmentDataOffset: currentMkvExtras.segmentDataOffset,
      segmentEndOffset: currentMkvExtras.segmentEndOffset,
      firstClusterOffset: currentMkvExtras.firstClusterOffset,
      cues: currentMkvExtras.cues,
      startTime: Math.max(0, startTime),
      generation: myGen,
      signal: controller.signal,
    });

    for await (const packet of gen) {
      if (controller.signal.aborted) return;

      // Backpressure: pause disk scanning when sufficiently ahead of active playback
      while (!controller.signal.aborted && packet.pts > subtitleTargetTime) {
        await waitForSubtitleDemand(controller.signal);
      }
      if (controller.signal.aborted) return;

      const transfer = [];
      if (packet.data instanceof Uint8Array) {
        transfer.push(packet.data.buffer);
      }
      self.postMessage(
        {
          type: MEDIA_WORKER_EVENT.SUBTITLE_PACKET,
          packet,
        },
        transfer,
      );

      // Yield occasionally so SEEK/STOP/PULL_SEGMENT messages are never starved
      emittedSinceYield += 1;
      if (emittedSinceYield >= 32) {
        emittedSinceYield = 0;
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    if (!controller.signal.aborted) {
      self.postMessage({
        type: MEDIA_WORKER_EVENT.SUBTITLE_COMPLETE,
        trackId: track.id,
        generation: myGen,
      });
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      postError(
        ERROR_CODE.SUBTITLE_LOAD_ERROR,
        `MKV subtitle streaming error: ${err?.message || err}`,
        currentGeneration,
        currentStreamId,
      );
    }
  }
}

// ============================================================================
// Session Teardown Helpers
// ============================================================================

async function cancelActiveMediaSessions() {
  const v = videoSession;
  const a = audioSession;
  videoSession = null;
  audioSession = null;
  await Promise.all([
    v ? v.cancel() : Promise.resolve(),
    a ? a.cancel() : Promise.resolve(),
  ]);
}

async function disposeInput() {
  await cancelActiveMediaSessions();
  stopSubtitleStream();
  activeSubtitleTrackId = null;
  if (currentInput) {
    try { currentInput.dispose(); } catch { /* ignore */ }
    currentInput = null;
  }
  currentVideoTracks = [];
  currentAudioTracks = [];
  currentMkvExtras = null;
  currentFile = null;
  currentPlan = null;
}

// ============================================================================
// Command Handlers
// ============================================================================

async function handleProbe(msg) {
  const startMs = performance.now();
  const { file, requestId } = msg;

  await disposeInput();

  currentFile = file;
  currentInput = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file, { maxCacheSize: 8 * 1024 * 1024 }),
  });

  // Run fast EBML probe alongside Mediabunny format inspection
  const [format, mkvExtras] = await Promise.all([
    currentInput.getFormat().catch(() => null),
    probeMkvExtras(file).catch(() => null),
  ]);

  currentMkvExtras = mkvExtras;
  const container = mapInputFormatToContainer(format, file.name);

  let dolbyVision = mkvExtras?.dolbyVision || null;
  if (!dolbyVision && (container === CONTAINER_TYPE.MP4 || container === CONTAINER_TYPE.MOV)) {
    dolbyVision = await probeMp4DolbyVision(file).catch(() => null);
  }

  let mimeType = null;
  try {
    mimeType = await currentInput.getMimeType();
  } catch {
    mimeType = null;
  }

  let duration = await currentInput.getDurationFromMetadata().catch(() => null);
  if ((!Number.isFinite(duration) || duration <= 0) && mkvExtras?.durationSec) {
    duration = mkvExtras.durationSec;
  }
  if ((!Number.isFinite(duration) || duration <= 0) && file.size <= 16 * 1024 * 1024) {
    duration = await currentInput.computeDuration().catch(() => 0);
  }
  if (!Number.isFinite(duration) || duration < 0) duration = 0;

  const firstTimestamp = await currentInput.getFirstTimestamp().catch(() => 0);
  const [rawVideoTracks, rawAudioTracks, tags] = await Promise.all([
    currentInput.getVideoTracks().catch(() => []),
    currentInput.getAudioTracks().catch(() => []),
    currentInput.getMetadataTags().catch(() => ({})),
  ]);

  currentVideoTracks = rawVideoTracks;
  currentAudioTracks = rawAudioTracks;

  const videoTracks = await Promise.all(rawVideoTracks.map(async (track) => {
    const [
      codec,
      internalCodecId,
      codecString,
      codedWidth,
      codedHeight,
      displayWidth,
      displayHeight,
      rotation,
      colorSpaceRaw,
      isHdr,
      bitrate,
      avgBitrate,
      language,
      name,
      dispositionRaw,
      canDecodeWebCodecs,
      fpsMetrics,
    ] = await Promise.all([
      track.getCodec().catch(() => null),
      track.getInternalCodecId().catch(() => null),
      track.getCodecParameterString().catch(() => null),
      track.getCodedWidth().catch(() => 0),
      track.getCodedHeight().catch(() => 0),
      track.getDisplayWidth().catch(() => 0),
      track.getDisplayHeight().catch(() => 0),
      track.getRotation().catch(() => 0),
      track.getColorSpace().catch(() => ({})),
      track.hasHighDynamicRange().catch(() => false),
      track.getBitrate().catch(() => null),
      track.getAverageBitrate().catch(() => null),
      track.getLanguageCode().catch(() => 'und'),
      track.getName().catch(() => null),
      track.getDisposition().catch(() => ({})),
      track.canDecode().catch(() => false),
      track.computeFrameRateMetrics({ targetPacketCount: 32 }).catch(() => null),
    ]);

    const transfer = colorSpaceRaw?.transfer ?? null;
    const isHdrTransfer = Boolean(isHdr || (transfer && HDR_TRANSFER_FUNCTIONS.includes(transfer)));
    const isDvCodec = Boolean(
      dolbyVision || (typeof codecString === 'string' && /^(?:dvh1|dvhe|dav1|dva1|dvav)\./i.test(codecString)),
    );

    let hdrFormat = 'sdr';
    if (isDvCodec) hdrFormat = 'dolby-vision';
    else if (transfer === 'pq') hdrFormat = 'hdr10';
    else if (transfer === 'hlg') hdrFormat = 'hlg';

    const rawFps = fpsMetrics?.bestGuessFrameRate ?? fpsMetrics?.averageFrameRate ?? null;
    const fps = Number.isFinite(rawFps) && rawFps > 0 && rawFps < 1000
      ? Math.round(rawFps * 1000) / 1000
      : null;

    return {
      id: track.id,
      number: track.number,
      codec,
      internalCodecId: internalCodecId instanceof Uint8Array ? null : internalCodecId,
      codecString,
      codedWidth,
      codedHeight,
      displayWidth: displayWidth || codedWidth,
      displayHeight: displayHeight || codedHeight,
      rotation,
      fps,
      bitrate: avgBitrate || bitrate || null,
      colorSpace: {
        primaries: colorSpaceRaw?.primaries ?? null,
        transfer,
        matrix: colorSpaceRaw?.matrix ?? null,
        fullRange: colorSpaceRaw?.fullRange ?? null,
        isHdr: isHdrTransfer || isDvCodec,
        hdrFormat,
      },
      isHdr: isHdrTransfer || isDvCodec,
      canDecodeWebCodecs: Boolean(canDecodeWebCodecs),
      language: language || 'und',
      name: name || null,
      disposition: createDefaultDisposition(dispositionRaw || {}),
    };
  }));

  const audioTracks = await Promise.all(rawAudioTracks.map(async (track, idx) => {
    const [
      codec,
      internalCodecId,
      codecString,
      channels,
      sampleRate,
      bitrate,
      avgBitrate,
      language,
      name,
      dispositionRaw,
    ] = await Promise.all([
      track.getCodec().catch(() => null),
      track.getInternalCodecId().catch(() => null),
      track.getCodecParameterString().catch(() => null),
      track.getNumberOfChannels().catch(() => 2),
      track.getSampleRate().catch(() => 48000),
      track.getBitrate().catch(() => null),
      track.getAverageBitrate().catch(() => null),
      track.getLanguageCode().catch(() => 'und'),
      track.getName().catch(() => null),
      track.getDisposition().catch(() => ({})),
    ]);

    const disposition = createDefaultDisposition(dispositionRaw || {});
    const needsWasmDecoder = WASM_AUDIO_DECODER_CODECS.includes(codec || '');

    return {
      id: track.id,
      number: track.number,
      codec,
      internalCodecId: internalCodecId instanceof Uint8Array ? null : internalCodecId,
      codecString,
      channels,
      sampleRate,
      bitrate: avgBitrate || bitrate || null,
      language: language || 'und',
      name: name || null,
      label: formatTrackLabel({
        name: name || null,
        language: language || 'und',
        codec,
        channels,
        disposition,
      }, idx),
      disposition,
      needsWasmDecoder,
      canCopyToMp4: ['aac', 'opus', 'mp3', 'flac'].includes(codec || ''),
    };
  }));

  // Strip internal-only contentEncodings array before sending clean SubtitleTrackInfo list
  const subtitleTracks = (mkvExtras?.subtitleTracks || []).map((t) => ({
    id: t.id,
    trackNumber: t.trackNumber,
    uid: t.uid,
    source: t.source,
    format: t.format,
    codecId: t.codecId,
    language: t.language,
    name: t.name,
    label: t.label,
    isBitmap: t.isBitmap,
    codecPrivate: t.codecPrivate,
    contentEncoding: t.contentEncoding,
    disposition: t.disposition,
  }));

  const fonts = extractFontsFromTags(tags);
  const transferables = fonts.map((f) => f.data.buffer);

  const probe = {
    fileName: file.name || 'media',
    fileSize: file.size || 0,
    container,
    mimeType,
    duration,
    startTime: Number.isFinite(firstTimestamp) ? firstTimestamp : 0,
    videoTracks,
    audioTracks,
    subtitleTracks,
    chapters: mkvExtras?.chapters || [],
    hasFontAttachments: fonts.length > 0,
    fontAttachmentCount: fonts.length,
    fonts,
    title: tags?.title || mkvExtras?.title || null,
    probeTimeMs: Math.round((performance.now() - startMs) * 100) / 100,
    hasCues: Boolean(mkvExtras?.hasCues || container === CONTAINER_TYPE.MP4 || container === CONTAINER_TYPE.MOV),
    dolbyVision,
  };

  self.postMessage(
    {
      type: MEDIA_WORKER_EVENT.PROBE_RESULT,
      requestId,
      probe,
    },
    transferables,
  );
}

async function startTracksAt(startTime) {
  const gen = currentGeneration;
  const audioGen = currentAudioGeneration;
  const sid = currentStreamId;
  const plan = currentPlan;
  if (!plan || !currentInput) return;

  const selectedVideo = plan.videoTrackId != null
    ? currentVideoTracks.find((t) => t.id === plan.videoTrackId) || null
    : null;
  const selectedAudio = plan.audioTrackId != null
    ? currentAudioTracks.find((t) => t.id === plan.audioTrackId) || null
    : null;

  let effectiveAudioStart = Math.max(0, startTime);

  if (selectedVideo && plan.videoMimeType) {
    const vSess = new VideoTrackSession({
      track: selectedVideo,
      plan,
      generation: gen,
      streamId: sid,
    });
    videoSession = vSess;
    await vSess.init(startTime);
    if (gen !== currentGeneration || sid !== currentStreamId) {
      await vSess.cancel();
      return;
    }
    effectiveAudioStart = Math.min(effectiveAudioStart, vSess.actualStartTime);
  }

  if (selectedAudio && plan.audioMimeType && plan.audioPipeline !== AUDIO_PIPELINE.NONE && plan.audioPipeline !== AUDIO_PIPELINE.UNSUPPORTED) {
    const aSess = new AudioTrackSession({
      track: selectedAudio,
      plan,
      generation: gen,
      audioGeneration: audioGen,
      streamId: sid,
    });
    audioSession = aSess;
    await aSess.init(effectiveAudioStart);
    if (gen !== currentGeneration || audioGen !== currentAudioGeneration || sid !== currentStreamId) {
      await aSess.cancel();
      return;
    }
  }

  // Kick off an immediate small burst so the first frame paints with minimal latency
  const initialTarget = Math.max(0, startTime) + 6;
  const pulls = [];
  if (videoSession && videoSession.isActive()) pulls.push(videoSession.pullUntil(initialTarget));
  if (audioSession && audioSession.isActive()) pulls.push(audioSession.pullUntil(initialTarget));
  await Promise.all(pulls);
}

async function handleStartStream(msg) {
  const { plan, startTime = 0, streamId, generation } = msg;
  currentStreamId = streamId;
  currentGeneration = generation;
  currentAudioGeneration = msg.audioGeneration ?? 1;
  currentPlan = plan;

  await cancelActiveMediaSessions();
  if (generation !== currentGeneration || streamId !== currentStreamId) return;

  await startTracksAt(startTime);
}

async function handleSeek(msg) {
  const { time = 0, generation, streamId } = msg;
  if (streamId !== currentStreamId) return;
  currentGeneration = generation;
  currentAudioGeneration = msg.audioGeneration ?? (currentAudioGeneration + 1);

  await cancelActiveMediaSessions();
  if (generation !== currentGeneration || streamId !== currentStreamId) return;

  // Re-seek active MKV subtitle stream alongside media seek
  if (activeSubtitleTrackId != null) {
    startSubtitleStream(activeSubtitleTrackId, time, msg.subtitleGeneration);
  }

  await startTracksAt(time);
}

async function handleSwitchAudio(msg) {
  const { plan, startTime = 0, generation, audioGeneration, streamId } = msg;
  if (streamId !== currentStreamId || generation !== currentGeneration) return;

  currentAudioGeneration = audioGeneration;
  currentPlan = plan;

  // Tear down ONLY audio session — video session keeps streaming undisturbed!
  const oldAudio = audioSession;
  audioSession = null;
  if (oldAudio) {
    await oldAudio.cancel();
  }
  if (audioGeneration !== currentAudioGeneration || generation !== currentGeneration || streamId !== currentStreamId) {
    return;
  }

  const selectedAudio = plan.audioTrackId != null
    ? currentAudioTracks.find((t) => t.id === plan.audioTrackId) || null
    : null;

  if (!selectedAudio || !plan.audioMimeType || plan.audioPipeline === AUDIO_PIPELINE.NONE || plan.audioPipeline === AUDIO_PIPELINE.UNSUPPORTED) {
    return;
  }

  const aSess = new AudioTrackSession({
    track: selectedAudio,
    plan,
    generation,
    audioGeneration,
    streamId,
  });
  audioSession = aSess;
  await aSess.init(Math.max(0, startTime));
  if (!aSess.isActive()) {
    await aSess.cancel();
    return;
  }
  await aSess.pullUntil(Math.max(0, startTime) + 8);
}

async function handlePullSegment(msg) {
  const {
    videoTargetTime,
    audioTargetTime,
    subtitleTargetTime: subTarget,
    generation,
    streamId,
  } = msg;

  if (Number.isFinite(subTarget)) {
    advanceSubtitleWindow(subTarget);
  }

  if (streamId !== currentStreamId || generation !== currentGeneration) return;

  const tasks = [];
  if (Number.isFinite(videoTargetTime) && videoSession && videoSession.isActive()) {
    tasks.push(videoSession.pullUntil(videoTargetTime));
  }
  if (Number.isFinite(audioTargetTime) && audioSession && audioSession.isActive()) {
    tasks.push(audioSession.pullUntil(audioTargetTime));
  }
  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

async function handleExtractFonts(msg) {
  const { requestId } = msg;
  if (!currentInput) {
    self.postMessage({ type: MEDIA_WORKER_EVENT.FONTS_RESULT, requestId, fonts: [] });
    return;
  }
  const tags = await currentInput.getMetadataTags().catch(() => ({}));
  const fonts = extractFontsFromTags(tags);
  const transferables = fonts.map((f) => f.data.buffer);
  self.postMessage(
    {
      type: MEDIA_WORKER_EVENT.FONTS_RESULT,
      requestId,
      fonts,
    },
    transferables,
  );
}

// ============================================================================
// Worker Message Router
// ============================================================================

self.addEventListener('message', async (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  try {
    switch (msg.type) {
      case MEDIA_WORKER_CMD.PROBE:
        await handleProbe(msg);
        break;
      case MEDIA_WORKER_CMD.START_STREAM:
        await handleStartStream(msg);
        break;
      case MEDIA_WORKER_CMD.SEEK:
        await handleSeek(msg);
        break;
      case MEDIA_WORKER_CMD.SWITCH_AUDIO:
        await handleSwitchAudio(msg);
        break;
      case MEDIA_WORKER_CMD.PULL_SEGMENT:
        await handlePullSegment(msg);
        break;
      case MEDIA_WORKER_CMD.LOAD_SUBTITLE_TRACK:
        // Do not await entire streaming loop here so worker stays responsive to SEEK/STOP!
        startSubtitleStream(msg.trackId, msg.startTime || 0, msg.generation);
        break;
      case MEDIA_WORKER_CMD.SEEK_SUBTITLES:
        if (activeSubtitleTrackId != null) {
          startSubtitleStream(activeSubtitleTrackId, msg.time || 0, msg.generation);
        } else if (Number.isFinite(msg.targetTime)) {
          advanceSubtitleWindow(msg.targetTime);
        }
        break;
      case MEDIA_WORKER_CMD.EXTRACT_FONTS:
        await handleExtractFonts(msg);
        break;
      case MEDIA_WORKER_CMD.STOP:
        currentGeneration += 1;
        currentAudioGeneration += 1;
        await cancelActiveMediaSessions();
        if (msg.disposeInput) {
          await disposeInput();
        } else if (msg.stopSubtitles) {
          stopSubtitleStream();
          activeSubtitleTrackId = null;
        }
        break;
      default:
        break;
    }
  } catch (err) {
    postError(
      ERROR_CODE.INTERNAL_ERROR,
      err?.message || String(err),
      msg.generation ?? currentGeneration,
      msg.streamId ?? currentStreamId,
      null,
      msg.requestId ?? null,
    );
  }
});
