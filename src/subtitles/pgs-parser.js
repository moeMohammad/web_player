/**
 * Spec-compliant Blu-ray PGS (Presentation Graphic Stream) binary parser & RLE decoder.
 * Pure ESM, zero DOM dependencies — runs in Web Workers and Node.js unit tests.
 *
 * Fixes ALL verified PGS bugs:
 * - Tracks PCS compositionState (0x00 Normal, 0x40 Acquisition, 0x80 Epoch Start):
 *   clears objects/windows/palettes ONLY on Epoch Start (supports palette fades & ODS reuse)
 * - Multi-palette map (`Map<paletteId, Uint32Array(256)>`) cloning on partial PDS updates
 *   so untouched entries are preserved and prior display-set snapshots stay immutable
 * - Limited-range BT.709 (HD: width >= 1280 || height > 576) & BT.601 (SD) YCbCr -> packed RGBA
 * - Fixes RLE double-newline wrap bug (never increments `y` before `00 00` EOL)
 * - Properly draws opaque color-0 runs when palette entry 0 has alpha > 0
 * - Respects PCS cropping rectangles and WDS clipping windows
 * - Allocates exact `width * height` Uint32Array (zero 16-31 MB `MAX_HEIGHT=4096` churn)
 * - Fixes trailing 13-byte END boundary (`offset + 13 <= byteLength`)
 * - Fixes unsigned 32-bit PTS (`view.getUint32(offset, false) / 90000`)
 * - Sorts display sets BEFORE computing `endTime` (`setEndTimes`)
 * - Supports lazy `.sup` indexing (`indexSupFile`) AND incremental MKV `S_HDMV/PGS` streaming (`PgsStreamDecoder`)
 */

// ============================================================================
// PGS Constants & Endianness
// ============================================================================

export const PGS_SEGMENT_TYPE = Object.freeze({
  PDS: 0x14, // Palette Definition Segment
  ODS: 0x15, // Object Definition Segment
  PCS: 0x16, // Presentation Composition Segment
  WDS: 0x17, // Window Definition Segment
  END: 0x80, // End of Display Set Segment
});

export const PGS_COMPOSITION_STATE = Object.freeze({
  NORMAL: 0x00,
  ACQUISITION: 0x40,
  EPOCH_START: 0x80,
});

const PG_MAGIC_0 = 0x50; // 'P'
const PG_MAGIC_1 = 0x47; // 'G'
const SUP_HEADER_SIZE = 13;
const MKV_SEG_HEADER_SIZE = 3;

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

// ============================================================================
// Color Space Conversion (Limited-Range BT.709 HD / BT.601 SD)
// ============================================================================

/**
 * Clamp float channel to integer `[0, 255]`.
 * @param {number} v
 * @returns {number}
 */
function clampByte(v) {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return (v + 0.5) | 0;
}

/**
 * Pack RGBA bytes into a single Uint32 matching `Uint8ClampedArray` memory order.
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @param {number} a
 * @returns {number}
 */
