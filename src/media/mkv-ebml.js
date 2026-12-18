/**
 * Zero-dependency, zero-full-RAM EBML/Matroska (MKV/WebM) parser and
 * lightweight MP4 Dolby Vision box prober using bounded `File.slice()` reads.
 *
 * Pure ESM with zero DOM dependencies (runs identically in Web Workers,
 * browsers, and Node.js unit tests).
 */

import {
  createDefaultDisposition,
  formatTrackLabel,
  isBitmapSubtitleFormat,
  normalizeSubtitleFormat,
  SUBTITLE_FORMAT,
} from '../contracts.js';

// ============================================================================
// EBML / Matroska Element IDs
// ============================================================================

export const EBML_ID = Object.freeze({
  EBML: 0x1A45DFA3,
  SEGMENT: 0x18538067,
  SEEK_HEAD: 0x114D9B74,
  SEEK: 0x4DBB,
  SEEK_ID: 0x53AB,
  SEEK_POSITION: 0x53AC,

  INFO: 0x1549A966,
  TIMECODE_SCALE: 0x2AD7B1,
  DURATION: 0x4489,
  TITLE: 0x7BA9,

  TRACKS: 0x1654AE6B,
  TRACK_ENTRY: 0xAE,
  TRACK_NUMBER: 0xD7,
  TRACK_UID: 0x73C5,
  TRACK_TYPE: 0x83,
  FLAG_DEFAULT: 0x88,
  FLAG_FORCED: 0x55AA,
  FLAG_HEARING_IMPAIRED: 0x55AB,
  FLAG_VISUAL_IMPAIRED: 0x55AC,
  FLAG_ORIGINAL: 0x55AE,
  FLAG_COMMENTARY: 0x55AF,
  DEFAULT_DURATION: 0x23E383,
  NAME: 0x536E,
  LANGUAGE: 0x22B59C,
  LANGUAGE_IETF: 0x22B59D,
  CODEC_ID: 0x86,
  CODEC_PRIVATE: 0x63A2,
  CONTENT_ENCODINGS: 0x6D80,
  CONTENT_ENCODING: 0x6240,
  CONTENT_ENCODING_ORDER: 0x5031,
  CONTENT_ENCODING_SCOPE: 0x5032,
  CONTENT_ENCODING_TYPE: 0x5033,
  CONTENT_COMPRESSION: 0x5034,
  CONTENT_COMP_ALGO: 0x4254,
  CONTENT_COMP_SETTINGS: 0x4255,
  BLOCK_ADDITION_MAPPING: 0x41E4,
  BLOCK_ADD_ID_VALUE: 0x41F0,
  BLOCK_ADD_ID_NAME: 0x41A4,
  BLOCK_ADD_ID_TYPE: 0x41E7,
  BLOCK_ADD_ID_EXTRA_DATA: 0x41ED,

  CHAPTERS: 0x1043A770,
  EDITION_ENTRY: 0x45B9,
  EDITION_FLAG_HIDDEN: 0x45BD,
  EDITION_FLAG_DEFAULT: 0x45DB,
  CHAPTER_ATOM: 0xB6,
  CHAPTER_UID: 0x73C4,
  CHAPTER_TIME_START: 0x91,
  CHAPTER_TIME_END: 0x92,
  CHAPTER_FLAG_HIDDEN: 0x98,
  CHAPTER_DISPLAY: 0x80,
  CHAP_STRING: 0x85,
  CHAP_LANGUAGE: 0x437C,
  CHAP_LANGUAGE_IETF: 0x437D,

  CUES: 0x1C53BB6B,
  CUE_POINT: 0xBB,
  CUE_TIME: 0xB3,
  CUE_TRACK_POSITIONS: 0xB7,
  CUE_TRACK: 0xF7,
  CUE_CLUSTER_POSITION: 0xF1,
  CUE_RELATIVE_POSITION: 0xF0,

  CLUSTER: 0x1F43B675,
  CLUSTER_TIMECODE: 0xE7,
  SIMPLE_BLOCK: 0xA3,
  BLOCK_GROUP: 0xA0,
  BLOCK: 0xA1,
  BLOCK_DURATION: 0x9B,

  TAGS: 0x1254C367,
  ATTACHMENTS: 0x1941A469,
  VOID: 0xEC,
  CRC32: 0xBF,
});

const LEVEL1_SEGMENT_CHILD_IDS = new Set([
  EBML_ID.EBML,
  EBML_ID.SEGMENT,
  EBML_ID.SEEK_HEAD,
  EBML_ID.INFO,
  EBML_ID.TRACKS,
  EBML_ID.CHAPTERS,
  EBML_ID.CUES,
  EBML_ID.CLUSTER,
  EBML_ID.TAGS,
  EBML_ID.ATTACHMENTS,
]);

const FOURCC_DVCC = 0x64766343; // 'dvcC'
const FOURCC_DVVC = 0x64767643; // 'dvvC'
const FOURCC_DVWC = 0x64767743; // 'dvwC'

const INITIAL_PROBE_BYTES = 64 * 1024;
const MAX_LINEAR_HEADER_SCAN = 4 * 1024 * 1024;
const MAX_SECTION_READ_BYTES = 16 * 1024 * 1024;
const DEFAULT_STREAM_CHUNK_SIZE = 512 * 1024;
const MAX_SINGLE_SUBTITLE_BLOCK_BYTES = 16 * 1024 * 1024;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

// ============================================================================
// Low-level EBML VINT & Primitive Readers
// ============================================================================

/**
 * Read an EBML Element ID (1..4 bytes, keeping the VINT marker bit).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ id: number, length: number } | null}
 */
export function readVintId(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;

  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0) {
    mask >>= 1;
    length += 1;
    if (length > 4) return null;
  }
  if (offset + length > bytes.length) return null;

  let id = 0;
  for (let i = 0; i < length; i++) {
    id = id * 256 + bytes[offset + i];
  }
  return { id, length };
}

/**
 * Read an EBML VINT Data Size (1..8 bytes, stripping the VINT marker bit).
 * Detects unknown/indefinite sizes (all data bits equal to 1).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ size: number, length: number, isUnknown: boolean } | null}
 */
export function readVintSize(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;

  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0) {
    mask >>= 1;
    length += 1;
    if (length > 8) return null;
  }
  if (offset + length > bytes.length) return null;

  const firstVal = first & (mask - 1);
  let allOnes = firstVal === (mask - 1);

  let size = firstVal;
  for (let i = 1; i < length; i++) {
    const b = bytes[offset + i];
    if (b !== 0xFF) allOnes = false;
    size = size * 256 + b;
  }

  if (allOnes) {
    return { size: -1, length, isUnknown: true };
  }
  return { size, length, isUnknown: false };
}

/**
 * Read a signed EBML VINT used in EBML lacing deltas.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ value: number, length: number } | null}
 */
export function readSignedVint(bytes, offset) {
  const res = readVintSize(bytes, offset);
  if (!res || res.isUnknown) return null;
  const bias = Math.pow(2, 7 * res.length - 1) - 1;
  return { value: res.size - bias, length: res.length };
}

/**
 * Read an EBML element header (ID + data size).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ id: number, size: number, isUnknown: boolean, headerLength: number, dataOffset: number } | null}
 */
export function readElementHeader(bytes, offset) {
  const idInfo = readVintId(bytes, offset);
  if (!idInfo) return null;
  const sizeInfo = readVintSize(bytes, offset + idInfo.length);
  if (!sizeInfo) return null;
  const headerLength = idInfo.length + sizeInfo.length;
  return {
    id: idInfo.id,
    size: sizeInfo.size,
    isUnknown: sizeInfo.isUnknown,
    headerLength,
    dataOffset: offset + headerLength,
  };
}

