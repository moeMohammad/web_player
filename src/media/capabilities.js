/**
 * Browser capability detection and deterministic 4-tier playback planner:
 * - Tier 0: Direct native `<video>` playback
 * - Tier 1: Streaming fMP4 MSE / iOS ManagedMediaSource (with Hybrid WASM Audio)
 * - Tier 2: WebCodecs hardware video decode + WebGPU/WebGL2 renderer + Lossless PCM AudioWorklet
 * - Tier 3: Multi-threaded SIMD LGPL WASM software video decode (Hi10P, HEVC, AV1, MPEG-2, VC-1, etc.)
 *
 * Pure ESM with safe feature detection (runs in browsers and Node.js tests).
 */

import {
  AUDIO_PIPELINE,
  CONTAINER_TYPE,
  ERROR_CODE,
  GPU_BACKEND,
  MSE_DEFAULTS,
  PLAYBACK_TIER,
  TONE_MAP_MODE,
  VIDEO_PIPELINE,
  WASM_AUDIO_DECODER_CODECS,
  WASM_VIDEO_DECODER_CODECS,
} from '../contracts.js';

// ============================================================================
// Environment & Browser/OS Detection
// ============================================================================

function detectPlatformInfo() {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const ua = nav?.userAgent || '';
  const platform = nav?.platform || '';
  const maxTouchPoints = nav?.maxTouchPoints || 0;

  const isIPhoneOrIPod = /iPhone|iPod/i.test(ua);
  const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1);
  const isIOS = isIPhoneOrIPod || isIPad;

  const isFirefox = /Firefox|FxiOS/i.test(ua);
  const isChromium = /Chrome|Chromium|Edg|OPR|CriOS/i.test(ua) && !isIOS;
  const isWebKit = isIOS || (/AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox/i.test(ua));
  const isSafari = isWebKit && !isFirefox && !isChromium;

  let os = 'unknown';
  if (isIOS) os = 'ios';
  else if (/Android/i.test(ua)) os = 'android';
  else if (/Win/i.test(platform) || /Windows/i.test(ua)) os = 'windows';
  else if (/Mac/i.test(platform) || /Macintosh/i.test(ua)) os = 'macos';
  else if (/Linux/i.test(platform) || /Linux/i.test(ua)) os = 'linux';

  return { isIOS, isSafari, isWebKit, isFirefox, isChromium, os };
}

function getPreferredMseCtor(isIOS) {
  const hasMms = typeof globalThis.ManagedMediaSource !== 'undefined'
    && typeof globalThis.ManagedMediaSource.isTypeSupported === 'function';
  const hasMs = typeof globalThis.MediaSource !== 'undefined'
    && typeof globalThis.MediaSource.isTypeSupported === 'function';

  if (hasMms && (isIOS || !hasMs)) return globalThis.ManagedMediaSource;
  if (hasMs) return globalThis.MediaSource;
  if (hasMms) return globalThis.ManagedMediaSource;
  return null;
}

function safeIsTypeSupported(mseCtor, mimeType) {
  if (!mseCtor || !mimeType) return false;
  try {
    return Boolean(mseCtor.isTypeSupported(mimeType));
  } catch {
    return false;
  }
}

async function checkAudioEncoderSupport(codec, sampleRate = 48000, numberOfChannels = 2, bitrate = 192_000) {
  if (typeof globalThis.AudioEncoder === 'undefined' || typeof globalThis.AudioEncoder.isConfigSupported !== 'function') {
    return false;
  }
  try {
    const res = await globalThis.AudioEncoder.isConfigSupported({
      codec,
      sampleRate,
      numberOfChannels,
      bitrate,
    });
    return Boolean(res?.supported);
  } catch {
    return false;
  }
}

async function checkVideoDecoderSupport(codec) {
  if (typeof globalThis.VideoDecoder === 'undefined' || typeof globalThis.VideoDecoder.isConfigSupported !== 'function') {
    return false;
  }
  try {
    const res = await globalThis.VideoDecoder.isConfigSupported({ codec });
    return Boolean(res?.supported);
  } catch {
    return false;
  }
}

/**
 * Empirically verified WebAssembly 128-bit SIMD feature probe (`i32x4.splat`).
 * @returns {boolean}
 */
