/**
 * DVD VobSub (`S_VOBSUB`) CodecPrivate IDX header parser and MPEG-2 SPU packet decoder.
 * Pure ESM, zero DOM dependencies — runs in Web Workers and Node.js unit tests.
 *
 * Supports:
 * - MKV `S_VOBSUB` `CodecPrivate` parsing (`size: WxH`, 16-color `palette: RRGGBB, ...`,
 *   optional `custom colors` overrides)
 * - DVD SPU Display Control Sequence Table (`SP_DCSQT`):
 *   - `0x00` FSTA_DSP (forced start)
 *   - `0x01` STA_DSP (start display)
 *   - `0x02` STP_DSP (stop display -> exact duration in 1024/90000 s ticks)
 *   - `0x03` SET_COLOR (4x 4-bit palette index mapping)
 *   - `0x04` SET_CONTR (4x 4-bit alpha mapping, scaled 0..15 -> 0..255)
 *   - `0x05` SET_DAREA (12-bit x1/x2/y1/y2 display coordinates)
 *   - `0x06` SET_DSPXA (16-bit top & bottom interlaced field RLE offsets)
 *   - `0x07` CHG_COLCON (safely skipped)
 *   - `0xFF` CMD_END
 * - Interlaced 2-bit variable-length nibble RLE decoder (even rows top field, odd rows bottom field,
 *   including 0-run fill-to-EOL and per-line byte alignment)
 */

import { packRgba } from './pgs-parser.js';

const DEFAULT_PALETTE_HEX = [
  '000000', 'ffffff', '808080', 'c0c0c0',
  'ff0000', '00ff00', '0000ff', 'ffff00',
  'ff00ff', '00ffff', '800000', '008000',
  '000080', '808000', '800080', '008080',
];

const SPU_CMD = Object.freeze({
  FSTA_DSP: 0x00,
  STA_DSP: 0x01,
  STP_DSP: 0x02,
  SET_COLOR: 0x03,
  SET_CONTR: 0x04,
  SET_DAREA: 0x05,
  SET_DSPXA: 0x06,
  CHG_COLCON: 0x07,
  CMD_END: 0xFF,
});

const textDecoder = new TextDecoder('utf-8');

/**
 * Decode a `Uint8Array | ArrayBuffer | string` into UTF-8 text.
 * @param {Uint8Array | ArrayBuffer | string | null | undefined} input
 * @returns {string}
 */
