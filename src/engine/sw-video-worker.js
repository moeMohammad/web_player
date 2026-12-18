/**
 * Tier 3 Multi-Threaded SIMD LGPL WASM Software Video Decoder Worker.
 *
 * Uses `@libmedia/avcodec` (`WasmVideoDecoder`) + `@cbingb666/libmedia` per-codec
 * LGPL WASM decoders loaded strictly on demand via Vite `?url` dynamic imports.
 *
 * Implements `SW_VIDEO_CMD` / `SW_VIDEO_EVENT` from `src/contracts.js` and
 * transfers decoded YUV planes zero-copy out of the shared WASM heap to the
 * main thread as `DecodedYuvFrame`.
 */

import {
  ERROR_CODE,
  SW_VIDEO_CMD,
  SW_VIDEO_EVENT,
  SW_VIDEO_PIX_FMT,
} from '../contracts.js';

// Must be configured BEFORE `@libmedia/cheap` evaluates (dynamic import below).
self.CHEAP_HEAP_INITIAL = 256;  // 16 MiB initial shared heap
self.CHEAP_HEAP_MAXIMUM = 8192; // 512 MiB cap

// ============================================================================
// Constants & Codec Mapping Tables
// ============================================================================

const AV_NOPTS_VALUE = -9223372036854775808n;
const AV_PKT_FLAG_KEY = 1;
const AVMEDIA_TYPE_VIDEO = 0;

/**
 * Numeric FFmpeg `AVCodecID` values (erased TS `const enum` in `@libmedia/avutil`).
 */
const CODEC_TO_AVCODEC_ID = Object.freeze({
  mpeg1video: 1,
  mpeg1: 1,
  mpeg2video: 2,
  mpeg2: 2,
  mpeg4: 12,
  msmpeg4: 16,
  msmpeg4v3: 16,
  wmv1: 17,
  wmv2: 18,
  avc: 27,
  h264: 27,
  theora: 30,
  vc1: 70,
  wmv3: 71,
  vp8: 139,
  vp9: 167,
  hevc: 173,
  h265: 173,
  vvc: 196,
  h266: 196,
  av1: 225,
});

/**
 * Normalize codec keys / container CodecIDs / RFC 6381 strings into canonical
 * keys supported by `CODEC_TO_AVCODEC_ID` and the lazy WASM loader switch.
 *
 * @param {string | null | undefined} codec
 * @returns {string | null}
 */
function normalizeCodecKey(codec) {
  if (!codec || typeof codec !== 'string') return null;
  const raw = codec.trim().toLowerCase();
  if (!raw) return null;

  if (raw === 'avc' || raw === 'h264' || raw === 'h.264' || raw.startsWith('avc1') || raw.startsWith('avc3') || raw.includes('iso/avc')) {
    return 'h264';
  }
  if (raw === 'hevc' || raw === 'h265' || raw === 'h.265' || raw.startsWith('hvc1') || raw.startsWith('hev1') || raw.startsWith('dvh1') || raw.startsWith('dvhe') || raw.includes('iso/hevc')) {
    return 'hevc';
  }
  if (raw === 'av1' || raw.startsWith('av01') || raw.startsWith('dav1') || raw === 'v_av1') {
    return 'av1';
  }
  if (raw === 'vp9' || raw.startsWith('vp09') || raw === 'v_vp9') {
    return 'vp9';
  }
  if (raw === 'vp8' || raw.startsWith('vp08') || raw === 'v_vp8') {
    return 'vp8';
  }
  if (raw === 'mpeg2video' || raw === 'mpeg2' || raw === 'v_mpeg2' || raw === 'mp2v' || raw === 'mpg2') {
    return 'mpeg2video';
  }
  if (raw === 'mpeg1video' || raw === 'mpeg1' || raw === 'v_mpeg1') {
    return 'mpeg1video';
  }
  if (raw === 'mpeg4' || raw.includes('mpeg4/iso') || raw === 'mp4v' || raw === 'xvid' || raw === 'divx' || raw === 'dx50') {
    return 'mpeg4';
  }
  if (raw === 'msmpeg4' || raw === 'msmpeg4v3' || raw.includes('mpeg4/ms') || raw === 'div3' || raw === 'mp43') {
    return 'msmpeg4';
  }
  if (raw === 'vc1' || raw === 'vc-1' || raw === 'wvc1' || raw === 'wmva') {
    return 'vc1';
  }
  if (raw === 'wmv3') return 'wmv3';
  if (raw === 'wmv2') return 'wmv2';
  if (raw === 'wmv1') return 'wmv1';
  if (raw === 'vvc' || raw === 'h266' || raw === 'h.266' || raw.startsWith('vvc1') || raw.startsWith('vvi1') || raw.includes('iso/vvc')) {
    return 'vvc';
  }
  if (raw === 'theora' || raw === 'v_theora' || raw === 'theo') {
    return 'theora';
  }

  return Object.prototype.hasOwnProperty.call(CODEC_TO_AVCODEC_ID, raw) ? raw : null;
}