export function detectWasmSimdSupport() {
  if (typeof WebAssembly === 'undefined' || typeof WebAssembly.validate !== 'function') {
    return false;
  }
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

function detectWebGl2Support() {
  try {
    if (typeof globalThis.WebGL2RenderingContext === 'undefined') {
      return false;
    }
    if (typeof globalThis.document !== 'undefined' && typeof globalThis.document.createElement === 'function') {
      const canvas = globalThis.document.createElement('canvas');
      const gl = canvas.getContext('webgl2');
      if (gl) {
        try { gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* ignore */ }
        return true;
      }
      return false;
    }
    if (typeof globalThis.OffscreenCanvas !== 'undefined') {
      const oc = new globalThis.OffscreenCanvas(1, 1);
      return Boolean(oc.getContext('webgl2'));
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Detect 10-bit H.264 (Hi10P / High 4:2:2 / High 4:4:4 Predictive) tracks
 * which hardware browser decoders cannot decode.
 *
 * @param {import('../contracts.js').VideoTrackInfo | null | undefined} videoTrack
 * @returns {boolean}
 */
export function isHi10pH264(videoTrack) {
  if (!videoTrack) return false;
  const codec = (videoTrack.codec || '').toLowerCase();
  const raw = (videoTrack.codecString || '').trim();
  const internal = typeof videoTrack.internalCodecId === 'string'
    ? videoTrack.internalCodecId.toLowerCase()
    : '';
  const isAvc = codec === 'avc'
    || codec === 'h264'
    || /^avc[13]\./i.test(raw)
    || internal.includes('iso/avc');
  if (!isAvc) return false;

  if ((videoTrack.bitsPerComponent || 0) >= 10 || (videoTrack.bitDepth || 0) >= 10) {
    return true;
  }

  // RFC 6381 `avc1.PPCCLL` / `avc3.PPCCLL`:
  // 0x6E (110) = High 10 (Hi10P), 0x7A (122) = High 4:2:2, 0xF4 (244) = High 4:4:4 Predictive, 0x2C (44) = CAVLC 4:4:4
  const m = /^avc[13]\.([0-9a-f]{2})/i.exec(raw);
  if (m) {
    const profileIdc = Number.parseInt(m[1], 16);
    if (profileIdc === 0x6e || profileIdc === 0x7a || profileIdc === 0xf4 || profileIdc === 0x2c) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve a `VideoTrackInfo` to its canonical Tier 3 `@libmedia/avcodec` WASM
 * decoder key from `WASM_VIDEO_DECODER_CODECS`, or `null` if unsupported.
 *
 * @param {import('../contracts.js').VideoTrackInfo | null | undefined} videoTrack
 * @returns {string | null}
 */
export function resolveWasmVideoCodec(videoTrack) {
  if (!videoTrack) return null;

  const candidates = [
    videoTrack.codec,
    typeof videoTrack.internalCodecId === 'string' ? videoTrack.internalCodecId : null,
    videoTrack.codecString,
  ];

  for (const rawInput of candidates) {
    if (!rawInput || typeof rawInput !== 'string') continue;
    const raw = rawInput.trim().toLowerCase();
    if (!raw) continue;

    let mapped = null;
    if (raw === 'avc' || raw === 'h264' || raw === 'h.264' || /^avc[13](?:\.|$)/.test(raw) || raw.includes('iso/avc')) {
      mapped = 'h264';
    } else if (raw === 'hevc' || raw === 'h265' || raw === 'h.265' || /^(?:hvc1|hev1|dvh1|dvhe)(?:\.|$)/.test(raw) || raw.includes('iso/hevc')) {
      mapped = 'hevc';
    } else if (raw === 'av1' || /^(?:av01|dav1)(?:\.|$)/.test(raw) || raw === 'v_av1') {
      mapped = 'av1';
    } else if (raw === 'vp9' || /^vp0?9(?:\.|$)/.test(raw) || raw === 'v_vp9') {
      mapped = 'vp9';
    } else if (raw === 'vp8' || /^vp0?8(?:\.|$)/.test(raw) || raw === 'v_vp8') {
      mapped = 'vp8';
    } else if (raw === 'mpeg2video' || raw === 'mpeg2' || raw === 'v_mpeg2' || raw === 'mp2v' || raw === 'mpg2') {
      mapped = 'mpeg2video';
    } else if (raw === 'mpeg4' || raw.includes('mpeg4/iso') || raw === 'mp4v' || raw === 'xvid' || raw === 'divx' || raw === 'dx50') {
      mapped = 'mpeg4';
    } else if (raw === 'msmpeg4' || raw === 'msmpeg4v3' || raw.includes('mpeg4/ms') || raw === 'div3' || raw === 'mp43') {
      mapped = 'msmpeg4';
    } else if (raw === 'vc1' || raw === 'vc-1' || raw === 'wvc1' || raw === 'wmva') {
      mapped = 'vc1';
    } else if (raw === 'wmv3') {
      mapped = 'wmv3';
    } else if (raw === 'wmv2') {
      mapped = 'wmv2';
    } else if (raw === 'wmv1') {
      mapped = 'wmv1';
    } else if (raw === 'vvc' || raw === 'h266' || raw === 'h.266' || /^(?:vvc1|vvi1)(?:\.|$)/.test(raw) || raw.includes('iso/vvc')) {
      mapped = 'vvc';
    } else if (raw === 'theora' || raw === 'v_theora' || raw === 'theo') {
      mapped = 'theora';
    }

    if (mapped && WASM_VIDEO_DECODER_CODECS.includes(mapped)) {
      return mapped;
    }
  }

  return null;
}

function selectPreferredGpuBackend(caps) {
  if (caps?.webgpu || caps?.webGpu) return GPU_BACKEND.WEBGPU;
  if (caps?.webgl2 || caps?.webGl2) return GPU_BACKEND.WEBGL2;
  return GPU_BACKEND.CANVAS2D;
}

// ============================================================================
// Public Capability Detection
// ============================================================================

/**
 * Detect MSE / ManagedMediaSource, WebCodecs, codec support, and browser/OS flags.
 * @returns {Promise<import('../contracts.js').BrowserCapabilities & {
 *   isWebKit: boolean,
 *   os: string,
 *   mseMp3InMp4: boolean,
 *   mseVideo: { avc: boolean, hevc: boolean, hevcMain10: boolean, vp9: boolean, av1: boolean },
 *   webCodecsHevc: boolean,
 *   decodingInfoSupported: boolean
 * }>}
 */
export async function detectBrowserCapabilities() {
  const { isIOS, isSafari, isWebKit, isFirefox, isChromium, os } = detectPlatformInfo();

  const mediaSource = typeof globalThis.MediaSource !== 'undefined'
    && typeof globalThis.MediaSource.isTypeSupported === 'function';
  const managedMediaSource = typeof globalThis.ManagedMediaSource !== 'undefined'
    && typeof globalThis.ManagedMediaSource.isTypeSupported === 'function';
  const mseCtor = getPreferredMseCtor(isIOS);

  const webCodecsVideo = typeof globalThis.VideoDecoder !== 'undefined';
  const webCodecsAudio = typeof globalThis.AudioDecoder !== 'undefined'
    && typeof globalThis.AudioEncoder !== 'undefined';

  const [audioEncoderAac, audioEncoderOpus, webCodecsHevc] = await Promise.all([
    checkAudioEncoderSupport('mp4a.40.2', 48000, 2, MSE_DEFAULTS.HYBRID_AUDIO_BITRATE_STEREO),
    checkAudioEncoderSupport('opus', 48000, 2, MSE_DEFAULTS.HYBRID_AUDIO_BITRATE_STEREO),
    checkVideoDecoderSupport('hvc1.1.6.L120.90'),
  ]);

  const mseAacInMp4 = safeIsTypeSupported(mseCtor, 'audio/mp4; codecs="mp4a.40.2"');
  const mseOpusInMp4 = safeIsTypeSupported(mseCtor, 'audio/mp4; codecs="opus"');
  const mseMp3InMp4 = safeIsTypeSupported(mseCtor, 'audio/mp4; codecs="mp3"')
    || safeIsTypeSupported(mseCtor, 'audio/mp4; codecs="mp4a.40.34"');
  const mseFlacInMp4 = safeIsTypeSupported(mseCtor, 'audio/mp4; codecs="flac"')
    || safeIsTypeSupported(mseCtor, 'audio/mp4; codecs="fLaC"');
  const mseAc3InMp4 = safeIsTypeSupported(mseCtor, 'audio/mp4; codecs="ac-3"');
  const mseEac3InMp4 = safeIsTypeSupported(mseCtor, 'audio/mp4; codecs="ec-3"');

  const mseVideo = {
    avc: safeIsTypeSupported(mseCtor, 'video/mp4; codecs="avc1.640028"')
      || safeIsTypeSupported(mseCtor, 'video/mp4; codecs="avc1.42E01E"'),
    hevc: safeIsTypeSupported(mseCtor, 'video/mp4; codecs="hvc1.1.6.L120.90"')
      || safeIsTypeSupported(mseCtor, 'video/mp4; codecs="hvc1.1.6.L93.B0"'),
    hevcMain10: safeIsTypeSupported(mseCtor, 'video/mp4; codecs="hvc1.2.4.L150.B0"')
      || safeIsTypeSupported(mseCtor, 'video/mp4; codecs="hvc1.2.4.L120.90"'),
    vp9: safeIsTypeSupported(mseCtor, 'video/mp4; codecs="vp09.00.41.08"')
      || safeIsTypeSupported(mseCtor, 'video/mp4; codecs="vp09.00.10.08"'),
    av1: safeIsTypeSupported(mseCtor, 'video/mp4; codecs="av01.0.08M.08"')
      || safeIsTypeSupported(mseCtor, 'video/mp4; codecs="av01.0.04M.08"'),
  };

  const offscreenCanvas = typeof globalThis.OffscreenCanvas !== 'undefined';
  const requestVideoFrameCallback = typeof globalThis.HTMLVideoElement !== 'undefined'
    && 'requestVideoFrameCallback' in globalThis.HTMLVideoElement.prototype;
  const crossOriginIsolated = Boolean(globalThis.crossOriginIsolated);
  const decodingInfoSupported = typeof navigator !== 'undefined'
    && typeof navigator.mediaCapabilities?.decodingInfo === 'function';

  const webgpu = Boolean(typeof navigator !== 'undefined' && navigator.gpu);
  const webgl2 = detectWebGl2Support();
  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
  const audioWorklet = Boolean(AudioCtx && 'audioWorklet' in AudioCtx.prototype);
  const sharedArrayBuffer = Boolean(typeof globalThis.SharedArrayBuffer !== 'undefined' && crossOriginIsolated);
  const wasmSimd = detectWasmSimdSupport();
  const wasmThreads = Boolean(crossOriginIsolated && typeof globalThis.SharedArrayBuffer !== 'undefined' && typeof WebAssembly !== 'undefined');
  const wasmVideoDecoder = typeof WebAssembly !== 'undefined';
  const fileHandling = Boolean(typeof globalThis.window !== 'undefined' && 'launchQueue' in globalThis.window);

  return {
    mediaSource,
    managedMediaSource,
    webCodecsVideo,
    webCodecsAudio,
    audioEncoderAac,
    audioEncoderOpus,
    mseOpusInMp4,
    mseAacInMp4,
    mseMp3InMp4,
    mseFlacInMp4,
    mseAc3InMp4,
    mseEac3InMp4,
    mseVideo,
    webCodecsHevc,
    offscreenCanvas,
    requestVideoFrameCallback,
    crossOriginIsolated,
    decodingInfoSupported,
    webgpu,
    webGpu: webgpu,
    webgl2,
    webGl2: webgl2,
    audioWorklet,
    sharedArrayBuffer,
    wasmSimd,
    wasmThreads,
    wasmVideoDecoder,
    fileHandling,
    isIOS,
    isSafari,
    isWebKit,
    isFirefox,
    isChromium,
    os,
  };
}

/**
 * Query `navigator.mediaCapabilities.decodingInfo` for hardware efficiency hints.
 * Returns `null` if unsupported or unavailable.
 * @param {import('../contracts.js').VideoTrackInfo | null} videoTrack
 * @param {string | null} videoMimeType
 * @returns {Promise<{ supported: boolean, smooth: boolean, powerEfficient: boolean } | null>}
 */
export async function queryMediaCapabilities(videoTrack, videoMimeType) {
  if (
    !videoTrack
    || !videoMimeType
    || typeof navigator === 'undefined'
    || typeof navigator.mediaCapabilities?.decodingInfo !== 'function'
  ) {
    return null;
  }

  try {
    const info = await navigator.mediaCapabilities.decodingInfo({
      type: 'media-source',
      video: {
        contentType: videoMimeType,
        width: videoTrack.codedWidth || 1920,
        height: videoTrack.codedHeight || 1080,
        bitrate: videoTrack.bitrate || 8_000_000,
        framerate: videoTrack.fps || 24,
      },
    });
    return {
      supported: Boolean(info?.supported),
      smooth: Boolean(info?.smooth),
      powerEfficient: Boolean(info?.powerEfficient),
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Codec Normalization & MSE Support Checks
// ============================================================================

/**
 * Check whether an exact MSE MIME type is supported using either live browser
 * `ManagedMediaSource`/`MediaSource.isTypeSupported` or deterministic `caps` flags
 * (for Node.js unit tests).
 *
 * @param {string} mimeType
 * @param {object} caps
 * @returns {boolean}
 */
export function canMsePlayMimeType(mimeType, caps) {
  if (!mimeType || !caps) return false;
  if (!caps.mediaSource && !caps.managedMediaSource) return false;

  // Allow unit tests to inject a custom `isTypeSupported` hook on caps
  if (typeof caps.isTypeSupported === 'function') {
    try {
      return Boolean(caps.isTypeSupported(mimeType));
    } catch {
      return false;
    }
  }

  const mseCtor = getPreferredMseCtor(Boolean(caps.isIOS));
  if (mseCtor) {
    return safeIsTypeSupported(mseCtor, mimeType);
  }

  // Deterministic fallback when running in Node.js tests without DOM MSE globals
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('audio/mp4')) {
    if (lower.includes('mp4a.40.34') || lower.includes('"mp3"')) return Boolean(caps.mseMp3InMp4 ?? caps.mseAacInMp4);
    if (lower.includes('mp4a.40')) return Boolean(caps.mseAacInMp4);
    if (lower.includes('opus')) return Boolean(caps.mseOpusInMp4);
    if (lower.includes('flac')) return Boolean(caps.mseFlacInMp4);
    if (lower.includes('ac-3')) return Boolean(caps.mseAc3InMp4);
    if (lower.includes('ec-3')) return Boolean(caps.mseEac3InMp4);
    return false;
  }

  if (lower.startsWith('video/mp4')) {
    const v = caps.mseVideo || {};
    if (lower.includes('avc1') || lower.includes('avc3')) return v.avc !== false;
    if (lower.includes('hvc1.2.') || lower.includes('hev1.2.')) return Boolean(v.hevcMain10 ?? v.hevc);
    if (lower.includes('hvc1') || lower.includes('hev1')) return Boolean(v.hevc);
    if (lower.includes('vp09') || lower.includes('vp9')) return Boolean(v.vp9);
    if (lower.includes('av01')) return Boolean(v.av1);
    return false;
  }

  return false;
}

/**
 * Normalize a video track's codec string for single-container fMP4 MSE playback.
 * Handles Safari `hev1 -> hvc1` and Dolby Vision Profile 8.1/7 -> HDR10 `hvc1.*` base layer.
 *
 * @param {import('../contracts.js').VideoTrackInfo} videoTrack
 * @param {{ profile?: number, elPresent?: boolean, blSignalCompatibilityId?: number } | null} dolbyVision
 * @returns {{ codecString: string | null, normalizedFromDv: boolean, dvProfile: number | null }}
 */
export function normalizeVideoCodecForMse(videoTrack, dolbyVision = null) {
  if (!videoTrack) {
    return { codecString: null, normalizedFromDv: false, dvProfile: null };
  }

  let raw = videoTrack.codecString || '';
  let dvProfile = dolbyVision?.profile ?? null;

  // Infer DV profile from codecString (`dvh1.08.06`, `dvhe.05.06`, etc.) when config box wasn't parsed
  const dvMatch = /^(?:dvh1|dvhe|dva1|dvav|dav1)\.(\d{2})\./i.exec(raw);
  if (dvMatch && dvProfile === null) {
    dvProfile = Number.parseInt(dvMatch[1], 10);
  }

  // Dolby Vision Profile 8.x or Profile 7 (backward-compatible HEVC HDR10/HLG/SDR base layer)
  if ((dvProfile === 8 || dvProfile === 7) || /^(?:dvh1|dvhe)\./i.test(raw)) {
    // If we already have a valid HEVC RFC 6381 string (`hvc1.x.x.Lx.x` or `hev1.x.x.Lx.x`), preserve it as `hvc1.*`
    if (/^(?:hvc1|hev1)\./i.test(raw)) {
      return {
        codecString: raw.replace(/^hev1\./i, 'hvc1.'),
        normalizedFromDv: true,
        dvProfile,
      };
    }
    // Otherwise normalize `dvh1.08.xx` / `dvhe.07.xx` to HEVC Main 10 (`hvc1.2.4.L150.B0`)
    return {
      codecString: 'hvc1.2.4.L150.B0',
      normalizedFromDv: true,
      dvProfile,
    };
  }

  if (videoTrack.codec === 'hevc') {
    if (raw) {
      // Mediabunny writes `hvc1` box in fMP4; Safari requires `hvc1.*` (not `hev1.*`)
      return {
        codecString: raw.replace(/^hev1\./i, 'hvc1.'),
        normalizedFromDv: false,
        dvProfile,
      };
    }
    const isHdr = Boolean(videoTrack.isHdr || videoTrack.colorSpace?.isHdr);
    return {
      codecString: isHdr ? 'hvc1.2.4.L150.B0' : 'hvc1.1.6.L120.90',
      normalizedFromDv: false,
      dvProfile,
    };
  }

  if (raw) {
    return { codecString: raw, normalizedFromDv: false, dvProfile };
  }

  // Fallback RFC 6381 defaults if container lacked codec parameters
  switch (videoTrack.codec) {
    case 'avc':
      return { codecString: 'avc1.640028', normalizedFromDv: false, dvProfile };
    case 'vp9':
      return { codecString: 'vp09.00.41.08', normalizedFromDv: false, dvProfile };
    case 'av1':
      return { codecString: 'av01.0.08M.08', normalizedFromDv: false, dvProfile };
    default:
      return { codecString: null, normalizedFromDv: false, dvProfile };
  }
}

function buildHevcUnsupportedHint(caps) {
  if (caps?.os === 'windows') {
    return 'HEVC (H.265) decoding is not available in this browser. On Windows, install "HEVC Video Extensions" from the Microsoft Store and enable Hardware Acceleration in your browser settings.';
  }
  if (caps?.os === 'linux') {
    return 'HEVC (H.265) decoding is not available in this browser. On Linux, install VA-API / Vulkan video decode drivers (e.g. intel-media-driver or mesa-va-drivers) and enable hardware video decoding in Chrome/Chromium.';
  }
  if (caps?.isFirefox) {
    return 'HEVC (H.265) hardware decoding is not available in this Firefox build/OS. Try Safari, Chrome/Edge with hardware acceleration enabled, or ensure OS HEVC codecs are installed.';
  }
  return 'HEVC (H.265) decoding is not supported by this browser/OS. Try Safari or Chrome/Edge with hardware acceleration and OS HEVC extensions enabled.';
}

function chooseTargetSampleRate(sourceRate, targetCodec) {
  const rate = Number.isFinite(sourceRate) && sourceRate > 0 ? sourceRate : 48000;
  if (targetCodec === 'opus') {
    // WebCodecs / RFC 7845 Opus supports strictly 8000, 12000, 16000, 24000, 48000 Hz
    if ([8000, 12000, 16000, 24000, 48000].includes(rate)) return rate;
    return 48000;
  }
  // AAC supports standard MPEG-4 rates up to 48000 Hz reliably across WebCodecs & WASM encoders
  const validAacRates = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
  if (validAacRates.includes(rate)) return rate;
  return 48000;
}

/**
 * Determine whether an audio track can be copied directly into `audio/mp4` MSE
 * on this browser, and return its exact MIME string if so.
 *
 * @param {import('../contracts.js').AudioTrackInfo} audioTrack
 * @param {object} caps
 * @returns {{ canCopy: boolean, mimeType: string | null }}
 */
export function resolveAudioMp4CopyMime(audioTrack, caps) {
  if (!audioTrack || !audioTrack.codec) return { canCopy: false, mimeType: null };

  const codec = audioTrack.codec;
  const candidates = [];

  if (codec === 'aac') {
    if (audioTrack.codecString && /^mp4a\.40\./i.test(audioTrack.codecString)) {
      candidates.push(`audio/mp4; codecs="${audioTrack.codecString}"`);
    }
    candidates.push('audio/mp4; codecs="mp4a.40.2"');
  } else if (codec === 'opus') {
    candidates.push('audio/mp4; codecs="opus"');
  } else if (codec === 'mp3') {
    candidates.push('audio/mp4; codecs="mp3"');
    candidates.push('audio/mp4; codecs="mp4a.40.34"');
  } else if (codec === 'flac') {
    candidates.push('audio/mp4; codecs="flac"');
    candidates.push('audio/mp4; codecs="fLaC"');
  } else if (codec === 'ac3') {
    // ONLY pass-through AC-3 when browser/OS MSE explicitly confirms support
    candidates.push('audio/mp4; codecs="ac-3"');
  } else if (codec === 'eac3') {
    // ONLY pass-through E-AC-3 when browser/OS MSE explicitly confirms support
    candidates.push('audio/mp4; codecs="ec-3"');
  }

  for (const mime of candidates) {
    if (canMsePlayMimeType(mime, caps)) {
      return { canCopy: true, mimeType: mime };
    }
  }
  return { canCopy: false, mimeType: null };
}

function getWasmDecoderForCodec(codec) {
  if (codec === 'ac3' || codec === 'eac3') return 'ac3';
  if (codec === 'dts') return 'dts';
  if (codec === 'truehd') return 'truehd';
  return null;
}

function canDirectlyPlayAudioInContainer(container, audioTrack, caps) {
  if (!audioTrack) return true;
  const codec = audioTrack.codec;
  if (!codec) return false;

  // DTS & TrueHD are NEVER natively supported in any browser `<video>` element
  if (codec === 'dts' || codec === 'truehd') return false;

  if (container === CONTAINER_TYPE.MKV) {
    // Chromium's native MKV `<video>` silently drops AC-3, E-AC-3, DTS, TrueHD, and PCM!
    if (!caps.isChromium) return false;
    return ['aac', 'opus', 'vorbis', 'mp3', 'flac'].includes(codec);
  }

  if (container === CONTAINER_TYPE.WEBM) {
    if (codec === 'opus') return true;
    if (codec === 'vorbis') return !caps.isSafari && !caps.isIOS;
    return false;
  }

  if (container === CONTAINER_TYPE.MP4 || container === CONTAINER_TYPE.MOV) {
    if (codec === 'aac' || codec === 'mp3') return true;
    if (codec === 'flac') return Boolean(caps.mseFlacInMp4 || caps.isChromium || caps.isFirefox);
    if (codec === 'opus') return Boolean(caps.mseOpusInMp4);
    if (codec === 'ac3') return Boolean(caps.mseAc3InMp4);
    if (codec === 'eac3') return Boolean(caps.mseEac3InMp4);
    // PCM in MOV works natively on Safari, otherwise prefer hybrid MSE
    if (codec.startsWith('pcm-') && container === CONTAINER_TYPE.MOV && caps.isSafari) return true;
    return false;
  }

  if (container === CONTAINER_TYPE.OGG) {
    return (caps.isChromium || caps.isFirefox) && ['vorbis', 'opus', 'flac'].includes(codec);
  }

  return false;
}

function canDirectlyPlayVideoInContainer(container, videoTrack, caps, dvProfile) {
  if (!videoTrack) return true;
  if (isHi10pH264(videoTrack)) return false;
  const codec = videoTrack.codec;
  if (!codec) return false;

  // Profile 8.1 / 7 in MKV needs `hvc1` normalization in MSE
  if (container === CONTAINER_TYPE.MKV && (dvProfile === 7 || dvProfile === 8)) {
    return false;
  }

  if (container === CONTAINER_TYPE.MKV) {
    if (!caps.isChromium) return false;
    if (codec === 'hevc') {
      return Boolean(caps.mseVideo?.hevc || videoTrack.canDecodeWebCodecs);
    }
    return ['avc', 'vp9', 'vp8', 'av1'].includes(codec);
  }

  if (container === CONTAINER_TYPE.WEBM) {
    if (caps.isIOS) return false; // iOS Safari `<video>` does not play WebM reliably
    return ['vp8', 'vp9', 'av1'].includes(codec);
  }

  if (container === CONTAINER_TYPE.MP4 || container === CONTAINER_TYPE.MOV) {
    if (codec === 'avc') return true;
    if (codec === 'hevc') {
      return Boolean(caps.mseVideo?.hevc || caps.isSafari || caps.isIOS || videoTrack.canDecodeWebCodecs);
    }
    if (codec === 'vp9') return Boolean(caps.mseVideo?.vp9 || caps.isChromium || caps.isFirefox);
    if (codec === 'av1') return Boolean(caps.mseVideo?.av1 || videoTrack.canDecodeWebCodecs);
    return false;
  }

  return false;
}

/**
 * Build a Tier 2 (WebCodecs HW) or Tier 3 (WASM SW Video) PlaybackPlan with
 * lossless PCM AudioWorklet routing and optional Dolby Vision Profile 5 GPU tone-map.
 */
function buildCustomEnginePlan({
  tier,
  videoTrack,
  audioTrack,
  caps,
  wasmVideoCodec = null,
  reason,
  recommendedToneMap = TONE_MAP_MODE.AUTO,
  warningCode = null,
  warningMessage = null,
}) {
  let audioPipeline = AUDIO_PIPELINE.NONE;
  let requiresWasmAudioDecoder = null;
  let audioWorkletChannels = null;
  let effectiveWarningCode = warningCode;
  let effectiveWarningMessage = warningMessage;

  if (audioTrack) {
    const codec = audioTrack.codec || '';
    requiresWasmAudioDecoder = getWasmDecoderForCodec(codec);
    const decodableAudio = Boolean(
      requiresWasmAudioDecoder
      || codec.startsWith('pcm-')
      || ['aac', 'opus', 'mp3', 'vorbis', 'flac'].includes(codec),
    );
    if (decodableAudio) {
      audioPipeline = AUDIO_PIPELINE.AUDIOWORKLET_PCM;
      const srcChannels = audioTrack.channels || 2;
      audioWorkletChannels = srcChannels > 2 ? 2 : Math.max(1, srcChannels);
    } else {
      audioPipeline = AUDIO_PIPELINE.UNSUPPORTED;
      if (!effectiveWarningMessage) {
        effectiveWarningCode = ERROR_CODE.UNSUPPORTED_AUDIO_CODEC;
        effectiveWarningMessage = `Audio codec "${audioTrack.codec || audioTrack.internalCodecId || 'unknown'}" cannot be decoded on this browser — playing video without audio.`;
      }
    }
  }

  return {
    tier,
    videoPipeline: tier === PLAYBACK_TIER.WASM_SW_VIDEO
      ? VIDEO_PIPELINE.WASM_SW_DECODE
      : VIDEO_PIPELINE.WEBCODECS_HW,
    audioPipeline,
    videoTrackId: videoTrack?.id ?? null,
    audioTrackId: audioPipeline === AUDIO_PIPELINE.UNSUPPORTED ? null : (audioTrack?.id ?? null),
    videoMimeType: null,
    audioMimeType: null,
    audioTargetCodec: null,
    audioTargetChannels: audioWorkletChannels,
    audioTargetSampleRate: audioTrack?.sampleRate || 48000,
    audioTargetBitrate: null,
    useManagedMediaSource: false,
    requiresWasmAudioDecoder,
    requiresWasmAacEncoder: false,
    requiresWasmVideoDecoder: tier === PLAYBACK_TIER.WASM_SW_VIDEO ? wasmVideoCodec : null,
    gpuBackend: selectPreferredGpuBackend(caps),
    audioWorkletChannels,
    recommendedToneMap,
    reason,
    errorCode: null,
    userHint: effectiveWarningMessage,
    warningCode: effectiveWarningCode,
    warningMessage: effectiveWarningMessage,
  };
}

// ============================================================================
// Deterministic 4-Tier Playback Planner (`planPlayback`)
// ============================================================================

/**
 * Plan optimal 4-tier playback across:
 * - Tier 0: Direct native `<video>`
 * - Tier 1: Streaming fMP4 MSE / iOS ManagedMediaSource (with Hybrid WASM Audio)
 * - Tier 2: WebCodecs hardware video decode + GPU renderer + Lossless PCM AudioWorklet
 * - Tier 3: Multi-threaded SIMD LGPL WASM software video decode (Hi10P, HEVC, AV1, MPEG-2, VC-1, etc.)
 *
 * @param {import('../contracts.js').MediaProbeResult & { dolbyVision?: any }} probe
 * @param {Awaited<ReturnType<typeof detectBrowserCapabilities>>} caps
 * @param {{
 *   videoTrackId?: number | null,
 *   audioTrackId?: number | null,
 *   subtitleTrackId?: string | number | null,
 *   forceMse?: boolean,
 *   preferredEngine?: 'auto' | 'native' | 'webcodecs' | 'wasm'
 * }} [opts]
 * @returns {import('../contracts.js').PlaybackPlan & {
 *   errorCode?: string | null,
 *   warningCode?: string | null,
 *   warningMessage?: string | null,
 *   recommendedToneMap?: string
 * }}
 */
export function planPlayback(probe, caps, opts = {}) {
  const videoTracks = probe?.videoTracks || [];
  const audioTracks = probe?.audioTracks || [];

  const defaultVideo = videoTracks.find((t) => t.disposition?.default) || videoTracks[0] || null;
  const defaultAudio = audioTracks.find((t) => t.disposition?.default) || audioTracks[0] || null;

  const videoTrack = opts.videoTrackId != null
    ? (videoTracks.find((t) => t.id === opts.videoTrackId) || defaultVideo)
    : defaultVideo;
  const audioTrack = opts.audioTrackId != null
    ? (audioTracks.find((t) => t.id === opts.audioTrackId) || defaultAudio)
    : defaultAudio;

  const preferredEngine = opts.preferredEngine || 'auto';

  const isAlternateAudio = Boolean(
    audioTrack && audioTracks.length > 1 && audioTracks[0] && audioTrack.id !== audioTracks[0].id,
  );
  const isAlternateVideo = Boolean(
    videoTrack && videoTracks.length > 1 && videoTracks[0] && videoTrack.id !== videoTracks[0].id,
  );

  const hasMse = Boolean(caps?.mediaSource || caps?.managedMediaSource);
  const useManagedMediaSource = Boolean(caps?.managedMediaSource && (caps?.isIOS || !caps?.mediaSource));

  const hi10p = isHi10pH264(videoTrack);
  const wasmVideoCodec = resolveWasmVideoCodec(videoTrack);
  // Respect explicit capability flags so unit tests without WASM decoder flags preserve HEVC_UNSUPPORTED behavior
  const canUseWasmVideo = Boolean(
    wasmVideoCodec
    && (
      caps?.wasmVideoDecoder === true
      || (caps?.wasmVideoDecoder !== false && (caps?.wasmSimd === true || caps?.wasmThreads === true))
    ),
  );
  const canUseWebCodecsVideo = Boolean(
    videoTrack
    && !hi10p
    && caps?.webCodecsVideo
    && videoTrack.canDecodeWebCodecs,
  );

  // Dolby Vision inspection
  const dvInfo = probe?.dolbyVision || null;
  const { codecString: normalizedVideoCodec, normalizedFromDv, dvProfile } = normalizeVideoCodecForMse(
    videoTrack,
    dvInfo,
  );
  const recommendedToneMap = dvProfile === 5 ? TONE_MAP_MODE.DV_PROFILE5 : TONE_MAP_MODE.AUTO;

  let warningCode = null;
  let warningMessage = null;
  if (dvProfile === 5) {
    warningCode = 'DOLBY_VISION_PROFILE_5';
    warningMessage = 'Dolby Vision Profile 5 (IPTPQc0) detected without an HDR10/SDR base layer. Browsers cannot tonemap Profile 5 natively and will display purple/green colors; routing through GPU IPTPQc0 tone-mapping shader when available.';
  } else if (dvProfile === 7 && dvInfo?.elPresent) {
    warningCode = 'DOLBY_VISION_PROFILE_7_BASE_LAYER';
    warningMessage = 'Dolby Vision Profile 7 detected — playing the backward-compatible HDR10 base layer.';
  }

  // --------------------------------------------------------------------------
  // Explicit User Engine Mode Selection (`wasm` / `webcodecs`)
  // --------------------------------------------------------------------------
  if (preferredEngine === 'wasm' && videoTrack && wasmVideoCodec) {
    return buildCustomEnginePlan({
      tier: PLAYBACK_TIER.WASM_SW_VIDEO,
      videoTrack,
      audioTrack,
      caps,
      wasmVideoCodec,
      reason: hi10p ? 'h264-hi10p-wasm-sw' : 'user-preferred-wasm',
      recommendedToneMap,
      warningCode,
      warningMessage,
    });
  }

  if (preferredEngine === 'webcodecs' && videoTrack) {
    if (canUseWebCodecsVideo) {
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WEBCODECS_GPU,
        videoTrack,
        audioTrack,
        caps,
        reason: dvProfile === 5 ? 'dv-profile5-webcodecs-gpu' : 'user-preferred-webcodecs',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
    if (canUseWasmVideo) {
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WASM_SW_VIDEO,
        videoTrack,
        audioTrack,
        caps,
        wasmVideoCodec,
        reason: hi10p ? 'h264-hi10p-wasm-sw' : 'webcodecs-unavailable-wasm-fallback',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
  }

  // --------------------------------------------------------------------------
  // 10-bit H.264 Hi10P Routing (Hardware browser decoders cannot decode Hi10P)
  // --------------------------------------------------------------------------
  if (videoTrack && hi10p) {
    if (canUseWasmVideo) {
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WASM_SW_VIDEO,
        videoTrack,
        audioTrack,
        caps,
        wasmVideoCodec: 'h264',
        reason: 'h264-hi10p-wasm-sw',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
    return {
      tier: PLAYBACK_TIER.UNSUPPORTED,
      videoPipeline: VIDEO_PIPELINE.UNSUPPORTED,
      audioPipeline: audioTrack ? AUDIO_PIPELINE.UNSUPPORTED : AUDIO_PIPELINE.NONE,
      videoTrackId: videoTrack.id,
      audioTrackId: audioTrack?.id ?? null,
      videoMimeType: null,
      audioMimeType: null,
      audioTargetCodec: null,
      audioTargetChannels: null,
      audioTargetSampleRate: null,
      audioTargetBitrate: null,
      useManagedMediaSource,
      requiresWasmAudioDecoder: null,
      requiresWasmAacEncoder: false,
      requiresWasmVideoDecoder: null,
      gpuBackend: selectPreferredGpuBackend(caps),
      audioWorkletChannels: null,
      recommendedToneMap,
      reason: 'h264-hi10p-unsupported',
      errorCode: ERROR_CODE.UNSUPPORTED_VIDEO_CODEC,
      userHint: '10-bit H.264 (Hi10P) is not supported by hardware browser decoders and requires WebAssembly software decoding.',
      warningCode,
      warningMessage,
    };
  }

  // --------------------------------------------------------------------------
  // Dolby Vision Profile 5 Automatic GPU Tone-Mapping Route (Tier 2)
  // --------------------------------------------------------------------------
  if (dvProfile === 5 && preferredEngine !== 'native' && canUseWebCodecsVideo) {
    return buildCustomEnginePlan({
      tier: PLAYBACK_TIER.WEBCODECS_GPU,
      videoTrack,
      audioTrack,
      caps,
      reason: 'dv-profile5-webcodecs-gpu',
      recommendedToneMap: TONE_MAP_MODE.DV_PROFILE5,
      warningCode,
      warningMessage,
    });
  }

  // Video MSE check
  let videoMimeType = null;
  let videoSupportedInMse = true;
  if (videoTrack) {
    if (normalizedVideoCodec) {
      videoMimeType = `video/mp4; codecs="${normalizedVideoCodec}"`;
      videoSupportedInMse = canMsePlayMimeType(videoMimeType, caps);

      // Fallback probe for HEVC profiles (some platforms accept generic Main/Main10 string even if tier differs)
      if (!videoSupportedInMse && videoTrack.codec === 'hevc') {
        const hevcFallback = videoTrack.isHdr ? 'hvc1.2.4.L150.B0' : 'hvc1.1.6.L120.90';
        const fallbackMime = `video/mp4; codecs="${hevcFallback}"`;
        if (canMsePlayMimeType(fallbackMime, caps)) {
          videoMimeType = fallbackMime;
          videoSupportedInMse = true;
        }
      }
      // Fallback for AVC level variations
      if (!videoSupportedInMse && videoTrack.codec === 'avc') {
        const avcFallback = 'video/mp4; codecs="avc1.640028"';
        if (canMsePlayMimeType(avcFallback, caps)) {
          videoMimeType = avcFallback;
          videoSupportedInMse = true;
        }
      }
    } else {
      videoSupportedInMse = false;
    }
  }

  // Tier 2 WebCodecs -> Tier 3 WASM SW fallback when neither Tier 0 nor Tier 1 supports the video codec
  const container = probe?.container || CONTAINER_TYPE.UNKNOWN;
  const canDirectVideo = canDirectlyPlayVideoInContainer(container, videoTrack, caps, dvProfile);
  if (videoTrack && !videoSupportedInMse && !canDirectVideo) {
    if (preferredEngine !== 'native' && canUseWebCodecsVideo) {
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WEBCODECS_GPU,
        videoTrack,
        audioTrack,
        caps,
        reason: 'webcodecs-video-fallback',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
    if (preferredEngine !== 'native' && canUseWasmVideo) {
      const isHevc = videoTrack.codec === 'hevc';
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WASM_SW_VIDEO,
        videoTrack,
        audioTrack,
        caps,
        wasmVideoCodec,
        reason: isHevc ? 'hevc-wasm-sw-fallback' : 'wasm-sw-video-fallback',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
    if (!videoTrack.canDecodeWebCodecs) {
      const isHevc = videoTrack.codec === 'hevc';
      return {
        tier: PLAYBACK_TIER.UNSUPPORTED,
        videoPipeline: VIDEO_PIPELINE.UNSUPPORTED,
        audioPipeline: audioTrack ? AUDIO_PIPELINE.UNSUPPORTED : AUDIO_PIPELINE.NONE,
        videoTrackId: videoTrack.id,
        audioTrackId: audioTrack?.id ?? null,
        videoMimeType: null,
        audioMimeType: null,
        audioTargetCodec: null,
        audioTargetChannels: null,
        audioTargetSampleRate: null,
        audioTargetBitrate: null,
        useManagedMediaSource,
        requiresWasmAudioDecoder: null,
        requiresWasmAacEncoder: false,
        requiresWasmVideoDecoder: null,
        gpuBackend: selectPreferredGpuBackend(caps),
        audioWorkletChannels: null,
        recommendedToneMap,
        reason: isHevc ? 'hevc-no-hw-decoder' : 'unsupported-video-codec',
        errorCode: isHevc ? ERROR_CODE.HEVC_UNSUPPORTED : ERROR_CODE.UNSUPPORTED_VIDEO_CODEC,
        userHint: isHevc
          ? buildHevcUnsupportedHint(caps)
          : `Video codec "${videoTrack.codec || videoTrack.internalCodecId || 'unknown'}" is not supported by this browser.`,
        warningCode,
        warningMessage,
      };
    }
  }

  // Evaluate Tier 0 Direct `<video>` eligibility
  const requestedEmbeddedSubtitles = opts.subtitleTrackId != null;
  const directContainerSupported = [
    CONTAINER_TYPE.MP4,
    CONTAINER_TYPE.MOV,
    CONTAINER_TYPE.WEBM,
    CONTAINER_TYPE.OGG,
    ...(caps?.isChromium ? [CONTAINER_TYPE.MKV] : []),
  ].includes(container);

  const canDirectAudio = canDirectlyPlayAudioInContainer(container, audioTrack, caps);

  // NEVER stay in Tier 0 for Chrome MKV if audio is unsupported, or if forceMse / alternate track / embedded MKV subs requested
  const canUseDirectTier0 = Boolean(
    !opts.forceMse
    && !isAlternateAudio
    && !isAlternateVideo
    && !requestedEmbeddedSubtitles
    && !normalizedFromDv
    && directContainerSupported
    && canDirectVideo
    && canDirectAudio,
  );

  if (canUseDirectTier0) {
    return {
      tier: PLAYBACK_TIER.DIRECT,
      videoPipeline: videoTrack ? VIDEO_PIPELINE.NATIVE : VIDEO_PIPELINE.NONE,
      audioPipeline: audioTrack ? AUDIO_PIPELINE.NATIVE : AUDIO_PIPELINE.NONE,
      videoTrackId: videoTrack?.id ?? null,
      audioTrackId: audioTrack?.id ?? null,
      videoMimeType: null,
      audioMimeType: null,
      audioTargetCodec: null,
      audioTargetChannels: null,
      audioTargetSampleRate: null,
      audioTargetBitrate: null,
      useManagedMediaSource: false,
      requiresWasmAudioDecoder: null,
      requiresWasmAacEncoder: false,
      requiresWasmVideoDecoder: null,
      gpuBackend: selectPreferredGpuBackend(caps),
      audioWorkletChannels: null,
      recommendedToneMap,
      reason: 'direct-native',
      errorCode: null,
      userHint: warningMessage,
      warningCode,
      warningMessage,
    };
  }

  // Tier 1 Streaming fMP4 MSE / ManagedMediaSource
  if (!hasMse) {
    if (preferredEngine !== 'native' && canUseWebCodecsVideo) {
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WEBCODECS_GPU,
        videoTrack,
        audioTrack,
        caps,
        reason: 'mse-unavailable-webcodecs-fallback',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
    if (preferredEngine !== 'native' && canUseWasmVideo) {
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WASM_SW_VIDEO,
        videoTrack,
        audioTrack,
        caps,
        wasmVideoCodec,
        reason: 'mse-unavailable-wasm-fallback',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
    return {
      tier: PLAYBACK_TIER.UNSUPPORTED,
      videoPipeline: videoTrack ? VIDEO_PIPELINE.UNSUPPORTED : VIDEO_PIPELINE.NONE,
      audioPipeline: audioTrack ? AUDIO_PIPELINE.UNSUPPORTED : AUDIO_PIPELINE.NONE,
      videoTrackId: videoTrack?.id ?? null,
      audioTrackId: audioTrack?.id ?? null,
      videoMimeType: null,
      audioMimeType: null,
      audioTargetCodec: null,
      audioTargetChannels: null,
      audioTargetSampleRate: null,
      audioTargetBitrate: null,
      useManagedMediaSource: false,
      requiresWasmAudioDecoder: null,
      requiresWasmAacEncoder: false,
      requiresWasmVideoDecoder: null,
      gpuBackend: selectPreferredGpuBackend(caps),
      audioWorkletChannels: null,
      recommendedToneMap,
      reason: 'mse-unsupported',
      errorCode: ERROR_CODE.MSE_UNSUPPORTED,
      userHint: 'This browser does not support MediaSource Extensions (or ManagedMediaSource on iOS 17.1+) required to remux this container.',
      warningCode,
      warningMessage,
    };
  }

  if (videoTrack && !videoSupportedInMse) {
    if (preferredEngine !== 'native' && canUseWebCodecsVideo) {
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WEBCODECS_GPU,
        videoTrack,
        audioTrack,
        caps,
        reason: 'video-mse-unsupported-webcodecs-fallback',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
    if (preferredEngine !== 'native' && canUseWasmVideo) {
      const isHevc = videoTrack.codec === 'hevc';
      return buildCustomEnginePlan({
        tier: PLAYBACK_TIER.WASM_SW_VIDEO,
        videoTrack,
        audioTrack,
        caps,
        wasmVideoCodec,
        reason: isHevc ? 'hevc-wasm-sw-fallback' : 'video-mse-unsupported-wasm-fallback',
        recommendedToneMap,
        warningCode,
        warningMessage,
      });
    }
    const isHevc = videoTrack.codec === 'hevc';
    return {
      tier: PLAYBACK_TIER.UNSUPPORTED,
      videoPipeline: VIDEO_PIPELINE.UNSUPPORTED,
      audioPipeline: audioTrack ? AUDIO_PIPELINE.UNSUPPORTED : AUDIO_PIPELINE.NONE,
      videoTrackId: videoTrack.id,
      audioTrackId: audioTrack?.id ?? null,
      videoMimeType: null,
      audioMimeType: null,
      audioTargetCodec: null,
      audioTargetChannels: null,
      audioTargetSampleRate: null,
      audioTargetBitrate: null,
      useManagedMediaSource,
      requiresWasmAudioDecoder: null,
      requiresWasmAacEncoder: false,
      requiresWasmVideoDecoder: null,
      gpuBackend: selectPreferredGpuBackend(caps),
      audioWorkletChannels: null,
      recommendedToneMap,
      reason: isHevc ? 'hevc-no-hw-decoder' : 'video-mse-unsupported',
      errorCode: isHevc ? ERROR_CODE.HEVC_UNSUPPORTED : ERROR_CODE.UNSUPPORTED_VIDEO_CODEC,
      userHint: isHevc
        ? buildHevcUnsupportedHint(caps)
        : `Video codec "${videoTrack.codec || videoTrack.codecString || 'unknown'}" cannot be played in MSE on this browser.`,
      warningCode,
      warningMessage,
    };
  }

  // Plan Tier 1 Audio Pipeline (Pass-through Copy vs Single-Container fMP4 Hybrid Audio)
  let audioPipeline = AUDIO_PIPELINE.NONE;
  let audioMimeType = null;
  let audioTargetCodec = null;
  let audioTargetChannels = null;
  let audioTargetSampleRate = null;
  let audioTargetBitrate = null;
  let requiresWasmAudioDecoder = null;
  let requiresWasmAacEncoder = false;
  let reason = `${container}-fmp4-copy`;

  if (audioTrack) {
    const copyCheck = resolveAudioMp4CopyMime(audioTrack, caps);
    if (copyCheck.canCopy) {
      audioPipeline = AUDIO_PIPELINE.FMP4_COPY;
      audioMimeType = copyCheck.mimeType;
      reason = `${container}-fmp4-copy`;
    } else {
      // Hybrid Decode (WASM or WebCodecs/PCM) -> Single-container fMP4 re-encode
      const codec = audioTrack.codec || '';
      requiresWasmAudioDecoder = getWasmDecoderForCodec(codec);
      const decodableViaWebOrPcm = Boolean(
        requiresWasmAudioDecoder
        || codec.startsWith('pcm-')
        || ['aac', 'opus', 'mp3', 'vorbis', 'flac'].includes(codec),
      );

      if (!decodableViaWebOrPcm) {
        audioPipeline = AUDIO_PIPELINE.UNSUPPORTED;
        reason = 'unsupported-audio-codec';
      } else {
        // Priority order for single-container fMP4 live re-encoding:
        // 1. Native WebCodecs AudioEncoder AAC -> audio/mp4; codecs="mp4a.40.2"
        // 2. Native WebCodecs AudioEncoder Opus -> audio/mp4; codecs="opus"
        // 3. Lazy @mediabunny/aac-encoder WASM fallback -> audio/mp4; codecs="mp4a.40.2"
        if (caps?.audioEncoderAac && caps?.mseAacInMp4) {
          audioPipeline = AUDIO_PIPELINE.HYBRID_AAC;
          audioMimeType = 'audio/mp4; codecs="mp4a.40.2"';
          audioTargetCodec = 'aac';
          requiresWasmAacEncoder = false;
          reason = `hybrid-${codec || 'audio'}-to-aac`;
        } else if (caps?.audioEncoderOpus && caps?.mseOpusInMp4) {
          audioPipeline = AUDIO_PIPELINE.HYBRID_OPUS;
          audioMimeType = 'audio/mp4; codecs="opus"';
          audioTargetCodec = 'opus';
          requiresWasmAacEncoder = false;
          reason = `hybrid-${codec || 'audio'}-to-opus`;
        } else if (caps?.mseAacInMp4) {
          audioPipeline = AUDIO_PIPELINE.HYBRID_AAC;
          audioMimeType = 'audio/mp4; codecs="mp4a.40.2"';
          audioTargetCodec = 'aac';
          requiresWasmAacEncoder = true;
          reason = `hybrid-${codec || 'audio'}-to-wasm-aac`;
        } else {
          audioPipeline = AUDIO_PIPELINE.UNSUPPORTED;
          reason = 'no-hybrid-audio-encoder';
        }

        if (audioPipeline !== AUDIO_PIPELINE.UNSUPPORTED) {
          const srcChannels = audioTrack.channels || 2;
          // Downmix >2ch surround (5.1/7.1) via ITU-R BS.775 to stereo 2.0 for universal AAC/Opus encoder compatibility
          audioTargetChannels = srcChannels > 2 ? 2 : Math.max(1, srcChannels);
          audioTargetSampleRate = chooseTargetSampleRate(audioTrack.sampleRate, audioTargetCodec);
          audioTargetBitrate = audioTargetChannels > 2
            ? MSE_DEFAULTS.HYBRID_AUDIO_BITRATE_SURROUND
            : MSE_DEFAULTS.HYBRID_AUDIO_BITRATE_STEREO;
        }
      }
    }
  }

  // If audio-only file and audio is unsupported, fail cleanly
  if (!videoTrack && audioPipeline === AUDIO_PIPELINE.UNSUPPORTED) {
    return {
      tier: PLAYBACK_TIER.UNSUPPORTED,
      videoPipeline: VIDEO_PIPELINE.NONE,
      audioPipeline: AUDIO_PIPELINE.UNSUPPORTED,
      videoTrackId: null,
      audioTrackId: audioTrack?.id ?? null,
      videoMimeType: null,
      audioMimeType: null,
      audioTargetCodec: null,
      audioTargetChannels: null,
      audioTargetSampleRate: null,
      audioTargetBitrate: null,
      useManagedMediaSource,
      requiresWasmAudioDecoder,
      requiresWasmAacEncoder: false,
      reason: 'unsupported-audio-codec',
      errorCode: ERROR_CODE.UNSUPPORTED_AUDIO_CODEC,
      userHint: `Audio codec "${audioTrack?.codec || audioTrack?.internalCodecId || 'unknown'}" is not supported on this browser.`,
      warningCode,
      warningMessage,
    };
  }

  // If video is playable but audio track is unsupported, warn user and play video cleanly
  if (audioTrack && audioPipeline === AUDIO_PIPELINE.UNSUPPORTED && !warningMessage) {
    warningCode = ERROR_CODE.UNSUPPORTED_AUDIO_CODEC;
    warningMessage = `Audio codec "${audioTrack.codec || audioTrack.internalCodecId || 'unknown'}" cannot be decoded on this browser — playing video without audio.`;
  }

  if (normalizedFromDv && reason.endsWith('-copy')) {
    reason = `${container}-dv-base-layer-fmp4-copy`;
  }

  return {
    tier: PLAYBACK_TIER.MSE_REMUX,
    videoPipeline: videoTrack ? VIDEO_PIPELINE.FMP4_COPY : VIDEO_PIPELINE.NONE,
    audioPipeline,
    videoTrackId: videoTrack?.id ?? null,
    audioTrackId: audioPipeline === AUDIO_PIPELINE.UNSUPPORTED ? null : (audioTrack?.id ?? null),
    videoMimeType,
    audioMimeType: audioPipeline === AUDIO_PIPELINE.UNSUPPORTED ? null : audioMimeType,
    audioTargetCodec,
    audioTargetChannels,
    audioTargetSampleRate,
    audioTargetBitrate,
    useManagedMediaSource,
    requiresWasmAudioDecoder,
    requiresWasmAacEncoder,
    requiresWasmVideoDecoder: null,
    gpuBackend: selectPreferredGpuBackend(caps),
    audioWorkletChannels: null,
    recommendedToneMap,
    reason,
    errorCode: null,
    userHint: warningMessage,
    warningCode,
    warningMessage,
  };
}

/**
 * Enrich `MediaProbeResult.audioTracks` with browser-specific `canCopyToMp4` and
 * `needsWasmDecoder` flags once browser capabilities are known.
 *
 * @param {import('../contracts.js').AudioTrackInfo[]} audioTracks
 * @param {object} caps
 */
export function annotateAudioTracksForBrowser(audioTracks, caps) {
  if (!Array.isArray(audioTracks)) return [];
  return audioTracks.map((track) => {
    const copyCheck = resolveAudioMp4CopyMime(track, caps);
    const isWasmCodec = WASM_AUDIO_DECODER_CODECS.includes(track.codec || '');
    return {
      ...track,
      canCopyToMp4: copyCheck.canCopy,
      needsWasmDecoder: Boolean(isWasmCodec && !copyCheck.canCopy),
    };
  });
}