function toUtf8String(input) {
  if (!input) return '';
  if (typeof input === 'string') return input;
  if (input instanceof Uint8Array) return textDecoder.decode(input);
  if (input instanceof ArrayBuffer) return textDecoder.decode(new Uint8Array(input));
  if (ArrayBuffer.isView(input)) {
    return textDecoder.decode(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  }
  return '';
}

/**
 * Parse a 6-digit hex color string into `[r, g, b]`.
 * @param {string} hex
 * @returns {[number, number, number] | null}
 */
function parseHexRgb(hex) {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  const v = Number.parseInt(clean, 16);
  return [(v >>> 16) & 0xFF, (v >>> 8) & 0xFF, v & 0xFF];
}

/**
 * Parse Matroska `S_VOBSUB` `CodecPrivate` (IDX header) into screen dimensions and 16-entry RGB palette.
 *
 * @typedef {Object} VobSubHeader
 * @property {number} videoWidth
 * @property {number} videoHeight
 * @property {Array<[number, number, number]>} paletteRgb - 16 RGB triples
 * @property {boolean} customColorsEnabled
 * @property {number[] | null} customTridx - 4 transparency flags (0 or 1)
 * @property {Array<[number, number, number]> | null} customColorsRgb - 4 RGB triples
 *
 * @param {Uint8Array | ArrayBuffer | string | null | undefined} codecPrivate
 * @returns {VobSubHeader}
 */
export function parseVobSubCodecPrivate(codecPrivate) {
  let videoWidth = 720;
  let videoHeight = 480;
  /** @type {Array<[number, number, number]>} */
  const paletteRgb = DEFAULT_PALETTE_HEX.map((h) => parseHexRgb(h) || [0, 0, 0]);
  let customColorsEnabled = false;
  /** @type {number[] | null} */
  let customTridx = null;
  /** @type {Array<[number, number, number]> | null} */
  let customColorsRgb = null;

  const text = toUtf8String(codecPrivate);
  if (!text) {
    return { videoWidth, videoHeight, paletteRgb, customColorsEnabled, customTridx, customColorsRgb };
  }

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;

    const sizeMatch = line.match(/^size\s*:\s*(\d+)\s*x\s*(\d+)/i);
    if (sizeMatch) {
      const w = Number.parseInt(sizeMatch[1], 10);
      const h = Number.parseInt(sizeMatch[2], 10);
      if (w > 0 && h > 0) {
        videoWidth = w;
        videoHeight = h;
      }
      continue;
    }

    const palMatch = line.match(/^palette\s*:\s*(.+)$/i);
    if (palMatch) {
      const entries = palMatch[1].split(',');
      for (let idx = 0; idx < 16 && idx < entries.length; idx++) {
        const rgb = parseHexRgb(entries[idx]);
        if (rgb) paletteRgb[idx] = rgb;
      }
      continue;
    }

    const customMatch = line.match(
      /^custom\s+colors\s*:\s*(ON|OFF)\s*,\s*tridx\s*:\s*([01]{4})\s*,\s*colors\s*:\s*(.+)$/i,
    );
    if (customMatch) {
      customColorsEnabled = customMatch[1].toUpperCase() === 'ON';
      customTridx = [
        Number(customMatch[2][0]),
        Number(customMatch[2][1]),
        Number(customMatch[2][2]),
        Number(customMatch[2][3]),
      ];
      const cols = customMatch[3].split(',').slice(0, 4).map((c) => parseHexRgb(c) || [0, 0, 0]);
      if (cols.length === 4) {
        customColorsRgb = cols;
      }
    }
  }

  return {
    videoWidth,
    videoHeight,
    paletteRgb,
    customColorsEnabled,
    customTridx,
    customColorsRgb,
  };
}

/**
 * Parse only the SPU control table (SP_DCSQT) without decoding RLE pixels.
 * Useful for lightweight packet timing extraction and validation.
 *
 * @param {Uint8Array} bytes
 * @returns {{
 *   controlOffset: number,
 *   colors: Uint8Array,
 *   alphas: Uint8Array,
 *   x1: number, y1: number, x2: number, y2: number,
 *   width: number, height: number,
 *   topFieldOffset: number,
 *   bottomFieldOffset: number,
 *   startDelaySec: number,
 *   duration: number,
 *   forced: boolean,
 * } | null}
 */