/**
 * Map canonical codec key to its `@cbingb666/libmedia` WASM binary family name.
 * @param {string} codecKey
 * @returns {string | null}
 */
function getWasmFamilyKey(codecKey) {
  switch (codecKey) {
    case 'h264': return 'h264';
    case 'hevc': return 'hevc';
    case 'av1': return 'av1';
    case 'mpeg1video':
    case 'mpeg2video': return 'mpeg2video';
    case 'mpeg4': return 'mpeg4';
    case 'msmpeg4': return 'msmpeg4';
    case 'vc1':
    case 'wmv1':
    case 'wmv2':
    case 'wmv3': return 'wmv';
    case 'vp8': return 'vp8';
    case 'vp9': return 'vp9';
    case 'vvc': return 'vvc';
    case 'theora': return 'theora';
    default: return null;
  }
}

/**
 * Empirically verified WebAssembly 128-bit SIMD feature probe (`i32x4.splat`).
 * @returns {boolean}
 */
function detectWasmSimd() {
  try {
    return WebAssembly.validate(new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
      0x03, 0x02, 0x01, 0x00,
      0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x11, 0x0b,
    ]));
  } catch {
    return false;
  }
}

/**
 * Lazy-load ONLY the single codec WASM asset URL required by the active stream.
 * Explicit static `?url` specifiers let Vite 8 emit each `.wasm` cleanly as a
 * standalone on-demand asset with 0 bytes added to the main bundle.
 *
 * @param {string} familyKey
 * @param {boolean} useSimd
 * @returns {Promise<string>}
 */
async function loadCodecWasmUrl(familyKey, useSimd) {
  if (useSimd) {
    switch (familyKey) {
      case 'h264':
        return (await import('@cbingb666/libmedia/wasm/decode/h264-simd.wasm?url')).default;
      case 'hevc':
        return (await import('@cbingb666/libmedia/wasm/decode/hevc-simd.wasm?url')).default;
      case 'av1':
        return (await import('@cbingb666/libmedia/wasm/decode/av1-simd.wasm?url')).default;
      case 'mpeg2video':
        return (await import('@cbingb666/libmedia/wasm/decode/mpeg2video-simd.wasm?url')).default;
      case 'mpeg4':
        return (await import('@cbingb666/libmedia/wasm/decode/mpeg4-simd.wasm?url')).default;
      case 'msmpeg4':
        return (await import('@cbingb666/libmedia/wasm/decode/msmpeg4-simd.wasm?url')).default;
      case 'wmv':
        return (await import('@cbingb666/libmedia/wasm/decode/wmv-simd.wasm?url')).default;
      case 'vp8':
        return (await import('@cbingb666/libmedia/wasm/decode/vp8-simd.wasm?url')).default;
      case 'vp9':
        return (await import('@cbingb666/libmedia/wasm/decode/vp9-simd.wasm?url')).default;
      case 'vvc':
        return (await import('@cbingb666/libmedia/wasm/decode/vvc-simd.wasm?url')).default;
      case 'theora':
        return (await import('@cbingb666/libmedia/wasm/decode/theora-simd.wasm?url')).default;
      default:
        throw new Error(`Unsupported Tier 3 WASM video codec family: "${familyKey}"`);
    }
  }

  // Automatic non-SIMD fallback for older WebViews / Safari builds lacking SIMD128
  switch (familyKey) {
    case 'h264':
      return (await import('@cbingb666/libmedia/wasm/decode/h264.wasm?url')).default;
    case 'hevc':
      return (await import('@cbingb666/libmedia/wasm/decode/hevc.wasm?url')).default;
    case 'av1':
      return (await import('@cbingb666/libmedia/wasm/decode/av1.wasm?url')).default;
    case 'mpeg2video':
      return (await import('@cbingb666/libmedia/wasm/decode/mpeg2video.wasm?url')).default;
    case 'mpeg4':
      return (await import('@cbingb666/libmedia/wasm/decode/mpeg4.wasm?url')).default;
    case 'msmpeg4':
      return (await import('@cbingb666/libmedia/wasm/decode/msmpeg4.wasm?url')).default;
    case 'wmv':
      return (await import('@cbingb666/libmedia/wasm/decode/wmv.wasm?url')).default;
    case 'vp8':
      return (await import('@cbingb666/libmedia/wasm/decode/vp8.wasm?url')).default;
    case 'vp9':
      return (await import('@cbingb666/libmedia/wasm/decode/vp9.wasm?url')).default;
    case 'vvc':
      return (await import('@cbingb666/libmedia/wasm/decode/vvc.wasm?url')).default;
    case 'theora':
      return (await import('@cbingb666/libmedia/wasm/decode/theora.wasm?url')).default;
    default:
      throw new Error(`Unsupported Tier 3 WASM video codec family: "${familyKey}"`);
  }
}