/**
 * Read an unsigned big-endian integer (0..8 bytes).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @returns {number}
 */
export function readUnsignedInt(bytes, offset, length) {
  if (length <= 0) return 0;
  let value = 0;
  const end = Math.min(bytes.length, offset + length);
  for (let i = offset; i < end; i++) {
    value = value * 256 + bytes[i];
  }
  return value;
}

/**
 * Read an unsigned integer up to 8 bytes as an exact decimal string (safe for 64-bit TrackUIDs).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @returns {string}
 */
function readUnsignedBigIntString(bytes, offset, length) {
  let value = 0n;
  const end = Math.min(bytes.length, offset + length);
  for (let i = offset; i < end; i++) {
    value = (value << 8n) | BigInt(bytes[i]);
  }
  return value.toString(10);
}

/**
 * Read a 4-byte or 8-byte IEEE 754 big-endian float.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @returns {number}
 */
function readFloat(bytes, offset, length) {
  if (offset + length > bytes.length) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, length);
  if (length === 4) return view.getFloat32(0, false);
  if (length === 8) return view.getFloat64(0, false);
  return 0;
}

/**
 * Read UTF-8 string trimming trailing NUL padding bytes.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @returns {string}
 */
function readUtf8(bytes, offset, length) {
  let end = Math.min(bytes.length, offset + length);
  while (end > offset && bytes[end - 1] === 0) {
    end -= 1;
  }
  return utf8Decoder.decode(bytes.subarray(offset, end));
}

/**
 * Read a bounded slice from a File/Blob into a Uint8Array.
 * @param {Blob} file
 * @param {number} start
 * @param {number} length
 * @returns {Promise<Uint8Array>}
 */
async function readFileSlice(file, start, length) {
  const safeStart = Math.max(0, Math.min(start, file.size));
  const safeEnd = Math.max(safeStart, Math.min(safeStart + length, file.size));
  if (safeEnd <= safeStart) return new Uint8Array(0);
  const buf = await file.slice(safeStart, safeEnd).arrayBuffer();
  return new Uint8Array(buf);
}

// ============================================================================
// Dolby Vision Config Record Parsing (MKV BlockAdditionMapping & MP4 dvcC/dvvC)
// ============================================================================

/**
 * Parse a 24-byte (or >=5-byte) Dolby Vision Decoder Configuration Record
 * (`dvcC`, `dvvC`, `dvwC`).
 * @param {Uint8Array} bytes
 * @param {'dvcC' | 'dvvC' | 'dvwC'} [boxType='dvcC']
 * @returns {{
 *   profile: number,
 *   level: number,
 *   rpuPresent: boolean,
 *   elPresent: boolean,
 *   blPresent: boolean,
 *   blSignalCompatibilityId: number,
 *   versionMajor: number,
 *   versionMinor: number,
 *   boxType: string
 * } | null}
 */
export function parseDolbyVisionConfig(bytes, boxType = 'dvcC') {
  if (!bytes || bytes.length < 5) return null;
  const versionMajor = bytes[0];
  const versionMinor = bytes[1];
  const b2 = bytes[2];
  const b3 = bytes[3];
  const b4 = bytes[4];

  const profile = (b2 >> 1) & 0x7F;
  const level = ((b2 & 0x01) << 5) | ((b3 >> 3) & 0x1F);
  const rpuPresent = Boolean((b3 >> 2) & 0x01);
  const elPresent = Boolean((b3 >> 1) & 0x01);
  const blPresent = Boolean(b3 & 0x01);
  const blSignalCompatibilityId = (b4 >> 4) & 0x0F;

  return {
    profile,
    level,
    rpuPresent,
    elPresent,
    blPresent,
    blSignalCompatibilityId,
    versionMajor,
    versionMinor,
    boxType,
  };
}

/**
 * Lightweight zero-RAM MP4/MOV box walker to detect Dolby Vision (`dvcC`/`dvvC`/`dvwC`)
 * inside `moov -> trak -> mdia -> minf -> stbl -> stsd -> <sampleEntry>`.
 * Skips `mdat` boxes in O(1) without reading media payload.
 * @param {Blob} file
 * @returns {Promise<ReturnType<typeof parseDolbyVisionConfig>>}
 */
export async function probeMp4DolbyVision(file) {
  if (!file || file.size < 16) return null;

  // Quick ftyp / top-level MP4 box signature check
  const head = await readFileSlice(file, 0, Math.min(32, file.size));
  if (head.length < 8) return null;
  const firstBoxType = readAscii4(head, 4);
  if (!['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot', 'styp'].includes(firstBoxType)) {
    return null;
  }

  // Locate top-level `moov` box (handles both fast-start and end-of-file moov)
  let pos = 0;
  let guard = 0;
  let moovStart = -1;
  let moovEnd = -1;

  while (pos + 8 <= file.size && guard < 128) {
    guard += 1;
    const hdr = await readFileSlice(file, pos, 16);
    if (hdr.length < 8) break;
    const box = parseMp4BoxHeader(hdr, 0, file.size - pos);
    if (!box || box.totalSize < box.headerSize) break;

    if (box.type === 'moov') {
      moovStart = pos + box.headerSize;
      moovEnd = Math.min(file.size, pos + box.totalSize);
      break;
    }
    pos += box.totalSize;
  }

  if (moovStart < 0 || moovEnd <= moovStart) return null;

  // Walk inside `moov` -> `trak` -> `mdia` -> `minf` -> `stbl` -> `stsd`
  return scanMp4ContainerForDv(file, moovStart, moovEnd, 0);
}

