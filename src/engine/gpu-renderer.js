/**
 * Dual-backend GPU video rendering engine (WebGPU primary + mandatory WebGL2 fallback
 * + graceful Canvas2D last-resort) with mpv/IINA-class post-processing:
 *
 * - Zero-copy WebGPU `importExternalTexture` for hardware `VideoFrame` / `<video>`
 * - Direct 3-plane & 2-plane 8-bit/10-bit/12-bit planar YUV & GBRP texture uploads
 *   (10/12-bit planes packed safely into `rg8unorm`/`RG8` without optional `r16unorm`)
 * - Extended HDR WebGPU canvas configuration (`rgba16float` + `toneMapping: 'extended'`)
 * - ITU-R BT.2390-9, ACES Filmic, Extended Reinhard, Mobius HDR->SDR tone mapping
 * - Dolby Vision Profile 5 IPTPQc0/c2 -> LMS -> Rec.2020 -> Rec.709 GPU reshape
 * - Real-time picture controls, AMD CAS adaptive sharpening, mpv-style debanding,
 *   geometry transforms, context-loss recovery, and full-resolution PNG screenshots
 *
 * Pure helper exports (`computeVideoTransformMatrix`, `resolveEffectiveToneMapMode`,
 * `detectGpuSupport`) have zero DOM dependencies and are directly unit-testable in Node.js.
 */

import {
  ASPECT_MODE,
  DEFAULT_VIDEO_FILTERS,
  GPU_BACKEND,
  HDR_TRANSFER_FUNCTIONS,
  SW_VIDEO_PIX_FMT,
  TONE_MAP_MODE,
  areVideoFiltersNeutral,
  createDefaultVideoFilters,
} from '../contracts.js';

import {
  SHADER_ENUM,
  UNIFORM_BYTE_SIZE,
  UNIFORM_FLOAT_COUNT,
  WGSL_EXTERNAL_SHADER,
  WGSL_RGBA_SHADER,
  WGSL_YUV_SHADER,
} from './shaders-wgsl.js';

import {
  GLSL_RGBA_FRAGMENT_SHADER,
  GLSL_VERTEX_SHADER,
  GLSL_YUV_FRAGMENT_SHADER,
} from './shaders-glsl.js';

// ============================================================================
// Pure Testable Helpers (Zero DOM Required)
// ============================================================================

const VALID_EXPLICIT_TONE_MAPS = new Set([
  TONE_MAP_MODE.OFF,
  TONE_MAP_MODE.BT2390,
  TONE_MAP_MODE.ACES,
  TONE_MAP_MODE.REINHARD,
  TONE_MAP_MODE.MOBIUS,
  TONE_MAP_MODE.DV_PROFILE5,
]);

function clampNum(val, min, max, fallback) {
  if (!Number.isFinite(val)) return fallback;
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

function cleanZero(n) {
  return n === 0 ? 0 : n;
}

function float16ToFloat32(h) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  let val;
  if (e === 0) {
    val = (f / 1024) * 2 ** -14;
  } else if (e === 31) {
    val = f ? NaN : Infinity;
  } else {
    val = (1 + f / 1024) * 2 ** (e - 15);
  }
  return s ? -val : val;
}

/**
 * Compute GPU quad geometry transform parameters for aspect-ratio framing,
 * zoom, pan, clockwise rotation, and horizontal/vertical mirroring.
 *
 * Pure function — requires zero DOM or GPU objects.
 *
 * @param {number} videoW
 * @param {number} videoH
 * @param {number} canvasW
 * @param {number} canvasH
 * @param {Partial<import('../contracts.js').VideoFilterSettings> | null | undefined} [filters]
 * @returns {{ scaleX: number, scaleY: number, offsetX: number, offsetY: number, cosR: number, sinR: number, flipX: number, flipY: number }}
 */
export function computeVideoTransformMatrix(videoW, videoH, canvasW, canvasH, filters = null) {
  const f = filters ? { ...DEFAULT_VIDEO_FILTERS, ...filters } : DEFAULT_VIDEO_FILTERS;

  const rawRot = Number.isFinite(f.rotation) ? f.rotation : 0;
  const normRot = ((rawRot % 360) + 360) % 360;

  let cosR;
  let sinR;
  if (Math.abs(normRot) < 1e-6) {
    cosR = 1;
    sinR = 0;
  } else if (Math.abs(normRot - 90) < 1e-6) {
    cosR = 0;
    sinR = 1;
  } else if (Math.abs(normRot - 180) < 1e-6) {
    cosR = -1;
    sinR = 0;
  } else if (Math.abs(normRot - 270) < 1e-6) {
    cosR = 0;
    sinR = -1;
  } else {
    const rad = (normRot * Math.PI) / 180;
    cosR = Math.cos(rad);
    sinR = Math.sin(rad);
  }

  const validVideo = Number.isFinite(videoW) && videoW > 0 && Number.isFinite(videoH) && videoH > 0;
  const validCanvas = Number.isFinite(canvasW) && canvasW > 0 && Number.isFinite(canvasH) && canvasH > 0;

  let fitScaleX = 1;
  let fitScaleY = 1;

  const aspectMode = f.aspectMode ?? ASPECT_MODE.AUTO;

  if (validVideo && validCanvas && aspectMode !== ASPECT_MODE.FILL) {
    let baseAspect;
    switch (aspectMode) {
      case ASPECT_MODE.RATIO_16_9:
        baseAspect = 16 / 9;
        break;
      case ASPECT_MODE.RATIO_21_9:
        baseAspect = 21 / 9;
        break;
      case ASPECT_MODE.RATIO_4_3:
        baseAspect = 4 / 3;
        break;
      case ASPECT_MODE.COVER:
      case ASPECT_MODE.AUTO:
      default:
        baseAspect = videoW / videoH;
        break;
    }

    const absCos = Math.abs(cosR);
    const absSin = Math.abs(sinR);
    const rotW = baseAspect * absCos + absSin;
    const rotH = baseAspect * absSin + absCos;
    const effAspect = rotH > 1e-6 ? rotW / rotH : baseAspect;
    const canvasAspect = canvasW / canvasH;

    if (aspectMode === ASPECT_MODE.COVER) {
      if (effAspect > canvasAspect) {
        fitScaleX = effAspect / canvasAspect;
        fitScaleY = 1;
      } else {
        fitScaleX = 1;
        fitScaleY = canvasAspect / effAspect;
      }
    } else if (effAspect > canvasAspect) {
      // Letterbox (fit width, shrink height)
      fitScaleX = 1;
      fitScaleY = canvasAspect / effAspect;
    } else {
      // Pillarbox (shrink width, fit height)
      fitScaleX = effAspect / canvasAspect;
      fitScaleY = 1;
    }
  }

  const zoom = clampNum(f.zoom, 0.5, 3.0, 1.0);
  const offsetX = clampNum(f.panX, -1.0, 1.0, 0.0);
  const offsetY = clampNum(f.panY, -1.0, 1.0, 0.0);
  const flipX = f.flipH ? -1 : 1;
  const flipY = f.flipV ? -1 : 1;

  return {
    scaleX: cleanZero(fitScaleX * zoom),
    scaleY: cleanZero(fitScaleY * zoom),
    offsetX: cleanZero(offsetX),
    offsetY: cleanZero(offsetY),
    cosR: cleanZero(cosR),
    sinR: cleanZero(sinR),
    flipX,
    flipY,
  };
}

/**
 * Resolve the effective concrete `TONE_MAP_MODE` (never `'auto'`) for the given
 * user filter settings and media color space metadata.
 *
 * Pure function — requires zero DOM or GPU objects.
 *
 * @param {Partial<import('../contracts.js').VideoFilterSettings> | null | undefined} filters
 * @param {Partial<import('../contracts.js').ColorSpaceInfo> & { dvProfile?: number, codecString?: string | null } | null | undefined} [colorInfo]
 * @returns {string} One of `TONE_MAP_MODE` (excluding `AUTO`)
 */
export function resolveEffectiveToneMapMode(filters, colorInfo = null) {
  const requested = filters?.toneMapMode ?? TONE_MAP_MODE.AUTO;

  if (requested !== TONE_MAP_MODE.AUTO && VALID_EXPLICIT_TONE_MAPS.has(requested)) {
    return requested;
  }

  if (!colorInfo || typeof colorInfo !== 'object') {
    return TONE_MAP_MODE.OFF;
  }

  const transfer = typeof colorInfo.transfer === 'string' ? colorInfo.transfer.toLowerCase() : null;
  const hdrFormat = typeof colorInfo.hdrFormat === 'string' ? colorInfo.hdrFormat.toLowerCase() : 'sdr';
  const codecStr = typeof colorInfo.codecString === 'string' ? colorInfo.codecString.toLowerCase() : '';

  const isExplicitDv5 = (
    colorInfo.dvProfile === 5
    || /^(?:dvh1|dvhe)\.05\b/.test(codecStr)
  );
  if (isExplicitDv5) {
    return TONE_MAP_MODE.DV_PROFILE5;
  }

  if (hdrFormat === 'dolby-vision') {
    // Dolby Vision Profile 8.1/7 carry an HDR10 PQ or HLG base layer;
    // Profile 5 carries IPTPQc0 without standard PQ/HLG HDR10 compatibility.
    if (
      colorInfo.dvProfile !== undefined
      && colorInfo.dvProfile !== null
      && colorInfo.dvProfile !== 5
    ) {
      return TONE_MAP_MODE.BT2390;
    }
    if (transfer === 'pq' || transfer === 'hlg') {
      return TONE_MAP_MODE.BT2390;
    }
    return TONE_MAP_MODE.DV_PROFILE5;
  }

  const isHdr = Boolean(
    colorInfo.isHdr
    || hdrFormat === 'hdr10'
    || hdrFormat === 'hlg'
    || (transfer && HDR_TRANSFER_FUNCTIONS.includes(transfer)),
  );

  if (isHdr) {
    return TONE_MAP_MODE.BT2390;
  }

  return TONE_MAP_MODE.OFF;
}

/**
 * Synchronously detect available GPU/canvas rendering backends in the current runtime.
 * Safe in Node.js (returns `{ webgpu: false, webgl2: false, canvas2d: false }`) and
 * releases any temporary probe WebGL2 context immediately.
 *
 * @returns {{ webgpu: boolean, webgl2: boolean, canvas2d: boolean }}
 */
export function detectGpuSupport() {
  const webgpu = Boolean(
    typeof navigator !== 'undefined'
    && navigator !== null
    && typeof navigator.gpu === 'object'
    && navigator.gpu !== null
    && typeof navigator.gpu.requestAdapter === 'function',
  );

  let webgl2 = false;
  let canvas2d = false;

  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    try {
      const cGl = document.createElement('canvas');
      if (cGl && typeof cGl.getContext === 'function') {
        const gl = cGl.getContext('webgl2');
        if (gl) {
          webgl2 = true;
          try {
            gl.getExtension?.('WEBGL_lose_context')?.loseContext?.();
          } catch {
            // ignore cleanup errors
          }
        }
      }
    } catch {
      webgl2 = false;
    }

    try {
      const c2d = document.createElement('canvas');
      if (c2d && typeof c2d.getContext === 'function') {
        canvas2d = Boolean(c2d.getContext('2d'));
      }
    } catch {
      canvas2d = false;
    }
  } else if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const cGl = new OffscreenCanvas(1, 1);
      const gl = cGl.getContext('webgl2');
      if (gl) {
        webgl2 = true;
        try {
          gl.getExtension?.('WEBGL_lose_context')?.loseContext?.();
        } catch {
          // ignore
        }
      }
    } catch {
      webgl2 = false;
    }

    try {
      const c2d = new OffscreenCanvas(1, 1);
      canvas2d = Boolean(c2d.getContext('2d'));
    } catch {
      canvas2d = false;
    }
  }

  return { webgpu, webgl2, canvas2d };
}

// ============================================================================
// Internal Format, Color-Space & Uniform Helpers
// ============================================================================

function mapToneMapModeToShaderId(mode) {
  switch (mode) {
    case TONE_MAP_MODE.BT2390: return SHADER_ENUM.TONE_MAP.BT2390;
    case TONE_MAP_MODE.ACES: return SHADER_ENUM.TONE_MAP.ACES;
    case TONE_MAP_MODE.REINHARD: return SHADER_ENUM.TONE_MAP.REINHARD;
    case TONE_MAP_MODE.MOBIUS: return SHADER_ENUM.TONE_MAP.MOBIUS;
    case TONE_MAP_MODE.DV_PROFILE5: return SHADER_ENUM.TONE_MAP.DV_PROFILE5;
    case TONE_MAP_MODE.OFF:
    default:
      return SHADER_ENUM.TONE_MAP.OFF;
  }
}

function mapTransferToShaderId(transfer, hdrFormat) {
  const t = typeof transfer === 'string' ? transfer.toLowerCase() : '';
  if (t === 'pq' || t === 'smpte2084') return SHADER_ENUM.TRANSFER.PQ;
  if (t === 'hlg' || t === 'arib-std-b67') return SHADER_ENUM.TRANSFER.HLG;
  if (hdrFormat === 'hdr10') return SHADER_ENUM.TRANSFER.PQ;
  if (hdrFormat === 'hlg') return SHADER_ENUM.TRANSFER.HLG;
  return SHADER_ENUM.TRANSFER.SDR;
}