// ============================================================================
// Pixel Format Geometry Helpers
// ============================================================================

function getBitDepthForPixFmt(format) {
  if (format === SW_VIDEO_PIX_FMT.YUV420P12LE) return 12;
  if (
    format === SW_VIDEO_PIX_FMT.YUV420P10LE
    || format === SW_VIDEO_PIX_FMT.YUV422P10LE
    || format === SW_VIDEO_PIX_FMT.YUV444P10LE
    || format === SW_VIDEO_PIX_FMT.GBRP10LE
    || format === SW_VIDEO_PIX_FMT.P010LE
  ) {
    return 10;
  }
  return 8;
}

function getChromaHeight(format, height) {
  if (
    format === SW_VIDEO_PIX_FMT.YUV420P
    || format === SW_VIDEO_PIX_FMT.YUVJ420P
    || format === SW_VIDEO_PIX_FMT.YUV420P10LE
    || format === SW_VIDEO_PIX_FMT.YUV420P12LE
    || format === SW_VIDEO_PIX_FMT.NV12
    || format === SW_VIDEO_PIX_FMT.P010LE
  ) {
    return (height + 1) >> 1;
  }
  return height;
}

function isTwoPlanePixFmt(format) {
  return format === SW_VIDEO_PIX_FMT.NV12 || format === SW_VIDEO_PIX_FMT.P010LE;
}

// ============================================================================
// Worker Runtime State
// ============================================================================

let libmedia = null;
const compiledResourceCache = new Map();

let decoder = null;
let paramsPtr = 0;
let pktPtr = 0;
let activeCodecKey = null;
let activeCodecId = 0;
let activeThreads = 1;
let activeUseThreads = false;
let activeUseSimd = false;
let lastInitConfig = null;

let currentGeneration = 0;
let suppressOutput = false;
let lastPacketPtsUs = 0;
let lastPacketDurationUs = 41667;
let decodedFrames = 0;
let decodeErrors = 0;
let lastStatsEmitMs = 0;
let opChain = Promise.resolve();

// ============================================================================
// Lazy Library Initialization
// ============================================================================

async function ensureLibmedia() {
  if (libmedia) return libmedia;

  const [avcodec, avutil, cheap] = await Promise.all([
    import('@libmedia/avcodec'),
    import('@libmedia/avutil'),
    import('@libmedia/cheap'),
  ]);

  // CRITICAL in standalone ES Module Worker when crossOriginIsolated === true:
  // `@libmedia/cheap` skips `initMain()` inside Workers unless called explicitly.
  if (!globalThis.CHeap?.Allocator) {
    const { initMain } = await import('@libmedia/cheap/heap');
    initMain();
  }

  libmedia = {
    WasmVideoDecoder: avcodec.WasmVideoDecoder,
    AVFrame: avutil.AVFrame,
    compileResource: avutil.compileResource,
    createAVPacket: avutil.createAVPacket,
    destroyAVPacket: avutil.destroyAVPacket,
    unrefAVPacket: avutil.unrefAVPacket,
    destroyAVFrame: avutil.destroyAVFrame,
    unserializeAVCodecParameters: avutil.unserializeAVCodecParameters,
    unserializeAVPacket: avutil.unserializeAVPacket,
    freeCodecParameters: avutil.freeCodecParameters,
    avFree: avutil.avFree,
    mapStruct: cheap.mapStruct,
    mapUint8Array: cheap.mapUint8Array,
    config: cheap.config,
  };
  return libmedia;
}