function readAscii4(bytes, offset) {
  if (offset + 4 > bytes.length) return '';
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function parseMp4BoxHeader(bytes, offset, remaining) {
  if (offset + 8 > bytes.length) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
  let size = view.getUint32(0, false);
  const type = readAscii4(bytes, offset + 4);
  let headerSize = 8;

  if (size === 1) {
    if (offset + 16 > bytes.length) return null;
    const hi = view.getUint32(8, false);
    const lo = view.getUint32(12, false);
    size = hi * 4294967296 + lo;
    headerSize = 16;
  } else if (size === 0) {
    size = remaining;
  }
  return { type, totalSize: size, headerSize };
}

const MP4_DESCENT_CONTAINERS = new Set(['trak', 'mdia', 'minf', 'stbl']);
const MP4_VIDEO_SAMPLE_ENTRIES = new Set([
  'hvc1', 'hev1', 'dvh1', 'dvhe', 'av01', 'dav1', 'avc1', 'avc3', 'dva1', 'dvav',
]);

async function scanMp4ContainerForDv(file, start, end, depth) {
  if (depth > 8 || start >= end) return null;

  // If this container slice is small (<= 512 KB), read it once to avoid many slice calls
  const span = end - start;
  if (span <= 512 * 1024) {
    const buf = await readFileSlice(file, start, span);
    return scanMp4BufferForDv(buf, 0, buf.length, depth);
  }

  let pos = start;
  let guard = 0;
  while (pos + 8 <= end && guard < 256) {
    guard += 1;
    const hdr = await readFileSlice(file, pos, 16);
    const box = parseMp4BoxHeader(hdr, 0, end - pos);
    if (!box || box.totalSize < box.headerSize) break;

    const childStart = pos + box.headerSize;
    const childEnd = Math.min(end, pos + box.totalSize);

    if (MP4_DESCENT_CONTAINERS.has(box.type)) {
      const found = await scanMp4ContainerForDv(file, childStart, childEnd, depth + 1);
      if (found) return found;
    } else if (box.type === 'stsd') {
      const stsdLen = Math.min(childEnd - childStart, 256 * 1024);
      const stsdBuf = await readFileSlice(file, childStart, stsdLen);
      const found = parseStsdForDv(stsdBuf, 0, stsdBuf.length);
      if (found) return found;
    }

    pos += box.totalSize;
  }

  return null;
}

function scanMp4BufferForDv(buf, start, end, depth) {
  if (depth > 8) return null;
  let pos = start;
  while (pos + 8 <= end) {
    const box = parseMp4BoxHeader(buf, pos, end - pos);
    if (!box || box.totalSize < box.headerSize) break;
    const childStart = pos + box.headerSize;
    const childEnd = Math.min(end, pos + box.totalSize);

    if (MP4_DESCENT_CONTAINERS.has(box.type)) {
      const found = scanMp4BufferForDv(buf, childStart, childEnd, depth + 1);
      if (found) return found;
    } else if (box.type === 'stsd') {
      const found = parseStsdForDv(buf, childStart, childEnd);
      if (found) return found;
    }
    pos += box.totalSize;
  }
  return null;
}

function parseStsdForDv(buf, start, end) {
  // FullBox: version(1) + flags(3) + entry_count(4) = 8 bytes
  if (start + 8 > end) return null;
  const view = new DataView(buf.buffer, buf.byteOffset + start);
  const entryCount = view.getUint32(4, false);
  let pos = start + 8;

  for (let i = 0; i < entryCount && pos + 8 <= end; i++) {
    const entryBox = parseMp4BoxHeader(buf, pos, end - pos);
    if (!entryBox || entryBox.totalSize < entryBox.headerSize) break;
    const entryStart = pos + entryBox.headerSize;
    const entryEnd = Math.min(end, pos + entryBox.totalSize);

    if (MP4_VIDEO_SAMPLE_ENTRIES.has(entryBox.type)) {
      // VisualSampleEntry fixed fields = 78 bytes after 8-byte box header
      const subStart = entryStart + 78;
      let subPos = subStart;
      while (subPos + 8 <= entryEnd) {
        const subBox = parseMp4BoxHeader(buf, subPos, entryEnd - subPos);
        if (!subBox || subBox.totalSize < subBox.headerSize) break;
        const payloadStart = subPos + subBox.headerSize;
        const payloadEnd = Math.min(entryEnd, subPos + subBox.totalSize);
        if (subBox.type === 'dvcC' || subBox.type === 'dvvC' || subBox.type === 'dvwC') {
          const dv = parseDolbyVisionConfig(buf.subarray(payloadStart, payloadEnd), subBox.type);
          if (dv) return dv;
        }
        subPos += subBox.totalSize;
      }
    }

    pos += entryBox.totalSize;
  }

  return null;
}

// ============================================================================
// MKV Section Parsers (SeekHead, Info, Tracks, Chapters, Cues)
// ============================================================================

/**
 * Iterate direct EBML children inside `[start, end)` of `bytes`.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {(child: { id: number, dataStart: number, dataEnd: number, size: number, isUnknown: boolean }) => boolean | void} visitor
 */
function forEachChild(bytes, start, end, visitor) {
  let pos = start;
  while (pos < end) {
    const hdr = readElementHeader(bytes, pos);
    if (!hdr) break;
    const dataStart = hdr.dataOffset;
    const dataEnd = hdr.isUnknown ? end : Math.min(end, dataStart + hdr.size);
    const stop = visitor({
      id: hdr.id,
      dataStart,
      dataEnd,
      size: dataEnd - dataStart,
      isUnknown: hdr.isUnknown,
    });
    if (stop === true || hdr.isUnknown) break;
    pos = dataEnd;
  }
}

function parseSeekHead(bytes, start, end) {
  const entries = [];
  forEachChild(bytes, start, end, (child) => {
    if (child.id !== EBML_ID.SEEK) return;
    let seekId = null;
    let seekPosition = null;
    forEachChild(bytes, child.dataStart, child.dataEnd, (sub) => {
      if (sub.id === EBML_ID.SEEK_ID) {
        seekId = readUnsignedInt(bytes, sub.dataStart, sub.size);
      } else if (sub.id === EBML_ID.SEEK_POSITION) {
        seekPosition = readUnsignedInt(bytes, sub.dataStart, sub.size);
      }
    });
    if (seekId !== null && seekPosition !== null) {
      entries.push({ id: seekId, position: seekPosition });
    }
  });
  return entries;
}

function parseInfo(bytes, start, end) {
  let timecodeScale = 1_000_000;
  let durationRaw = null;
  let title = null;

  forEachChild(bytes, start, end, (child) => {
    if (child.id === EBML_ID.TIMECODE_SCALE) {
      const val = readUnsignedInt(bytes, child.dataStart, child.size);
      if (val > 0) timecodeScale = val;
    } else if (child.id === EBML_ID.DURATION) {
      durationRaw = readFloat(bytes, child.dataStart, child.size);
    } else if (child.id === EBML_ID.TITLE) {
      title = readUtf8(bytes, child.dataStart, child.size);
    }
  });

  const durationSec = durationRaw !== null && Number.isFinite(durationRaw) && durationRaw > 0
    ? (durationRaw * timecodeScale) / 1e9
    : null;

  return { timecodeScale, durationSec, title };
}

function parseContentEncodings(bytes, start, end) {
  const encodings = [];
  forEachChild(bytes, start, end, (child) => {
    if (child.id !== EBML_ID.CONTENT_ENCODING) return;
    let order = 0;
    let scope = 1; // Default per Matroska spec: bit 0 = all frame contents
    let type = 0; // 0 = compression, 1 = encryption
    let algo = 0; // 0 = zlib (default), 3 = header stripping
    let settings = null;

    forEachChild(bytes, child.dataStart, child.dataEnd, (sub) => {
      if (sub.id === EBML_ID.CONTENT_ENCODING_ORDER) {
        order = readUnsignedInt(bytes, sub.dataStart, sub.size);
      } else if (sub.id === EBML_ID.CONTENT_ENCODING_SCOPE) {
        scope = readUnsignedInt(bytes, sub.dataStart, sub.size);
      } else if (sub.id === EBML_ID.CONTENT_ENCODING_TYPE) {
        type = readUnsignedInt(bytes, sub.dataStart, sub.size);
      } else if (sub.id === EBML_ID.CONTENT_COMPRESSION) {
        forEachChild(bytes, sub.dataStart, sub.dataEnd, (comp) => {
          if (comp.id === EBML_ID.CONTENT_COMP_ALGO) {
            algo = readUnsignedInt(bytes, comp.dataStart, comp.size);
          } else if (comp.id === EBML_ID.CONTENT_COMP_SETTINGS) {
            settings = bytes.slice(comp.dataStart, comp.dataEnd);
          }
        });
      }
    });

    if (type === 0) {
      encodings.push({
        order,
        scope,
        type: algo === 0 ? 'zlib' : algo === 3 ? 'header-stripping' : 'none',
        algo,
        headerBytes: algo === 3 ? (settings || new Uint8Array(0)) : null,
      });
    }
  });

  // Matroska spec: encodings applied in ascending order during mux, so reversed during decode
  encodings.sort((a, b) => a.order - b.order);
  return encodings;
}

function parseBlockAdditionMappingForDv(bytes, start, end) {
  let blockAddIdType = null;
  let blockAddIdName = '';
  let extraData = null;

  forEachChild(bytes, start, end, (sub) => {
    if (sub.id === EBML_ID.BLOCK_ADD_ID_TYPE) {
      blockAddIdType = readUnsignedInt(bytes, sub.dataStart, sub.size);
    } else if (sub.id === EBML_ID.BLOCK_ADD_ID_NAME) {
      blockAddIdName = readUtf8(bytes, sub.dataStart, sub.size);
    } else if (sub.id === EBML_ID.BLOCK_ADD_ID_EXTRA_DATA) {
      extraData = bytes.subarray(sub.dataStart, sub.dataEnd);
    }
  });

  if (!extraData || extraData.length < 5) return null;

  if (blockAddIdType === FOURCC_DVCC || blockAddIdName === 'dvcC') {
    return parseDolbyVisionConfig(extraData, 'dvcC');
  }
  if (blockAddIdType === FOURCC_DVVC || blockAddIdName === 'dvvC') {
    return parseDolbyVisionConfig(extraData, 'dvvC');
  }
  if (blockAddIdType === FOURCC_DVWC || blockAddIdName === 'dvwC') {
    return parseDolbyVisionConfig(extraData, 'dvwC');
  }
  return null;
}

async function parseTracks(bytes, start, end) {
  const subtitleTracks = [];
  let dolbyVision = null;

  const rawTrackEntries = [];
  forEachChild(bytes, start, end, (child) => {
    if (child.id === EBML_ID.TRACK_ENTRY) {
      rawTrackEntries.push({ start: child.dataStart, end: child.dataEnd });
    }
  });

  for (const entry of rawTrackEntries) {
    let trackNumber = null;
    let trackUid = null;
    let trackType = null;
    let codecId = null;
    let codecPrivateRaw = null;
    let language = null;
    let languageIetf = null;
    let name = null;
    let flagDefault = true; // Matroska spec default = 1
    let flagForced = false;
    let flagHearingImpaired = false;
    let flagVisualImpaired = false;
    let flagOriginal = false;
    let flagCommentary = false;
    let contentEncodings = [];

    forEachChild(bytes, entry.start, entry.end, (sub) => {
      switch (sub.id) {
        case EBML_ID.TRACK_NUMBER:
          trackNumber = readUnsignedInt(bytes, sub.dataStart, sub.size);
          break;
        case EBML_ID.TRACK_UID:
          trackUid = readUnsignedBigIntString(bytes, sub.dataStart, sub.size);
          break;
        case EBML_ID.TRACK_TYPE:
          trackType = readUnsignedInt(bytes, sub.dataStart, sub.size);
          break;
        case EBML_ID.CODEC_ID:
          codecId = readUtf8(bytes, sub.dataStart, sub.size);
          break;
        case EBML_ID.CODEC_PRIVATE:
          codecPrivateRaw = bytes.slice(sub.dataStart, sub.dataEnd);
          break;
        case EBML_ID.LANGUAGE:
          language = readUtf8(bytes, sub.dataStart, sub.size);
          break;
        case EBML_ID.LANGUAGE_IETF:
          languageIetf = readUtf8(bytes, sub.dataStart, sub.size);
          break;
        case EBML_ID.NAME:
          name = readUtf8(bytes, sub.dataStart, sub.size);
          break;
        case EBML_ID.FLAG_DEFAULT:
          flagDefault = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
          break;
        case EBML_ID.FLAG_FORCED:
          flagForced = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
          break;
        case EBML_ID.FLAG_HEARING_IMPAIRED:
          flagHearingImpaired = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
          break;
        case EBML_ID.FLAG_VISUAL_IMPAIRED:
          flagVisualImpaired = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
          break;
        case EBML_ID.FLAG_ORIGINAL:
          flagOriginal = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
          break;
        case EBML_ID.FLAG_COMMENTARY:
          flagCommentary = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
          break;
        case EBML_ID.CONTENT_ENCODINGS:
          contentEncodings = parseContentEncodings(bytes, sub.dataStart, sub.dataEnd);
          break;
        case EBML_ID.BLOCK_ADDITION_MAPPING: {
          const dv = parseBlockAdditionMappingForDv(bytes, sub.dataStart, sub.dataEnd);
          if (dv && !dolbyVision) {
            dolbyVision = dv;
          }
          break;
        }
        default:
          break;
      }
    });

    // TrackType === 17 -> Subtitle track
    if (trackType === 17 && trackNumber !== null) {
      const format = normalizeSubtitleFormat(codecId);
      const isBitmap = isBitmapSubtitleFormat(format);
      const lang = (languageIetf || language || 'und').trim() || 'und';

      // Decompress CodecPrivate if ContentEncodingScope has bit 1 (0x02) set
      let decodedPrivateBytes = codecPrivateRaw;
      if (decodedPrivateBytes && contentEncodings.length > 0) {
        const privateEncodings = contentEncodings.filter((enc) => (enc.scope & 2) !== 0);
        if (privateEncodings.length > 0) {
          decodedPrivateBytes = await decodeContentEncodings(decodedPrivateBytes, privateEncodings);
        }
      }

      // Decode textual CodecPrivate (ASS/SSA headers, VobSub IDX palette, WebVTT header)
      let codecPrivate = null;
      if (decodedPrivateBytes && decodedPrivateBytes.length > 0) {
        if (
          format === SUBTITLE_FORMAT.ASS
          || format === SUBTITLE_FORMAT.SSA
          || format === SUBTITLE_FORMAT.VOBSUB
          || format === SUBTITLE_FORMAT.VTT
          || format === SUBTITLE_FORMAT.SRT
          || format === SUBTITLE_FORMAT.TEXT
        ) {
          codecPrivate = readUtf8(decodedPrivateBytes, 0, decodedPrivateBytes.length);
        } else {
          codecPrivate = decodedPrivateBytes;
        }
      }

      const frameEncodings = contentEncodings.filter((enc) => (enc.scope & 1) !== 0);
      const primaryEncoding = frameEncodings.length > 0
        ? {
          type: frameEncodings[0].type,
          headerBytes: frameEncodings[0].headerBytes || null,
        }
        : null;

      const disposition = createDefaultDisposition({
        default: flagDefault,
        forced: flagForced,
        hearingImpaired: flagHearingImpaired,
        visuallyImpaired: flagVisualImpaired,
        original: flagOriginal,
        commentary: flagCommentary,
      });

      const track = {
        id: `mkv-${trackNumber}`,
        trackNumber,
        uid: trackUid,
        source: 'embedded',
        format,
        codecId,
        language: lang,
        name: name || null,
        label: formatTrackLabel({
          name: name || null,
          language: lang,
          format,
          disposition,
        }, subtitleTracks.length),
        isBitmap,
        codecPrivate,
        contentEncoding: primaryEncoding,
        contentEncodings: frameEncodings,
        disposition,
      };
      subtitleTracks.push(track);
    }
  }

  return { subtitleTracks, dolbyVision };
}

function parseChapterAtom(bytes, start, end, outList) {
  let uid = null;
  let startNs = null;
  let endNs = null;
  let hidden = false;
  let title = null;
  let fallbackTitle = null;
  const nestedAtoms = [];

  forEachChild(bytes, start, end, (sub) => {
    switch (sub.id) {
      case EBML_ID.CHAPTER_UID:
        uid = readUnsignedBigIntString(bytes, sub.dataStart, sub.size);
        break;
      case EBML_ID.CHAPTER_TIME_START:
        startNs = readUnsignedInt(bytes, sub.dataStart, sub.size);
        break;
      case EBML_ID.CHAPTER_TIME_END:
        endNs = readUnsignedInt(bytes, sub.dataStart, sub.size);
        break;
      case EBML_ID.CHAPTER_FLAG_HIDDEN:
        hidden = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
        break;
      case EBML_ID.CHAPTER_DISPLAY: {
        let str = null;
        let lang = null;
        forEachChild(bytes, sub.dataStart, sub.dataEnd, (disp) => {
          if (disp.id === EBML_ID.CHAP_STRING) {
            str = readUtf8(bytes, disp.dataStart, disp.size);
          } else if (disp.id === EBML_ID.CHAP_LANGUAGE_IETF || disp.id === EBML_ID.CHAP_LANGUAGE) {
            lang = readUtf8(bytes, disp.dataStart, disp.size).toLowerCase();
          }
        });
        if (str) {
          if (fallbackTitle === null) fallbackTitle = str;
          if (title === null && (!lang || lang === 'eng' || lang.startsWith('en'))) {
            title = str;
          }
        }
        break;
      }
      case EBML_ID.CHAPTER_ATOM:
        nestedAtoms.push({ start: sub.dataStart, end: sub.dataEnd });
        break;
      default:
        break;
    }
  });

  if (!hidden && startNs !== null) {
    outList.push({
      id: uid || `ch-${outList.length + 1}`,
      title: title || fallbackTitle || `Chapter ${outList.length + 1}`,
      startTime: startNs / 1e9,
      endTime: endNs !== null ? endNs / 1e9 : null,
    });
  }

  for (const nested of nestedAtoms) {
    parseChapterAtom(bytes, nested.start, nested.end, outList);
  }
}

function parseChapters(bytes, start, end, durationSec) {
  const editions = [];

  forEachChild(bytes, start, end, (child) => {
    if (child.id !== EBML_ID.EDITION_ENTRY) return;
    let isDefault = false;
    let isHidden = false;
    const atoms = [];

    forEachChild(bytes, child.dataStart, child.dataEnd, (sub) => {
      if (sub.id === EBML_ID.EDITION_FLAG_DEFAULT) {
        isDefault = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
      } else if (sub.id === EBML_ID.EDITION_FLAG_HIDDEN) {
        isHidden = readUnsignedInt(bytes, sub.dataStart, sub.size) !== 0;
      } else if (sub.id === EBML_ID.CHAPTER_ATOM) {
        parseChapterAtom(bytes, sub.dataStart, sub.dataEnd, atoms);
      }
    });

    if (atoms.length > 0) {
      editions.push({ isDefault, isHidden, atoms });
    }
  });

  if (editions.length === 0) return [];

  const chosen = editions.find((e) => e.isDefault && !e.isHidden)
    || editions.find((e) => !e.isHidden)
    || editions[0];

  const chapters = chosen.atoms.slice().sort((a, b) => a.startTime - b.startTime);
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].endTime === null) {
      if (i + 1 < chapters.length) {
        chapters[i].endTime = chapters[i + 1].startTime;
      } else if (Number.isFinite(durationSec) && durationSec > chapters[i].startTime) {
        chapters[i].endTime = durationSec;
      }
    }
  }
  return chapters;
}