function mapPrimariesToShaderId(primaries, transferId) {
  const p = typeof primaries === 'string' ? primaries.toLowerCase() : '';
  if (p === 'bt2020') return SHADER_ENUM.PRIMARIES.BT2020;
  if (p === 'smpte432' || p === 'smpte431' || p === 'display-p3' || p === 'p3') {
    return SHADER_ENUM.PRIMARIES.DISPLAY_P3;
  }
  if (p === 'bt709' || p === 'smpte170m' || p === 'bt470bg') {
    return SHADER_ENUM.PRIMARIES.BT709;
  }
  return transferId !== SHADER_ENUM.TRANSFER.SDR
    ? SHADER_ENUM.PRIMARIES.BT2020
    : SHADER_ENUM.PRIMARIES.BT709;
}

function mapMatrixToShaderId(matrix, width, height, transferId, isGbr) {
  if (isGbr) return SHADER_ENUM.COLOR_MATRIX.IDENTITY_GBR;
  const m = typeof matrix === 'string' ? matrix.toLowerCase() : '';
  if (m === 'rgb' || m === 'gbr') return SHADER_ENUM.COLOR_MATRIX.IDENTITY_GBR;
  if (m === 'bt2020-ncl' || m === 'bt2020-cl' || m === 'bt2020') {
    return SHADER_ENUM.COLOR_MATRIX.BT2020;
  }
  if (m === 'smpte170m' || m === 'bt470bg' || m === 'bt601' || m === 'fcc') {
    return SHADER_ENUM.COLOR_MATRIX.BT601;
  }
  if (m === 'bt709' || m === 'smpte240m') {
    return SHADER_ENUM.COLOR_MATRIX.BT709;
  }
  if (transferId !== SHADER_ENUM.TRANSFER.SDR) {
    return SHADER_ENUM.COLOR_MATRIX.BT2020;
  }
  return (height >= 720 || width >= 1280)
    ? SHADER_ENUM.COLOR_MATRIX.BT709
    : SHADER_ENUM.COLOR_MATRIX.BT601;
}

/**
 * Convert FFmpeg numeric `AVColor*` fields on `DecodedYuvFrame` into a `ColorSpaceInfo` overlay.
 * @param {import('../contracts.js').DecodedYuvFrame} frame
 */
function parseFfmpegColorInfo(frame) {
  let primaries = null;
  switch (frame.colorPrimaries) {
    case 1: primaries = 'bt709'; break;
    case 5: primaries = 'bt470bg'; break;
    case 6: primaries = 'smpte170m'; break;
    case 9: primaries = 'bt2020'; break;
    case 11: primaries = 'smpte431'; break;
    case 12: primaries = 'smpte432'; break;
    default: primaries = null;
  }

  let transfer = null;
  switch (frame.colorTrc) {
    case 1: transfer = 'bt709'; break;
    case 6: transfer = 'smpte170m'; break;
    case 13: transfer = 'iec61966-2-1'; break;
    case 14:
    case 15: transfer = 'bt709'; break;
    case 16: transfer = 'pq'; break;
    case 18: transfer = 'hlg'; break;
    default: transfer = null;
  }

  let matrix = null;
  switch (frame.colorSpace) {
    case 0: matrix = 'rgb'; break;
    case 1: matrix = 'bt709'; break;
    case 5: matrix = 'bt470bg'; break;
    case 6: matrix = 'smpte170m'; break;
    case 7: matrix = 'smpte240m'; break;
    case 9: matrix = 'bt2020-ncl'; break;
    case 10: matrix = 'bt2020-cl'; break;
    default: matrix = null;
  }

  let fullRange = null;
  if (frame.colorRange === 1) fullRange = false;
  else if (frame.colorRange === 2) fullRange = true;

  const isHdr = transfer === 'pq' || transfer === 'hlg';
  const hdrFormat = transfer === 'pq' ? 'hdr10' : transfer === 'hlg' ? 'hlg' : null;

  return { primaries, transfer, matrix, fullRange, isHdr, hdrFormat };
}

/**
 * Describe plane layout, dimensions, bit depth, and GPU formats for a `SW_VIDEO_PIX_FMT`.
 * @param {number} format
 * @param {number} width
 * @param {number} height
 * @param {number} [bitDepthHint]
 */