function resolveAbsoluteUrl(assetUrl) {
  try {
    if (self.location?.origin && self.location.origin !== 'null') {
      return new URL(assetUrl, self.location.origin).href;
    }
    return new URL(assetUrl, self.location?.href).href;
  } catch {
    return assetUrl;
  }
}

async function getCompiledResource(familyKey, useSimd, useThreads) {
  const cacheKey = `${familyKey}:${useSimd ? 'simd' : 'base'}:${useThreads ? 'mt' : 'st'}`;
  if (compiledResourceCache.has(cacheKey)) {
    return compiledResourceCache.get(cacheKey);
  }

  const lm = await ensureLibmedia();
  const wasmUrl = await loadCodecWasmUrl(familyKey, useSimd);
  const absUrl = resolveAbsoluteUrl(wasmUrl);
  const resource = await lm.compileResource(absUrl, useThreads);
  compiledResourceCache.set(cacheKey, resource);
  return resource;
}

// ============================================================================
// Frame Extraction (Zero-Copy Transfer Out of Shared WASM Heap)
// ============================================================================

function handleReceiveAVFrame(framePtr) {
  const lm = libmedia;
  if (!lm || !framePtr) return;

  try {
    if (suppressOutput) {
      return;
    }

    const f = lm.mapStruct(framePtr, lm.AVFrame);
    const width = Number(f.width) || 0;
    const height = Number(f.height) || 0;
    const format = Number(f.format);

    if (width <= 0 || height <= 0 || !f.data[0] || f.linesize[0] <= 0) {
      return;
    }

    const cH = getChromaHeight(format, height);
    const twoPlane = isTwoPlanePixFmt(format);

    const strideY = Math.abs(Number(f.linesize[0]));
    const yByteLen = strideY * height;
    // CRITICAL: Always `.slice()` planes out of SharedArrayBuffer WASM heap
    // BEFORE `destroyAVFrame(framePtr)` or `postMessage` transfer!
    const yPlane = lm.mapUint8Array(f.data[0], yByteLen).slice();

    const planes = [yPlane];
    const linesize = [strideY];
    const transfer = [yPlane.buffer];

    if (f.data[1] && f.linesize[1]) {
      const strideU = Math.abs(Number(f.linesize[1]));
      const uPlane = lm.mapUint8Array(f.data[1], strideU * cH).slice();
      planes.push(uPlane);
      linesize.push(strideU);
      transfer.push(uPlane.buffer);
    }

    if (!twoPlane && f.data[2] && f.linesize[2]) {
      const strideV = Math.abs(Number(f.linesize[2]));
      const vPlane = lm.mapUint8Array(f.data[2], strideV * cH).slice();
      planes.push(vPlane);
      linesize.push(strideV);
      transfer.push(vPlane.buffer);
    }

    let rawPts = f.pts;
    if (rawPts === AV_NOPTS_VALUE || rawPts === undefined) {
      rawPts = f.bestEffortTimestamp !== AV_NOPTS_VALUE ? f.bestEffortTimestamp : f.pktDts;
    }
    const ptsUs = (rawPts !== AV_NOPTS_VALUE && rawPts !== undefined)
      ? Number(rawPts)
      : lastPacketPtsUs;

    const rawDur = f.duration;
    const durationUs = (rawDur !== undefined && rawDur !== AV_NOPTS_VALUE && rawDur > 0n)
      ? Number(rawDur)
      : lastPacketDurationUs;

    /** @type {import('../contracts.js').DecodedYuvFrame} */
    const decodedFrame = {
      width,
      height,
      format,
      bitDepth: getBitDepthForPixFmt(format),
      ptsUs,
      durationUs,
      planes,
      linesize,
      colorPrimaries: Number(f.colorPrimaries) || 2,
      colorTrc: Number(f.colorTrc) || 2,
      colorSpace: Number(f.colorSpace) || 2,
      colorRange: Number(f.colorRange) || 0,
    };

    decodedFrames += 1;

    self.postMessage(
      {
        type: SW_VIDEO_EVENT.FRAME,
        frame: decodedFrame,
        generation: currentGeneration,
      },
      transfer,
    );
  } finally {
    lm.destroyAVFrame(framePtr);
  }
}