function parseCues(bytes, start, end, timecodeScale, segmentDataOffset) {
  const cues = [];
  const scaleSec = timecodeScale / 1e9;

  forEachChild(bytes, start, end, (child) => {
    if (child.id !== EBML_ID.CUE_POINT) return;
    let cueTimeTicks = null;
    let clusterRelPos = null;

    forEachChild(bytes, child.dataStart, child.dataEnd, (sub) => {
      if (sub.id === EBML_ID.CUE_TIME) {
        cueTimeTicks = readUnsignedInt(bytes, sub.dataStart, sub.size);
      } else if (sub.id === EBML_ID.CUE_TRACK_POSITIONS && clusterRelPos === null) {
        forEachChild(bytes, sub.dataStart, sub.dataEnd, (posEl) => {
          if (posEl.id === EBML_ID.CUE_CLUSTER_POSITION && clusterRelPos === null) {
            clusterRelPos = readUnsignedInt(bytes, posEl.dataStart, posEl.size);
          }
        });
      }
    });

    if (cueTimeTicks !== null && clusterRelPos !== null) {
      cues.push({
        time: cueTimeTicks * scaleSec,
        clusterOffset: segmentDataOffset + clusterRelPos,
      });
    }
  });

  cues.sort((a, b) => a.time - b.time || a.clusterOffset - b.clusterOffset);

  // Deduplicate identical cluster offsets while keeping earliest timestamp
  const deduped = [];
  for (const cue of cues) {
    const prev = deduped[deduped.length - 1];
    if (!prev || prev.clusterOffset !== cue.clusterOffset) {
      deduped.push(cue);
    }
  }
  return deduped;
}