function describeYuvFormat(format, width, height, bitDepthHint = 8) {
  const halfW = (width + 1) >> 1;
  const halfH = (height + 1) >> 1;

  switch (format) {
    case SW_VIDEO_PIX_FMT.YUVJ420P:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_8BIT,
        planeCount: 3,
        bitDepth: 8,
        invMaxSample: 1.0,
        defaultFullRange: true,
        isGbr: false,
        chromaW: halfW,
        chromaH: halfH,
        planes: [
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: halfW, h: halfH, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: halfW, h: halfH, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.YUV422P:
    case SW_VIDEO_PIX_FMT.YUVJ422P:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_8BIT,
        planeCount: 3,
        bitDepth: 8,
        invMaxSample: 1.0,
        defaultFullRange: format === SW_VIDEO_PIX_FMT.YUVJ422P,
        isGbr: false,
        chromaW: halfW,
        chromaH: height,
        planes: [
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: halfW, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: halfW, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.YUV444P:
    case SW_VIDEO_PIX_FMT.YUVJ444P:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_8BIT,
        planeCount: 3,
        bitDepth: 8,
        invMaxSample: 1.0,
        defaultFullRange: format === SW_VIDEO_PIX_FMT.YUVJ444P,
        isGbr: false,
        chromaW: width,
        chromaH: height,
        planes: [
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.GBRP:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_8BIT,
        planeCount: 3,
        bitDepth: 8,
        invMaxSample: 1.0,
        defaultFullRange: true,
        isGbr: true,
        chromaW: width,
        chromaH: height,
        planes: [
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.YUV420P10LE:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_16BIT_LE,
        planeCount: 3,
        bitDepth: 10,
        invMaxSample: 1.0 / 1023.0,
        defaultFullRange: false,
        isGbr: false,
        chromaW: halfW,
        chromaH: halfH,
        planes: [
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: halfW, h: halfH, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: halfW, h: halfH, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.YUV422P10LE:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_16BIT_LE,
        planeCount: 3,
        bitDepth: 10,
        invMaxSample: 1.0 / 1023.0,
        defaultFullRange: false,
        isGbr: false,
        chromaW: halfW,
        chromaH: height,
        planes: [
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: halfW, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: halfW, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.YUV444P10LE:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_16BIT_LE,
        planeCount: 3,
        bitDepth: 10,
        invMaxSample: 1.0 / 1023.0,
        defaultFullRange: false,
        isGbr: false,
        chromaW: width,
        chromaH: height,
        planes: [
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.GBRP10LE:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_16BIT_LE,
        planeCount: 3,
        bitDepth: 10,
        invMaxSample: 1.0 / 1023.0,
        defaultFullRange: true,
        isGbr: true,
        chromaW: width,
        chromaH: height,
        planes: [
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.YUV420P12LE:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_16BIT_LE,
        planeCount: 3,
        bitDepth: 12,
        invMaxSample: 1.0 / 4095.0,
        defaultFullRange: false,
        isGbr: false,
        chromaW: halfW,
        chromaH: halfH,
        planes: [
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: halfW, h: halfH, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: halfW, h: halfH, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.NV12:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.NV12_8BIT,
        planeCount: 2,
        bitDepth: 8,
        invMaxSample: 1.0,
        defaultFullRange: false,
        isGbr: false,
        chromaW: halfW,
        chromaH: halfH,
        planes: [
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: halfW, h: halfH, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.P010LE:
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.P010_16BIT_MSB,
        planeCount: 2,
        bitDepth: 10,
        invMaxSample: 1.0 / 1023.0,
        defaultFullRange: false,
        isGbr: false,
        chromaW: halfW,
        chromaH: halfH,
        planes: [
          { w: width, h: height, bpp: 2, wgpuFmt: 'rg8unorm', glKind: 'rg8' },
          { w: halfW, h: halfH, bpp: 4, wgpuFmt: 'rgba8unorm', glKind: 'rgba8' },
        ],
      };

    case SW_VIDEO_PIX_FMT.YUV420P:
    default: {
      if (bitDepthHint >= 12) {
        return describeYuvFormat(SW_VIDEO_PIX_FMT.YUV420P12LE, width, height, 12);
      }
      if (bitDepthHint >= 10) {
        return describeYuvFormat(SW_VIDEO_PIX_FMT.YUV420P10LE, width, height, 10);
      }
      return {
        layout: SHADER_ENUM.YUV_LAYOUT.PLANAR_8BIT,
        planeCount: 3,
        bitDepth: 8,
        invMaxSample: 1.0,
        defaultFullRange: false,
        isGbr: false,
        chromaW: halfW,
        chromaH: halfH,
        planes: [
          { w: width, h: height, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: halfW, h: halfH, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
          { w: halfW, h: halfH, bpp: 1, wgpuFmt: 'r8unorm', glKind: 'r8' },
        ],
      };
    }
  }
}

/**
 * Exact bit-depth-aware limited/full range offset & scale parameters.
 * @param {number} bitDepth - 8, 10, or 12
 * @param {boolean} fullRange
 */
function computeYuvRangeParams(bitDepth, fullRange) {
  const shift = Math.max(0, bitDepth - 8);
  const maxVal = (1 << bitDepth) - 1;
  const cMid = (128 << shift) / maxVal;

  if (fullRange) {
    return {
      yOffset: 0.0,
      yScale: 1.0,
      cOffset: cMid,
      cScale: 1.0,
    };
  }

  const yMin = (16 << shift) / maxVal;
  const ySpan = (219 << shift) / maxVal;
  const cSpan = (224 << shift) / maxVal;
  return {
    yOffset: yMin,
    yScale: 1.0 / ySpan,
    cOffset: cMid,
    cScale: 1.0 / cSpan,
  };
}

function asUint8Plane(plane) {
  if (!plane) return null;
  if (plane instanceof Uint8Array) return plane;
  if (ArrayBuffer.isView(plane)) {
    return new Uint8Array(plane.buffer, plane.byteOffset, plane.byteLength);
  }
  if (plane instanceof ArrayBuffer) {
    return new Uint8Array(plane);
  }
  return null;
}

function normalizeDebandStrength(deband) {
  if (typeof deband === 'boolean') return deband ? 0.65 : 0.0;
  if (typeof deband === 'number' && Number.isFinite(deband)) {
    return clampNum(deband, 0.0, 1.0, 0.0);
  }
  return 0.0;
}

function isHtmlVideoElement(src) {
  return Boolean(
    src
    && typeof src === 'object'
    && (
      (typeof HTMLVideoElement !== 'undefined' && src instanceof HTMLVideoElement)
      || (typeof src.videoWidth === 'number' && typeof src.readyState === 'number')
    ),
  );
}

function getSourceDimensions(src) {
  if (!src || typeof src !== 'object') return { width: 0, height: 0 };
  if (isHtmlVideoElement(src)) {
    return { width: src.videoWidth || 0, height: src.videoHeight || 0 };
  }
  // WebCodecs VideoFrame (prefer displayWidth/displayHeight for anamorphic SAR, fall back to codedWidth/Height)
  const width = src.displayWidth || src.codedWidth || src.width || 0;
  const height = src.displayHeight || src.codedHeight || src.height || 0;
  return { width, height };
}

function detectDisplayHdr() {
  try {
    return Boolean(
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(dynamic-range: high)').matches,
    );
  } catch {
    return false;
  }
}

// ============================================================================
// GpuVideoRenderer
// ============================================================================

export class GpuVideoRenderer {
  /**
   * @param {HTMLCanvasElement | OffscreenCanvas} canvasElement
   * @param {{
   *   preferWebGPU?: boolean,
   *   onBackendChange?: (backend: string, canvas?: HTMLCanvasElement | OffscreenCanvas) => void,
   *   onContextLost?: (info: Object) => void,
   *   onContextRestored?: (info: Object) => void,
   * }} [options]
   */
  constructor(canvasElement, {
    preferWebGPU = true,
    onBackendChange = null,
    onContextLost = null,
    onContextRestored = null,
  } = {}) {
    this._canvas = canvasElement;
    this._preferWebGPU = Boolean(preferWebGPU);
    this._onBackendChange = typeof onBackendChange === 'function' ? onBackendChange : null;
    this._onContextLost = typeof onContextLost === 'function' ? onContextLost : null;
    this._onContextRestored = typeof onContextRestored === 'function' ? onContextRestored : null;

    this._backend = GPU_BACKEND.NONE;
    this._initialized = false;
    this._initPromise = null;
    this._destroyed = false;
    this._contextLost = false;
    this._recovering = false;
    this._canvasLockedToWebGpu = false;
    this._intentionalWebGpuDestroy = false;
    this._webgpuLossTimestamps = [];
    this._webgpuDisabledAfterLoss = false;

    this._filters = createDefaultVideoFilters();
    this._colorInfo = {
      primaries: null,
      transfer: null,
      matrix: null,
      fullRange: null,
      isHdr: false,
      hdrFormat: 'sdr',
    };

    this._uniformData = new Float32Array(UNIFORM_FLOAT_COUNT);
    this._frameCounter = 0;
    this._lastFrameWidth = 0;
    this._lastFrameHeight = 0;
    this._lastRenderKind = null; // 'video' | 'videoframe' | 'yuv' | null
    this._hasRenderedFrame = false;

    // Reusable byte staging buffers for 256-byte row alignment (WebGPU) / tight row packing (WebGL2)
    this._uploadStaging = [null, null, null];

    // Display HDR query state
    this._displaySupportsHdr = detectDisplayHdr();
    this._hdrMediaQuery = null;
    this._onHdrMediaChange = null;

    // WebGPU resources
    this._gpuAdapter = null;
    this._gpuDevice = null;
    this._gpuContext = null;
    this._gpuPreferredFormat = 'bgra8unorm';
    this._gpuCanvasFormat = 'bgra8unorm';
    this._gpuExtendedHdr = false;
    this._gpuCanCopySrc = false;
    this._gpuSampler = null;
    this._gpuUniformBuffer = null;
    this._gpuIdentityUniformBuffer = null;
    this._gpuModules = null;
    this._gpuPipelinesByFormat = new Map();
    this._gpuRgbaTex = null;
    this._gpuRgbaTexSize = { w: 0, h: 0 };
    this._gpuRgbaBindGroup = null;
    this._gpuYuvTextures = [null, null, null];
    this._gpuYuvMeta = [null, null, null];
    this._gpuDummyTex = null;
    this._gpuYuvBindGroup = null;
    this._gpuLastFrameTex = null;
    this._gpuLastFrameMeta = { w: 0, h: 0, format: '' };
    this._gpuLastFrameBindGroup = null;
    this._gpuDeviceLostEpoch = 0;

    // WebGL2 resources
    this._gl = null;
    this._glRgbaProg = null;
    this._glYuvProg = null;
    this._glVao = null;
    this._glRgbaTex = null;
    this._glYuvTextures = [null, null, null];
    this._glYuvMeta = [null, null, null];
    this._boundGlContextLost = null;
    this._boundGlContextRestored = null;

    // Canvas2D last-resort fallback resources
    this._ctx2d = null;
    this._c2dYuvCanvas = null;
    this._c2dYuvCtx = null;
    this._c2dImageData = null;

    this._setupHdrMediaListener();
  }

  // --------------------------------------------------------------------------
  // Public Lifecycle & Configuration API
  // --------------------------------------------------------------------------

  /**
   * Initialize the best available GPU backend: WebGPU -> WebGL2 -> Canvas2D.
   * Deduplicates concurrent calls via a shared in-flight Promise.
   * @returns {Promise<string>} Active `GPU_BACKEND`
   */
  async init() {
    if (this._destroyed || !this._canvas) {
      return GPU_BACKEND.NONE;
    }
    if (this._initialized && this._backend !== GPU_BACKEND.NONE) {
      return this._backend;
    }
    if (this._initPromise) {
      return this._initPromise;
    }

    this._initPromise = this._doInit().finally(() => {
      this._initPromise = null;
    });
    return this._initPromise;
  }

  async _doInit() {
    if (this._destroyed || !this._canvas) {
      return GPU_BACKEND.NONE;
    }

    const prevBackend = this._backend;

    if (this._preferWebGPU && !this._webgpuDisabledAfterLoss) {
      const ok = await this._initWebGPU();
      if (ok && !this._destroyed) {
        this._backend = GPU_BACKEND.WEBGPU;
        this._initialized = true;
        if (prevBackend !== this._backend) {
          this._onBackendChange?.(this._backend, this._canvas);
        }
        return this._backend;
      }
      if (this._destroyed) {
        this._destroyWebGPU();
        return GPU_BACKEND.NONE;
      }
      // If WebGPU claimed the canvas context before failing, swap in a fresh
      // un-locked canvas so WebGL2/Canvas2D fallback can bind cleanly.
      if (this._canvasLockedToWebGpu) {
        this._replaceCanvasForFallback();
      }
    }

    if (!this._destroyed && this._initWebGL2()) {
      this._backend = GPU_BACKEND.WEBGL2;
      this._initialized = true;
      if (prevBackend !== this._backend) {
        this._onBackendChange?.(this._backend, this._canvas);
      }
      return this._backend;
    }

    if (!this._destroyed && this._initCanvas2D()) {
      this._backend = GPU_BACKEND.CANVAS2D;
      this._initialized = true;
      if (prevBackend !== this._backend) {
        this._onBackendChange?.(this._backend, this._canvas);
      }
      return this._backend;
    }

    this._backend = GPU_BACKEND.NONE;
    return this._backend;
  }

  /** @returns {string} Active `GPU_BACKEND` */
  getBackend() {
    return this._backend;
  }

  /** @returns {HTMLCanvasElement | OffscreenCanvas | null} Active backing canvas element */
  getCanvas() {
    return this._canvas;
  }

  /**
   * Update real-time video shader filters, HDR tone-mapping, and geometry transforms.
   * @param {Partial<import('../contracts.js').VideoFilterSettings> | null | undefined} filters
   */
  setFilters(filters) {
    this._filters = createDefaultVideoFilters(filters || {});
    if (this._backend === GPU_BACKEND.WEBGPU && this._gpuDevice && this._gpuContext && !this._contextLost) {
      this._configureWebGpuCanvasIfNeeded();
    }
  }

  /** @returns {import('../contracts.js').VideoFilterSettings} */
  getFilters() {
    return { ...this._filters };
  }

  /**
   * Set stream-level color space metadata (from media probe or track metadata).
   * @param {Partial<import('../contracts.js').ColorSpaceInfo> | null | undefined} colorSpace
   */
  setColorInfo(colorSpace) {
    this._colorInfo = {
      primaries: colorSpace?.primaries ?? null,
      transfer: colorSpace?.transfer ?? null,
      matrix: colorSpace?.matrix ?? null,
      fullRange: colorSpace?.fullRange ?? null,
      isHdr: Boolean(colorSpace?.isHdr),
      hdrFormat: colorSpace?.hdrFormat ?? 'sdr',
      ...(colorSpace?.dvProfile !== undefined ? { dvProfile: colorSpace.dvProfile } : {}),
      ...(colorSpace?.codecString !== undefined ? { codecString: colorSpace.codecString } : {}),
    };
    if (this._backend === GPU_BACKEND.WEBGPU && this._gpuDevice && this._gpuContext && !this._contextLost) {
      this._configureWebGpuCanvasIfNeeded();
    }
  }

  /**
   * Resize the backing canvas buffer using CSS dimensions and device pixel ratio.
   * @param {number} cssWidth
   * @param {number} cssHeight
   * @param {number} [dpr]
   */
  resize(cssWidth, cssHeight, dpr) {
    if (!this._canvas || this._destroyed) return;
    const effectiveDpr = Number.isFinite(dpr) && dpr > 0
      ? dpr
      : (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1);

    const maxDim = this._getMaxTextureDim();
    const targetW = Math.max(1, Math.min(maxDim, Math.round((cssWidth || 0) * effectiveDpr)));
    const targetH = Math.max(1, Math.min(maxDim, Math.round((cssHeight || 0) * effectiveDpr)));

    if (this._canvas.width !== targetW || this._canvas.height !== targetH) {
      this._canvas.width = targetW;
      this._canvas.height = targetH;
      if (this._backend === GPU_BACKEND.WEBGL2 && this._gl && !this._contextLost) {
        this._gl.viewport(0, 0, targetW, targetH);
      }
    }
  }

  /**
   * Render a WebCodecs `VideoFrame` or `HTMLVideoElement` (zero-copy `importExternalTexture`
   * on WebGPU, `texImage2D` on WebGL2, `drawImage` on Canvas2D).
   *
   * NOTE: Never calls `.close()` on the caller's `VideoFrame`.
   *
   * @param {VideoFrame | HTMLVideoElement} videoFrameOrVideoEl
   * @returns {boolean} True if a frame was rendered
   */
  renderVideoFrame(videoFrameOrVideoEl) {
    if (this._destroyed || this._contextLost || !videoFrameOrVideoEl || !this._canvas) {
      return false;
    }

    const isVideoEl = isHtmlVideoElement(videoFrameOrVideoEl);
    if (isVideoEl && videoFrameOrVideoEl.readyState < 2) {
      return false;
    }

    const { width: srcW, height: srcH } = getSourceDimensions(videoFrameOrVideoEl);
    if (srcW <= 0 || srcH <= 0) {
      return false;
    }

    this._ensureCanvasNonZero(srcW, srcH);
    this._lastFrameWidth = srcW;
    this._lastFrameHeight = srcH;
    this._lastRenderKind = isVideoEl ? 'video' : 'videoframe';
    this._frameCounter = (this._frameCounter + 1) % 256;

    // Merge per-VideoFrame colorSpace metadata (when available) with stream metadata
    const frameCs = !isVideoEl && videoFrameOrVideoEl.colorSpace
      ? videoFrameOrVideoEl.colorSpace
      : null;
    const mergedColorInfo = frameCs ? this._mergeColorInfo(frameCs) : this._colorInfo;

    const effectiveMode = resolveEffectiveToneMapMode(this._filters, mergedColorInfo);

    // Avoid double-tone-mapping browser-decoded SDR-converted VideoFrame / <video>
    // when user left toneMapMode at 'auto' (still apply Dolby Vision Profile 5 reshape
    // and any explicitly chosen tone mapper!).
    let shaderToneMapMode = effectiveMode;
    if (
      this._filters.toneMapMode === TONE_MAP_MODE.AUTO
      && effectiveMode !== TONE_MAP_MODE.DV_PROFILE5
    ) {
      shaderToneMapMode = TONE_MAP_MODE.OFF;
    }

    const transferId = mapTransferToShaderId(mergedColorInfo.transfer, mergedColorInfo.hdrFormat);
    const primariesId = mapPrimariesToShaderId(mergedColorInfo.primaries, transferId);
    const matrixId = mapMatrixToShaderId(mergedColorInfo.matrix, srcW, srcH, transferId, false);

    this._packUniforms({
      videoW: srcW,
      videoH: srcH,
      chromaW: srcW,
      chromaH: srcH,
      yuvLayout: SHADER_ENUM.YUV_LAYOUT.PLANAR_8BIT,
      colorMatrix: matrixId,
      invMaxSample: 1.0,
      sourcePrimaries: primariesId,
      yOffset: 0,
      yScale: 1,
      cOffset: 0.5,
      cScale: 1,
      toneMapMode: shaderToneMapMode,
      transferId,
      extendedHdr: this._backend === GPU_BACKEND.WEBGPU && this._gpuExtendedHdr,
      isSourceYuv: false,
    });

    if (this._backend === GPU_BACKEND.WEBGPU) {
      return this._renderVideoFrameWebGPU(videoFrameOrVideoEl, srcW, srcH, !isVideoEl);
    }
    if (this._backend === GPU_BACKEND.WEBGL2) {
      return this._renderVideoFrameWebGL2(videoFrameOrVideoEl);
    }
    if (this._backend === GPU_BACKEND.CANVAS2D) {
      return this._renderVideoFrameCanvas2D(videoFrameOrVideoEl, srcW, srcH);
    }
    return false;
  }

  /**
   * Upload and render a planar/semi-planar YUV (or GBRP) `DecodedYuvFrame` from Tier 3
   * WASM decoding with zero CPU YUV->RGB conversion on WebGPU/WebGL2.
   *
   * @param {import('../contracts.js').DecodedYuvFrame} decodedYuvFrame
   * @returns {boolean} True if frame was rendered
   */
  renderYuvFrame(decodedYuvFrame) {
    if (this._destroyed || this._contextLost || !decodedYuvFrame || !this._canvas) {
      return false;
    }

    const width = decodedYuvFrame.width | 0;
    const height = decodedYuvFrame.height | 0;
    if (width <= 0 || height <= 0 || !Array.isArray(decodedYuvFrame.planes)) {
      return false;
    }

    const desc = describeYuvFormat(decodedYuvFrame.format, width, height, decodedYuvFrame.bitDepth || 8);
    if (decodedYuvFrame.planes.length < desc.planeCount) {
      return false;
    }

    const planeBytes = [];
    for (let i = 0; i < desc.planeCount; i++) {
      const bytes = asUint8Plane(decodedYuvFrame.planes[i]);
      if (!bytes) return false;
      planeBytes.push(bytes);
    }

    this._ensureCanvasNonZero(width, height);
    this._lastFrameWidth = width;
    this._lastFrameHeight = height;
    this._lastRenderKind = 'yuv';
    this._frameCounter = (this._frameCounter + 1) % 256;

    const frameColor = parseFfmpegColorInfo(decodedYuvFrame);
    const mergedColorInfo = this._mergeColorInfo(frameColor);

    const fullRange = frameColor.fullRange !== null
      ? frameColor.fullRange
      : (this._colorInfo.fullRange !== null ? this._colorInfo.fullRange : desc.defaultFullRange);

    const effectiveMode = resolveEffectiveToneMapMode(this._filters, mergedColorInfo);
    const transferId = mapTransferToShaderId(mergedColorInfo.transfer, mergedColorInfo.hdrFormat);
    const primariesId = mapPrimariesToShaderId(mergedColorInfo.primaries, transferId);
    const matrixId = mapMatrixToShaderId(mergedColorInfo.matrix, width, height, transferId, desc.isGbr);
    const range = computeYuvRangeParams(desc.bitDepth, fullRange);

    // Reconfigure WebGPU canvas if HDR content state changed dynamically on first YUV frame
    if (this._backend === GPU_BACKEND.WEBGPU && this._gpuDevice && this._gpuContext) {
      this._configureWebGpuCanvasIfNeeded(mergedColorInfo);
    }

    this._packUniforms({
      videoW: width,
      videoH: height,
      chromaW: desc.chromaW,
      chromaH: desc.chromaH,
      yuvLayout: desc.layout,
      colorMatrix: matrixId,
      invMaxSample: desc.invMaxSample,
      sourcePrimaries: primariesId,
      yOffset: range.yOffset,
      yScale: range.yScale,
      cOffset: range.cOffset,
      cScale: range.cScale,
      toneMapMode: effectiveMode,
      transferId,
      extendedHdr: this._backend === GPU_BACKEND.WEBGPU && this._gpuExtendedHdr,
      isSourceYuv: true,
    });

    if (this._backend === GPU_BACKEND.WEBGPU) {
      return this._renderYuvFrameWebGPU(decodedYuvFrame, desc, planeBytes);
    }
    if (this._backend === GPU_BACKEND.WEBGL2) {
      return this._renderYuvFrameWebGL2(decodedYuvFrame, desc, planeBytes);
    }
    if (this._backend === GPU_BACKEND.CANVAS2D) {
      return this._renderYuvFrameCanvas2D(decodedYuvFrame, desc, planeBytes, range, matrixId);
    }
    return false;
  }

  /**
   * Clear the canvas to opaque black.
   */
  clear() {
    if (this._destroyed || this._contextLost || !this._canvas) return;
    this._hasRenderedFrame = false;
    this._lastRenderKind = null;

    if (this._backend === GPU_BACKEND.WEBGPU && this._gpuDevice && this._gpuContext) {
      try {
        const tex = this._gpuContext.getCurrentTexture();
        const encoder = this._gpuDevice.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: tex.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          }],
        });
        pass.end();
        this._gpuDevice.queue.submit([encoder.finish()]);
      } catch {
        // Ignore clear errors during teardown or resize
      }
      return;
    }

    if (this._backend === GPU_BACKEND.WEBGL2 && this._gl) {
      const gl = this._gl;
      gl.viewport(0, 0, this._canvas.width, this._canvas.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }

    if (this._backend === GPU_BACKEND.CANVAS2D && this._ctx2d) {
      this._ctx2d.fillStyle = '#000';
      this._ctx2d.fillRect(0, 0, this._canvas.width, this._canvas.height);
    }
  }

  /**
   * Capture a full-resolution PNG screenshot compositing the active video/GPU canvas
   * with visible ASS/PGS subtitle canvases and optional DOM/string text subtitle overlay.
   *
   * @param {{
   *   video?: HTMLVideoElement | null,
   *   subtitlesCanvases?: Array<HTMLCanvasElement | OffscreenCanvas | null>,
   *   textOverlay?: string | HTMLElement | null,
   * }} [options]
   * @returns {Promise<{ blob: Blob, width: number, height: number }>}
   */
  async captureScreenshot({ video = null, subtitlesCanvases = [], textOverlay = null } = {}) {
    const hasVideo = Boolean(video && video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2);
    const filtersNeutral = areVideoFiltersNeutral(this._filters);
    const canvasVisible = Boolean(
      this._canvas
      && this._canvas.width > 0
      && this._canvas.height > 0
      && !this._canvas.classList?.contains?.('hidden'),
    );

    const useGpuCanvas = Boolean(
      this._backend !== GPU_BACKEND.NONE
      && !this._contextLost
      && this._hasRenderedFrame
      && (canvasVisible || !hasVideo || !filtersNeutral),
    );

    // Determine full output resolution
    let outW = 0;
    let outH = 0;
    if (hasVideo && (!useGpuCanvas || (this._lastFrameWidth <= 0 && this._canvas.width < video.videoWidth))) {
      outW = video.videoWidth;
      outH = video.videoHeight;
    } else if (this._lastFrameWidth > 0 && this._lastFrameHeight > 0) {
      const normRot = (((this._filters.rotation || 0) % 360) + 360) % 360;
      const swapped = Math.abs(normRot - 90) < 1e-3 || Math.abs(normRot - 270) < 1e-3;
      outW = swapped ? this._lastFrameHeight : this._lastFrameWidth;
      outH = swapped ? this._lastFrameWidth : this._lastFrameHeight;
    } else if (this._canvas && this._canvas.width > 0 && this._canvas.height > 0) {
      outW = this._canvas.width;
      outH = this._canvas.height;
    } else if (hasVideo) {
      outW = video.videoWidth;
      outH = video.videoHeight;
    }

    if (outW <= 0 || outH <= 0) {
      throw new Error('Cannot capture screenshot: no active video or rendered GPU frame available');
    }

    const { canvas: outCanvas, ctx } = this._createOffscreen2d(outW, outH);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, outW, outH);

    // 1. Composite base video / GPU frame
    if (useGpuCanvas && this._canvas) {
      const canRerenderAtFullRes = (
        (this._lastRenderKind === 'video' && hasVideo)
        || (this._lastRenderKind === 'yuv' && (
          (this._backend === GPU_BACKEND.WEBGPU && Boolean(this._gpuYuvBindGroup))
          || (this._backend === GPU_BACKEND.WEBGL2 && Boolean(this._glYuvProg))
        ))
      );
      const prevW = this._canvas.width;
      const prevH = this._canvas.height;
      let resizedForCapture = false;

      try {
        if (canRerenderAtFullRes && (prevW < outW || prevH < outH)) {
          const maxDim = this._getMaxTextureDim();
          const capW = Math.min(outW, maxDim);
          const capH = Math.min(outH, maxDim);
          this._canvas.width = capW;
          this._canvas.height = capH;
          resizedForCapture = true;
          if (this._backend === GPU_BACKEND.WEBGL2 && this._gl) {
            this._gl.viewport(0, 0, capW, capH);
          }
          // Recompute transform uniforms for full-res capture canvas dimensions
          const tf = computeVideoTransformMatrix(this._lastFrameWidth, this._lastFrameHeight, capW, capH, this._filters);
          this._uniformData[0] = tf.scaleX;
          this._uniformData[1] = tf.scaleY;
          this._uniformData[2] = tf.offsetX;
          this._uniformData[3] = tf.offsetY;
        }

        // In WebGPU, swapchain textures clear after presentation and some drivers (e.g. Linux Vulkan)
        // cannot reliably blit a WebGPU canvas into 2D via drawImage; prefer direct GPU texture readback
        // via copyTextureToBuffer + mapAsync when COPY_SRC is available, falling back to drawImage.
        let compositedFromWebGpu = false;
        if (this._backend === GPU_BACKEND.WEBGPU && this._gpuDevice && this._gpuContext) {
          let readTex = null;
          if (this._lastRenderKind === 'video' && hasVideo) {
            this.renderVideoFrame(video);
            readTex = this._gpuContext.getCurrentTexture();
          } else if (this._lastRenderKind === 'yuv' && this._gpuYuvBindGroup) {
            this._gpuDevice.queue.writeBuffer(this._gpuUniformBuffer, 0, this._uniformData);
            this._submitWebGpuYuvPass();
            readTex = this._gpuContext.getCurrentTexture();
          } else if (this._lastRenderKind === 'videoframe' && this._gpuLastFrameTex) {
            readTex = this._gpuLastFrameTex;
            if (this._gpuLastFrameBindGroup) {
              this._submitWebGpuLastFrameBlit();
            }
          }

          if (readTex && this._gpuCanCopySrc) {
            compositedFromWebGpu = await this._readbackWebGpuTextureTo2d(
              ctx,
              readTex,
              readTex === this._gpuLastFrameTex ? this._gpuLastFrameMeta.format : this._gpuCanvasFormat,
              outW,
              outH,
            );
          }
        } else if (this._backend === GPU_BACKEND.WEBGL2 && this._gl) {
          if (this._lastRenderKind === 'video' && hasVideo) {
            this.renderVideoFrame(video);
          } else if (this._lastRenderKind === 'yuv' && resizedForCapture) {
            this._redrawWebGL2LastYuv();
          }
        }

        if (!compositedFromWebGpu) {
          this._drawContained(ctx, this._canvas, this._canvas.width, this._canvas.height, outW, outH);
        }
      } finally {
        if (resizedForCapture) {
          this._canvas.width = prevW;
          this._canvas.height = prevH;
          const tf = computeVideoTransformMatrix(this._lastFrameWidth, this._lastFrameHeight, prevW, prevH, this._filters);
          this._uniformData[0] = tf.scaleX;
          this._uniformData[1] = tf.scaleY;
          this._uniformData[2] = tf.offsetX;
          this._uniformData[3] = tf.offsetY;
          if (this._backend === GPU_BACKEND.WEBGPU && this._gpuDevice) {
            if (this._lastRenderKind === 'video' && hasVideo) {
              this.renderVideoFrame(video);
            } else if (this._lastRenderKind === 'yuv' && this._gpuYuvBindGroup) {
              this._gpuDevice.queue.writeBuffer(this._gpuUniformBuffer, 0, this._uniformData);
              this._submitWebGpuYuvPass();
            }
          } else if (this._backend === GPU_BACKEND.WEBGL2 && this._gl) {
            this._gl.viewport(0, 0, prevW, prevH);
            if (this._lastRenderKind === 'video' && hasVideo) {
              this.renderVideoFrame(video);
            } else if (this._lastRenderKind === 'yuv') {
              this._redrawWebGL2LastYuv();
            }
          }
        }
      }
    } else if (hasVideo) {
      if (!filtersNeutral && this._backend !== GPU_BACKEND.NONE && !this._contextLost) {
        // Render through GPU shader into canvas and capture
        const prevW = this._canvas.width;
        const prevH = this._canvas.height;
        try {
          if (this._canvas.width < outW || this._canvas.height < outH) {
            this._canvas.width = outW;
            this._canvas.height = outH;
          }
          if (this.renderVideoFrame(video)) {
            this._drawContained(ctx, this._canvas, this._canvas.width, this._canvas.height, outW, outH);
          } else {
            ctx.drawImage(video, 0, 0, outW, outH);
          }
        } finally {
          if (this._canvas.width !== prevW || this._canvas.height !== prevH) {
            this._canvas.width = prevW;
            this._canvas.height = prevH;
          }
        }
      } else {
        ctx.drawImage(video, 0, 0, outW, outH);
      }
    }

    // 2. Composite visible subtitle canvases (ASS / JASSUB / PGS / VobSub)
    if (Array.isArray(subtitlesCanvases)) {
      for (const subCanvas of subtitlesCanvases) {
        if (!subCanvas) continue;
        if (subCanvas.classList?.contains?.('hidden')) continue;
        if (subCanvas.style?.display === 'none' || subCanvas.style?.visibility === 'hidden') continue;
        const sw = subCanvas.width || 0;
        const sh = subCanvas.height || 0;
        if (sw <= 0 || sh <= 0) continue;
        try {
          ctx.drawImage(subCanvas, 0, 0, outW, outH);
        } catch {
          // Skip tainted or empty subtitle canvas gracefully
        }
      }
    }

    // 3. Composite text subtitle overlay (string or DOM element)
    const text = this._extractOverlayText(textOverlay);
    if (text) {
      this._drawSubtitleTextOverlay(ctx, text, outW, outH);
    }

    // 4. Encode full-resolution PNG Blob
    const blob = await this._canvasToPngBlob(outCanvas);
    return { blob, width: outW, height: outH };
  }

  /**
   * Release all GPU/WebGL2/Canvas2D resources and remove event listeners.
   */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._initialized = false;
    this._initPromise = null;
    this._hasRenderedFrame = false;

    this._teardownHdrMediaListener();
    this._destroyWebGPU();
    this._destroyWebGL2();

    this._ctx2d = null;
    this._c2dYuvCanvas = null;
    this._c2dYuvCtx = null;
    this._c2dImageData = null;
    this._uploadStaging = [null, null, null];
    this._backend = GPU_BACKEND.NONE;
  }

  // --------------------------------------------------------------------------
  // Uniform Packing & Shared State Helpers
  // --------------------------------------------------------------------------

  _packUniforms({
    videoW,
    videoH,
    chromaW,
    chromaH,
    yuvLayout,
    colorMatrix,
    invMaxSample,
    sourcePrimaries,
    yOffset,
    yScale,
    cOffset,
    cScale,
    toneMapMode,
    transferId,
    extendedHdr,
    isSourceYuv,
  }) {
    const canvasW = this._canvas?.width || videoW || 1;
    const canvasH = this._canvas?.height || videoH || 1;
    const tf = computeVideoTransformMatrix(videoW, videoH, canvasW, canvasH, this._filters);
    const f = this._filters;
    const u = this._uniformData;

    // u0: transform0
    u[0] = tf.scaleX;
    u[1] = tf.scaleY;
    u[2] = tf.offsetX;
    u[3] = tf.offsetY;

    // u1: transform1
    u[4] = tf.cosR;
    u[5] = tf.sinR;
    u[6] = tf.flipX;
    u[7] = tf.flipY;

    // u2: texInfo
    const safeW = Math.max(1, videoW);
    const safeH = Math.max(1, videoH);
    u[8] = safeW;
    u[9] = safeH;
    u[10] = 1.0 / safeW;
    u[11] = 1.0 / safeH;

    // u3: yuvRange
    u[12] = yOffset;
    u[13] = yScale;
    u[14] = cOffset;
    u[15] = cScale;

    // u4: yuvMeta
    u[16] = yuvLayout;
    u[17] = colorMatrix;
    u[18] = invMaxSample;
    u[19] = sourcePrimaries;

    // u5: hdrParams
    u[20] = mapToneMapModeToShaderId(toneMapMode);
    u[21] = transferId;
    u[22] = clampNum(f.hdrPeakNits, 100, 10000, 1000);
    u[23] = extendedHdr ? 1.0 : 0.0;

    // u6: colorAdj0
    u[24] = clampNum(f.brightness, -0.5, 0.5, 0.0);
    u[25] = clampNum(f.contrast, 0.5, 2.0, 1.0);
    u[26] = clampNum(f.saturation, 0.0, 2.0, 1.0);
    u[27] = clampNum(f.gamma, 0.5, 2.0, 1.0);

    // u7: colorAdj1
    u[28] = (clampNum(f.hue, -180, 180, 0) * Math.PI) / 180;
    u[29] = clampNum(f.temperature, -1.0, 1.0, 0.0);
    u[30] = clampNum(f.sharpen, 0.0, 1.0, 0.0);
    u[31] = normalizeDebandStrength(f.deband);

    // u8: miscParams
    u[32] = this._frameCounter;
    u[33] = Math.max(1, chromaW);
    u[34] = Math.max(1, chromaH);
    u[35] = isSourceYuv ? 1.0 : 0.0;
  }

  _mergeColorInfo(frameCs) {
    const base = this._colorInfo;
    const transfer = frameCs.transfer ?? base.transfer ?? null;
    const primaries = frameCs.primaries ?? base.primaries ?? null;
    const matrix = frameCs.matrix ?? base.matrix ?? null;
    const fullRange = frameCs.fullRange !== null && frameCs.fullRange !== undefined
      ? frameCs.fullRange
      : base.fullRange;

    let hdrFormat = base.hdrFormat || 'sdr';
    if (hdrFormat !== 'dolby-vision') {
      if (frameCs.hdrFormat) hdrFormat = frameCs.hdrFormat;
      else if (transfer === 'pq') hdrFormat = 'hdr10';
      else if (transfer === 'hlg') hdrFormat = 'hlg';
    }

    const isHdr = Boolean(
      base.isHdr
      || frameCs.isHdr
      || hdrFormat === 'dolby-vision'
      || hdrFormat === 'hdr10'
      || hdrFormat === 'hlg'
      || (transfer && HDR_TRANSFER_FUNCTIONS.includes(transfer)),
    );

    return {
      ...base,
      primaries,
      transfer,
      matrix,
      fullRange,
      isHdr,
      hdrFormat,
    };
  }

  _isHdrContent(colorInfo = this._colorInfo) {
    if (!colorInfo) return false;
    return Boolean(
      colorInfo.isHdr
      || colorInfo.hdrFormat === 'hdr10'
      || colorInfo.hdrFormat === 'hlg'
      || colorInfo.hdrFormat === 'dolby-vision'
      || (colorInfo.transfer && HDR_TRANSFER_FUNCTIONS.includes(colorInfo.transfer)),
    );
  }

  _ensureCanvasNonZero(fallbackW, fallbackH) {
    if (!this._canvas) return;
    if (this._canvas.width <= 0 || this._canvas.height <= 0) {
      const maxDim = this._getMaxTextureDim();
      this._canvas.width = Math.max(1, Math.min(maxDim, fallbackW));
      this._canvas.height = Math.max(1, Math.min(maxDim, fallbackH));
    }
  }

  _getMaxTextureDim() {
    if (this._backend === GPU_BACKEND.WEBGPU && this._gpuDevice?.limits?.maxTextureDimension2D) {
      return this._gpuDevice.limits.maxTextureDimension2D;
    }
    if (this._backend === GPU_BACKEND.WEBGL2 && this._gl && !this._contextLost) {
      try {
        return this._gl.getParameter(this._gl.MAX_TEXTURE_SIZE) || 8192;
      } catch {
        return 8192;
      }
    }
    return 8192;
  }

  _getStagingBuffer(slot, requiredBytes) {
    let buf = this._uploadStaging[slot];
    if (!buf || buf.byteLength < requiredBytes) {
      buf = new Uint8Array(requiredBytes);
      this._uploadStaging[slot] = buf;
    }
    return buf;
  }

  _setupHdrMediaListener() {
    try {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
      const mql = window.matchMedia('(dynamic-range: high)');
      this._hdrMediaQuery = mql;
      this._displaySupportsHdr = Boolean(mql.matches);
      this._onHdrMediaChange = (e) => {
        this._displaySupportsHdr = Boolean(e.matches);
        if (this._backend === GPU_BACKEND.WEBGPU && this._gpuDevice && this._gpuContext && !this._contextLost) {
          this._configureWebGpuCanvasIfNeeded();
        }
      };
      mql.addEventListener?.('change', this._onHdrMediaChange);
    } catch {
      this._hdrMediaQuery = null;
    }
  }

  _teardownHdrMediaListener() {
    if (this._hdrMediaQuery && this._onHdrMediaChange) {
      try {
        this._hdrMediaQuery.removeEventListener?.('change', this._onHdrMediaChange);
      } catch {
        // ignore
      }
    }
    this._hdrMediaQuery = null;
    this._onHdrMediaChange = null;
  }

  // --------------------------------------------------------------------------
  // WebGPU Backend
  // --------------------------------------------------------------------------

  async _initWebGPU() {
    if (
      typeof navigator === 'undefined'
      || !navigator?.gpu
      || typeof navigator.gpu.requestAdapter !== 'function'
    ) {
      return false;
    }

    try {
      // Acquire adapter, device, and validate WGSL pipelines BEFORE touching
      // `canvas.getContext('webgpu')`, because binding a context locks the canvas
      // permanently against WebGL2/Canvas2D fallback if WebGPU init fails.
      let adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) {
        adapter = await navigator.gpu.requestAdapter();
      }
      if (!adapter || this._destroyed) return false;

      const device = await adapter.requestDevice();
      if (!device || this._destroyed) {
        device?.destroy?.();
        return false;
      }

      const preferredFormat = typeof navigator.gpu.getPreferredCanvasFormat === 'function'
        ? navigator.gpu.getPreferredCanvasFormat()
        : 'bgra8unorm';

      this._gpuAdapter = adapter;
      this._gpuDevice = device;
      this._gpuPreferredFormat = preferredFormat;
      this._gpuCanvasFormat = preferredFormat;
      this._gpuExtendedHdr = false;
      this._gpuPipelinesByFormat = new Map();

      // Compile & validate all 3 WGSL shader modules and render pipelines before claiming the canvas
      this._gpuModules = {
        external: device.createShaderModule({ label: 'video-external-wgsl', code: WGSL_EXTERNAL_SHADER }),
        rgba: device.createShaderModule({ label: 'video-rgba-wgsl', code: WGSL_RGBA_SHADER }),
        yuv: device.createShaderModule({ label: 'video-yuv-wgsl', code: WGSL_YUV_SHADER }),
      };
      await this._ensureWebGpuPipelinesAsync(preferredFormat);

      if (this._destroyed) {
        this._destroyWebGPU();
        return false;
      }

      const ctx = this._canvas.getContext('webgpu');
      if (!ctx) {
        this._destroyWebGPU();
        return false;
      }
      this._canvasLockedToWebGpu = true;
      this._gpuContext = ctx;
      this._configureWebGpuCanvas(false, true);

      this._gpuSampler = device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      });

      this._gpuUniformBuffer = device.createBuffer({
        label: 'video-uniforms',
        size: UNIFORM_BYTE_SIZE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });

      // Identity uniform buffer used exclusively for WebGPU paused screenshot blit
      const identityUniforms = new Float32Array(UNIFORM_FLOAT_COUNT);
      identityUniforms[0] = 1; // scaleX
      identityUniforms[1] = 1; // scaleY
      identityUniforms[4] = 1; // cosR
      identityUniforms[6] = 1; // flipX
      identityUniforms[7] = 1; // flipY
      identityUniforms[8] = 1; // texW
      identityUniforms[9] = 1; // texH
      identityUniforms[10] = 1;
      identityUniforms[11] = 1;
      identityUniforms[13] = 1; // yScale
      identityUniforms[14] = 0.5;
      identityUniforms[15] = 1;
      identityUniforms[22] = 1000;
      identityUniforms[25] = 1; // contrast
      identityUniforms[26] = 1; // saturation
      identityUniforms[27] = 1; // gamma
      identityUniforms[33] = 1;
      identityUniforms[34] = 1;
      this._gpuIdentityUniformBuffer = device.createBuffer({
        label: 'video-identity-uniforms',
        size: UNIFORM_BYTE_SIZE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(this._gpuIdentityUniformBuffer, 0, identityUniforms);

      // 1x1 dummy texture for 2-plane YUV (NV12 / P010LE) V-plane binding slot
      this._gpuDummyTex = device.createTexture({
        label: 'yuv-dummy-1x1',
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: 'r8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture(
        { texture: this._gpuDummyTex },
        new Uint8Array([128]),
        { bytesPerRow: 256 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );

      // Wire device.lost recovery handler (handles both 'unknown' and driver-initiated 'destroyed',
      // while ignoring our own intentional teardown via `_intentionalWebGpuDestroy` / epoch checks).
      this._intentionalWebGpuDestroy = false;
      const epoch = ++this._gpuDeviceLostEpoch;
      const capturedDevice = device;
      let lostDuringInit = false;
      let initComplete = false;
      device.lost.then((info) => {
        lostDuringInit = true;
        if (
          !initComplete
          || this._destroyed
          || this._intentionalWebGpuDestroy
          || epoch !== this._gpuDeviceLostEpoch
          || this._gpuDevice !== capturedDevice
        ) {
          return;
        }
        this._handleWebGpuDeviceLost(info);
      });

      // Verify the GPU queue actually survives a minimal render pass before claiming WebGPU active.
      // Catches broken drivers / headless Dawn configs where requestDevice() succeeds but the first
      // swapchain pass immediately triggers DEVICE_LOST.
      if (this._canvas.width > 0 && this._canvas.height > 0 && typeof device.queue?.onSubmittedWorkDone === 'function') {
        try {
          const probeTex = ctx.getCurrentTexture();
          const probeEnc = device.createCommandEncoder();
          const probePass = probeEnc.beginRenderPass({
            colorAttachments: [{
              view: probeTex.createView(),
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: 'clear',
              storeOp: 'store',
            }],
          });
          probePass.end();
          device.queue.submit([probeEnc.finish()]);
          await device.queue.onSubmittedWorkDone();
          // Yield one macrotask/microtask tick so any synchronous-on-submit device.lost resolves
          await Promise.resolve();
        } catch {
          lostDuringInit = true;
        }
      }

      if (lostDuringInit || this._destroyed) {
        this._destroyWebGPU();
        return false;
      }

      initComplete = true;
      return true;
    } catch {
      this._destroyWebGPU();
      return false;
    }
  }

  _configureWebGpuCanvasIfNeeded(colorInfo = this._colorInfo) {
    const wantExtendedHdr = Boolean(
      this._displaySupportsHdr
      && this._filters.toneMapMode === TONE_MAP_MODE.OFF
      && this._isHdrContent(colorInfo),
    );
    if (wantExtendedHdr !== this._gpuExtendedHdr) {
      this._configureWebGpuCanvas(wantExtendedHdr);
    }
  }

  _configureWebGpuCanvas(wantExtendedHdr, skipSyncPipelines = false) {
    if (!this._gpuDevice || !this._gpuContext) return;
    const usageWithCopy = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;

    if (wantExtendedHdr) {
      try {
        this._gpuContext.configure({
          device: this._gpuDevice,
          format: 'rgba16float',
          colorSpace: 'srgb',
          alphaMode: 'opaque',
          toneMapping: { mode: 'extended' },
          usage: usageWithCopy,
        });
        this._gpuCanvasFormat = 'rgba16float';
        this._gpuExtendedHdr = true;
        this._gpuCanCopySrc = true;
        if (!skipSyncPipelines) this._ensureWebGpuPipelinesSync('rgba16float');
        return;
      } catch {
        // Fall through cleanly to standard SDR preferredCanvasFormat
      }
    }

    try {
      this._gpuContext.configure({
        device: this._gpuDevice,
        format: this._gpuPreferredFormat,
        alphaMode: 'opaque',
        usage: usageWithCopy,
      });
      this._gpuCanvasFormat = this._gpuPreferredFormat;
      this._gpuExtendedHdr = false;
      this._gpuCanCopySrc = true;
    } catch {
      this._gpuContext.configure({
        device: this._gpuDevice,
        format: this._gpuPreferredFormat,
        alphaMode: 'opaque',
      });
      this._gpuCanvasFormat = this._gpuPreferredFormat;
      this._gpuExtendedHdr = false;
      this._gpuCanCopySrc = false;
    }
    if (!skipSyncPipelines) this._ensureWebGpuPipelinesSync(this._gpuCanvasFormat);
  }

  async _ensureWebGpuPipelinesAsync(format) {
    if (this._gpuPipelinesByFormat.has(format)) {
      return this._gpuPipelinesByFormat.get(format);
    }
    const device = this._gpuDevice;
    const makeDesc = (label, module) => ({
      label: `${label}-${format}`,
      layout: 'auto',
      vertex: { module, entryPoint: 'vsMain' },
      fragment: {
        module,
        entryPoint: 'fsMain',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-strip' },
    });

    const [external, rgba, yuv] = await Promise.all([
      device.createRenderPipelineAsync(makeDesc('pipe-external', this._gpuModules.external)),
      device.createRenderPipelineAsync(makeDesc('pipe-rgba', this._gpuModules.rgba)),
      device.createRenderPipelineAsync(makeDesc('pipe-yuv', this._gpuModules.yuv)),
    ]);

    const set = { external, rgba, yuv };
    this._gpuPipelinesByFormat.set(format, set);
    return set;
  }

  _ensureWebGpuPipelinesSync(format) {
    if (this._gpuPipelinesByFormat.has(format)) {
      return this._gpuPipelinesByFormat.get(format);
    }
    if (!this._gpuDevice || !this._gpuModules) return null;
    const device = this._gpuDevice;
    const makeDesc = (label, module) => ({
      label: `${label}-${format}`,
      layout: 'auto',
      vertex: { module, entryPoint: 'vsMain' },
      fragment: {
        module,
        entryPoint: 'fsMain',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-strip' },
    });

    const set = {
      external: device.createRenderPipeline(makeDesc('pipe-external', this._gpuModules.external)),
      rgba: device.createRenderPipeline(makeDesc('pipe-rgba', this._gpuModules.rgba)),
      yuv: device.createRenderPipeline(makeDesc('pipe-yuv', this._gpuModules.yuv)),
    };
    this._gpuPipelinesByFormat.set(format, set);
    return set;
  }

  _replaceCanvasForFallback() {
    const oldCanvas = this._canvas;
    if (!oldCanvas) return null;

    if (
      typeof document !== 'undefined'
      && typeof document.createElement === 'function'
      && (oldCanvas.parentNode || (typeof HTMLCanvasElement !== 'undefined' && oldCanvas instanceof HTMLCanvasElement))
    ) {
      const fresh = document.createElement('canvas');
      if (oldCanvas.id) fresh.id = oldCanvas.id;
      if (oldCanvas.className) fresh.className = oldCanvas.className;
      if (oldCanvas.style?.cssText) fresh.style.cssText = oldCanvas.style.cssText;
      if (oldCanvas.attributes && typeof oldCanvas.attributes.length === 'number') {
        for (let i = 0; i < oldCanvas.attributes.length; i++) {
          const attr = oldCanvas.attributes[i];
          if (
            attr
            && attr.name !== 'id'
            && attr.name !== 'class'
            && attr.name !== 'style'
            && attr.name !== 'width'
            && attr.name !== 'height'
          ) {
            fresh.setAttribute(attr.name, attr.value);
          }
        }
      }
      fresh.width = oldCanvas.width || 1;
      fresh.height = oldCanvas.height || 1;
      if (oldCanvas.parentNode && typeof oldCanvas.parentNode.replaceChild === 'function') {
        oldCanvas.parentNode.replaceChild(fresh, oldCanvas);
      }
      this._canvas = fresh;
      this._canvasLockedToWebGpu = false;
      return fresh;
    }

    if (typeof OffscreenCanvas !== 'undefined' && oldCanvas instanceof OffscreenCanvas) {
      const fresh = new OffscreenCanvas(oldCanvas.width || 1, oldCanvas.height || 1);
      this._canvas = fresh;
      this._canvasLockedToWebGpu = false;
      return fresh;
    }

    this._canvasLockedToWebGpu = false;
    return oldCanvas;
  }

  async _handleWebGpuDeviceLost(info) {
    if (this._recovering || this._destroyed) return;
    this._recovering = true;
    this._contextLost = true;

    this._onContextLost?.({
      backend: GPU_BACKEND.WEBGPU,
      reason: info?.reason || 'unknown',
      message: info?.message || 'WebGPU device lost',
    });

    const now = Date.now();
    this._webgpuLossTimestamps = this._webgpuLossTimestamps.filter((ts) => now - ts < 5000);
    this._webgpuLossTimestamps.push(now);
    const canRetryWebGpu = !this._webgpuDisabledAfterLoss && this._webgpuLossTimestamps.length <= 1;

    this._destroyWebGPU();

    try {
      if (canRetryWebGpu) {
        const restored = await this._initWebGPU();
        if (restored && !this._destroyed) {
          this._backend = GPU_BACKEND.WEBGPU;
          this._contextLost = false;
          this._recovering = false;
          this._onContextRestored?.({ backend: GPU_BACKEND.WEBGPU, canvas: this._canvas });
          return;
        }
      }

      // Cap reached or WebGPU recovery failed: disable WebGPU for this renderer instance and
      // swap in a fresh un-locked <canvas> so WebGL2 (or Canvas2D) can bind cleanly.
      this._webgpuDisabledAfterLoss = true;
      if (!this._destroyed && this._canvasLockedToWebGpu) {
        this._replaceCanvasForFallback();
      }

      if (!this._destroyed && this._initWebGL2()) {
        this._backend = GPU_BACKEND.WEBGL2;
        this._initialized = true;
        this._contextLost = false;
        this._recovering = false;
        this._onBackendChange?.(this._backend, this._canvas);
        this._onContextRestored?.({ backend: this._backend, canvas: this._canvas });
        return;
      }

      if (!this._destroyed && this._initCanvas2D()) {
        this._backend = GPU_BACKEND.CANVAS2D;
        this._initialized = true;
        this._contextLost = false;
        this._recovering = false;
        this._onBackendChange?.(this._backend, this._canvas);
        this._onContextRestored?.({ backend: this._backend, canvas: this._canvas });
        return;
      }

      this._backend = GPU_BACKEND.NONE;
    } finally {
      this._recovering = false;
    }
  }

  _renderVideoFrameWebGPU(source, srcW, srcH, preserveCopyForScreenshot) {
    const device = this._gpuDevice;
    const ctx = this._gpuContext;
    if (!device || !ctx) return false;

    const pipelines = this._ensureWebGpuPipelinesSync(this._gpuCanvasFormat);
    if (!pipelines) return false;

    device.queue.writeBuffer(this._gpuUniformBuffer, 0, this._uniformData);

    // Primary zero-copy path: device.importExternalTexture
    let usedExternal = false;
    try {
      const externalTex = device.importExternalTexture({ source });
      const bindGroup = device.createBindGroup({
        layout: pipelines.external.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._gpuUniformBuffer } },
          { binding: 1, resource: this._gpuSampler },
          { binding: 2, resource: externalTex },
        ],
      });

      const currentTex = ctx.getCurrentTexture();
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: currentTex.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      pass.setPipeline(pipelines.external);
      pass.setBindGroup(0, bindGroup);
      pass.draw(4);
      pass.end();

      if (preserveCopyForScreenshot && this._gpuCanCopySrc) {
        this._copySwapchainToLastFrameTex(encoder, currentTex);
      }

      device.queue.submit([encoder.finish()]);
      this._hasRenderedFrame = true;
      usedExternal = true;
      return true;
    } catch {
      if (usedExternal) return false;
      // Fall back to copyExternalImageToTexture below
    }

    // Secondary WebGPU path: copyExternalImageToTexture -> rgba8unorm 2D texture
    try {
      if (!this._gpuRgbaTex || this._gpuRgbaTexSize.w !== srcW || this._gpuRgbaTexSize.h !== srcH) {
        this._gpuRgbaTex?.destroy?.();
        this._gpuRgbaTex = device.createTexture({
          label: 'video-rgba-fallback',
          size: { width: srcW, height: srcH, depthOrArrayLayers: 1 },
          format: 'rgba8unorm',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
        });
        this._gpuRgbaTexSize = { w: srcW, h: srcH };
        this._gpuRgbaBindGroup = null;
      }

      device.queue.copyExternalImageToTexture(
        { source },
        { texture: this._gpuRgbaTex },
        { width: srcW, height: srcH },
      );

      const bindGroup = device.createBindGroup({
        layout: pipelines.rgba.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._gpuUniformBuffer } },
          { binding: 1, resource: this._gpuSampler },
          { binding: 2, resource: this._gpuRgbaTex.createView() },
        ],
      });

      const currentTex = ctx.getCurrentTexture();
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: currentTex.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      pass.setPipeline(pipelines.rgba);
      pass.setBindGroup(0, bindGroup);
      pass.draw(4);
      pass.end();

      if (preserveCopyForScreenshot && this._gpuCanCopySrc) {
        this._copySwapchainToLastFrameTex(encoder, currentTex);
      }

      device.queue.submit([encoder.finish()]);
      this._hasRenderedFrame = true;
      return true;
    } catch {
      return false;
    }
  }

  _copySwapchainToLastFrameTex(encoder, swapchainTex) {
    try {
      const w = swapchainTex.width;
      const h = swapchainTex.height;
      const fmt = this._gpuCanvasFormat;
      if (
        !this._gpuLastFrameTex
        || this._gpuLastFrameMeta.w !== w
        || this._gpuLastFrameMeta.h !== h
        || this._gpuLastFrameMeta.format !== fmt
      ) {
        this._gpuLastFrameTex?.destroy?.();
        this._gpuLastFrameTex = this._gpuDevice.createTexture({
          label: 'last-frame-snapshot',
          size: { width: w, height: h, depthOrArrayLayers: 1 },
          format: fmt,
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
        });
        this._gpuLastFrameMeta = { w, h, format: fmt };
        const pipelines = this._ensureWebGpuPipelinesSync(fmt);
        this._gpuLastFrameBindGroup = pipelines
          ? this._gpuDevice.createBindGroup({
            layout: pipelines.rgba.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: this._gpuIdentityUniformBuffer } },
              { binding: 1, resource: this._gpuSampler },
              { binding: 2, resource: this._gpuLastFrameTex.createView() },
            ],
          })
          : null;
      }

      encoder.copyTextureToTexture(
        { texture: swapchainTex },
        { texture: this._gpuLastFrameTex },
        { width: w, height: h, depthOrArrayLayers: 1 },
      );
    } catch {
      // Non-fatal: screenshot backup copy is best-effort
    }
  }

  _submitWebGpuLastFrameBlit() {
    if (
      !this._gpuDevice
      || !this._gpuContext
      || !this._gpuLastFrameBindGroup
      || this._gpuLastFrameMeta.format !== this._gpuCanvasFormat
    ) {
      return;
    }
    const pipelines = this._ensureWebGpuPipelinesSync(this._gpuCanvasFormat);
    if (!pipelines) return;
    try {
      const currentTex = this._gpuContext.getCurrentTexture();
      const encoder = this._gpuDevice.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: currentTex.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      pass.setPipeline(pipelines.rgba);
      pass.setBindGroup(0, this._gpuLastFrameBindGroup);
      pass.draw(4);
      pass.end();
      this._gpuDevice.queue.submit([encoder.finish()]);
    } catch {
      // ignore
    }
  }

  _renderYuvFrameWebGPU(frame, desc, planeBytes) {
    const device = this._gpuDevice;
    const ctx = this._gpuContext;
    if (!device || !ctx) return false;

    const pipelines = this._ensureWebGpuPipelinesSync(this._gpuCanvasFormat);
    if (!pipelines) return false;

    let bindGroupDirty = !this._gpuYuvBindGroup;

    // Upload each plane into its pooled GPUTexture (zero CPU YUV->RGB conversion)
    for (let i = 0; i < desc.planeCount; i++) {
      const pDesc = desc.planes[i];
      const meta = this._gpuYuvMeta[i];
      if (!this._gpuYuvTextures[i] || !meta || meta.w !== pDesc.w || meta.h !== pDesc.h || meta.fmt !== pDesc.wgpuFmt) {
        this._gpuYuvTextures[i]?.destroy?.();
        this._gpuYuvTextures[i] = device.createTexture({
          label: `yuv-plane-${i}-${pDesc.wgpuFmt}`,
          size: { width: pDesc.w, height: pDesc.h, depthOrArrayLayers: 1 },
          format: pDesc.wgpuFmt,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        this._gpuYuvMeta[i] = { w: pDesc.w, h: pDesc.h, fmt: pDesc.wgpuFmt };
        bindGroupDirty = true;
      }

      const rowBytes = pDesc.w * pDesc.bpp;
      const srcStride = (Array.isArray(frame.linesize) && frame.linesize[i] > 0)
        ? frame.linesize[i]
        : rowBytes;
      const srcData = planeBytes[i];

      // WebGPU writeTexture requires bytesPerRow to be a multiple of 256
      if (
        srcStride >= rowBytes
        && (srcStride & 255) === 0
        && srcData.byteLength >= srcStride * (pDesc.h - 1) + rowBytes
      ) {
        device.queue.writeTexture(
          { texture: this._gpuYuvTextures[i] },
          srcData,
          { offset: 0, bytesPerRow: srcStride, rowsPerImage: pDesc.h },
          { width: pDesc.w, height: pDesc.h, depthOrArrayLayers: 1 },
        );
      } else {
        const alignedStride = (rowBytes + 255) & ~255;
        const staging = this._getStagingBuffer(i, alignedStride * pDesc.h);
        const maxRows = Math.min(pDesc.h, Math.floor((srcData.byteLength + Math.max(0, srcStride - rowBytes)) / Math.max(1, srcStride)));
        for (let row = 0; row < maxRows; row++) {
          const srcOff = row * srcStride;
          const endOff = Math.min(srcOff + rowBytes, srcData.byteLength);
          if (endOff > srcOff) {
            staging.set(srcData.subarray(srcOff, endOff), row * alignedStride);
          }
        }
        device.queue.writeTexture(
          { texture: this._gpuYuvTextures[i] },
          staging,
          { offset: 0, bytesPerRow: alignedStride, rowsPerImage: pDesc.h },
          { width: pDesc.w, height: pDesc.h, depthOrArrayLayers: 1 },
        );
      }
    }

    // Track whether bind group layout format changed
    if (this._gpuYuvBindGroupFormat !== this._gpuCanvasFormat) {
      bindGroupDirty = true;
    }

    if (bindGroupDirty) {
      const viewY = this._gpuYuvTextures[0].createView();
      const viewU = this._gpuYuvTextures[1].createView();
      const viewV = (desc.planeCount >= 3 && this._gpuYuvTextures[2])
        ? this._gpuYuvTextures[2].createView()
        : this._gpuDummyTex.createView();

      this._gpuYuvBindGroup = device.createBindGroup({
        layout: pipelines.yuv.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._gpuUniformBuffer } },
          { binding: 1, resource: this._gpuSampler },
          { binding: 2, resource: viewY },
          { binding: 3, resource: viewU },
          { binding: 4, resource: viewV },
        ],
      });
      this._gpuYuvBindGroupFormat = this._gpuCanvasFormat;
    }

    device.queue.writeBuffer(this._gpuUniformBuffer, 0, this._uniformData);
    return this._submitWebGpuYuvPass();
  }

  _submitWebGpuYuvPass() {
    const device = this._gpuDevice;
    const ctx = this._gpuContext;
    if (!device || !ctx || !this._gpuYuvBindGroup) return false;
    const pipelines = this._ensureWebGpuPipelinesSync(this._gpuCanvasFormat);
    if (!pipelines) return false;

    try {
      const currentTex = ctx.getCurrentTexture();
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: currentTex.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      pass.setPipeline(pipelines.yuv);
      pass.setBindGroup(0, this._gpuYuvBindGroup);
      pass.draw(4);
      pass.end();
      device.queue.submit([encoder.finish()]);
      this._hasRenderedFrame = true;
      return true;
    } catch {
      return false;
    }
  }

  _destroyWebGPU() {
    this._intentionalWebGpuDestroy = true;
    this._gpuDeviceLostEpoch++;
    this._gpuRgbaTex?.destroy?.();
    this._gpuRgbaTex = null;
    this._gpuRgbaTexSize = { w: 0, h: 0 };
    this._gpuRgbaBindGroup = null;

    for (let i = 0; i < 3; i++) {
      this._gpuYuvTextures[i]?.destroy?.();
      this._gpuYuvTextures[i] = null;
      this._gpuYuvMeta[i] = null;
    }
    this._gpuDummyTex?.destroy?.();
    this._gpuDummyTex = null;
    this._gpuYuvBindGroup = null;
    this._gpuYuvBindGroupFormat = null;

    this._gpuLastFrameTex?.destroy?.();
    this._gpuLastFrameTex = null;
    this._gpuLastFrameMeta = { w: 0, h: 0, format: '' };
    this._gpuLastFrameBindGroup = null;

    this._gpuUniformBuffer?.destroy?.();
    this._gpuUniformBuffer = null;
    this._gpuIdentityUniformBuffer?.destroy?.();
    this._gpuIdentityUniformBuffer = null;

    this._gpuPipelinesByFormat?.clear?.();
    this._gpuModules = null;
    this._gpuSampler = null;

    try {
      this._gpuContext?.unconfigure?.();
    } catch {
      // ignore
    }
    try {
      this._gpuDevice?.destroy?.();
    } catch {
      // ignore
    }
    this._gpuDevice = null;
    this._gpuAdapter = null;
    this._gpuContext = null;
    this._gpuExtendedHdr = false;
  }

  // --------------------------------------------------------------------------
  // WebGL2 Backend (Mandatory Fallback)
  // --------------------------------------------------------------------------

  _initWebGL2() {
    if (!this._canvas || typeof this._canvas.getContext !== 'function') return false;

    try {
      const gl = this._canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        desynchronized: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: true,
      });
      if (!gl) return false;

      this._gl = gl;
      if (!this._buildWebGL2Resources()) {
        this._gl = null;
        return false;
      }

      this._attachWebGL2ContextListeners();
      return true;
    } catch {
      this._destroyWebGL2();
      return false;
    }
  }

  _buildWebGL2Resources() {
    const gl = this._gl;
    if (!gl) return false;

    const rgbaProg = this._compileGlProgram(gl, GLSL_VERTEX_SHADER, GLSL_RGBA_FRAGMENT_SHADER);
    const yuvProg = this._compileGlProgram(gl, GLSL_VERTEX_SHADER, GLSL_YUV_FRAGMENT_SHADER);
    if (!rgbaProg || !yuvProg) {
      if (rgbaProg) gl.deleteProgram(rgbaProg);
      if (yuvProg) gl.deleteProgram(yuvProg);
      return false;
    }

    this._glRgbaProg = {
      program: rgbaProg,
      uParams: gl.getUniformLocation(rgbaProg, 'u_params'),
      uTex0: gl.getUniformLocation(rgbaProg, 'u_tex0'),
    };
    this._glYuvProg = {
      program: yuvProg,
      uParams: gl.getUniformLocation(yuvProg, 'u_params'),
      uTexY: gl.getUniformLocation(yuvProg, 'u_texY'),
      uTexU: gl.getUniformLocation(yuvProg, 'u_texU'),
      uTexV: gl.getUniformLocation(yuvProg, 'u_texV'),
    };

    this._glVao = gl.createVertexArray();
    this._glRgbaTex = this._createGlTexture(gl, gl.LINEAR);

    for (let i = 0; i < 3; i++) {
      this._glYuvTextures[i] = this._createGlTexture(gl, gl.LINEAR);
      this._glYuvMeta[i] = null;
      // Seed 1x1 dummy pixel so incomplete textures never trigger WebGL warnings
      gl.bindTexture(gl.TEXTURE_2D, this._glYuvTextures[i]);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([128]));
    }

    gl.bindTexture(gl.TEXTURE_2D, null);
    return true;
  }

  _compileGlShader(gl, type, source) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  _compileGlProgram(gl, vsSource, fsSource) {
    const vs = this._compileGlShader(gl, gl.VERTEX_SHADER, vsSource);
    if (!vs) return null;
    const fs = this._compileGlShader(gl, gl.FRAGMENT_SHADER, fsSource);
    if (!fs) {
      gl.deleteShader(vs);
      return null;
    }
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  _createGlTexture(gl, filter) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    return tex;
  }

  _attachWebGL2ContextListeners() {
    if (!this._canvas || typeof this._canvas.addEventListener !== 'function') return;
    if (this._boundGlContextLost) return;

    this._boundGlContextLost = (event) => {
      event.preventDefault();
      this._contextLost = true;
      this._glRgbaProg = null;
      this._glYuvProg = null;
      this._glVao = null;
      this._glRgbaTex = null;
      this._glYuvTextures = [null, null, null];
      this._glYuvMeta = [null, null, null];
      this._onContextLost?.({ backend: GPU_BACKEND.WEBGL2, event });
    };

    this._boundGlContextRestored = (event) => {
      if (this._destroyed) return;
      this._contextLost = false;
      if (this._gl && this._buildWebGL2Resources()) {
        this._gl.viewport(0, 0, this._canvas.width, this._canvas.height);
        this._onContextRestored?.({ backend: GPU_BACKEND.WEBGL2, event });
      }
    };

    this._canvas.addEventListener('webglcontextlost', this._boundGlContextLost, false);
    this._canvas.addEventListener('webglcontextrestored', this._boundGlContextRestored, false);
  }

  _renderVideoFrameWebGL2(source) {
    const gl = this._gl;
    if (!gl || !this._glRgbaProg || !this._glRgbaTex || gl.isContextLost()) {
      return false;
    }

    try {
      gl.viewport(0, 0, this._canvas.width, this._canvas.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.useProgram(this._glRgbaProg.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._glRgbaTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

      gl.uniform1i(this._glRgbaProg.uTex0, 0);
      gl.uniform4fv(this._glRgbaProg.uParams, this._uniformData);

      gl.bindVertexArray(this._glVao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);

      this._hasRenderedFrame = true;
      return true;
    } catch {
      return false;
    }
  }

  _renderYuvFrameWebGL2(frame, desc, planeBytes) {
    const gl = this._gl;
    if (!gl || !this._glYuvProg || gl.isContextLost()) {
      return false;
    }

    try {
      gl.viewport(0, 0, this._canvas.width, this._canvas.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.useProgram(this._glYuvProg.program);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

      const isPacked16 = (
        desc.layout === SHADER_ENUM.YUV_LAYOUT.PLANAR_16BIT_LE
        || desc.layout === SHADER_ENUM.YUV_LAYOUT.P010_16BIT_MSB
      );
      const texFilter = isPacked16 ? gl.NEAREST : gl.LINEAR;

      for (let i = 0; i < desc.planeCount; i++) {
        const pDesc = desc.planes[i];
        const tex = this._glYuvTextures[i];
        const meta = this._glYuvMeta[i];

        let internalFmt = gl.R8;
        let fmt = gl.RED;
        if (pDesc.glKind === 'rg8') {
          internalFmt = gl.RG8;
          fmt = gl.RG;
        } else if (pDesc.glKind === 'rgba8') {
          internalFmt = gl.RGBA8;
          fmt = gl.RGBA;
        }

        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, tex);

        if (!meta || meta.filter !== texFilter) {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, texFilter);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, texFilter);
        }

        const rowBytes = pDesc.w * pDesc.bpp;
        const srcStride = (Array.isArray(frame.linesize) && frame.linesize[i] > 0)
          ? frame.linesize[i]
          : rowBytes;
        const srcData = planeBytes[i];

        let uploadBuf = srcData;
        if (
          srcStride === rowBytes
          && srcData.byteLength >= rowBytes * pDesc.h
        ) {
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        } else if (
          srcStride > rowBytes
          && (srcStride % pDesc.bpp) === 0
          && srcData.byteLength >= srcStride * (pDesc.h - 1) + rowBytes
        ) {
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, srcStride / pDesc.bpp);
        } else {
          // Pack tightly into reusable staging buffer
          const tight = this._getStagingBuffer(i, rowBytes * pDesc.h);
          for (let row = 0; row < pDesc.h; row++) {
            const srcOff = row * srcStride;
            const endOff = Math.min(srcOff + rowBytes, srcData.byteLength);
            if (endOff > srcOff) {
              tight.set(srcData.subarray(srcOff, endOff), row * rowBytes);
            }
          }
          uploadBuf = tight;
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        }

        const needsAlloc = !meta || meta.w !== pDesc.w || meta.h !== pDesc.h || meta.internalFmt !== internalFmt;
        if (needsAlloc) {
          gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, pDesc.w, pDesc.h, 0, fmt, gl.UNSIGNED_BYTE, uploadBuf);
          this._glYuvMeta[i] = { w: pDesc.w, h: pDesc.h, internalFmt, filter: texFilter };
        } else {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, pDesc.w, pDesc.h, fmt, gl.UNSIGNED_BYTE, uploadBuf);
          this._glYuvMeta[i].filter = texFilter;
        }
      }

      // Bind dummy plane 2 texture for 2-plane formats (NV12 / P010LE)
      if (desc.planeCount < 3) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this._glYuvTextures[2]);
      }

      // Restore UNPACK_ROW_LENGTH cleanly
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);

      gl.uniform1i(this._glYuvProg.uTexY, 0);
      gl.uniform1i(this._glYuvProg.uTexU, 1);
      gl.uniform1i(this._glYuvProg.uTexV, 2);
      gl.uniform4fv(this._glYuvProg.uParams, this._uniformData);

      gl.bindVertexArray(this._glVao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);

      this._hasRenderedFrame = true;
      return true;
    } catch {
      try {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      } catch {
        // ignore
      }
      return false;
    }
  }

  _redrawWebGL2LastYuv() {
    const gl = this._gl;
    if (!gl || !this._glYuvProg || gl.isContextLost()) return false;
    try {
      gl.viewport(0, 0, this._canvas.width, this._canvas.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this._glYuvProg.program);
      for (let i = 0; i < 3; i++) {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, this._glYuvTextures[i]);
      }
      gl.uniform1i(this._glYuvProg.uTexY, 0);
      gl.uniform1i(this._glYuvProg.uTexU, 1);
      gl.uniform1i(this._glYuvProg.uTexV, 2);
      gl.uniform4fv(this._glYuvProg.uParams, this._uniformData);
      gl.bindVertexArray(this._glVao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
      return true;
    } catch {
      return false;
    }
  }

  _destroyWebGL2() {
    if (this._canvas && typeof this._canvas.removeEventListener === 'function') {
      if (this._boundGlContextLost) {
        this._canvas.removeEventListener('webglcontextlost', this._boundGlContextLost, false);
      }
      if (this._boundGlContextRestored) {
        this._canvas.removeEventListener('webglcontextrestored', this._boundGlContextRestored, false);
      }
    }
    this._boundGlContextLost = null;
    this._boundGlContextRestored = null;

    const gl = this._gl;
    if (gl && !gl.isContextLost()) {
      try {
        if (this._glRgbaProg?.program) gl.deleteProgram(this._glRgbaProg.program);
        if (this._glYuvProg?.program) gl.deleteProgram(this._glYuvProg.program);
        if (this._glVao) gl.deleteVertexArray(this._glVao);
        if (this._glRgbaTex) gl.deleteTexture(this._glRgbaTex);
        for (let i = 0; i < 3; i++) {
          if (this._glYuvTextures[i]) gl.deleteTexture(this._glYuvTextures[i]);
        }
      } catch {
        // ignore GL cleanup errors
      }
    }

    this._gl = null;
    this._glRgbaProg = null;
    this._glYuvProg = null;
    this._glVao = null;
    this._glRgbaTex = null;
    this._glYuvTextures = [null, null, null];
    this._glYuvMeta = [null, null, null];
  }

  // --------------------------------------------------------------------------
  // Canvas2D Last-Resort Fallback Backend
  // --------------------------------------------------------------------------

  _initCanvas2D() {
    if (!this._canvas || typeof this._canvas.getContext !== 'function') return false;
    try {
      const ctx = this._canvas.getContext('2d', { alpha: false });
      if (!ctx) return false;
      this._ctx2d = ctx;
      return true;
    } catch {
      return false;
    }
  }

  _renderVideoFrameCanvas2D(source, srcW, srcH) {
    const ctx = this._ctx2d;
    if (!ctx) return false;
    try {
      this._drawCanvas2dTransformed(ctx, source, srcW, srcH);
      this._hasRenderedFrame = true;
      return true;
    } catch {
      return false;
    }
  }

  _renderYuvFrameCanvas2D(frame, desc, planeBytes, range, matrixId) {
    const ctx = this._ctx2d;
    if (!ctx) return false;

    const w = frame.width | 0;
    const h = frame.height | 0;

    if (!this._c2dYuvCanvas || this._c2dYuvCanvas.width !== w || this._c2dYuvCanvas.height !== h) {
      const off = this._createOffscreen2d(w, h);
      this._c2dYuvCanvas = off.canvas;
      this._c2dYuvCtx = off.ctx;
      this._c2dImageData = off.ctx.createImageData(w, h);
    }

    const out = this._c2dImageData.data;
    const yPlane = planeBytes[0];
    const uPlane = planeBytes[1];
    const vPlane = desc.planeCount >= 3 ? planeBytes[2] : null;
    const strideY = frame.linesize?.[0] || (desc.planes[0].w * desc.planes[0].bpp);
    const strideU = frame.linesize?.[1] || (desc.planes[1].w * desc.planes[1].bpp);
    const strideV = desc.planeCount >= 3
      ? (frame.linesize?.[2] || (desc.planes[2].w * desc.planes[2].bpp))
      : 0;

    const is16 = desc.layout === SHADER_ENUM.YUV_LAYOUT.PLANAR_16BIT_LE;
    const isNv12 = desc.layout === SHADER_ENUM.YUV_LAYOUT.NV12_8BIT;
    const isP010 = desc.layout === SHADER_ENUM.YUV_LAYOUT.P010_16BIT_MSB;
    const invMax = desc.invMaxSample;

    const scaleX = desc.chromaW / w;
    const scaleY = desc.chromaH / h;

    // Matrix coefficients
    let rv = 1.5748;
    let gu = -0.187324;
    let gv = -0.468124;
    let bu = 1.8556;
    if (matrixId === SHADER_ENUM.COLOR_MATRIX.BT2020) {
      rv = 1.4746;
      gu = -0.164553;
      gv = -0.571353;
      bu = 1.8814;
    } else if (matrixId === SHADER_ENUM.COLOR_MATRIX.BT601) {
      rv = 1.402;
      gu = -0.344136;
      gv = -0.714136;
      bu = 1.772;
    }

    for (let y = 0; y < h; y++) {
      const cy = Math.min(desc.chromaH - 1, Math.floor(y * scaleY));
      const yRow = y * strideY;
      const uRow = cy * strideU;
      const vRow = cy * strideV;
      let dst = y * w * 4;

      for (let x = 0; x < w; x++) {
        const cx = Math.min(desc.chromaW - 1, Math.floor(x * scaleX));
        let yRaw;
        let uRaw;
        let vRaw;

        if (is16) {
          const yi = yRow + x * 2;
          const ui = uRow + cx * 2;
          const vi = vRow + cx * 2;
          yRaw = (yPlane[yi] + (yPlane[yi + 1] << 8)) * invMax;
          uRaw = (uPlane[ui] + (uPlane[ui + 1] << 8)) * invMax;
          vRaw = (vPlane[vi] + (vPlane[vi + 1] << 8)) * invMax;
        } else if (isNv12) {
          yRaw = yPlane[yRow + x] / 255;
          const uvi = uRow + cx * 2;
          uRaw = uPlane[uvi] / 255;
          vRaw = uPlane[uvi + 1] / 255;
        } else if (isP010) {
          const yi = yRow + x * 2;
          const uvi = uRow + cx * 4;
          yRaw = ((yPlane[yi] + (yPlane[yi + 1] << 8)) >> 6) / 1023;
          uRaw = ((uPlane[uvi] + (uPlane[uvi + 1] << 8)) >> 6) / 1023;
          vRaw = ((uPlane[uvi + 2] + (uPlane[uvi + 3] << 8)) >> 6) / 1023;
        } else {
          yRaw = yPlane[yRow + x] / 255;
          uRaw = uPlane[uRow + cx] / 255;
          vRaw = vPlane[vRow + cx] / 255;
        }

        let r;
        let g;
        let b;
        if (matrixId === SHADER_ENUM.COLOR_MATRIX.IDENTITY_GBR) {
          g = (yRaw - range.yOffset) * range.yScale;
          b = (uRaw - range.yOffset) * range.yScale;
          r = (vRaw - range.yOffset) * range.yScale;
        } else {
          const yn = (yRaw - range.yOffset) * range.yScale;
          const un = (uRaw - range.cOffset) * range.cScale;
          const vn = (vRaw - range.cOffset) * range.cScale;
          r = yn + rv * vn;
          g = yn + gu * un + gv * vn;
          b = yn + bu * un;
        }

        out[dst++] = r <= 0 ? 0 : r >= 1 ? 255 : (r * 255 + 0.5) | 0;
        out[dst++] = g <= 0 ? 0 : g >= 1 ? 255 : (g * 255 + 0.5) | 0;
        out[dst++] = b <= 0 ? 0 : b >= 1 ? 255 : (b * 255 + 0.5) | 0;
        out[dst++] = 255;
      }
    }

    this._c2dYuvCtx.putImageData(this._c2dImageData, 0, 0);
    this._drawCanvas2dTransformed(ctx, this._c2dYuvCanvas, w, h);
    this._hasRenderedFrame = true;
    return true;
  }

  _drawCanvas2dTransformed(ctx, source, srcW, srcH) {
    const cw = this._canvas.width;
    const ch = this._canvas.height;
    const tf = computeVideoTransformMatrix(srcW, srcH, cw, ch, this._filters);
    const f = this._filters;

    ctx.save();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cw, ch);

    // Best-effort Canvas2D picture adjustments via CSS filter
    const filterParts = [];
    if (Math.abs(f.brightness) > 0.001) {
      filterParts.push(`brightness(${Math.max(0, 1 + f.brightness).toFixed(3)})`);
    }
    if (Math.abs(f.contrast - 1) > 0.001) {
      filterParts.push(`contrast(${Math.max(0, f.contrast).toFixed(3)})`);
    }
    if (Math.abs(f.saturation - 1) > 0.001) {
      filterParts.push(`saturate(${Math.max(0, f.saturation).toFixed(3)})`);
    }
    if (Math.abs(f.hue) > 0.001) {
      filterParts.push(`hue-rotate(${f.hue.toFixed(1)}deg)`);
    }
    if ('filter' in ctx) {
      ctx.filter = filterParts.length > 0 ? filterParts.join(' ') : 'none';
    }

    const drawW = cw * tf.scaleX;
    const drawH = ch * tf.scaleY;
    const cx = cw * 0.5 + tf.offsetX * (cw * 0.5);
    const cy = ch * 0.5 - tf.offsetY * (ch * 0.5);
    const normRot = (((f.rotation || 0) % 360) + 360) % 360;
    const rad = (normRot * Math.PI) / 180;
    const swapped = Math.abs(normRot - 90) < 1e-3 || Math.abs(normRot - 270) < 1e-3;

    ctx.translate(cx, cy);
    ctx.scale(tf.flipX, tf.flipY);
    if (rad !== 0) ctx.rotate(rad);

    const rectW = swapped ? drawH : drawW;
    const rectH = swapped ? drawW : drawH;
    ctx.drawImage(source, -rectW * 0.5, -rectH * 0.5, rectW, rectH);
    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // Screenshot Compositing & PNG Encoding Helpers
  // --------------------------------------------------------------------------

  _createOffscreen2d(width, height) {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      return { canvas, ctx };
    }
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      return { canvas, ctx };
    }
    throw new Error('Cannot create 2D canvas for screenshot in this environment');
  }

  async _readbackWebGpuTextureTo2d(dstCtx, srcTex, format, dstW, dstH) {
    const device = this._gpuDevice;
    if (!device || !srcTex || srcTex.width <= 0 || srcTex.height <= 0) return false;
    const w = srcTex.width;
    const h = srcTex.height;
    const isFloat16 = format === 'rgba16float';
    const isBgra = format === 'bgra8unorm';
    const bytesPerPixel = isFloat16 ? 8 : 4;
    const bytesPerRow = Math.ceil((w * bytesPerPixel) / 256) * 256;

    let readBuf = null;
    try {
      readBuf = device.createBuffer({
        label: 'screenshot-readback',
        size: bytesPerRow * h,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer(
        { texture: srcTex },
        { buffer: readBuf, bytesPerRow, rowsPerImage: h },
        { width: w, height: h, depthOrArrayLayers: 1 },
      );
      device.queue.submit([encoder.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);

      const mapped = new Uint8Array(readBuf.getMappedRange());
      const tmp = this._createOffscreen2d(w, h);
      const imgData = tmp.ctx.createImageData(w, h);
      const out = imgData.data;

      if (isFloat16) {
        const u16 = new Uint16Array(mapped.buffer, mapped.byteOffset, mapped.byteLength >> 1);
        const shortsPerRow = bytesPerRow >> 1;
        for (let y = 0; y < h; y++) {
          let srcOff = y * shortsPerRow;
          let dstOff = y * w * 4;
          for (let x = 0; x < w; x++) {
            const r = float16ToFloat32(u16[srcOff++]);
            const g = float16ToFloat32(u16[srcOff++]);
            const b = float16ToFloat32(u16[srcOff++]);
            srcOff++; // skip alpha
            out[dstOff++] = r <= 0 ? 0 : r >= 1 ? 255 : (r * 255 + 0.5) | 0;
            out[dstOff++] = g <= 0 ? 0 : g >= 1 ? 255 : (g * 255 + 0.5) | 0;
            out[dstOff++] = b <= 0 ? 0 : b >= 1 ? 255 : (b * 255 + 0.5) | 0;
            out[dstOff++] = 255;
          }
        }
      } else if (isBgra) {
        for (let y = 0; y < h; y++) {
          let srcOff = y * bytesPerRow;
          let dstOff = y * w * 4;
          for (let x = 0; x < w; x++) {
            const b = mapped[srcOff++];
            const g = mapped[srcOff++];
            const r = mapped[srcOff++];
            srcOff++; // skip alpha
            out[dstOff++] = r;
            out[dstOff++] = g;
            out[dstOff++] = b;
            out[dstOff++] = 255;
          }
        }
      } else {
        for (let y = 0; y < h; y++) {
          let srcOff = y * bytesPerRow;
          let dstOff = y * w * 4;
          for (let x = 0; x < w; x++) {
            out[dstOff++] = mapped[srcOff++];
            out[dstOff++] = mapped[srcOff++];
            out[dstOff++] = mapped[srcOff++];
            srcOff++;
            out[dstOff++] = 255;
          }
        }
      }

      readBuf.unmap();
      readBuf.destroy();
      readBuf = null;

      if (w === dstW && h === dstH) {
        dstCtx.putImageData(imgData, 0, 0);
      } else {
        tmp.ctx.putImageData(imgData, 0, 0);
        this._drawContained(dstCtx, tmp.canvas, w, h, dstW, dstH);
      }
      return true;
    } catch {
      if (readBuf) {
        try { readBuf.unmap(); } catch { /* ignore */ }
        try { readBuf.destroy(); } catch { /* ignore */ }
      }
      return false;
    }
  }

  _drawContained(ctx, src, srcW, srcH, dstW, dstH) {
    if (srcW <= 0 || srcH <= 0) return;
    if (srcW === dstW && srcH === dstH) {
      ctx.drawImage(src, 0, 0, dstW, dstH);
      return;
    }
    const srcAspect = srcW / srcH;
    const dstAspect = dstW / dstH;
    let w = dstW;
    let h = dstH;
    let x = 0;
    let y = 0;
    if (srcAspect > dstAspect) {
      h = dstW / srcAspect;
      y = (dstH - h) * 0.5;
    } else {
      w = dstH * srcAspect;
      x = (dstW - w) * 0.5;
    }
    ctx.drawImage(src, x, y, w, h);
  }

  _extractOverlayText(textOverlay) {
    if (!textOverlay) return '';
    if (typeof textOverlay === 'string') {
      return textOverlay.trim();
    }
    if (typeof textOverlay === 'object') {
      if (textOverlay.classList?.contains?.('hidden')) return '';
      if (textOverlay.style?.display === 'none' || textOverlay.style?.visibility === 'hidden') return '';
      const raw = typeof textOverlay.innerText === 'string'
        ? textOverlay.innerText
        : (typeof textOverlay.textContent === 'string' ? textOverlay.textContent : '');
      return raw.trim();
    }
    return '';
  }

  _drawSubtitleTextOverlay(ctx, text, width, height) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return;

    const fontSize = Math.max(18, Math.round(height * 0.044));
    const lineHeight = Math.round(fontSize * 1.32);
    const padX = Math.round(fontSize * 0.55);
    const padY = Math.round(fontSize * 0.25);

    ctx.save();
    ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const bottomMargin = Math.round(height * 0.065);
    const totalH = lines.length * lineHeight;
    let y = height - bottomMargin - totalH + lineHeight * 0.5;

    for (const line of lines) {
      const metrics = ctx.measureText(line);
      const boxW = Math.min(width * 0.92, metrics.width + padX * 2);
      const boxH = fontSize + padY * 2;
      const boxX = (width - boxW) * 0.5;
      const boxY = y - boxH * 0.5;

      // Translucent cinema pill backdrop
      ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
      if (typeof ctx.roundRect === 'function') {
        ctx.beginPath();
        ctx.roundRect(boxX, boxY, boxW, boxH, Math.round(fontSize * 0.22));
        ctx.fill();
      } else {
        ctx.fillRect(boxX, boxY, boxW, boxH);
      }

      // Crisp outline + white fill
      ctx.lineWidth = Math.max(2, Math.round(fontSize * 0.09));
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.88)';
      ctx.strokeText(line, width * 0.5, y, width * 0.9);

      ctx.fillStyle = '#ffffff';
      ctx.fillText(line, width * 0.5, y, width * 0.9);
      y += lineHeight;
    }

    ctx.restore();
  }

  _canvasToPngBlob(canvas) {
    if (typeof canvas.convertToBlob === 'function') {
      return canvas.convertToBlob({ type: 'image/png' });
    }
    return new Promise((resolve, reject) => {
      if (typeof canvas.toBlob !== 'function') {
        reject(new Error('Canvas does not support PNG Blob export'));
        return;
      }
      canvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Failed to encode screenshot PNG Blob'));
        }
      }, 'image/png');
    });
  }
}