// ============================================================================
// Decoder Lifecycle Helpers
// ============================================================================

function teardownDecoder() {
  const lm = libmedia;
  if (decoder) {
    try {
      decoder.close();
    } catch {
      // ignore close errors
    }
    decoder = null;
  }
  if (pktPtr && lm) {
    try {
      lm.destroyAVPacket(pktPtr);
    } catch {
      // ignore
    }
    pktPtr = 0;
  }
  if (paramsPtr && lm) {
    try {
      if (typeof lm.freeCodecParameters === 'function') {
        lm.freeCodecParameters(paramsPtr);
      } else {
        lm.avFree(paramsPtr);
      }
    } catch {
      try { lm.avFree(paramsPtr); } catch { /* ignore */ }
    }
    paramsPtr = 0;
  }
}

function normalizeExtradata(extradata) {
  if (!extradata) return null;
  if (extradata instanceof Uint8Array) {
    return extradata.byteLength > 0 ? extradata : null;
  }
  if (extradata instanceof ArrayBuffer) {
    return extradata.byteLength > 0 ? new Uint8Array(extradata) : null;
  }
  if (ArrayBuffer.isView(extradata)) {
    return extradata.byteLength > 0
      ? new Uint8Array(extradata.buffer, extradata.byteOffset, extradata.byteLength)
      : null;
  }
  return null;
}