// ============================================================================
// ContentEncodings Decompression (zlib via DecompressionStream + Header Strip)
// ============================================================================

async function decompressZlib(inputBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is unavailable to decompress zlib-encoded MKV subtitle payload.');
  }

  const runDecompress = async (format) => {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();

    const writePromise = writer.write(inputBytes).then(() => writer.close());
    const chunks = [];
    let totalLen = 0;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          totalLen += value.byteLength;
        }
      }
      await writePromise;
    } finally {
      reader.releaseLock();
    }

    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };

  try {
    return await runDecompress('deflate');
  } catch {
    // Fallback for malformed streams storing raw deflate without zlib header
    return await runDecompress('deflate-raw');
  }
}

/**
 * Decode Matroska `ContentEncodings` in reverse order (header stripping + zlib).
 * @param {Uint8Array} payload
 * @param {Array<{ type: string, headerBytes?: Uint8Array | null }>} encodings
 * @returns {Promise<Uint8Array>}
 */
export async function decodeContentEncodings(payload, encodings) {
  if (!encodings || encodings.length === 0) return payload;
  let data = payload;
  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i];
    if (!enc || enc.type === 'none') continue;
    if (enc.type === 'header-stripping' && enc.headerBytes && enc.headerBytes.length > 0) {
      const merged = new Uint8Array(enc.headerBytes.length + data.length);
      merged.set(enc.headerBytes, 0);
      merged.set(data, enc.headerBytes.length);
      data = merged;
    } else if (enc.type === 'zlib') {
      data = await decompressZlib(data);
    }
  }
  return data;
}

// ============================================================================
// Fast Zero-RAM MKV Metadata Probe (`probeMkvExtras`)
// ============================================================================

/**
 * Read a targeted EBML element at `absOffset` from `file` via bounded `File.slice()`.
 * @param {Blob} file
 * @param {number} absOffset
 * @param {number} expectedId
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array | null>}
 */
async function readElementPayloadAt(file, absOffset, expectedId, maxBytes = MAX_SECTION_READ_BYTES) {
  if (absOffset < 0 || absOffset >= file.size) return null;
  const probeHdr = await readFileSlice(file, absOffset, 16);
  const hdr = readElementHeader(probeHdr, 0);
  if (!hdr || hdr.id !== expectedId) return null;
  if (hdr.isUnknown || hdr.size <= 0 || hdr.size > maxBytes) return null;
  return readFileSlice(file, absOffset + hdr.headerLength, hdr.size);
}

/**
 * Probe MKV/WebM file extras (<10 ms, zero full-file RAM reads):
 * subtitle tracks (`TrackType=17`), chapters (`0x1043A770`), Cues (`0x1C53BB6B`),
 * TimecodeScale, and Dolby Vision config (`dvcC`/`dvvC`).
 *
 * Returns `null` if the file is not EBML/Matroska.
 *
 * @param {Blob} file
 * @returns {Promise<{
 *   timecodeScale: number,
 *   durationSec: number | null,
 *   title: string | null,
 *   subtitleTracks: import('../contracts.js').SubtitleTrackInfo[],
 *   chapters: import('../contracts.js').ChapterInfo[],
 *   cues: Array<{ time: number, clusterOffset: number }>,
 *   hasCues: boolean,
 *   dolbyVision: ReturnType<typeof parseDolbyVisionConfig>,
 *   segmentDataOffset: number,
 *   segmentEndOffset: number,
 *   firstClusterOffset: number
 * } | null>}
 */