export function packRgba(r, g, b, a) {
  if (IS_LITTLE_ENDIAN) {
    return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
  }
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

/**
 * Convert limited-range YCbCr + Alpha to RGBA bytes using BT.709 (HD) or BT.601 (SD).
 * Note: Blu-ray PGS PDS entry byte order is `(id, Y, Cr, Cb, Alpha)`.
 *
 * @param {number} yVal - Luminance (16..235)
 * @param {number} crVal - Red chroma difference (16..240)
 * @param {number} cbVal - Blue chroma difference (16..240)
 * @param {number} alpha - Alpha (0..255)
 * @param {boolean} isHD - True for BT.709 (`videoWidth >= 1280 || videoHeight > 576`), false for BT.601
 * @returns {{ r: number, g: number, b: number, a: number, packed: number }}
 */
export function ycbcrToRgba(yVal, crVal, cbVal, alpha, isHD) {
  const y = 1.1643835616438356 * (yVal - 16);
  const cr = crVal - 128;
  const cb = cbVal - 128;

  let r;
  let g;
  let b;
  if (isHD) {
    // Limited-range ITU-R BT.709 (Kr = 0.2126, Kb = 0.0722)
    r = clampByte(y + 1.7927410714285714 * cr);
    g = clampByte(y - 0.21324861427372963 * cb - 0.532909328559444 * cr);
    b = clampByte(y + 2.1124017857142854 * cb);
  } else {
    // Limited-range ITU-R BT.601 (Kr = 0.299, Kb = 0.114)
    r = clampByte(y + 1.5960267857142858 * cr);
    g = clampByte(y - 0.39176229009491365 * cb - 0.8129676472377708 * cr);
    b = clampByte(y + 2.017232142857143 * cb);
  }

  const a = clampByte(alpha);
  return { r, g, b, a, packed: packRgba(r, g, b, a) };
}

/**
 * Determine whether a PGS video descriptor represents HD (BT.709) or SD (BT.601).
 * @param {number} videoWidth
 * @param {number} videoHeight
 * @returns {boolean}
 */
export function isHdResolution(videoWidth, videoHeight) {
  if (!videoWidth && !videoHeight) return true;
  return videoWidth >= 1280 || videoHeight > 576;
}

// ============================================================================
// PGS RLE Decoder & Display Set Compositor
// ============================================================================

/**
 * Decode a Blu-ray PGS RLE-compressed object into an exact-size RGBA `Uint8ClampedArray`.
 *
 * - Allocates exact `width * height` `Uint32Array` (zero 16-31 MB scratch allocations)
 * - Uses `Uint32Array.fill()` for high-speed run writes
 * - Does NOT double-increment `y` when a run reaches `x === width` before `00 00` EOL
 * - Draws color-0 runs whenever `paletteUint32[0]` has non-zero RGBA (alpha > 0)
 *
 * @param {Uint8Array} rleBytes
 * @param {number} width
 * @param {number} height
 * @param {Uint32Array} paletteUint32 - 256-entry packed RGBA palette
 * @returns {Uint8ClampedArray}
 */
export function decodePgsObjectRle(rleBytes, width, height, paletteUint32) {
  if (width <= 0 || height <= 0 || !rleBytes || !paletteUint32) {
    return new Uint8ClampedArray(0);
  }

  const totalPixels = width * height;
  const pixels32 = new Uint32Array(totalPixels);
  const len = rleBytes.length;

  let i = 0;
  let x = 0;
  let y = 0;
  let rowOffset = 0;

  while (i < len && y < height) {
    const b1 = rleBytes[i++];

    if (b1 !== 0) {
      // Single pixel of color b1
      if (x < width) {
        const color = paletteUint32[b1] >>> 0;
        if (color !== 0) {
          pixels32[rowOffset + x] = color;
        }
        x++;
      }
      continue;
    }

    // b1 === 0: escape sequence
    if (i >= len) break;
    const b2 = rleBytes[i++];

    if (b2 === 0) {
      // Mandatory End-Of-Line marker: advance exactly one scanline
      x = 0;
      y++;
      rowOffset = y * width;
      continue;
    }

    const flag = b2 & 0xC0;
    let count = 0;
    let colorIndex = 0;

    if (flag === 0x00) {
      // 00 00LLLLLL -> L pixels of color 0 (1..63)
      count = b2 & 0x3F;
      colorIndex = 0;
    } else if (flag === 0x40) {
      // 00 01LLLLLL LLLLLLLL -> L pixels of color 0 (0..16383)
      if (i >= len) break;
      count = ((b2 & 0x3F) << 8) | rleBytes[i++];
      colorIndex = 0;
    } else if (flag === 0x80) {
      // 00 10LLLLLL CCCCCCCC -> L pixels of color C (1..63)
      if (i >= len) break;
      count = b2 & 0x3F;
      colorIndex = rleBytes[i++];
    } else {
      // 00 11LLLLLL LLLLLLLL CCCCCCCC -> L pixels of color C (0..16383)
      if (i + 1 >= len) break;
      count = ((b2 & 0x3F) << 8) | rleBytes[i++];
      colorIndex = rleBytes[i++];
    }

    if (count > 0 && x < width) {
      const avail = width - x;
      const drawCount = count < avail ? count : avail;
      const color = paletteUint32[colorIndex] >>> 0;
      // Only skip fill if color is fully transparent 0x00000000 (buffer is already zeroed).
      // Opaque color-0 runs (when palette[0] has alpha > 0) ARE written!
      if (color !== 0) {
        pixels32.fill(color, rowOffset + x, rowOffset + x + drawCount);
      }
      x += drawCount;
    }
  }

  return new Uint8ClampedArray(pixels32.buffer);
}

/**
 * Decode and compose a complete PGS display-set snapshot into a tightly bounded RGBA bitmap,
 * honoring PCS cropping rects and WDS window clipping rects.
 *
 * @param {PgsDisplaySet} displaySet
 * @returns {{ x: number, y: number, width: number, height: number, videoWidth: number, videoHeight: number, rgba: Uint8ClampedArray } | null}
 */
export function composePgsDisplaySet(displaySet) {
  if (!displaySet || displaySet.isClear || !displaySet.objects || displaySet.objects.length === 0) {
    return null;
  }

  const palette = displaySet.palette;
  if (!palette) return null;

  const videoWidth = displaySet.videoWidth || 1920;
  const videoHeight = displaySet.videoHeight || 1080;

  /** @type {Array<{ dx: number, dy: number, sx: number, sy: number, sw: number, sh: number, srcWidth: number, rgba: Uint8ClampedArray }>} */
  const placements = [];

  for (let i = 0; i < displaySet.objects.length; i++) {
    const obj = displaySet.objects[i];
    if (!obj || !obj.rle || obj.width <= 0 || obj.height <= 0) continue;

    // Source sub-rectangle from PCS cropping
    let sx = 0;
    let sy = 0;
    let sw = obj.width;
    let sh = obj.height;

    if (obj.crop) {
      sx = Math.max(0, obj.crop.x);
      sy = Math.max(0, obj.crop.y);
      sw = Math.min(obj.crop.width, Math.max(0, obj.width - sx));
      sh = Math.min(obj.crop.height, Math.max(0, obj.height - sy));
    }

    let dx = obj.x;
    let dy = obj.y;

    // Clip destination rectangle to WDS window if present
    if (obj.window && obj.window.width > 0 && obj.window.height > 0) {
      const win = obj.window;
      if (dx < win.x) {
        const diff = win.x - dx;
        sx += diff;
        sw -= diff;
        dx = win.x;
      }
      if (dy < win.y) {
        const diff = win.y - dy;
        sy += diff;
        sh -= diff;
        dy = win.y;
      }
      const maxRight = win.x + win.width;
      const maxBottom = win.y + win.height;
      if (dx + sw > maxRight) {
        sw = maxRight - dx;
      }
      if (dy + sh > maxBottom) {
        sh = maxBottom - dy;
      }
    }

    if (sw <= 0 || sh <= 0) continue;

    const rgba = decodePgsObjectRle(obj.rle, obj.width, obj.height, palette);
    if (rgba.byteLength === 0) continue;

    placements.push({
      dx,
      dy,
      sx,
      sy,
      sw,
      sh,
      srcWidth: obj.width,
      rgba,
    });
  }

  if (placements.length === 0) return null;

  // Fast path: single uncropped, unclipped object -> zero extra buffer copy!
  if (placements.length === 1) {
    const p = placements[0];
    if (p.sx === 0 && p.sy === 0 && p.sw === p.srcWidth && p.sh * p.srcWidth * 4 === p.rgba.byteLength) {
      return {
        x: p.dx,
        y: p.dy,
        width: p.sw,
        height: p.sh,
        videoWidth,
        videoHeight,
        rgba: p.rgba,
      };
    }
  }

  // Tight bounding box across all visible placements
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    if (p.dx < minX) minX = p.dx;
    if (p.dy < minY) minY = p.dy;
    if (p.dx + p.sw > maxX) maxX = p.dx + p.sw;
    if (p.dy + p.sh > maxY) maxY = p.dy + p.sh;
  }

  const boxWidth = maxX - minX;
  const boxHeight = maxY - minY;
  if (boxWidth <= 0 || boxHeight <= 0) return null;

  const out32 = new Uint32Array(boxWidth * boxHeight);
  const outBytes = new Uint8ClampedArray(out32.buffer);

  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    const src32 = new Uint32Array(p.rgba.buffer, p.rgba.byteOffset, p.rgba.byteLength >>> 2);
    const offsetX = p.dx - minX;
    const offsetY = p.dy - minY;

    if (i === 0) {
      // First layer: fast direct row copy
      for (let row = 0; row < p.sh; row++) {
        const srcRowStart = (p.sy + row) * p.srcWidth + p.sx;
        const dstRowStart = (offsetY + row) * boxWidth + offsetX;
        out32.set(src32.subarray(srcRowStart, srcRowStart + p.sw), dstRowStart);
      }
    } else {
      // Subsequent overlapping objects: Porter-Duff source-over alpha composite
      for (let row = 0; row < p.sh; row++) {
        const srcRowStart = (p.sy + row) * p.srcWidth + p.sx;
        const dstRowStart = (offsetY + row) * boxWidth + offsetX;
        for (let col = 0; col < p.sw; col++) {
          const sPixel = src32[srcRowStart + col];
          if (sPixel === 0) continue;
          const dIdx = (dstRowStart + col) << 2;
          const sIdx = (srcRowStart + col) << 2;
          const sa = p.rgba[sIdx + 3];
          if (sa === 255 || outBytes[dIdx + 3] === 0) {
            out32[dstRowStart + col] = sPixel;
          } else if (sa > 0) {
            const da = outBytes[dIdx + 3];
            const invSa = 255 - sa;
            const outA = sa + ((da * invSa + 127) / 255 | 0);
            if (outA > 0) {
              outBytes[dIdx] = ((p.rgba[sIdx] * sa + outBytes[dIdx] * da * invSa / 255) / outA) | 0;
              outBytes[dIdx + 1] = ((p.rgba[sIdx + 1] * sa + outBytes[dIdx + 1] * da * invSa / 255) / outA) | 0;
              outBytes[dIdx + 2] = ((p.rgba[sIdx + 2] * sa + outBytes[dIdx + 2] * da * invSa / 255) / outA) | 0;
              outBytes[dIdx + 3] = outA;
            }
          }
        }
      }
    }
  }

  return {
    x: minX,
    y: minY,
    width: boxWidth,
    height: boxHeight,
    videoWidth,
    videoHeight,
    rgba: outBytes,
  };
}