async function openDecoder(configMsg, isConfigureEvent = false) {
  const lm = await ensureLibmedia();
  teardownDecoder();

  const codecKey = normalizeCodecKey(configMsg.codec || configMsg.codecString || configMsg.internalCodecId);
  if (!codecKey) {
    throw new Error(`Unsupported Tier 3 software video codec: "${configMsg.codec || configMsg.codecString || 'unknown'}"`);
  }

  const codecId = CODEC_TO_AVCODEC_ID[codecKey];
  const familyKey = getWasmFamilyKey(codecKey);
  if (!codecId || !familyKey) {
    throw new Error(`No Tier 3 WASM decoder mapping for codec "${codecKey}"`);
  }

  const useSimd = configMsg.forceNoSimd ? false : detectWasmSimd();
  const useThreads = Boolean(self.crossOriginIsolated && lm.config.USE_THREADS && configMsg.useThreads !== false);

  let resource;
  let actualSimd = useSimd;
  try {
    resource = await getCompiledResource(familyKey, useSimd, useThreads);
  } catch (simdErr) {
    if (useSimd) {
      // Graceful non-SIMD fallback if SIMD binary fails to compile on this engine
      actualSimd = false;
      resource = await getCompiledResource(familyKey, false, useThreads);
    } else {
      throw simdErr;
    }
  }

  const extradata = normalizeExtradata(configMsg.extradata || configMsg.description);
  const width = Math.max(0, Number(configMsg.width || configMsg.codedWidth) || 0);
  const height = Math.max(0, Number(configMsg.height || configMsg.codedHeight) || 0);
  const fpsNum = Number.isFinite(configMsg.fps) && configMsg.fps > 0
    ? Math.round(configMsg.fps * 1000)
    : 24000;
  const fpsDen = 1000;

  paramsPtr = lm.unserializeAVCodecParameters({
    codecType: AVMEDIA_TYPE_VIDEO,
    codecId,
    codecTag: Number(configMsg.codecTag) || 0,
    extradata,
    codedSideData: [],
    format: -1,
    bitrate: 0n,
    bitsPerCodedSample: 0,
    bitsPerRawSample: Number(configMsg.bitDepth) || 0,
    profile: -99,
    level: -99,
    width,
    height,
    sampleAspectRatio: { num: 1, den: 1 },
    framerate: { num: fpsNum, den: fpsDen },
    fieldOrder: 0,
    colorRange: Number(configMsg.colorRange) || 0,
    colorPrimaries: Number(configMsg.colorPrimaries) || 2,
    colorTrc: Number(configMsg.colorTrc) || 2,
    colorSpace: Number(configMsg.colorSpace) || 2,
    chromaLocation: 0,
    videoDelay: 0,
    chLayout: { order: 0, nbChannels: 0, u: 0n },
    sampleRate: 0,
    blockAlign: 0,
    frameSize: 0,
    initialPadding: 0,
    trailingPadding: 0,
    seekPreroll: 0,
    flags: 0,
  });

  const defaultThreads = useThreads
    ? Math.min(Math.max(2, (navigator.hardwareConcurrency || 4) - 2), 4)
    : 1;
  const requestedThreads = Number.isFinite(configMsg.threadCount) && configMsg.threadCount >= 1
    ? Math.min(8, Math.floor(configMsg.threadCount))
    : defaultThreads;

  const dec = new lm.WasmVideoDecoder({
    resource,
    onReceiveAVFrame: handleReceiveAVFrame,
  });

  const openRet = await dec.open(paramsPtr, requestedThreads);
  if (openRet < 0) {
    try { dec.close(); } catch { /* ignore */ }
    teardownDecoder();
    throw new Error(`WasmVideoDecoder.open(${codecKey}, codecId=${codecId}) failed with error code ${openRet}`);
  }

  decoder = dec;
  pktPtr = lm.createAVPacket();
  activeCodecKey = codecKey;
  activeCodecId = codecId;
  activeUseThreads = useThreads;
  activeUseSimd = actualSimd;
  activeThreads = typeof dec.getChildThreadCount === 'function'
    ? Math.max(1, dec.getChildThreadCount() || requestedThreads)
    : requestedThreads;

  if (Number.isFinite(configMsg.generation)) {
    currentGeneration = configMsg.generation;
  }
  suppressOutput = false;
  decodedFrames = 0;
  decodeErrors = 0;
  lastInitConfig = {
    ...configMsg,
    extradata: extradata ? extradata.slice() : null,
  };

  self.postMessage({
    type: isConfigureEvent ? SW_VIDEO_EVENT.CONFIGURED : SW_VIDEO_EVENT.READY,
    requestId: configMsg.requestId ?? null,
    codec: activeCodecKey,
    codecId: activeCodecId,
    threads: activeThreads,
    useThreads: activeUseThreads,
    useSimd: activeUseSimd,
    generation: currentGeneration,
  });
}

function handleDecode(msg) {
  if (!decoder || !pktPtr || !libmedia) return;
  if (Number.isFinite(msg.generation) && msg.generation !== currentGeneration) {
    return;
  }

  const packetBytes = msg.data instanceof Uint8Array
    ? msg.data
    : (msg.data instanceof ArrayBuffer ? new Uint8Array(msg.data) : null);

  if (!packetBytes || packetBytes.byteLength === 0) return;

  const ptsUs = Number.isFinite(msg.ptsUs) ? Math.round(msg.ptsUs) : 0;
  const dtsUs = Number.isFinite(msg.dtsUs) ? Math.round(msg.dtsUs) : ptsUs;
  const durationUs = Number.isFinite(msg.durationUs) && msg.durationUs > 0
    ? Math.round(msg.durationUs)
    : lastPacketDurationUs;

  lastPacketPtsUs = ptsUs;
  if (durationUs > 0) lastPacketDurationUs = durationUs;

  const lm = libmedia;
  lm.unserializeAVPacket(
    {
      pts: BigInt(ptsUs),
      dts: BigInt(dtsUs),
      data: packetBytes,
      streamIndex: 0,
      flags: msg.isKey ? AV_PKT_FLAG_KEY : 0,
      sideData: [],
      duration: BigInt(durationUs),
      pos: -1n,
      timeBase: { num: 1, den: 1_000_000 },
    },
    pktPtr,
  );

  const ret = decoder.decode(pktPtr);
  // Release packet buffer immediately to keep WASM heap usage flat
  if (typeof lm.unrefAVPacket === 'function') {
    lm.unrefAVPacket(pktPtr);
  }

  // -11 (EAGAIN) and EOF are normal non-fatal FFmpeg decode statuses
  if (ret < 0 && ret !== -11 && ret !== -541478725) {
    decodeErrors += 1;
    if (decodeErrors >= 32 && decodedFrames === 0) {
      self.postMessage({
        type: SW_VIDEO_EVENT.ERROR,
        code: ERROR_CODE.WASM_VIDEO_DECODE_ERROR,
        message: `WASM software decoder (${activeCodecKey}) failed to decode bitstream (ret=${ret}).`,
        generation: currentGeneration,
      });
    }
  }

  const now = performance.now();
  if (now - lastStatsEmitMs >= 1000) {
    lastStatsEmitMs = now;
    self.postMessage({
      type: SW_VIDEO_EVENT.STATS,
      codec: activeCodecKey,
      threads: activeThreads,
      useSimd: activeUseSimd,
      decodedFrames,
      decodeErrors,
      generation: currentGeneration,
    });
  }
}