export async function probeMkvExtras(file) {
  if (!file || file.size < 12) return null;

  const initialLen = Math.min(file.size, INITIAL_PROBE_BYTES);
  const head = await readFileSlice(file, 0, initialLen);

  // Verify EBML magic header `0x1A45DFA3`
  const ebmlHdr = readElementHeader(head, 0);
  if (!ebmlHdr || ebmlHdr.id !== EBML_ID.EBML || ebmlHdr.isUnknown) {
    return null;
  }

  const segmentPos = ebmlHdr.dataOffset + ebmlHdr.size;
  if (segmentPos >= file.size) return null;

  // Read Segment header (might lie beyond initialLen if EBML header is unusually large)
  let segBytes = head;
  let segOffsetInBuf = segmentPos;
  if (segmentPos + 16 > head.length) {
    segBytes = await readFileSlice(file, segmentPos, Math.min(INITIAL_PROBE_BYTES, file.size - segmentPos));
    segOffsetInBuf = 0;
  }

  const segHdr = readElementHeader(segBytes, segOffsetInBuf);
  if (!segHdr || segHdr.id !== EBML_ID.SEGMENT) return null;

  const segmentDataOffset = segmentPos + segHdr.headerLength;
  const segmentEndOffset = segHdr.isUnknown
    ? file.size
    : Math.min(file.size, segmentDataOffset + segHdr.size);

  // Track discovered locations of Level-1 elements (absolute file offsets)
  const elementOffsets = new Map(); // id -> absOffset
  const seekHeadOffsets = new Set();
  const visitedSeekHeads = new Set();
  let firstClusterOffset = 0;

  // Inline slices already present in `head`
  const inlineSections = new Map(); // id -> Uint8Array

  // Step 1: Scan initial window inside Segment up to first Cluster
  const scanStartInBuf = segOffsetInBuf + segHdr.headerLength;
  let pos = scanStartInBuf;
  while (pos + 2 < segBytes.length) {
    const hdr = readElementHeader(segBytes, pos);
    if (!hdr) break;
    const absElPos = (segmentPos - segOffsetInBuf) + pos;

    if (hdr.id === EBML_ID.CLUSTER) {
      if (firstClusterOffset === 0) firstClusterOffset = absElPos;
      break;
    }

    if (!elementOffsets.has(hdr.id)) {
      elementOffsets.set(hdr.id, absElPos);
    }

    const payloadEndInBuf = hdr.isUnknown ? -1 : hdr.dataOffset + hdr.size;
    if (hdr.id === EBML_ID.SEEK_HEAD) {
      seekHeadOffsets.add(absElPos);
      if (payloadEndInBuf > 0 && payloadEndInBuf <= segBytes.length) {
        visitedSeekHeads.add(absElPos);
        const entries = parseSeekHead(segBytes, hdr.dataOffset, payloadEndInBuf);
        for (const entry of entries) {
          const targetAbs = segmentDataOffset + entry.position;
          if (entry.id === EBML_ID.SEEK_HEAD) {
            seekHeadOffsets.add(targetAbs);
          } else if (!elementOffsets.has(entry.id)) {
            elementOffsets.set(entry.id, targetAbs);
          }
        }
      }
    } else if (
      (hdr.id === EBML_ID.INFO || hdr.id === EBML_ID.TRACKS || hdr.id === EBML_ID.CHAPTERS || hdr.id === EBML_ID.CUES)
      && payloadEndInBuf > 0
      && payloadEndInBuf <= segBytes.length
    ) {
      inlineSections.set(hdr.id, segBytes.subarray(hdr.dataOffset, payloadEndInBuf));
    }

    if (hdr.isUnknown) break;
    pos = hdr.dataOffset + hdr.size;
  }

  // Step 2: Follow any secondary SeekHeads (MKVToolNix places a SeekHead at EOF pointing to Cues/Chapters)
  for (const shOffset of Array.from(seekHeadOffsets)) {
    if (visitedSeekHeads.has(shOffset)) continue;
    visitedSeekHeads.add(shOffset);
    const shPayload = await readElementPayloadAt(file, shOffset, EBML_ID.SEEK_HEAD, 256 * 1024);
    if (!shPayload) continue;
    const entries = parseSeekHead(shPayload, 0, shPayload.length);
    for (const entry of entries) {
      const targetAbs = segmentDataOffset + entry.position;
      if (entry.id === EBML_ID.SEEK_HEAD && !visitedSeekHeads.has(targetAbs) && seekHeadOffsets.size < 8) {
        seekHeadOffsets.add(targetAbs);
      } else if (!elementOffsets.has(entry.id)) {
        elementOffsets.set(entry.id, targetAbs);
      }
    }
  }

  // Step 3: If Info, Tracks, or firstClusterOffset still missing (e.g. large Void/Attachments before Tracks),
  // walk Level-1 headers forward cleanly up to MAX_LINEAR_HEADER_SCAN without reading element payloads
  if (!elementOffsets.has(EBML_ID.INFO) || !elementOffsets.has(EBML_ID.TRACKS) || firstClusterOffset === 0) {
    let walkPos = segmentDataOffset;
    const walkLimit = Math.min(segmentEndOffset, segmentDataOffset + MAX_LINEAR_HEADER_SCAN);
    let steps = 0;
    while (walkPos + 2 < walkLimit && steps < 256) {
      steps += 1;
      const hdrBuf = await readFileSlice(file, walkPos, 16);
      const hdr = readElementHeader(hdrBuf, 0);
      if (!hdr) break;

      if (hdr.id === EBML_ID.CLUSTER) {
        if (firstClusterOffset === 0) firstClusterOffset = walkPos;
        break;
      }
      if (!elementOffsets.has(hdr.id)) {
        elementOffsets.set(hdr.id, walkPos);
      }
      if (hdr.isUnknown) break;
      walkPos += hdr.headerLength + hdr.size;
    }
  }

  // Step 4: Load Info, Tracks, Chapters, Cues via targeted bounded slices
  const loadSection = async (id, maxBytes) => {
    if (inlineSections.has(id)) return inlineSections.get(id);
    const offset = elementOffsets.get(id);
    if (offset === undefined) return null;
    return readElementPayloadAt(file, offset, id, maxBytes);
  };

  const [infoBuf, tracksBuf, chaptersBuf, cuesBuf] = await Promise.all([
    loadSection(EBML_ID.INFO, 256 * 1024),
    loadSection(EBML_ID.TRACKS, 4 * 1024 * 1024),
    loadSection(EBML_ID.CHAPTERS, 4 * 1024 * 1024),
    loadSection(EBML_ID.CUES, MAX_SECTION_READ_BYTES),
  ]);

  const info = infoBuf
    ? parseInfo(infoBuf, 0, infoBuf.length)
    : { timecodeScale: 1_000_000, durationSec: null, title: null };

  const { subtitleTracks, dolbyVision } = tracksBuf
    ? await parseTracks(tracksBuf, 0, tracksBuf.length)
    : { subtitleTracks: [], dolbyVision: null };

  const chapters = chaptersBuf
    ? parseChapters(chaptersBuf, 0, chaptersBuf.length, info.durationSec)
    : [];

  const cues = cuesBuf
    ? parseCues(cuesBuf, 0, cuesBuf.length, info.timecodeScale, segmentDataOffset)
    : [];

  if (firstClusterOffset === 0 && cues.length > 0) {
    firstClusterOffset = cues[0].clusterOffset;
  }

  return {
    timecodeScale: info.timecodeScale,
    durationSec: info.durationSec,
    title: info.title,
    subtitleTracks,
    chapters,
    cues,
    hasCues: cues.length > 0,
    dolbyVision,
    segmentDataOffset,
    segmentEndOffset,
    firstClusterOffset,
  };
}

// ============================================================================
// Block / Lacing Parsing (`SimpleBlock` & `BlockGroup`)
// ============================================================================