// ============================================================================
// Display-Set Timeline Sorting & End-Time Calculation
// ============================================================================

/**
 * Sort display sets chronologically by `startTime` FIRST, then compute `endTime`
 * for each entry from the next display set's `startTime`.
 *
 * @template {{ startTime: number, endTime: number, isClear?: boolean, _seq?: number }} T
 * @param {T[]} displaySets
 * @returns {T[]}
 */
export function setEndTimes(displaySets) {
  if (!Array.isArray(displaySets) || displaySets.length === 0) {
    return displaySets || [];
  }

  displaySets.sort((a, b) => (a.startTime - b.startTime) || ((a._seq || 0) - (b._seq || 0)));

  for (let i = 0; i < displaySets.length; i++) {
    if (i + 1 < displaySets.length) {
      displaySets[i].endTime = displaySets[i + 1].startTime;
    } else {
      displaySets[i].endTime = displaySets[i].isClear ? displaySets[i].startTime : Infinity;
    }
  }

  return displaySets;
}

// ============================================================================
// Stateful PGS Stream Decoder (Supports MKV `S_HDMV/PGS` & `.sup` Segments)
// ============================================================================

/**
 * @typedef {Object} PgsDisplaySetObject
 * @property {number} objectId
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} rle
 * @property {{ x: number, y: number, width: number, height: number } | null} crop
 * @property {{ id: number, x: number, y: number, width: number, height: number } | null} window
 */

