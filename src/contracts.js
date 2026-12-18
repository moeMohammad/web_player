/**
 * Shared contracts, constants, message protocols, and JSDoc type definitions
 * for the near-native local media player (Wave 2 modules: media engine,
 * subtitle engine, playback controller, and UI bindings).
 *
 * Pure ESM with zero DOM dependencies so it can be imported identically
 * from main-thread modules, Web Workers, and Node.js unit tests.
 */

// ============================================================================
// Constants & Enums
// ============================================================================

export const PLAYBACK_TIER = Object.freeze({
  /** Tier 0: Direct native `<video src="blob:...">` playback (zero remux). */
  DIRECT: 'direct',
  /** Tier 1: Streaming fMP4 remux via MSE / ManagedMediaSource. */
  MSE_REMUX: 'mse-remux',
  /** Tier 2: WebCodecs hardware video decode + WebGPU/WebGL2 render + SAB AudioWorklet. */
  WEBCODECS_GPU: 'webcodecs-gpu',
  /** Tier 3: Multi-threaded SIMD LGPL WASM software video decode + GPU render + SAB AudioWorklet. */
  WASM_SW_VIDEO: 'wasm-sw-video',
  /** Cannot play via any tier; surface actionable hint to user. */
  UNSUPPORTED: 'unsupported',
});

export const VIDEO_PIPELINE = Object.freeze({
  /** Direct native `<video>` decode. */
  NATIVE: 'native',
  /** Zero-transcode fMP4 stream copy into video MSE SourceBuffer. */
  FMP4_COPY: 'fmp4-copy',
  /** Hardware-accelerated WebCodecs `VideoDecoder` feeding WebGPU/WebGL2 renderer. */
  WEBCODECS_HW: 'webcodecs-hw',
  /** Multi-threaded SIMD LGPL WASM software decoder (`@libmedia/avcodec`) feeding planar YUV to GPU. */
  WASM_SW_DECODE: 'wasm-sw-decode',
  /** No video track (audio-only media). */
  NONE: 'none',
  /** Video codec cannot be decoded on this browser/OS. */
  UNSUPPORTED: 'unsupported',
});

export const AUDIO_PIPELINE = Object.freeze({
  /** No audio track (video-only file). */
  NONE: 'none',
  /** Direct native `<video>` decode. */
  NATIVE: 'native',
  /** Zero-transcode fMP4 stream copy into audio MSE SourceBuffer. */
  FMP4_COPY: 'fmp4-copy',
  /** Hybrid decode (WebCodecs or @mediabunny/* WASM) -> AAC fMP4 SourceBuffer. */
  HYBRID_AAC: 'hybrid-aac',
  /** Hybrid decode (WebCodecs or @mediabunny/* WASM) -> Opus-in-fMP4 SourceBuffer. */
  HYBRID_OPUS: 'hybrid-opus',
  /** Decoded PCM ring buffer streamed via SharedArrayBuffer to an AudioWorkletProcessor (Tier 2/3). */
  AUDIOWORKLET_PCM: 'audioworklet-pcm',
  /** Audio track cannot be decoded or encoded on this browser. */
  UNSUPPORTED: 'unsupported',
});

export const GPU_BACKEND = Object.freeze({
  WEBGPU: 'webgpu',
  WEBGL2: 'webgl2',
  CANVAS2D: 'canvas2d',
  NONE: 'none',
});

export const TONE_MAP_MODE = Object.freeze({
  AUTO: 'auto',
  OFF: 'off',
  BT2390: 'bt2390',
  ACES: 'aces',
  REINHARD: 'reinhard',
  MOBIUS: 'mobius',
  DV_PROFILE5: 'dv-profile5',
});

export const ASPECT_MODE = Object.freeze({
  AUTO: 'auto',
  RATIO_16_9: '16:9',
  RATIO_21_9: '21:9',
  RATIO_4_3: '4:3',
  FILL: 'fill',
  COVER: 'cover',
});

/** Standard 10-band graphic equalizer center frequencies (Hz). */
export const EQ_BAND_FREQUENCIES = Object.freeze([
  32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000,
]);