/**
 * Parse a Matroska Block / SimpleBlock payload into `{ trackNumber, relativeTimecode, frames }`.
 * Supports No lacing (0), Xiph lacing (1), Fixed-size lacing (2), and EBML lacing (3).
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} [expectedTrackNumber] - Optional fast-reject filter before extracting frames
 * @returns {{ trackNumber: number, relativeTimecode: number, flags: number, frames: Uint8Array[] } | null}
 */
export function parseMatroskaBlock(bytes, start, end, expectedTrackNumber) {
  if (start >= end) return null;
  const trackVint = readVintSize(bytes, start);
  if (!trackVint || trackVint.isUnknown) return null;
  const trackNumber = trackVint.size;

  if (expectedTrackNumber !== undefined && trackNumber !== expectedTrackNumber) {
    return null;
  }

  const headerEnd = start + trackVint.length + 3;
  if (headerEnd > end) return null;

  // Signed 16-bit big-endian relative timecode
  const relRaw = (bytes[start + trackVint.length] << 8) | bytes[start + trackVint.length + 1];
  const relativeTimecode = relRaw >= 0x8000 ? relRaw - 0x10000 : relRaw;
  const flags = bytes[start + trackVint.length + 2];
  const lacing = (flags >> 1) & 0x03;

  const frames = [];
  let pos = headerEnd;

  if (lacing === 0) {
    // No lacing
    frames.push(bytes.slice(pos, end));
  } else {
    if (pos >= end) return null;
    const frameCount = bytes[pos] + 1;
    pos += 1;

    if (lacing === 1) {
      // Xiph lacing
      const sizes = [];
      let sum = 0;
      for (let i = 0; i < frameCount - 1; i++) {
        let frameSize = 0;
        while (pos < end) {
          const b = bytes[pos++];
          frameSize += b;
          if (b !== 255) break;
        }
        sizes.push(frameSize);
        sum += frameSize;
      }
      const remaining = end - pos - sum;
      if (remaining < 0) return null;
      sizes.push(remaining);

      for (const sz of sizes) {
        if (pos + sz > end) break;
        frames.push(bytes.slice(pos, pos + sz));
        pos += sz;
      }
    } else if (lacing === 2) {
      // Fixed-size lacing
      const totalData = end - pos;
      const frameSize = Math.floor(totalData / frameCount);
      if (frameSize < 0) return null;
      for (let i = 0; i < frameCount; i++) {
        const nextPos = i === frameCount - 1 ? end : pos + frameSize;
        frames.push(bytes.slice(pos, nextPos));
        pos = nextPos;
      }
    } else if (lacing === 3) {
      // EBML lacing
      const sizes = [];
      const firstSizeInfo = readVintSize(bytes, pos);
      if (!firstSizeInfo || firstSizeInfo.isUnknown) return null;
      pos += firstSizeInfo.length;
      let prevSize = firstSizeInfo.size;
      let sum = prevSize;
      sizes.push(prevSize);

      for (let i = 1; i < frameCount - 1; i++) {
        const deltaInfo = readSignedVint(bytes, pos);
        if (!deltaInfo) return null;
        pos += deltaInfo.length;
        prevSize += deltaInfo.value;
        if (prevSize < 0) return null;
        sizes.push(prevSize);
        sum += prevSize;
      }
      const remaining = end - pos - sum;
      if (remaining < 0) return null;
      sizes.push(remaining);

      for (const sz of sizes) {
        if (pos + sz > end) break;
        frames.push(bytes.slice(pos, pos + sz));
        pos += sz;
      }
    }
  }

  return { trackNumber, relativeTimecode, flags, frames };
}

// ============================================================================
// Bounded Sliding-Window File Reader for Streaming Clusters
// ============================================================================

class BoundedSliceReader {
  /**
   * @param {Blob} file
   * @param {number} startOffset
   * @param {number} endOffset
   * @param {number} chunkSize
   */
  constructor(file, startOffset, endOffset, chunkSize) {
    this.file = file;
    this.endOffset = Math.min(file.size, endOffset);
    this.chunkSize = Math.max(64 * 1024, chunkSize);
    this.buf = new Uint8Array(0);
    this.bufFileStart = startOffset;
    this.pos = startOffset; // absolute file position
  }

  get eof() {
    return this.pos >= this.endOffset;
  }

  /**
   * Jump directly to an absolute file offset without reading skipped bytes.
   * @param {number} newPos
   */
  seek(newPos) {
    this.pos = Math.max(0, Math.min(newPos, this.endOffset));
  }

  /**
   * Ensure at least `neededBytes` are loaded starting at `this.pos`.
   * Returns a view into the internal buffer (valid until next `ensure()`).
   * @param {number} neededBytes
   * @returns {Promise<Uint8Array>}
   */
  async ensure(neededBytes) {
    const availableInFile = this.endOffset - this.pos;
    if (availableInFile <= 0) return new Uint8Array(0);
    const target = Math.min(neededBytes, availableInFile);

    const bufFileEnd = this.bufFileStart + this.buf.length;
    if (this.pos >= this.bufFileStart && this.pos + target <= bufFileEnd) {
      const rel = this.pos - this.bufFileStart;
      return this.buf.subarray(rel, rel + target);
    }

    const readLen = Math.min(availableInFile, Math.max(this.chunkSize, target));
    this.buf = await readFileSlice(this.file, this.pos, readLen);
    this.bufFileStart = this.pos;
    return this.buf.subarray(0, Math.min(target, this.buf.length));
  }

  /**
   * Peek EBML element header at current `this.pos` without advancing `this.pos`.
   */
  async peekElementHeader() {
    const view = await this.ensure(16);
    if (view.length < 2) return null;
    return readElementHeader(view, 0);
  }
}

/**
 * Find best Cue cluster offset `<= seekTime` via binary search.
 * @param {Array<{ time: number, clusterOffset: number }>} cues
 * @param {number} seekTime
 * @returns {number | null}
 */
export function findCueOffsetForTime(cues, seekTime) {
  if (!cues || cues.length === 0) return null;
  let lo = 0;
  let hi = cues.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].time <= seekTime) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? cues[best].clusterOffset : cues[0].clusterOffset;
}

/**
 * Format a decoded MKV subtitle frame into a `SubtitlePacket`.
 */
async function buildSubtitlePacket({
  rawFrame,
  trackId,
  format,
  pts,
  duration,
  encodings,
  generation,
}) {
  const decoded = encodings.length > 0
    ? await decodeContentEncodings(rawFrame, encodings)
    : rawFrame;

  const isBitmap = isBitmapSubtitleFormat(format);
  let data;
  let readOrder;

  if (isBitmap) {
    // Ensure standalone ArrayBuffer for zero-copy Worker transfer
    data = (decoded.byteOffset === 0 && decoded.byteLength === decoded.buffer.byteLength)
      ? decoded
      : decoded.slice();
  } else {
    data = readUtf8(decoded, 0, decoded.length);
    if (format === SUBTITLE_FORMAT.ASS || format === SUBTITLE_FORMAT.SSA) {
      const commaIdx = data.indexOf(',');
      if (commaIdx > 0) {
        const parsed = Number.parseInt(data.slice(0, commaIdx), 10);
        if (Number.isFinite(parsed)) {
          readOrder = parsed;
        }
      }
    }
  }

  /** @type {import('../contracts.js').SubtitlePacket} */
  const packet = {
    trackId,
    format,
    pts,
    duration,
    data,
    generation,
  };
  if (readOrder !== undefined) {
    packet.readOrder = readOrder;
  }
  return packet;
}