/**
 * @typedef {Object} PgsDisplaySet
 * @property {number} startTime - Presentation timestamp in seconds
 * @property {number} endTime - End timestamp in seconds (updated via `setEndTimes`)
 * @property {number} videoWidth
 * @property {number} videoHeight
 * @property {number} compositionNumber
 * @property {number} compositionState
 * @property {boolean} isClear
 * @property {Uint32Array | null} palette - Immutable 256-entry packed RGBA palette snapshot
 * @property {PgsDisplaySetObject[]} objects
 * @property {number} _seq
 */

/**
 * Concatenate an array of `Uint8Array` chunks in O(n) single allocation.
 * @param {Uint8Array[]} chunks
 * @returns {Uint8Array}
 */
function concatChunks(chunks) {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

/**
 * Detach a small slice from a large oversized backing ArrayBuffer so retaining RLE bytes
 * never pins a large 1 MB network/file read chunk in memory.
 * @param {Uint8Array} slice
 * @param {boolean} allowZeroCopy
 * @returns {Uint8Array}
 */
function retainRleSlice(slice, allowZeroCopy) {
  if (allowZeroCopy) return slice;
  // Copy if the backing ArrayBuffer is significantly larger than this slice
  if (slice.buffer.byteLength > slice.byteLength * 2 && slice.buffer.byteLength > 16384) {
    return slice.slice();
  }
  return slice;
}

/**
 * Stateful Blu-ray PGS stream decoder.
 * Accepts incremental MKV `S_HDMV/PGS` packets (3-byte raw segment header) OR `.sup`-framed
 * segments (13-byte `PG` header) and emits lightweight `PgsDisplaySet` snapshots on every
 * `END (0x80)` segment without eagerly decoding RGBA pixels.
 */
export class PgsStreamDecoder {
  /**
   * @param {{ allowZeroCopyRle?: boolean }} [options]
   */
  constructor(options = {}) {
    this._allowZeroCopyRle = !!options.allowZeroCopyRle;
    this._seqCounter = 0;
    this.reset();
  }

  /** Reset all epoch and pending segment state. */
  reset() {
    /** @type {Map<number, Uint32Array>} */
    this.palettes = new Map();
    /** @type {Map<number, { id: number, version: number, width: number, height: number, rle: Uint8Array }>} */
    this.objects = new Map();
    /** @type {Map<number, { id: number, x: number, y: number, width: number, height: number }>} */
    this.windows = new Map();
    /** @type {Map<number, { version: number, width: number, height: number, chunks: Uint8Array[] }>} */
    this._pendingOds = new Map();
    /** @type {any | null} */
    this._pendingPcs = null;
    /** @type {any[]} */
    this._lastActiveCompObjects = [];
    this.videoWidth = 0;
    this.videoHeight = 0;
  }

  /**
   * Clear epoch-scoped resources (called ONLY on PCS `compositionState === 0x80` Epoch Start).
   */
  _clearEpoch() {
    this.palettes.clear();
    this.objects.clear();
    this.windows.clear();
    this._pendingOds.clear();
    this._lastActiveCompObjects = [];
  }

  /**
   * Feed one MKV `S_HDMV/PGS` packet (containing 1 or more raw 3-byte-header PGS segments,
   * or `.sup`-framed `PG` segments) and return any display sets finalized by `END (0x80)`.
   *
   * @param {Uint8Array | ArrayBuffer} data
   * @param {number} timestampSec - Presentation timestamp in seconds from container
   * @returns {PgsDisplaySet[]}
   */
  pushPacket(data, timestampSec) {
    const bytes = data instanceof Uint8Array
      ? data
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : null;

    if (!bytes || bytes.byteLength < MKV_SEG_HEADER_SIZE) {
      return [];
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    /** @type {PgsDisplaySet[]} */
    const completed = [];

    // Auto-detect `.sup`-framed segments (`PG` + 4B PTS + 4B DTS + 1B type + 2B size)
    // vs Matroska `S_HDMV/PGS` raw segments (1B type + 2B size)
    const isSupFramed = (
      bytes.byteLength >= SUP_HEADER_SIZE
      && bytes[0] === PG_MAGIC_0
      && bytes[1] === PG_MAGIC_1
      && this._isValidSegmentType(bytes[10])
      && SUP_HEADER_SIZE + view.getUint16(11, false) <= bytes.byteLength
    );

    if (isSupFramed) {
      let offset = 0;
      while (offset + SUP_HEADER_SIZE <= bytes.byteLength) {
        if (bytes[offset] !== PG_MAGIC_0 || bytes[offset + 1] !== PG_MAGIC_1) {
          offset++;
          continue;
        }
        const ptsSec = view.getUint32(offset + 2, false) / 90000;
        const segType = bytes[offset + 10];
        const segSize = view.getUint16(offset + 11, false);
        const payloadStart = offset + SUP_HEADER_SIZE;
        const payloadEnd = payloadStart + segSize;
        if (payloadEnd > bytes.byteLength) break;

        const payload = bytes.subarray(payloadStart, payloadEnd);
        const finished = this._processSegment(segType, payload, ptsSec);
        if (finished) completed.push(finished);

        offset = payloadEnd;
      }
      return completed;
    }

    // Standard Matroska `S_HDMV/PGS` packet: 1 or more `[type: u8, size: u16be, payload...]`
    let offset = 0;
    const pts = Number.isFinite(timestampSec) ? timestampSec : 0;

    while (offset + MKV_SEG_HEADER_SIZE <= bytes.byteLength) {
      const segType = bytes[offset];
      const segSize = view.getUint16(offset + 1, false);
      const payloadStart = offset + MKV_SEG_HEADER_SIZE;
      const payloadEnd = payloadStart + segSize;
      if (payloadEnd > bytes.byteLength) break;

      const payload = bytes.subarray(payloadStart, payloadEnd);
      const finished = this._processSegment(segType, payload, pts);
      if (finished) completed.push(finished);

      offset = payloadEnd;
    }

    return completed;
  }

  /**
   * Process a single decoded PGS segment payload.
   * @param {number} segType
   * @param {Uint8Array} payload
   * @param {number} ptsSec
   * @returns {PgsDisplaySet | null}
   */
  _processSegment(segType, payload, ptsSec) {
    switch (segType) {
      case PGS_SEGMENT_TYPE.PCS:
        return this._parsePCS(payload, ptsSec);
      case PGS_SEGMENT_TYPE.WDS:
        this._parseWDS(payload);
        return null;
      case PGS_SEGMENT_TYPE.PDS:
        this._parsePDS(payload);
        return null;
      case PGS_SEGMENT_TYPE.ODS:
        this._parseODS(payload);
        return null;
      case PGS_SEGMENT_TYPE.END:
        return this._finalizeDisplaySet();
      default:
        return null;
    }
  }

  /**
   * @param {number} segType
   * @returns {boolean}
   */
  _isValidSegmentType(segType) {
    return (
      segType === PGS_SEGMENT_TYPE.PDS
      || segType === PGS_SEGMENT_TYPE.ODS
      || segType === PGS_SEGMENT_TYPE.PCS
      || segType === PGS_SEGMENT_TYPE.WDS
      || segType === PGS_SEGMENT_TYPE.END
    );
  }

  /**
   * Parse Presentation Composition Segment (`0x16`).
   * @param {Uint8Array} payload
   * @param {number} ptsSec
   * @returns {PgsDisplaySet | null}
   */
  _parsePCS(payload, ptsSec) {
    if (payload.byteLength < 11) return null;

    // Safety net: if a previous PCS never received an END segment, finalize it first
    let flushedPrev = null;
    if (this._pendingPcs) {
      flushedPrev = this._finalizeDisplaySet();
    }

    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const videoWidth = view.getUint16(0, false);
    const videoHeight = view.getUint16(2, false);
    // byte 4: frameRate (ignored per BD spec)
    const compositionNumber = view.getUint16(5, false);
    const compositionState = payload[7];
    const paletteUpdateFlag = payload[8];
    const paletteId = payload[9];
    const compObjCount = payload[10];

    if (videoWidth > 0 && videoHeight > 0) {
      this.videoWidth = videoWidth;
      this.videoHeight = videoHeight;
    }

    // Clear epoch objects, windows, and palettes ONLY on Epoch Start (0x80)
    if ((compositionState & 0xC0) === PGS_COMPOSITION_STATE.EPOCH_START) {
      this._clearEpoch();
    }

    const compositionObjects = [];
    let pos = 11;
    for (let i = 0; i < compObjCount; i++) {
      if (pos + 8 > payload.byteLength) break;
      const objectId = view.getUint16(pos, false);
      const windowId = payload[pos + 2];
      const croppedFlag = payload[pos + 3];
      const x = view.getUint16(pos + 4, false);
      const y = view.getUint16(pos + 6, false);
      pos += 8;

      let crop = null;
      // Blu-ray HDMV PGS composition_flag: 0x80 = object cropped, 0x40 = forced subtitle
      const forced = (croppedFlag & 0x40) !== 0;
      if ((croppedFlag & 0x80) !== 0) {
        if (pos + 8 > payload.byteLength) break;
        crop = {
          x: view.getUint16(pos, false),
          y: view.getUint16(pos + 2, false),
          width: view.getUint16(pos + 4, false),
          height: view.getUint16(pos + 6, false),
        };
        pos += 8;
      }

      compositionObjects.push({ objectId, windowId, x, y, crop, forced });
    }

    this._pendingPcs = {
      pts: ptsSec,
      videoWidth: videoWidth || this.videoWidth || 1920,
      videoHeight: videoHeight || this.videoHeight || 1080,
      compositionNumber,
      compositionState,
      paletteUpdateFlag,
      paletteId,
      compositionObjects,
    };

    return flushedPrev;
  }

  /**
   * Parse Window Definition Segment (`0x17`).
   * @param {Uint8Array} payload
   */
  _parseWDS(payload) {
    if (payload.byteLength < 1) return;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const windowCount = payload[0];

    let pos = 1;
    for (let i = 0; i < windowCount; i++) {
      if (pos + 9 > payload.byteLength) break;
      const id = payload[pos];
      const x = view.getUint16(pos + 1, false);
      const y = view.getUint16(pos + 3, false);
      const width = view.getUint16(pos + 5, false);
      const height = view.getUint16(pos + 7, false);
      this.windows.set(id, { id, x, y, width, height });
      pos += 9;
    }
  }

  /**
   * Parse Palette Definition Segment (`0x14`).
   * Clones existing epoch palette before patching so untouched entries remain intact
   * and earlier display-set snapshots retain their exact palette colors/alphas.
   * @param {Uint8Array} payload
   */
  _parsePDS(payload) {
    if (payload.byteLength < 2) return;
    const paletteId = payload[0];
    // byte 1: paletteVersion

    const existing = this.palettes.get(paletteId);
    const palette = existing ? new Uint32Array(existing) : new Uint32Array(256);

    const refWidth = this._pendingPcs?.videoWidth || this.videoWidth || 1920;
    const refHeight = this._pendingPcs?.videoHeight || this.videoHeight || 1080;
    const isHD = isHdResolution(refWidth, refHeight);

    let pos = 2;
    while (pos + 5 <= payload.byteLength) {
      const entryId = payload[pos];
      const yVal = payload[pos + 1];
      const crVal = payload[pos + 2];
      const cbVal = payload[pos + 3];
      const alpha = payload[pos + 4];
      palette[entryId] = ycbcrToRgba(yVal, crVal, cbVal, alpha, isHD).packed;
      pos += 5;
    }

    this.palettes.set(paletteId, palette);
  }

  /**
   * Parse Object Definition Segment (`0x15`), supporting single-segment zero-copy and
   * O(n) multi-segment fragmented ODS reassembly.
   * @param {Uint8Array} payload
   */
  _parseODS(payload) {
    if (payload.byteLength < 4) return;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const objectId = view.getUint16(0, false);
    const version = payload[2];
    const seqFlag = payload[3];

    const isFirst = (seqFlag & 0x80) !== 0;
    const isLast = (seqFlag & 0x40) !== 0;

    if (isFirst) {
      if (payload.byteLength < 11) return;
      // bytes 4..6: 24-bit objectDataLength (includes 4 bytes for width + height)
      const width = view.getUint16(7, false);
      const height = view.getUint16(9, false);
      const rleSlice = payload.subarray(11);

      if (isLast) {
        this._pendingOds.delete(objectId);
        this.objects.set(objectId, {
          id: objectId,
          version,
          width,
          height,
          rle: retainRleSlice(rleSlice, this._allowZeroCopyRle),
        });
      } else {
        this._pendingOds.set(objectId, {
          version,
          width,
          height,
          chunks: [retainRleSlice(rleSlice, this._allowZeroCopyRle)],
        });
      }
      return;
    }

    // Continuation or final fragment
    const pending = this._pendingOds.get(objectId);
    if (!pending) return;

    const rleSlice = payload.subarray(4);
    pending.chunks.push(retainRleSlice(rleSlice, this._allowZeroCopyRle));

    if (isLast) {
      this._pendingOds.delete(objectId);
      this.objects.set(objectId, {
        id: objectId,
        version: pending.version,
        width: pending.width,
        height: pending.height,
        rle: concatChunks(pending.chunks),
      });
    }
  }

  /**
   * Finalize current pending PCS on `END (0x80)` into a lightweight immutable `PgsDisplaySet`.
   * Does NOT clear epoch objects/windows/palettes — those persist until next Epoch Start (`0x80`).
   * @returns {PgsDisplaySet | null}
   */
  _finalizeDisplaySet() {
    const pcs = this._pendingPcs;
    this._pendingPcs = null;
    if (!pcs) return null;

    let compObjects = pcs.compositionObjects;
    if (
      compObjects.length === 0
      && (pcs.paletteUpdateFlag & 0x80) !== 0
      && this._lastActiveCompObjects.length > 0
    ) {
      // Defensive handling for streams that emit a palette-only fade without repeating compObjects
      compObjects = this._lastActiveCompObjects;
    } else if (compObjects.length > 0) {
      this._lastActiveCompObjects = compObjects;
    } else {
      this._lastActiveCompObjects = [];
    }

    const palette = this.palettes.get(pcs.paletteId) || null;
    /** @type {PgsDisplaySetObject[]} */
    const resolvedObjects = [];

    for (let i = 0; i < compObjects.length; i++) {
      const comp = compObjects[i];
      const obj = this.objects.get(comp.objectId);
      if (!obj || obj.width <= 0 || obj.height <= 0) continue;

      const win = this.windows.get(comp.windowId) || null;
      resolvedObjects.push({
        objectId: comp.objectId,
        x: comp.x,
        y: comp.y,
        width: obj.width,
        height: obj.height,
        rle: obj.rle,
        crop: comp.crop ? { ...comp.crop } : null,
        window: win ? { ...win } : null,
      });
    }

    const isClear = resolvedObjects.length === 0;

    return {
      startTime: pcs.pts,
      endTime: Infinity,
      videoWidth: pcs.videoWidth,
      videoHeight: pcs.videoHeight,
      compositionNumber: pcs.compositionNumber,
      compositionState: pcs.compositionState,
      isClear,
      palette,
      objects: resolvedObjects,
      _seq: this._seqCounter++,
    };
  }
}

// ============================================================================
// Lightweight `.sup` File Indexer (Zero Eager RGBA Decoding!)
// ============================================================================

/**
 * Index an entire Blu-ray `.sup` file into lightweight display-set metadata snapshots
 * WITHOUT eagerly decoding any RLE pixel data into RAM.
 *
 * - Fixes trailing 13-byte `END` boundary (`offset + 13 <= bytes.byteLength`)
 * - Fixes unsigned 32-bit PTS (`view.getUint32(offset + 2, false) / 90000`)
 * - Sorts display sets BEFORE computing `endTime` (`setEndTimes`)
 * - Retains exact video resolution even when `displaySets[0]` is a clear display set
 *
 * @param {ArrayBuffer | Uint8Array} buffer
 * @returns {{ displaySets: PgsDisplaySet[], videoWidth: number, videoHeight: number }}
 */
export function indexSupFile(buffer) {
  const bytes = buffer instanceof Uint8Array
    ? buffer
    : buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : ArrayBuffer.isView(buffer)
        ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        : null;

  if (!bytes || bytes.byteLength < SUP_HEADER_SIZE) {
    return { displaySets: [], videoWidth: 1920, videoHeight: 1080 };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new PgsStreamDecoder({ allowZeroCopyRle: true });
  /** @type {PgsDisplaySet[]} */
  const displaySets = [];

  let offset = 0;
  // CRITICAL: `<=` (NOT `<`) so a final 13-byte END segment at `byteLength - 13` is NEVER dropped!
  while (offset + SUP_HEADER_SIZE <= bytes.byteLength) {
    if (bytes[offset] !== PG_MAGIC_0 || bytes[offset + 1] !== PG_MAGIC_1) {
      offset++;
      continue;
    }

    // Unsigned 32-bit big-endian 90 kHz PTS (fixes signed bit-shift overflow >= 0x80000000)
    const ptsSec = view.getUint32(offset + 2, false) / 90000;
    // bytes 6..9: DTS (90 kHz)
    const segType = bytes[offset + 10];
    const segSize = view.getUint16(offset + 11, false);

    const payloadStart = offset + SUP_HEADER_SIZE;
    const payloadEnd = payloadStart + segSize;
    if (payloadEnd > bytes.byteLength) {
      break;
    }

    const payload = bytes.subarray(payloadStart, payloadEnd);
    const finished = decoder._processSegment(segType, payload, ptsSec);
    if (finished) {
      displaySets.push(finished);
    }

    offset = payloadEnd;
  }

  // Flush any trailing unclosed PCS if the file was truncated right before final END
  const trailing = decoder._finalizeDisplaySet();
  if (trailing) {
    displaySets.push(trailing);
  }

  setEndTimes(displaySets);

  const videoWidth = decoder.videoWidth
    || displaySets.find((d) => d.videoWidth > 0)?.videoWidth
    || 1920;
  const videoHeight = decoder.videoHeight
    || displaySets.find((d) => d.videoHeight > 0)?.videoHeight
    || 1080;

  return { displaySets, videoWidth, videoHeight };
}