async function handleFlush(msg) {
  if (Number.isFinite(msg.generation)) {
    currentGeneration = msg.generation;
  }

  const shouldDrop = Boolean(msg.dropOutput);
  if (decoder) {
    const prevSuppress = suppressOutput;
    suppressOutput = shouldDrop;
    try {
      await decoder.flush();
    } catch (err) {
      // If flush fails on a corrupt GOP, cleanly reopen from saved parameters
      if (lastInitConfig) {
        try {
          await openDecoder({ ...lastInitConfig, generation: currentGeneration, requestId: null }, true);
        } catch {
          throw err;
        }
      }
    } finally {
      suppressOutput = prevSuppress;
    }
  }

  self.postMessage({
    type: SW_VIDEO_EVENT.FLUSHED,
    requestId: msg.requestId ?? null,
    generation: currentGeneration,
  });
}

function handleSetDiscard(msg) {
  if (!decoder || typeof decoder.setSkipFrameDiscard !== 'function') return;
  const discard = Number.isFinite(msg.discard) ? msg.discard : 0;
  try {
    decoder.setSkipFrameDiscard(discard);
  } catch {
    // ignore unsupported discard mode
  }
}

function handleClose(msg) {
  suppressOutput = true;
  currentGeneration += 1;
  teardownDecoder();
  lastInitConfig = null;
  activeCodecKey = null;
  activeCodecId = 0;

  if (msg?.requestId != null) {
    self.postMessage({
      type: SW_VIDEO_EVENT.FLUSHED,
      requestId: msg.requestId,
      closed: true,
      generation: currentGeneration,
    });
  }
}

// ============================================================================
// Serialized Worker Message Router
// ============================================================================

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  // Immediately update generation on seek flush/reset/close so any stale
  // queued DECODE commands ahead in the microtask chain get skipped right away!
  if (
    (msg.type === SW_VIDEO_CMD.FLUSH || msg.type === SW_VIDEO_CMD.RESET)
    && Number.isFinite(msg.generation)
    && msg.generation > currentGeneration
  ) {
    currentGeneration = msg.generation;
  }

  opChain = opChain
    .then(async () => {
      switch (msg.type) {
        case SW_VIDEO_CMD.INIT:
          await openDecoder(msg, false);
          break;
        case SW_VIDEO_CMD.CONFIGURE:
          await openDecoder(msg, true);
          break;
        case SW_VIDEO_CMD.DECODE:
          handleDecode(msg);
          break;
        case SW_VIDEO_CMD.FLUSH:
          await handleFlush(msg);
          break;
        case SW_VIDEO_CMD.RESET:
          await handleFlush({ ...msg, dropOutput: true });
          break;
        case SW_VIDEO_CMD.SET_DISCARD:
          handleSetDiscard(msg);
          break;
        case SW_VIDEO_CMD.CLOSE:
          handleClose(msg);
          break;
        default:
          break;
      }
    })
    .catch((err) => {
      self.postMessage({
        type: SW_VIDEO_EVENT.ERROR,
        requestId: msg.requestId ?? null,
        code: ERROR_CODE.WASM_VIDEO_DECODE_ERROR,
        message: err?.message || String(err),
        generation: currentGeneration,
      });
    });
});