export function parseVobSubControlTable(bytes) {
  if (!bytes || bytes.byteLength < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const packetSize = view.getUint16(0, false);
  const controlOffset = view.getUint16(2, false);
  const effectiveLen = packetSize > 0 && packetSize <= bytes.byteLength
    ? packetSize
    : bytes.byteLength;

  if (controlOffset < 4 || controlOffset + 4 > effectiveLen) {
    return null;
  }

  const colors = new Uint8Array([0, 1, 2, 3]);
  const alphas = new Uint8Array([0, 255, 255, 255]);
  let x1 = 0;
  let y1 = 0;
  let x2 = 0;
  let y2 = 0;
  let hasArea = false;
  let topFieldOffset = 0;
  let bottomFieldOffset = 0;
  let hasOffsets = false;
  /** @type {number | null} */
  let startDelayTicks = null;
  /** @type {number | null} */
  let stopDelayTicks = null;
  let forced = false;

  let seqPos = controlOffset;
  let safetyCounter = 0;
  const MAX_SEQUENCES = 64;

  while (seqPos + 4 <= effectiveLen && safetyCounter++ < MAX_SEQUENCES) {
    const delayTicks = view.getUint16(seqPos, false);
    const nextOffset = view.getUint16(seqPos + 2, false);

    let cmdPos = seqPos + 4;
    while (cmdPos < effectiveLen) {
      const cmd = bytes[cmdPos++];

      if (cmd === SPU_CMD.CMD_END) {
        break;
      }

      switch (cmd) {
        case SPU_CMD.FSTA_DSP:
          forced = true;
          if (startDelayTicks === null) startDelayTicks = delayTicks;
          break;

        case SPU_CMD.STA_DSP:
          if (startDelayTicks === null) startDelayTicks = delayTicks;
          break;

        case SPU_CMD.STP_DSP:
          stopDelayTicks = delayTicks;
          break;

        case SPU_CMD.SET_COLOR:
          if (cmdPos + 2 > effectiveLen) { cmdPos = effectiveLen; break; }
          colors[3] = (bytes[cmdPos] >>> 4) & 0x0F;
          colors[2] = bytes[cmdPos] & 0x0F;
          colors[1] = (bytes[cmdPos + 1] >>> 4) & 0x0F;
          colors[0] = bytes[cmdPos + 1] & 0x0F;
          cmdPos += 2;
          break;

        case SPU_CMD.SET_CONTR:
          if (cmdPos + 2 > effectiveLen) { cmdPos = effectiveLen; break; }
          alphas[3] = ((bytes[cmdPos] >>> 4) & 0x0F) * 17;
          alphas[2] = (bytes[cmdPos] & 0x0F) * 17;
          alphas[1] = ((bytes[cmdPos + 1] >>> 4) & 0x0F) * 17;
          alphas[0] = (bytes[cmdPos + 1] & 0x0F) * 17;
          cmdPos += 2;
          break;

        case SPU_CMD.SET_DAREA:
          if (cmdPos + 6 > effectiveLen) { cmdPos = effectiveLen; break; }
          x1 = (bytes[cmdPos] << 4) | (bytes[cmdPos + 1] >>> 4);
          x2 = ((bytes[cmdPos + 1] & 0x0F) << 8) | bytes[cmdPos + 2];
          y1 = (bytes[cmdPos + 3] << 4) | (bytes[cmdPos + 4] >>> 4);
          y2 = ((bytes[cmdPos + 4] & 0x0F) << 8) | bytes[cmdPos + 5];
          hasArea = true;
          cmdPos += 6;
          break;

        case SPU_CMD.SET_DSPXA:
          if (cmdPos + 4 > effectiveLen) { cmdPos = effectiveLen; break; }
          topFieldOffset = view.getUint16(cmdPos, false);
          bottomFieldOffset = view.getUint16(cmdPos + 2, false);
          hasOffsets = true;
          cmdPos += 4;
          break;

        case SPU_CMD.CHG_COLCON: {
          if (cmdPos + 2 > effectiveLen) { cmdPos = effectiveLen; break; }
          const paramSize = view.getUint16(cmdPos, false);
          if (paramSize < 2 || cmdPos + paramSize > effectiveLen) {
            cmdPos = effectiveLen;
          } else {
            cmdPos += paramSize;
          }
          break;
        }

        default:
          // Unknown command: abort parsing current control sequence safely
          cmdPos = effectiveLen;
          break;
      }
    }

    if (nextOffset <= seqPos || nextOffset + 4 > effectiveLen) {
      break;
    }
    seqPos = nextOffset;
  }

  if (!hasArea || !hasOffsets || x2 < x1 || y2 < y1) {
    return null;
  }

  const width = x2 - x1 + 1;
  const height = y2 - y1 + 1;
  const startTicks = startDelayTicks ?? 0;
  const startDelaySec = (startTicks * 1024) / 90000;
  let duration = 0;
  if (stopDelayTicks !== null) {
    const deltaTicks = stopDelayTicks > startTicks ? (stopDelayTicks - startTicks) : stopDelayTicks;
    if (deltaTicks > 0) {
      duration = (deltaTicks * 1024) / 90000;
    }
  }

  return {
    controlOffset,
    colors,
    alphas,
    x1,
    y1,
    x2,
    y2,
    width,
    height,
    topFieldOffset,
    bottomFieldOffset,
    startDelaySec,
    duration,
    forced,
  };
}

/**
 * Decode one interlaced field (even rows or odd rows) of DVD 2-bit variable-length nibble RLE.
 *
 * @param {Uint8Array} bytes
 * @param {number} startByte
 * @param {number} endByte
 * @param {Uint32Array} pixels32
 * @param {number} width
 * @param {number} height
 * @param {number} startY - `0` for top (even) field, `1` for bottom (odd) field
 * @param {Uint32Array} colorLut4 - 4-entry packed RGBA palette
 */
function decodeVobSubField(bytes, startByte, endByte, pixels32, width, height, startY, colorLut4) {
  if (startByte < 4 || startByte >= endByte || startByte >= bytes.byteLength) return;
  const clampedEnd = Math.min(endByte, bytes.byteLength);

  // Nibble cursor: index into 4-bit nibbles (`nibbleIdx >> 1` is byte index)
  let nibbleIdx = startByte << 1;
  const endNibble = clampedEnd << 1;

  const readNibble = () => {
    if (nibbleIdx >= endNibble) return -1;
    const byte = bytes[nibbleIdx >>> 1];
    const val = (nibbleIdx & 1) === 0 ? (byte >>> 4) & 0x0F : byte & 0x0F;
    nibbleIdx++;
    return val;
  };

  let x = 0;
  let y = startY;

  while (y < height && nibbleIdx < endNibble) {
    const n1 = readNibble();
    if (n1 < 0) break;

    let code = n1;
    if (code < 4) {
      const n2 = readNibble();
      if (n2 < 0) break;
      code = (code << 4) | n2;
      if (code < 16) {
        const n3 = readNibble();
        if (n3 < 0) break;
        code = (code << 4) | n3;
        if (code < 64) {
          const n4 = readNibble();
          if (n4 < 0) break;
          code = (code << 4) | n4;
        }
      }
    }

    const colorIdx = code & 0x03;
    let runLen = code >>> 2;
    if (runLen === 0) {
      // 4-nibble run length 0 means fill through end of scanline
      runLen = width - x;
    }

    if (runLen > 0 && x < width) {
      const avail = width - x;
      const drawCount = runLen < avail ? runLen : avail;
      const rgba = colorLut4[colorIdx] >>> 0;
      if (rgba !== 0) {
        const rowOffset = y * width;
        pixels32.fill(rgba, rowOffset + x, rowOffset + x + drawCount);
      }
      x += drawCount;
    }

    if (x >= width) {
      // Per DVD-Video SPU spec: pad to next byte boundary at end of each scanline
      if ((nibbleIdx & 1) !== 0) {
        nibbleIdx++;
      }
      x = 0;
      y += 2;
    }
  }
}

/**
 * Decode a complete DVD MPEG-2 SPU packet into an RGBA bitmap with display geometry & timing.
 *
 * @typedef {Object} VobSubDecodedFrame
 * @property {number} width
 * @property {number} height
 * @property {number} x
 * @property {number} y
 * @property {number} videoWidth
 * @property {number} videoHeight
 * @property {Uint8ClampedArray} rgba
 * @property {number} duration - Duration in seconds from SPU `STP_DSP` (`0` if unspecified)
 * @property {number} startDelaySec - Start display delay offset in seconds
 * @property {boolean} forced
 *
 * @param {Uint8Array | ArrayBuffer} packetBytes
 * @param {VobSubHeader} [headerInfo]
 * @returns {VobSubDecodedFrame | null}
 */
export function decodeVobSubPacket(packetBytes, headerInfo) {
  const bytes = packetBytes instanceof Uint8Array
    ? packetBytes
    : packetBytes instanceof ArrayBuffer
      ? new Uint8Array(packetBytes)
      : ArrayBuffer.isView(packetBytes)
        ? new Uint8Array(packetBytes.buffer, packetBytes.byteOffset, packetBytes.byteLength)
        : null;

  if (!bytes || bytes.byteLength < 8) return null;

  const ctrl = parseVobSubControlTable(bytes);
  if (!ctrl || ctrl.width <= 0 || ctrl.height <= 0) return null;

  const header = headerInfo || parseVobSubCodecPrivate(null);

  // Build 4-entry packed RGBA lookup table
  const colorLut4 = new Uint32Array(4);
  for (let i = 0; i < 4; i++) {
    let rgb;
    let alpha = ctrl.alphas[i];
    if (header.customColorsEnabled && header.customColorsRgb && header.customTridx) {
      // Custom colors override: IDX lists [b, p, e1, e2] -> indices [0, 1, 2, 3]
      rgb = header.customColorsRgb[i] || [0, 0, 0];
      if (header.customTridx[i] === 1) {
        alpha = 0;
      }
    } else {
      rgb = header.paletteRgb[ctrl.colors[i] & 0x0F] || [0, 0, 0];
    }
    colorLut4[i] = alpha === 0 ? 0 : packRgba(rgb[0], rgb[1], rgb[2], alpha);
  }

  const pixels32 = new Uint32Array(ctrl.width * ctrl.height);

  // Determine field bounds cleanly even if bottomFieldOffset precedes topFieldOffset
  const topEnd = ctrl.bottomFieldOffset > ctrl.topFieldOffset && ctrl.bottomFieldOffset <= ctrl.controlOffset
    ? ctrl.bottomFieldOffset
    : ctrl.controlOffset;
  const bottomEnd = ctrl.topFieldOffset > ctrl.bottomFieldOffset && ctrl.topFieldOffset <= ctrl.controlOffset
    ? ctrl.topFieldOffset
    : ctrl.controlOffset;

  decodeVobSubField(bytes, ctrl.topFieldOffset, topEnd, pixels32, ctrl.width, ctrl.height, 0, colorLut4);
  decodeVobSubField(bytes, ctrl.bottomFieldOffset, bottomEnd, pixels32, ctrl.width, ctrl.height, 1, colorLut4);

  return {
    width: ctrl.width,
    height: ctrl.height,
    x: ctrl.x1,
    y: ctrl.y1,
    videoWidth: header.videoWidth,
    videoHeight: header.videoHeight,
    rgba: new Uint8ClampedArray(pixels32.buffer),
    duration: ctrl.duration,
    startDelaySec: ctrl.startDelaySec,
    forced: ctrl.forced,
  };
}

/**
 * Stateful VobSub decoder holding the parsed IDX `CodecPrivate` header.
 */
export class VobSubDecoder {
  /**
   * @param {Uint8Array | ArrayBuffer | string | null | undefined} [codecPrivate]
   */
  constructor(codecPrivate = null) {
    this.header = parseVobSubCodecPrivate(codecPrivate);
  }

  /**
   * Update CodecPrivate header (e.g. when switching VobSub tracks).
   * @param {Uint8Array | ArrayBuffer | string | null | undefined} codecPrivate
   */
  configure(codecPrivate) {
    this.header = parseVobSubCodecPrivate(codecPrivate);
  }

  /**
   * Decode a single SPU packet using this track's header/palette.
   * @param {Uint8Array | ArrayBuffer} packetBytes
   * @returns {VobSubDecodedFrame | null}
   */
  decodePacket(packetBytes) {
    return decodeVobSubPacket(packetBytes, this.header);
  }
}