/** 10-band graphic equalizer preset gain curves (dB per band). */
export const EQ_PRESETS = Object.freeze({
  flat: Object.freeze([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  cinema: Object.freeze([3.5, 3, 1.5, 0, -0.5, 0, 1.5, 2.5, 3, 2]),
  dialogue: Object.freeze([-3, -2, -1, 1, 3.5, 4.5, 4, 2, 0, -1]),
  bass: Object.freeze([6, 5.5, 4, 2, 0, 0, 0, 0.5, 1, 1]),
  treble: Object.freeze([0, 0, 0, 0, 0.5, 1.5, 3, 4.5, 5.5, 6]),
  night: Object.freeze([-5, -4, -2, 0, 2, 3, 2.5, 1, -1, -2]),
  custom: Object.freeze([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
});

/** Neutral default real-time video shader, HDR tone-mapping, and geometry parameters. */
export const DEFAULT_VIDEO_FILTERS = Object.freeze({
  brightness: 0,
  contrast: 1,
  saturation: 1,
  gamma: 1,
  hue: 0,
  temperature: 0,
  sharpen: 0,
  deband: false,
  toneMapMode: TONE_MAP_MODE.AUTO,
  hdrPeakNits: 1000,
  aspectMode: ASPECT_MODE.AUTO,
  zoom: 1,
  panX: 0,
  panY: 0,
  rotation: 0,
  flipH: false,
  flipV: false,
});

/** Neutral default WebAudio DSP & 10-band equalizer settings. */
export const DEFAULT_AUDIO_DSP = Object.freeze({
  boostPercent: 100,
  avSyncOffsetMs: 0,
  nightMode: false,
  dialogueBoost: false,
  monoDownmix: false,
  eqPreset: 'flat',
  eqBands: EQ_PRESETS.flat,
});

export const CONTAINER_TYPE = Object.freeze({
  MP4: 'mp4',
  MKV: 'mkv',
  WEBM: 'webm',
  MOV: 'mov',
  MPEG_TS: 'mpegts',
  OGG: 'ogg',
  UNKNOWN: 'unknown',
});

export const SUBTITLE_FORMAT = Object.freeze({
  SRT: 'srt',
  VTT: 'vtt',
  ASS: 'ass',
  SSA: 'ssa',
  PGS: 'pgs',
  VOBSUB: 'vobsub',
  TEXT: 'text',
  UNKNOWN: 'unknown',
});

export const SUBTITLE_RENDERER_MODE = Object.freeze({
  NONE: 'none',
  DOM: 'dom',
  JASSUB: 'jassub',
  PGS: 'pgs',
  VOBSUB: 'vobsub',
});

export const STATUS_LEVEL = Object.freeze({
  INFO: 'info',
  WARNING: 'warning',
  ERROR: 'error',
  SUCCESS: 'success',
});

export const ERROR_CODE = Object.freeze({
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  UNSUPPORTED_VIDEO_CODEC: 'UNSUPPORTED_VIDEO_CODEC',
  HEVC_UNSUPPORTED: 'HEVC_UNSUPPORTED',
  UNSUPPORTED_AUDIO_CODEC: 'UNSUPPORTED_AUDIO_CODEC',
  MSE_UNSUPPORTED: 'MSE_UNSUPPORTED',
  MSE_QUOTA_EXCEEDED: 'MSE_QUOTA_EXCEEDED',
  MSE_DECODE_ERROR: 'MSE_DECODE_ERROR',
  WEBCODECS_DECODE_ERROR: 'WEBCODECS_DECODE_ERROR',
  WASM_VIDEO_DECODE_ERROR: 'WASM_VIDEO_DECODE_ERROR',
  GPU_RENDER_ERROR: 'GPU_RENDER_ERROR',
  AUDIO_DECODE_ERROR: 'AUDIO_DECODE_ERROR',
  AUDIOWORKLET_ERROR: 'AUDIOWORKLET_ERROR',
  SUBTITLE_LOAD_ERROR: 'SUBTITLE_LOAD_ERROR',
  ABORTED: 'ABORTED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

/** Audio codecs backed by lazy-loaded `@mediabunny/*` WASM decoder extensions. */
export const WASM_AUDIO_DECODER_CODECS = Object.freeze([
  'ac3',
  'eac3',
  'dts',
  'truehd',
]);

/** Video codecs backed by lazy-loaded Tier 3 LGPL SIMD WASM decoders (`@libmedia/avcodec`). */
export const WASM_VIDEO_DECODER_CODECS = Object.freeze([
  'avc',
  'h264',
  'hevc',
  'av1',
  'mpeg2video',
  'mpeg4',
  'msmpeg4',
  'vc1',
  'wmv1',
  'wmv2',
  'wmv3',
  'vp8',
  'vp9',
  'vvc',
  'theora',
]);

/** Numeric FFmpeg `AVPixelFormat` IDs returned by Tier 3 `@libmedia/avcodec` `AVFrame.format`. */
export const SW_VIDEO_PIX_FMT = Object.freeze({
  YUV420P: 0,
  YUV422P: 4,
  YUV444P: 5,
  YUVJ420P: 12,
  YUVJ422P: 13,
  YUVJ444P: 14,
  NV12: 23,
  YUV420P10LE: 62,
  YUV422P10LE: 64,
  YUV444P10LE: 68,
  GBRP: 71,
  GBRP10LE: 75,
  YUV420P12LE: 123,
  P010LE: 158,
});

/** Video transfer functions indicating High Dynamic Range (HDR). */
export const HDR_TRANSFER_FUNCTIONS = Object.freeze(['pq', 'hlg']);

export const SUPPORTED_VIDEO_EXTENSIONS = Object.freeze([
  '.mp4',
  '.mkv',
  '.webm',
  '.m4v',
  '.mov',
  '.ts',
  '.m2ts',
  '.avi',
  '.flv',
  '.ogv',
]);

export const SUPPORTED_SUBTITLE_EXTENSIONS = Object.freeze([
  '.srt',
  '.vtt',
  '.ass',
  '.ssa',
  '.sup',
]);

/** Streaming MSE / buffer eviction / cache tuning defaults. */
export const MSE_DEFAULTS = Object.freeze({
  FRAGMENT_DURATION_SEC: 2,
  TARGET_BUFFER_AHEAD_SEC: 25,
  REBUFFER_THRESHOLD_SEC: 12,
  BACK_BUFFER_RETENTION_SEC: 15,
  /** Stay safely under Chromium's ~150 MiB SourceBuffer quota. */
  MAX_BUFFER_BYTES_DESKTOP: 96 * 1024 * 1024,
  /** Conservative ceiling for iOS Safari ManagedMediaSource. */
  MAX_BUFFER_BYTES_IOS: 40 * 1024 * 1024,
  HYBRID_AUDIO_BITRATE_STEREO: 192_000,
  HYBRID_AUDIO_BITRATE_SURROUND: 384_000,
  THUMBNAIL_WIDTH: 160,
  THUMBNAIL_HEIGHT: 90,
  /** Bounded LRU limit for decoded PGS ImageBitmaps (~15-30 MiB peak). */
  PGS_BITMAP_CACHE_LIMIT: 24,
});

/** localStorage persistence keys for user playback preferences. */
export const STORAGE_KEYS = Object.freeze({
  VOLUME: 'lmp.volume',
  MUTED: 'lmp.muted',
  PLAYBACK_RATE: 'lmp.playbackRate',
  AUDIO_BOOST: 'lmp.audioBoost',
  SUBTITLE_SCALE: 'lmp.subtitleScale',
  SUBTITLE_POSITION: 'lmp.subtitlePosition',
  SUBTITLE_DELAY_MS: 'lmp.subtitleDelayMs',
  VIDEO_FILTERS: 'lmp.videoFilters',
  AUDIO_DSP: 'lmp.audioDsp',
  PLAYLIST_LOOP: 'lmp.playlistLoop',
  PLAYLIST_SHUFFLE: 'lmp.playlistShuffle',
  RESUME_ENABLED: 'lmp.resumeEnabled',
  GPU_BACKEND_PREF: 'lmp.gpuBackendPref',
});

// ============================================================================
// Worker RPC Message Protocols
// ============================================================================

/** Main thread -> Media Engine Worker command types. */
export const MEDIA_WORKER_CMD = Object.freeze({
  PROBE: 'probe',
  START_STREAM: 'start-stream',
  PULL_SEGMENT: 'pull-segment',
  SEEK: 'seek',
  SWITCH_AUDIO: 'switch-audio',
  LOAD_SUBTITLE_TRACK: 'load-subtitle-track',
  SEEK_SUBTITLES: 'seek-subtitles',
  EXTRACT_FONTS: 'extract-fonts',
  REQUEST_THUMBNAIL: 'request-thumbnail',
  STOP: 'stop',
});

/** Media Engine Worker -> Main thread event types. */
export const MEDIA_WORKER_EVENT = Object.freeze({
  PROBE_RESULT: 'probe-result',
  INIT_SEGMENT: 'init-segment',
  MEDIA_SEGMENT: 'media-segment',
  STREAM_EOF: 'stream-eof',
  SUBTITLE_HEADER: 'subtitle-header',
  SUBTITLE_PACKET: 'subtitle-packet',
  SUBTITLE_COMPLETE: 'subtitle-complete',
  FONTS_RESULT: 'fonts-result',
  THUMBNAIL_RESULT: 'thumbnail-result',
  STATS: 'stats',
  STATUS: 'status',
  ERROR: 'error',
});

/** Main thread -> PGS Subtitle Worker command types. */
export const PGS_WORKER_CMD = Object.freeze({
  PARSE_SUP: 'parse-sup',
  PUSH_PACKET: 'push-packet',
  RENDER_AT: 'render-at',
  CLEAR: 'clear',
  DISPOSE: 'dispose',
});

/** PGS Subtitle Worker -> Main thread event types. */
export const PGS_WORKER_EVENT = Object.freeze({
  INDEX_UPDATED: 'index-updated',
  FRAME: 'frame',
  ERROR: 'error',
});

/** Main thread / Engine -> Tier 3 Software Video Decoder Worker command types. */
export const SW_VIDEO_CMD = Object.freeze({
  INIT: 'init',
  CONFIGURE: 'configure',
  DECODE: 'decode',
  FLUSH: 'flush',
  RESET: 'reset',
  SET_DISCARD: 'set-discard',
  CLOSE: 'close',
});

/** Tier 3 Software Video Decoder Worker -> Main thread / Engine event types. */
export const SW_VIDEO_EVENT = Object.freeze({
  READY: 'ready',
  CONFIGURED: 'configured',
  FRAME: 'frame',
  FLUSHED: 'flushed',
  STATS: 'stats',
  ERROR: 'error',
});

/** Internal player lifecycle / controller event names. */
export const PLAYER_EVENTS = Object.freeze({
  LOAD_START: 'load-start',
  PROBED: 'probed',
  READY: 'ready',
  TRACKS_CHANGED: 'tracks-changed',
  BUFFERING: 'buffering',
  STATS_UPDATE: 'stats-update',
  STATUS: 'status',
  ERROR: 'error',
  DISPOSED: 'disposed',
});

// ============================================================================
// JSDoc Type Definitions
// ============================================================================

/**
 * @typedef {Object} ColorSpaceInfo
 * @property {string | null} primaries - e.g. `'bt709'`, `'bt2020'`, `'smpte170m'`, or `null`
 * @property {string | null} transfer - e.g. `'bt709'`, `'pq'`, `'hlg'`, `'iec61966-2-1'`, or `null`
 * @property {string | null} matrix - e.g. `'bt709'`, `'bt2020-ncl'`, `'smpte170m'`, or `null`
 * @property {boolean | null} fullRange
 * @property {boolean} isHdr
 * @property {'sdr' | 'hdr10' | 'hlg' | 'dolby-vision'} hdrFormat
 */

/**
 * @typedef {Object} TrackDispositionInfo
 * @property {boolean} default
 * @property {boolean} primary
 * @property {boolean} forced
 * @property {boolean} original
 * @property {boolean} commentary
 * @property {boolean} hearingImpaired
 * @property {boolean} visuallyImpaired
 */

/**
 * @typedef {Object} VideoTrackInfo
 * @property {number} id - 1-based Mediabunny track ID
 * @property {number} number - 1-based video track index
 * @property {string | null} codec - Mediabunny normalized codec (`'avc'`, `'hevc'`, `'vp9'`, `'av1'`, `'vp8'`, `'prores'`, or `null`)
 * @property {string | number | null} internalCodecId - Container-native codec ID (e.g. `'V_MPEG4/ISO/AVC'`, `'V_MPEGH/ISO/HEVC'`, `'avc1'`)
 * @property {string | null} codecString - Full RFC 6381 codec parameter string (e.g. `'avc1.640028'`, `'hvc1.1.6.L150.B0'`, `'av01.0.08M.08'`)
 * @property {number} codedWidth
 * @property {number} codedHeight
 * @property {number} displayWidth
 * @property {number} displayHeight
 * @property {number} rotation - Clockwise rotation degrees (`0 | 90 | 180 | 270`)
 * @property {number | null} fps - Best-guess frame rate (may be `null` before packet inspection)
 * @property {number | null} bitrate - Bits per second from container metadata
 * @property {ColorSpaceInfo} colorSpace
 * @property {boolean} isHdr
 * @property {boolean} canDecodeWebCodecs
 * @property {string} language - ISO 639-2/T language code (e.g. `'eng'`, `'jpn'`, `'und'`)
 * @property {string | null} name
 * @property {TrackDispositionInfo} disposition
 */

/**
 * @typedef {Object} AudioTrackInfo
 * @property {number} id - 1-based Mediabunny track ID
 * @property {number} number - 1-based audio track index
 * @property {string | null} codec - Mediabunny normalized codec (`'aac'`, `'opus'`, `'mp3'`, `'vorbis'`, `'flac'`, `'ac3'`, `'eac3'`, `'dts'`, `'truehd'`, `'pcm-*'`, or `null`)
 * @property {string | number | null} internalCodecId - Container-native codec ID (e.g. `'A_EAC3'`, `'A_DTS'`, `'A_TRUEHD'`, `'mp4a'`)
 * @property {string | null} codecString - RFC 6381 codec string (e.g. `'mp4a.40.2'`, `'opus'`, `'ac-3'`, `'ec-3'`, `'dtsc'`, `'mlpa'`)
 * @property {number} channels
 * @property {number} sampleRate
 * @property {number | null} bitrate
 * @property {string} language - ISO 639-2/T language code (`'und'` if unknown)
 * @property {string | null} name
 * @property {string} label - Pre-formatted UI label
 * @property {TrackDispositionInfo} disposition
 * @property {boolean} needsWasmDecoder - True for AC-3/E-AC-3/DTS/TrueHD when browser lacks native decode
 * @property {boolean} canCopyToMp4 - True if codec can be stream-copied directly into fMP4 MSE on this browser
 */

/**
 * @typedef {Object} SubtitleContentEncoding
 * @property {'zlib' | 'header-stripping' | 'none'} type
 * @property {Uint8Array | null} [headerBytes] - Stripped prefix bytes for Matroska header-stripping compression
 */

/**
 * @typedef {Object} SubtitleTrackInfo
 * @property {string} id - Unique track identifier (e.g. `'mkv-3'` or `'ext-1'`)
 * @property {number | null} trackNumber - Container TrackNumber for embedded MKV/MP4 tracks (`null` for external)
 * @property {string | null} uid - Container TrackUID as string, if present
 * @property {'embedded' | 'external'} source
 * @property {string} format - One of `SUBTITLE_FORMAT` values
 * @property {string | null} codecId - Raw container CodecID (e.g. `'S_TEXT/ASS'`, `'S_TEXT/UTF8'`, `'S_HDMV/PGS'`)
 * @property {string} language - ISO 639-2/BCP-47 language tag (`'und'` if unknown)
 * @property {string | null} name
 * @property {string} label - Pre-formatted UI label
 * @property {boolean} isBitmap - True for PGS / VobSub
 * @property {Uint8Array | string | null} codecPrivate - ASS header (`[Script Info]...[V4+ Styles]`) or VobSub palette
 * @property {SubtitleContentEncoding | null} contentEncoding - MKV ContentCompression info (zlib / header stripping)
 * @property {TrackDispositionInfo} disposition
 * @property {File | null} [externalFile] - Backing File object when `source === 'external'`
 */

/**
 * @typedef {Object} FontAttachment
 * @property {string} name - Filename (e.g. `'GandhiSans-Regular.ttf'`)
 * @property {string} mimeType - MIME type (e.g. `'font/ttf'`, `'application/x-truetype-font'`)
 * @property {Uint8Array} data - Raw font binary
 * @property {string} [uid] - Matroska FileUID string
 */

/**
 * @typedef {Object} ChapterInfo
 * @property {string} id
 * @property {string} title
 * @property {number} startTime - Chapter start time in seconds
 * @property {number | null} endTime - Chapter end time in seconds (`null` if inferred from next chapter/duration)
 */

/**
 * @typedef {Object} MediaProbeResult
 * @property {string} fileName
 * @property {number} fileSize
 * @property {string} container - One of `CONTAINER_TYPE` values
 * @property {string | null} mimeType - Container + codec MIME type from Mediabunny
 * @property {number} duration - Total duration in seconds (`0` if unknown)
 * @property {number} startTime - Earliest media presentation timestamp in seconds
 * @property {VideoTrackInfo[]} videoTracks
 * @property {AudioTrackInfo[]} audioTracks
 * @property {SubtitleTrackInfo[]} subtitleTracks
 * @property {ChapterInfo[]} chapters
 * @property {boolean} hasFontAttachments
 * @property {number} fontAttachmentCount
 * @property {string | null} title - Movie/media title metadata tag
 * @property {number} probeTimeMs - Wall-clock duration of probe in milliseconds
 * @property {boolean} hasCues - True if random-access index (MKV Cues / MP4 stss) is present
 */

/**
 * @typedef {Object} BrowserCapabilities
 * @property {boolean} mediaSource - Standard `window.MediaSource` available
 * @property {boolean} managedMediaSource - Apple `window.ManagedMediaSource` available (iOS Safari 17.1+)
 * @property {boolean} webCodecsVideo - `VideoDecoder` available
 * @property {boolean} webCodecsAudio - `AudioDecoder` + `AudioEncoder` available
 * @property {boolean} audioEncoderAac - Native WebCodecs `AudioEncoder` supports `mp4a.40.2`
 * @property {boolean} audioEncoderOpus - Native WebCodecs `AudioEncoder` supports `opus`
 * @property {boolean} mseOpusInMp4 - MSE supports `audio/mp4; codecs="opus"`
 * @property {boolean} mseAacInMp4 - MSE supports `audio/mp4; codecs="mp4a.40.2"`
 * @property {boolean} mseFlacInMp4 - MSE supports `audio/mp4; codecs="flac"`
 * @property {boolean} mseAc3InMp4 - MSE supports `audio/mp4; codecs="ac-3"`
 * @property {boolean} mseEac3InMp4 - MSE supports `audio/mp4; codecs="ec-3"`
 * @property {boolean} offscreenCanvas
 * @property {boolean} requestVideoFrameCallback
 * @property {boolean} crossOriginIsolated
 * @property {boolean} [webGpu] - `navigator.gpu` WebGPU adapter available
 * @property {boolean} [webGl2] - WebGL2 rendering context available
 * @property {boolean} [audioWorklet] - `AudioContext.prototype.audioWorklet` available
 * @property {boolean} [sharedArrayBuffer] - `SharedArrayBuffer` usable for SAB AudioWorklet & WASM pthreads
 * @property {boolean} [wasmSimd] - WebAssembly 128-bit SIMD instructions supported
 * @property {boolean} [fileHandling] - PWA `window.launchQueue` OS file handler API available
 * @property {boolean} isIOS
 * @property {boolean} isSafari
 * @property {boolean} isFirefox
 * @property {boolean} isChromium
 */

/**
 * @typedef {Object} PlaybackPlan
 * @property {string} tier - One of `PLAYBACK_TIER` values
 * @property {string} videoPipeline - One of `VIDEO_PIPELINE` values
 * @property {string} audioPipeline - One of `AUDIO_PIPELINE` values
 * @property {number | null} videoTrackId - Selected Mediabunny video track ID
 * @property {number | null} audioTrackId - Selected Mediabunny audio track ID
 * @property {string | null} videoMimeType - MSE SourceBuffer MIME type for video (e.g. `'video/mp4; codecs="hvc1.1.6.L150.B0"'`)
 * @property {string | null} audioMimeType - MSE SourceBuffer MIME type for audio (e.g. `'audio/mp4; codecs="mp4a.40.2"'` or `'audio/mp4; codecs="opus"'`)
 * @property {'aac' | 'opus' | null} audioTargetCodec - Target codec when hybrid audio re-encoding is active
 * @property {number | null} audioTargetChannels - Target channel count (e.g. 2 for stereo downmix or source channels)
 * @property {number | null} audioTargetSampleRate - Target sample rate (e.g. 48000)
 * @property {number | null} audioTargetBitrate - Target bitrate in bps
 * @property {boolean} useManagedMediaSource - True on iOS Safari when using ManagedMediaSource
 * @property {string | null} requiresWasmAudioDecoder - `'ac3' | 'dts' | 'truehd' | null`
 * @property {boolean} requiresWasmAacEncoder - True when `@mediabunny/aac-encoder` must be loaded
 * @property {string | null} [requiresWasmVideoDecoder] - Tier 3 codec key (e.g. `'h264'`, `'hevc'`, `'av1'`, `'mpeg2video'`, `'mpeg4'`, `'vc1'`) or `null`
 * @property {string} [gpuBackend] - Preferred `GPU_BACKEND` value for Tier 2/3 or GPU shader pass
 * @property {number | null} [audioWorkletChannels] - Output channel count for SAB `AudioWorklet` PCM pipeline
 * @property {string} reason - Machine-readable routing reason (e.g. `'direct-native'`, `'mkv-fmp4-copy'`, `'hybrid-dts-to-opus'`, `'hevc-no-hw-decoder'`)
 * @property {string | null} userHint - Optional user-facing hint (e.g. Windows HEVC Video Extensions instructions)
 */

/**
 * @typedef {Object} SubtitlePacket
 * @property {string} trackId
 * @property {string} format - One of `SUBTITLE_FORMAT` values
 * @property {number} pts - Presentation timestamp in seconds
 * @property {number} duration - Cue duration in seconds (`0` if unspecified / until next cue, e.g. PGS)
 * @property {Uint8Array | string} data - Raw binary bytes (PGS/VobSub) or UTF-8 dialogue line/payload
 * @property {number} [readOrder] - Matroska ASS ReadOrder prefix if parsed
 * @property {number} generation - Seek/load generation token to drop stale packets
 */

/**
 * @typedef {Object} TextSubtitleCue
 * @property {number} startTime - Start time in seconds
 * @property {number} endTime - End time in seconds
 * @property {string} text - Cue text (newlines preserved)
 * @property {string} [style] - Optional cue style/alignment hint
 */

/**
 * @typedef {Object} PgsRenderedFrame
 * @property {number} timestamp - Presentation timestamp in seconds
 * @property {ImageBitmap | null} bitmap - Decoded RGBA bitmap (`null` clears the canvas)
 * @property {number} x - Composition X offset in screen coordinates
 * @property {number} y - Composition Y offset in screen coordinates
 * @property {number} width - Bitmap width in pixels
 * @property {number} height - Bitmap height in pixels
 * @property {number} screenWidth - PGS video descriptor width (e.g. 1920)
 * @property {number} screenHeight - PGS video descriptor height (e.g. 1080)
 */

/**
 * @typedef {Object} EngineStats
 * @property {string} tier - Human-readable tier label (maps to `#stats-tier`)
 * @property {string} container - Container format (e.g. `'MKV'`, `'MP4'`)
 * @property {string} videoCodec - Display codec + profile string (maps to `#stats-codec`)
 * @property {string} decodeMode - Decode/pipeline mode (e.g. `'Hardware (MSE Copy)'`, maps to `#stats-decode`)
 * @property {string} resolution - Resolution + FPS + HDR string (e.g. `'3840x2160 @ 23.976 fps (HDR10)'`, maps to `#stats-resolution`)
 * @property {number} droppedFrames - Dropped video frames from `getVideoPlaybackQuality()`
 * @property {number} totalFrames - Total video frames from `getVideoPlaybackQuality()`
 * @property {number} bufferAheadSec - Buffered seconds ahead of `currentTime`
 * @property {number} bufferedBytes - Estimated MSE SourceBuffer bytes currently retained
 * @property {string} audioPipeline - Audio codec & pipeline summary (maps to `#stats-audio`)
 * @property {string} subtitleStatus - Active subtitle track & renderer summary (maps to `#stats-subtitle`)
 * @property {number} playbackRate
 * @property {number} audioBoost - Gain multiplier (`1.0` = 100%, up to `3.0` = 300%)
 * @property {boolean} crossOriginIsolated
 * @property {boolean} managedMediaSource
 * @property {string} [gpuBackend] - Active `GPU_BACKEND` (`'webgpu'`, `'webgl2'`, `'canvas2d'`, `'none'`)
 * @property {number} [wasmThreads] - Active Tier 3 WASM pthread count (`0` when inactive)
 */

/**
 * @typedef {Object} VideoFilterSettings
 * @property {number} brightness - Additive luma offset (`-1.0` to `+1.0`, neutral `0`)
 * @property {number} contrast - Contrast multiplier (`0.0` to `2.0`, neutral `1`)
 * @property {number} saturation - Chroma saturation multiplier (`0.0` to `2.0`, neutral `1`)
 * @property {number} gamma - Gamma curve exponent (`0.2` to `3.0`, neutral `1`)
 * @property {number} hue - Hue rotation in degrees (`-180` to `+180`, neutral `0`)
 * @property {number} temperature - Color temperature shift (`-1.0` cool to `+1.0` warm, neutral `0`)
 * @property {number} sharpen - Contrast-Adaptive Sharpening strength (`0.0` to `1.0`, neutral `0`)
 * @property {boolean} deband - Enable 8-bit/10-bit gradient debanding shader pass
 * @property {string} toneMapMode - One of `TONE_MAP_MODE` values (`'auto'` = neutral)
 * @property {number} hdrPeakNits - Reference HDR content peak luminance in nits (default `1000`)
 * @property {string} aspectMode - One of `ASPECT_MODE` values (`'auto'` = neutral)
 * @property {number} zoom - Viewport zoom multiplier (`1` = 100%)
 * @property {number} panX - Horizontal pan offset (neutral `0`)
 * @property {number} panY - Vertical pan offset (neutral `0`)
 * @property {number} rotation - Clockwise user rotation in degrees (`0 | 90 | 180 | 270`, neutral `0`)
 * @property {boolean} flipH - Mirror horizontally
 * @property {boolean} flipV - Mirror vertically
 */

/**
 * @typedef {Object} AudioDspSettings
 * @property {number} boostPercent - Master gain percentage (`0` to `300`, neutral `100`)
 * @property {number} avSyncOffsetMs - Audio-vs-video sync offset in milliseconds (neutral `0`)
 * @property {boolean} nightMode - Dynamic range compression for late-night listening
 * @property {boolean} dialogueBoost - Center-channel / vocal clarity boost
 * @property {boolean} monoDownmix - Downmix stereo/surround output to mono
 * @property {string} eqPreset - Active preset key from `EQ_PRESETS` (`'flat'` = neutral)
 * @property {readonly number[] | number[]} eqBands - 10-band gain array in dB aligned with `EQ_BAND_FREQUENCIES`
 */

/**
 * @typedef {Object} DecodedYuvFrame
 * @property {number} width - Visible frame width in pixels
 * @property {number} height - Visible frame height in pixels
 * @property {number} format - Numeric `SW_VIDEO_PIX_FMT` (`AVPixelFormat`) value
 * @property {number} bitDepth - Sample bit depth (`8`, `10`, or `12`)
 * @property {number} ptsUs - Presentation timestamp in microseconds
 * @property {number} durationUs - Frame duration in microseconds
 * @property {Uint8Array[]} planes - Owned plane buffers `[Y, U, V]` (transferred out of worker)
 * @property {number[]} linesize - Row stride in bytes per plane `[strideY, strideU, strideV]`
 * @property {number} colorPrimaries - FFmpeg `AVColorPrimaries` integer
 * @property {number} colorTrc - FFmpeg `AVColorTransferCharacteristic` integer
 * @property {number} colorSpace - FFmpeg `AVColorSpace` integer
 * @property {number} colorRange - FFmpeg `AVColorRange` integer (`1` = limited, `2` = full)
 */

/**
 * @typedef {Object} PlaylistItem
 * @property {string} id - Stable unique playlist item identifier
 * @property {string} name - Display filename or media title
 * @property {number} size - File size in bytes (`0` if unknown)
 * @property {string} [type] - MIME type if known
 * @property {number | null} [duration] - Known duration in seconds (`null` until probed)
 * @property {File | null} [file] - Backing `File` instance when loaded in-session
 * @property {FileSystemFileHandle | null} [fileHandle] - Optional File System Access API / PWA `launchQueue` handle
 * @property {number} addedAt - Epoch timestamp (ms) when queued
 * @property {number} [lastPositionSec] - Last saved playback position in seconds
 * @property {boolean} [completed] - True once item reached end threshold
 * @property {string | null} [thumbnailUrl] - Optional cached thumbnail object/data URL
 * @property {File[]} [subtitleFiles] - Companion external subtitle files auto-matched to this item
 */

/**
 * @typedef {Object} ResumeRecord
 * @property {string} fingerprint - Deterministic media fingerprint (e.g. `${fileName}:${fileSize}` or header hash)
 * @property {string} fileName - Original filename
 * @property {number} fileSize - File size in bytes
 * @property {number} positionSec - Saved playback timestamp in seconds
 * @property {number} durationSec - Total media duration in seconds
 * @property {number | null} [audioTrackId] - Last selected audio track ID
 * @property {string | null} [subtitleTrackId] - Last selected subtitle track ID
 * @property {number} [subtitleDelayMs] - Last subtitle delay offset in milliseconds
 * @property {number} [playbackRate] - Last playback speed multiplier
 * @property {number} updatedAt - Epoch timestamp (ms) of last persistence write
 * @property {boolean} [completed] - True if playback reached completion threshold
 */

// ============================================================================
// Pure Helper Functions
// ============================================================================

/**
 * Create a default TrackDispositionInfo object with optional overrides.
 * @param {Partial<TrackDispositionInfo>} [overrides]
 * @returns {TrackDispositionInfo}
 */
export function createDefaultDisposition(overrides = {}) {
  return {
    default: false,
    primary: false,
    forced: false,
    original: false,
    commentary: false,
    hearingImpaired: false,
    visuallyImpaired: false,
    ...overrides,
  };
}

/**
 * Create a mutable copy of `DEFAULT_VIDEO_FILTERS` with optional overrides.
 * @param {Partial<VideoFilterSettings>} [overrides]
 * @returns {VideoFilterSettings}
 */
export function createDefaultVideoFilters(overrides = {}) {
  return {
    ...DEFAULT_VIDEO_FILTERS,
    ...overrides,
  };
}

/**
 * Return `true` if `filters` is absent or every video filter, tone-map mode,
 * and geometry transform is at its neutral default value.
 * @param {Partial<VideoFilterSettings> | null | undefined} filters
 * @returns {boolean}
 */
export function areVideoFiltersNeutral(filters) {
  if (!filters || typeof filters !== 'object') {
    return true;
  }

  const EPS = 1e-4;
  const approx = (actual, expected) => (
    actual === undefined
    || actual === null
    || (Number.isFinite(actual) && Math.abs(actual - expected) < EPS)
  );

  const normRotation = filters.rotation === undefined || filters.rotation === null
    ? 0
    : ((filters.rotation % 360) + 360) % 360;

  return (
    approx(filters.brightness, DEFAULT_VIDEO_FILTERS.brightness)
    && approx(filters.contrast, DEFAULT_VIDEO_FILTERS.contrast)
    && approx(filters.saturation, DEFAULT_VIDEO_FILTERS.saturation)
    && approx(filters.gamma, DEFAULT_VIDEO_FILTERS.gamma)
    && approx(filters.hue, DEFAULT_VIDEO_FILTERS.hue)
    && approx(filters.temperature, DEFAULT_VIDEO_FILTERS.temperature)
    && approx(filters.sharpen, DEFAULT_VIDEO_FILTERS.sharpen)
    && !filters.deband
    && (filters.toneMapMode === undefined || filters.toneMapMode === null || filters.toneMapMode === DEFAULT_VIDEO_FILTERS.toneMapMode)
    && approx(filters.hdrPeakNits, DEFAULT_VIDEO_FILTERS.hdrPeakNits)
    && (filters.aspectMode === undefined || filters.aspectMode === null || filters.aspectMode === DEFAULT_VIDEO_FILTERS.aspectMode)
    && approx(filters.zoom, DEFAULT_VIDEO_FILTERS.zoom)
    && approx(filters.panX, DEFAULT_VIDEO_FILTERS.panX)
    && approx(filters.panY, DEFAULT_VIDEO_FILTERS.panY)
    && Math.abs(normRotation) < EPS
    && !filters.flipH
    && !filters.flipV
  );
}

/**
 * Create a mutable copy of `DEFAULT_AUDIO_DSP` with optional overrides.
 * @param {Partial<AudioDspSettings>} [overrides]
 * @returns {AudioDspSettings}
 */
export function createDefaultAudioDsp(overrides = {}) {
  const eqBands = Array.isArray(overrides.eqBands)
    ? overrides.eqBands.slice(0, EQ_BAND_FREQUENCIES.length)
    : [...DEFAULT_AUDIO_DSP.eqBands];
  while (eqBands.length < EQ_BAND_FREQUENCIES.length) {
    eqBands.push(0);
  }
  return {
    ...DEFAULT_AUDIO_DSP,
    ...overrides,
    eqBands,
  };
}

/**
 * Return `true` if `dsp` is absent or every audio DSP parameter and EQ band
 * is at its neutral default value (unity gain, 0 ms offset, flat 0 dB EQ).
 * @param {Partial<AudioDspSettings> | null | undefined} dsp
 * @returns {boolean}
 */
export function isAudioDspNeutral(dsp) {
  if (!dsp || typeof dsp !== 'object') {
    return true;
  }

  const EPS = 1e-4;
  const approx = (actual, expected) => (
    actual === undefined
    || actual === null
    || (Number.isFinite(actual) && Math.abs(actual - expected) < EPS)
  );

  if (
    !approx(dsp.boostPercent, DEFAULT_AUDIO_DSP.boostPercent)
    || !approx(dsp.avSyncOffsetMs, DEFAULT_AUDIO_DSP.avSyncOffsetMs)
    || Boolean(dsp.nightMode)
    || Boolean(dsp.dialogueBoost)
    || Boolean(dsp.monoDownmix)
  ) {
    return false;
  }

  if (
    dsp.eqPreset !== undefined
    && dsp.eqPreset !== null
    && dsp.eqPreset !== DEFAULT_AUDIO_DSP.eqPreset
    && dsp.eqPreset !== 'custom'
  ) {
    return false;
  }

  if (Array.isArray(dsp.eqBands)) {
    for (let i = 0; i < dsp.eqBands.length; i++) {
      const gain = dsp.eqBands[i];
      if (!Number.isFinite(gain) || Math.abs(gain) >= EPS) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Map a Matroska CodecID, MP4 handler/box ID, or file extension to `SUBTITLE_FORMAT`.
 * @param {string | null | undefined} codecOrExt
 * @returns {string}
 */
export function normalizeSubtitleFormat(codecOrExt) {
  if (!codecOrExt || typeof codecOrExt !== 'string') {
    return SUBTITLE_FORMAT.UNKNOWN;
  }

  const normalized = codecOrExt.trim().toLowerCase();

  if (normalized === 's_text/ass' || normalized === '.ass' || normalized === 'ass') {
    return SUBTITLE_FORMAT.ASS;
  }
  if (normalized === 's_text/ssa' || normalized === '.ssa' || normalized === 'ssa') {
    return SUBTITLE_FORMAT.SSA;
  }
  if (
    normalized === 's_text/utf8'
    || normalized === 's_text/ascii'
    || normalized === 'subrip'
    || normalized === '.srt'
    || normalized === 'srt'
  ) {
    return SUBTITLE_FORMAT.SRT;
  }
  if (
    normalized === 's_text/webvtt'
    || normalized === 'd_webvtt/subtitles'
    || normalized === 'd_webvtt/captions'
    || normalized === 'webvtt'
    || normalized === '.vtt'
    || normalized === 'vtt'
  ) {
    return SUBTITLE_FORMAT.VTT;
  }
  if (
    normalized === 's_hdmv/pgs'
    || normalized === 'hdmv_pgs_subtitle'
    || normalized === 'pgssub'
    || normalized === '.sup'
    || normalized === 'pgs'
  ) {
    return SUBTITLE_FORMAT.PGS;
  }
  if (
    normalized === 's_vobsub'
    || normalized === 'dvd_subtitle'
    || normalized === 'dvdsub'
    || normalized === 'vobsub'
  ) {
    return SUBTITLE_FORMAT.VOBSUB;
  }
  if (normalized === 'tx3g' || normalized === 'mov_text' || normalized === 'text') {
    return SUBTITLE_FORMAT.TEXT;
  }

  return SUBTITLE_FORMAT.UNKNOWN;
}

/**
 * Returns `true` if the subtitle format is bitmap-based (PGS or VobSub).
 * @param {string} format
 * @returns {boolean}
 */
export function isBitmapSubtitleFormat(format) {
  return format === SUBTITLE_FORMAT.PGS || format === SUBTITLE_FORMAT.VOBSUB;
}

/**
 * Check whether a filename has a supported video container extension.
 * @param {string | null | undefined} fileName
 * @returns {boolean}
 */
export function isSupportedVideoFileName(fileName) {
  if (!fileName || typeof fileName !== 'string') return false;
  const lower = fileName.toLowerCase();
  return SUPPORTED_VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Check whether a filename has a supported external subtitle extension.
 * @param {string | null | undefined} fileName
 * @returns {boolean}
 */
export function isSupportedSubtitleFileName(fileName) {
  if (!fileName || typeof fileName !== 'string') return false;
  const lower = fileName.toLowerCase();
  return SUPPORTED_SUBTITLE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Format channel count into standard surround notation (e.g. 6 -> '5.1', 8 -> '7.1').
 * @param {number | null | undefined} channels
 * @returns {string}
 */
export function formatChannelLayout(channels) {
  if (!Number.isFinite(channels) || channels <= 0) return '';
  switch (channels) {
    case 1: return 'Mono';
    case 2: return '2.0';
    case 6: return '5.1';
    case 8: return '7.1';
    default: return `${channels}ch`;
  }
}

/**
 * Format a clean human-readable label for an audio or subtitle track selector option.
 * @param {{ name?: string | null, language?: string | null, codec?: string | null, format?: string | null, channels?: number | null, disposition?: Partial<TrackDispositionInfo> | null }} track
 * @param {number} index - 0-based display index
 * @returns {string}
 */
export function formatTrackLabel(track, index) {
  const parts = [];
  const lang = track.language && track.language !== 'und' ? track.language.toUpperCase() : null;

  if (track.name) {
    parts.push(track.name);
    if (lang && !track.name.toUpperCase().includes(lang)) {
      parts.push(`[${lang}]`);
    }
  } else if (lang) {
    parts.push(lang);
  } else {
    parts.push(`Track ${index + 1}`);
  }

  const codecTag = (track.codec || track.format || '').toUpperCase();
  const layout = formatChannelLayout(track.channels);
  const tech = [codecTag, layout].filter(Boolean).join(' ');
  if (tech) {
    parts.push(`(${tech})`);
  }

  const flags = [];
  if (track.disposition?.default) flags.push('Default');
  if (track.disposition?.forced) flags.push('Forced');
  if (track.disposition?.commentary) flags.push('Commentary');
  if (track.disposition?.hearingImpaired) flags.push('SDH');
  if (flags.length > 0) {
    parts.push(`[${flags.join(', ')}]`);
  }

  return parts.join(' ');
}

/**
 * Format playback time in seconds as `M:SS` or `H:MM:SS`.
 * Safely guards against `NaN`, `Infinity`, and negative numbers.
 * @param {number} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '0:00';
  }

  const totalSec = Math.floor(seconds);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