/**
 * Incrementally stream MKV subtitle packets for a single subtitle track using
 * bounded `File.slice()` reads and `Cues` seeking (zero full-file RAM loads).
 *
 * @param {Blob} file
 * @param {{
 *   trackNumber: number,
 *   trackId?: string,
 *   codecId?: string | null,
 *   format?: string,
 *   contentEncoding?: import('../contracts.js').SubtitleContentEncoding | null,
 *   contentEncodings?: Array<{ type: string, headerBytes?: Uint8Array | null }>,
 *   timecodeScale?: number,
 *   segmentDataOffset?: number,
 *   segmentEndOffset?: number,
 *   firstClusterOffset?: number,
 *   cues?: Array<{ time: number, clusterOffset: number }>,
 *   startTime?: number,
 *   generation?: number,
 *   signal?: AbortSignal,
 *   chunkSize?: number
 * }} options
 * @returns {AsyncGenerator<import('../contracts.js').SubtitlePacket, void, unknown>}
 */
export async function* streamMkvSubtitlePackets(file, options) {
  const {
    trackNumber,
    trackId = `mkv-${trackNumber}`,
    codecId = null,
    format: optFormat,
    contentEncoding = null,
    contentEncodings: optEncodings,
    timecodeScale = 1_000_000,
    segmentDataOffset = 0,
    segmentEndOffset = file.size,
    firstClusterOffset = 0,
    cues = [],
    startTime = 0,
    generation = 0,
    signal,
    chunkSize = DEFAULT_STREAM_CHUNK_SIZE,
  } = options;

  const format = optFormat || normalizeSubtitleFormat(codecId);
  const scaleSec = timecodeScale / 1e9;
  const encodings = Array.isArray(optEncodings) && optEncodings.length > 0
    ? optEncodings
    : (contentEncoding && contentEncoding.type !== 'none' ? [contentEncoding] : []);

  // Seek slightly before startTime so active subtitles / PGS epochs starting prior to seek are captured
  const lookbackSec = format === SUBTITLE_FORMAT.PGS ? 10 : 5;
  const cueSeekTime = Math.max(0, startTime - lookbackSec);
  let startOffset = firstClusterOffset || segmentDataOffset;
  if (startTime > 0 && cues && cues.length > 0) {
    const cueOffset = findCueOffsetForTime(cues, cueSeekTime);
    if (cueOffset !== null && cueOffset >= segmentDataOffset) {
      startOffset = cueOffset;
    }
  }

  const reader = new BoundedSliceReader(file, startOffset, segmentEndOffset, chunkSize);

  while (!reader.eof) {
    if (signal?.aborted) return;

    const topHdr = await reader.peekElementHeader();
    if (!topHdr) break;

    if (topHdr.id !== EBML_ID.CLUSTER) {
      if (topHdr.isUnknown) break;
      reader.seek(reader.pos + topHdr.headerLength + topHdr.size);
      continue;
    }

    const clusterDataStart = reader.pos + topHdr.headerLength;
    const clusterEnd = topHdr.isUnknown
      ? segmentEndOffset
      : Math.min(segmentEndOffset, clusterDataStart + topHdr.size);

    reader.seek(clusterDataStart);
    let clusterTimecode = 0;

    while (reader.pos < clusterEnd) {
      if (signal?.aborted) return;

      const elHdr = await reader.peekElementHeader();
      if (!elHdr) {
        reader.seek(clusterEnd);
        break;
      }

      // Unknown-size Cluster terminates when a Level-1 Segment child ID is encountered
      if (topHdr.isUnknown && LEVEL1_SEGMENT_CHILD_IDS.has(elHdr.id)) {
        break;
      }

      if (elHdr.isUnknown) {
        // Cannot skip an unknown-size child inside a cluster; bail out cleanly
        reader.seek(clusterEnd);
        break;
      }

      const elDataStart = reader.pos + elHdr.headerLength;
      const elEnd = Math.min(clusterEnd, elDataStart + elHdr.size);

      if (elHdr.id === EBML_ID.CLUSTER_TIMECODE) {
        const tcBytes = await reader.ensure(elHdr.headerLength + elHdr.size);
        clusterTimecode = readUnsignedInt(tcBytes, elHdr.headerLength, elHdr.size);
        reader.seek(elEnd);
        continue;
      }

      if (elHdr.id === EBML_ID.SIMPLE_BLOCK) {
        // Fast TrackNumber peek: skip non-matching video/audio blocks in O(1) without reading payload!
        const peekBytes = await reader.ensure(Math.min(elHdr.headerLength + elHdr.size, elHdr.headerLength + 8));
        const tnVint = readVintSize(peekBytes, elHdr.headerLength);
        if (!tnVint || tnVint.isUnknown || tnVint.size !== trackNumber) {
          reader.seek(elEnd);
          continue;
        }

        if (elHdr.size <= MAX_SINGLE_SUBTITLE_BLOCK_BYTES) {
          reader.seek(elDataStart);
          const blockBytes = await reader.ensure(elHdr.size);
          const parsed = parseMatroskaBlock(blockBytes, 0, blockBytes.length, trackNumber);
          if (parsed) {
            const pts = (clusterTimecode + parsed.relativeTimecode) * scaleSec;
            for (const frame of parsed.frames) {
              if (signal?.aborted) return;
              yield await buildSubtitlePacket({
                rawFrame: frame,
                trackId,
                format,
                pts,
                duration: 0,
                encodings,
                generation,
              });
            }
          }
        }
        reader.seek(elEnd);
        continue;
      }

      if (elHdr.id === EBML_ID.BLOCK_GROUP) {
        // Peek first child inside BlockGroup (usually `Block` 0xA1) to reject non-matching tracks fast
        const fastPeekLen = Math.min(elHdr.headerLength + elHdr.size, elHdr.headerLength + 24);
        const peekBuf = await reader.ensure(fastPeekLen);
        const firstChildHdr = readElementHeader(peekBuf, elHdr.headerLength);
        if (firstChildHdr && firstChildHdr.id === EBML_ID.BLOCK) {
          const tnVint = readVintSize(peekBuf, firstChildHdr.dataOffset);
          if (tnVint && !tnVint.isUnknown && tnVint.size !== trackNumber) {
            reader.seek(elEnd);
            continue;
          }
        }

        if (elHdr.size <= MAX_SINGLE_SUBTITLE_BLOCK_BYTES) {
          reader.seek(elDataStart);
          const groupBytes = await reader.ensure(elHdr.size);
          let parsedBlock = null;
          let blockDurationTicks = 0;

          forEachChild(groupBytes, 0, groupBytes.length, (sub) => {
            if (sub.id === EBML_ID.BLOCK) {
              parsedBlock = parseMatroskaBlock(groupBytes, sub.dataStart, sub.dataEnd, trackNumber);
            } else if (sub.id === EBML_ID.BLOCK_DURATION) {
              blockDurationTicks = readUnsignedInt(groupBytes, sub.dataStart, sub.size);
            }
          });

          if (parsedBlock) {
            const pts = (clusterTimecode + parsedBlock.relativeTimecode) * scaleSec;
            const duration = blockDurationTicks > 0 ? blockDurationTicks * scaleSec : 0;
            // Drop stale text cues that already finished before startTime
            const finishedBeforeStart = duration > 0 && (pts + duration) < (startTime - 0.1);
            if (!finishedBeforeStart) {
              for (const frame of parsedBlock.frames) {
                if (signal?.aborted) return;
                yield await buildSubtitlePacket({
                  rawFrame: frame,
                  trackId,
                  format,
                  pts,
                  duration,
                  encodings,
                  generation,
                });
              }
            }
          }
        }
        reader.seek(elEnd);
        continue;
      }

      // Skip any other cluster children (Position, PrevSize, Encrypted, etc.)
      reader.seek(elEnd);
    }

    if (!topHdr.isUnknown && reader.pos < clusterEnd) {
      reader.seek(clusterEnd);
    }
  }
}
