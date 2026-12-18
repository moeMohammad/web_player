import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import {
  EBML_ID,
  decodeContentEncodings,
  findCueOffsetForTime,
  parseDolbyVisionConfig,
  parseMatroskaBlock,
  probeMkvExtras,
  probeMp4DolbyVision,
  readElementHeader,
  readSignedVint,
  readUnsignedInt,
  readVintId,
  readVintSize,
  streamMkvSubtitlePackets,
} from '../src/media/mkv-ebml.js';
import { SUBTITLE_FORMAT } from '../src/contracts.js';

// ============================================================================
// Binary EBML / Matroska & MP4 Fixture Builders
// ============================================================================

const utf8Encoder = new TextEncoder();

function concatBytes(...arrays) {
  let total = 0;
  for (const arr of arrays) total += arr.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function encodeEbmlId(id) {
  if (id <= 0xFF) return new Uint8Array([id]);
  if (id <= 0xFFFF) return new Uint8Array([(id >>> 8) & 0xFF, id & 0xFF]);
  if (id <= 0xFFFFFF) return new Uint8Array([(id >>> 16) & 0xFF, (id >>> 8) & 0xFF, id & 0xFF]);
  return new Uint8Array([(id >>> 24) & 0xFF, (id >>> 16) & 0xFF, (id >>> 8) & 0xFF, id & 0xFF]);
}

function encodeVintSize(size, forcedWidth = null) {
  let width = forcedWidth;
  if (width === null) {
    if (size < 0x7F) width = 1;
    else if (size < 0x3FFF) width = 2;
    else if (size < 0x1FFFFF) width = 3;
    else if (size < 0x0FFFFFFF) width = 4;
    else width = 8;
  }
  const out = new Uint8Array(width);
  let rem = size;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = rem % 256;
    rem = Math.floor(rem / 256);
  }
  out[0] |= 1 << (8 - width);
  return out;
}

function encodeSignedVint(value, width = 1) {
  const bias = Math.pow(2, 7 * width - 1) - 1;
  return encodeVintSize(value + bias, width);
}

function encodeUintBytes(val, minBytes = 1) {
  const bytes = [];
  let rem = BigInt(val);
  while (rem > 0n || bytes.length < minBytes) {
    bytes.unshift(Number(rem & 0xFFn));
    rem >>= 8n;
  }
  return new Uint8Array(bytes);
}

function ebmlEl(id, payload, sizeWidth = null) {
  const idBytes = encodeEbmlId(id);
  const sizeBytes = encodeVintSize(payload.length, sizeWidth);
  return concatBytes(idBytes, sizeBytes, payload);
}

function ebmlUnknownEl(id, payload) {
  const idBytes = encodeEbmlId(id);
  const unknownSize = new Uint8Array([0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
  return concatBytes(idBytes, unknownSize, payload);
}

function ebmlUint(id, val) {
  return ebmlEl(id, encodeUintBytes(val, 1));
}

function ebmlFloat64(id, val) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, val, false);
  return ebmlEl(id, new Uint8Array(buf));
}

function ebmlStr(id, text) {
  return ebmlEl(id, utf8Encoder.encode(text));
}

function buildBlockBytes(trackNumber, relTimecode, flags, payloadBytes) {
  const trackVint = encodeVintSize(trackNumber);
  const hdr = new Uint8Array(trackVint.length + 3);
  hdr.set(trackVint, 0);
  const tcU16 = relTimecode < 0 ? (0x10000 + relTimecode) : relTimecode;
  hdr[trackVint.length] = (tcU16 >>> 8) & 0xFF;
  hdr[trackVint.length + 1] = tcU16 & 0xFF;
  hdr[trackVint.length + 2] = flags;
  return concatBytes(hdr, payloadBytes);
}

function buildDolbyVisionRecord({
  versionMajor = 1,
  versionMinor = 0,
  profile = 8,
  level = 6,
  rpuPresent = true,
  elPresent = false,
  blPresent = true,
  blSignalCompatibilityId = 1,
}) {
  const out = new Uint8Array(24);
  out[0] = versionMajor;
  out[1] = versionMinor;
  out[2] = ((profile & 0x7F) << 1) | ((level >>> 5) & 0x01);
  out[3] = ((level & 0x1F) << 3)
    | ((rpuPresent ? 1 : 0) << 2)
    | ((elPresent ? 1 : 0) << 1)
    | (blPresent ? 1 : 0);
  out[4] = (blSignalCompatibilityId & 0x0F) << 4;
  return out;
}

function mp4Box(type, payload, use64Bit = false) {
  const typeBytes = utf8Encoder.encode(type);
  if (!use64Bit) {
    const total = 8 + payload.length;
    const hdr = new Uint8Array(8);
    new DataView(hdr.buffer).setUint32(0, total, false);
    hdr.set(typeBytes, 4);
    return concatBytes(hdr, payload);
  }
  const total = 16 + payload.length;
  const hdr = new Uint8Array(16);
  const view = new DataView(hdr.buffer);
  view.setUint32(0, 1, false);
  hdr.set(typeBytes, 4);
  view.setUint32(8, Math.floor(total / 4294967296), false);
  view.setUint32(12, total >>> 0, false);
  return concatBytes(hdr, payload);
}

/**
 * Build a realistic multi-track synthetic MKV featuring:
 * - Primary SeekHead -> Info, Tracks, AND Secondary EOF SeekHead
 * - Secondary EOF SeekHead -> Chapters, Cues
 * - Dolby Vision Profile 8.1 BlockAdditionMapping (`dvcC`)
 * - ASS (zlib scope=3), SRT, VTT, PGS (header-stripping), VobSub tracks
 * - Known-size and unknown-size (`0x01FFFFFFFFFFFFFF`) Clusters
 * - Chapters (default edition, hidden edition/atom, nested atom, English preference)
 * - Cues indexing all 3 Clusters
 */
function buildSyntheticMkv() {
  const ebmlHeader = ebmlEl(
    EBML_ID.EBML,
    concatBytes(
      ebmlUint(0x4286, 1),
      ebmlStr(0x4282, 'matroska'),
    ),
  );

  // Info
  const infoEl = ebmlEl(
    EBML_ID.INFO,
    concatBytes(
      ebmlUint(EBML_ID.TIMECODE_SCALE, 1_000_000),
      ebmlFloat64(EBML_ID.DURATION, 60_000), // 60 seconds
      ebmlStr(EBML_ID.TITLE, 'Synthetic MKV Test'),
    ),
  );

  // Tracks
  const dv81 = buildDolbyVisionRecord({
    profile: 8,
    level: 6,
    rpuPresent: true,
    elPresent: false,
    blPresent: true,
    blSignalCompatibilityId: 1,
  });

  const videoTrack = ebmlEl(
    EBML_ID.TRACK_ENTRY,
    concatBytes(
      ebmlUint(EBML_ID.TRACK_NUMBER, 1),
      ebmlUint(EBML_ID.TRACK_UID, 1001),
      ebmlUint(EBML_ID.TRACK_TYPE, 1),
      ebmlStr(EBML_ID.CODEC_ID, 'V_MPEGH/ISO/HEVC'),
      ebmlEl(
        EBML_ID.BLOCK_ADDITION_MAPPING,
        concatBytes(
          ebmlUint(EBML_ID.BLOCK_ADD_ID_TYPE, 0x64766343), // 'dvcC'
          ebmlStr(EBML_ID.BLOCK_ADD_ID_NAME, 'dvcC'),
          ebmlEl(EBML_ID.BLOCK_ADD_ID_EXTRA_DATA, dv81),
        ),
      ),
    ),
  );

  const assHeaderText = '[Script Info]\nScriptType: v4.00+\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
  const assPrivateZlib = new Uint8Array(zlib.deflateSync(utf8Encoder.encode(assHeaderText)));
  const assTrack = ebmlEl(
    EBML_ID.TRACK_ENTRY,
    concatBytes(
      ebmlUint(EBML_ID.TRACK_NUMBER, 2),
      ebmlUint(EBML_ID.TRACK_UID, 2002),
      ebmlUint(EBML_ID.TRACK_TYPE, 17),
      ebmlStr(EBML_ID.CODEC_ID, 'S_TEXT/ASS'),
      ebmlStr(EBML_ID.LANGUAGE_IETF, 'en-US'),
      ebmlStr(EBML_ID.NAME, 'English Signs & Songs'),
      ebmlUint(EBML_ID.FLAG_DEFAULT, 1),
      ebmlUint(EBML_ID.FLAG_FORCED, 0),
      ebmlEl(EBML_ID.CODEC_PRIVATE, assPrivateZlib),
      ebmlEl(
        EBML_ID.CONTENT_ENCODINGS,
        ebmlEl(
          EBML_ID.CONTENT_ENCODING,
          concatBytes(
            ebmlUint(EBML_ID.CONTENT_ENCODING_ORDER, 0),
            ebmlUint(EBML_ID.CONTENT_ENCODING_SCOPE, 3), // frames + CodecPrivate
            ebmlUint(EBML_ID.CONTENT_ENCODING_TYPE, 0),
            ebmlEl(
              EBML_ID.CONTENT_COMPRESSION,
              ebmlUint(EBML_ID.CONTENT_COMP_ALGO, 0), // zlib
            ),
          ),
        ),
      ),
    ),
  );

  const srtTrack = ebmlEl(
    EBML_ID.TRACK_ENTRY,
    concatBytes(
      ebmlUint(EBML_ID.TRACK_NUMBER, 3),
      ebmlUint(EBML_ID.TRACK_UID, 3003),
      ebmlUint(EBML_ID.TRACK_TYPE, 17),
      ebmlStr(EBML_ID.CODEC_ID, 'S_TEXT/UTF8'),
      ebmlStr(EBML_ID.LANGUAGE, 'eng'),
      ebmlUint(EBML_ID.FLAG_DEFAULT, 0),
      ebmlUint(EBML_ID.FLAG_HEARING_IMPAIRED, 1),
    ),
  );

  const vttTrack = ebmlEl(
    EBML_ID.TRACK_ENTRY,
    concatBytes(
      ebmlUint(EBML_ID.TRACK_NUMBER, 4),
      ebmlUint(EBML_ID.TRACK_UID, 4004),
      ebmlUint(EBML_ID.TRACK_TYPE, 17),
      ebmlStr(EBML_ID.CODEC_ID, 'S_TEXT/WEBVTT'),
      ebmlEl(EBML_ID.CODEC_PRIVATE, utf8Encoder.encode('WEBVTT\n')),
      ebmlStr(EBML_ID.LANGUAGE, 'jpn'),
      ebmlUint(EBML_ID.FLAG_DEFAULT, 0),
    ),
  );

  const pgsStrippedHeader = new Uint8Array([0x16, 0x00]);
  const pgsTrack = ebmlEl(
    EBML_ID.TRACK_ENTRY,
    concatBytes(
      ebmlUint(EBML_ID.TRACK_NUMBER, 5),
      ebmlUint(EBML_ID.TRACK_UID, 5005),
      ebmlUint(EBML_ID.TRACK_TYPE, 17),
      ebmlStr(EBML_ID.CODEC_ID, 'S_HDMV/PGS'),
      ebmlStr(EBML_ID.LANGUAGE, 'eng'),
      ebmlUint(EBML_ID.FLAG_DEFAULT, 0),
      ebmlUint(EBML_ID.FLAG_FORCED, 1),
      ebmlEl(
        EBML_ID.CONTENT_ENCODINGS,
        ebmlEl(
          EBML_ID.CONTENT_ENCODING,
          concatBytes(
            ebmlUint(EBML_ID.CONTENT_ENCODING_ORDER, 0),
            ebmlUint(EBML_ID.CONTENT_ENCODING_SCOPE, 1),
            ebmlUint(EBML_ID.CONTENT_ENCODING_TYPE, 0),
            ebmlEl(
              EBML_ID.CONTENT_COMPRESSION,
              concatBytes(
                ebmlUint(EBML_ID.CONTENT_COMP_ALGO, 3), // header stripping
                ebmlEl(EBML_ID.CONTENT_COMP_SETTINGS, pgsStrippedHeader),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  const vobsubIdx = 'size: 720x480\npalette: 000000, ffffff, 808080, c0c0c0, ff0000, 00ff00, 0000ff, ffff00, ff00ff, 00ffff, 800000, 008000, 000080, 808000, 800080, 008080\n';
  const vobsubTrack = ebmlEl(
    EBML_ID.TRACK_ENTRY,
    concatBytes(
      ebmlUint(EBML_ID.TRACK_NUMBER, 6),
      ebmlUint(EBML_ID.TRACK_UID, 6006),
      ebmlUint(EBML_ID.TRACK_TYPE, 17),
      ebmlStr(EBML_ID.CODEC_ID, 'S_VOBSUB'),
      ebmlEl(EBML_ID.CODEC_PRIVATE, utf8Encoder.encode(vobsubIdx)),
      ebmlStr(EBML_ID.LANGUAGE, 'fra'),
      ebmlUint(EBML_ID.FLAG_DEFAULT, 0),
    ),
  );

  const tracksEl = ebmlEl(
    EBML_ID.TRACKS,
    concatBytes(videoTrack, assTrack, srtTrack, vttTrack, pgsTrack, vobsubTrack),
  );

  // Clusters
  // Cluster 1 (known size, timecode=0ms)
  const assFrame1 = new Uint8Array(zlib.deflateSync(utf8Encoder.encode('42,0,Default,,0,0,0,,Hello Zlib ASS!')));
  const cluster1 = ebmlEl(
    EBML_ID.CLUSTER,
    concatBytes(
      ebmlUint(EBML_ID.CLUSTER_TIMECODE, 0),
      // Video SimpleBlock (should be skipped fast)
      ebmlEl(EBML_ID.SIMPLE_BLOCK, buildBlockBytes(1, 0, 0x80, new Uint8Array(64).fill(0xAA))),
      // ASS BlockGroup at t=1.5s, dur=2.5s
      ebmlEl(
        EBML_ID.BLOCK_GROUP,
        concatBytes(
          ebmlEl(EBML_ID.BLOCK, buildBlockBytes(2, 1500, 0x00, assFrame1)),
          ebmlUint(EBML_ID.BLOCK_DURATION, 2500),
        ),
      ),
      // SRT BlockGroup at t=2.0s, dur=1.5s
      ebmlEl(
        EBML_ID.BLOCK_GROUP,
        concatBytes(
          ebmlEl(EBML_ID.BLOCK, buildBlockBytes(3, 2000, 0x00, utf8Encoder.encode('First SRT line'))),
          ebmlUint(EBML_ID.BLOCK_DURATION, 1500),
        ),
      ),
      // PGS SimpleBlock at t=3.0s with header stripped ([0x16, 0x00] removed)
      ebmlEl(
        EBML_ID.SIMPLE_BLOCK,
        buildBlockBytes(5, 3000, 0x00, new Uint8Array([0x0B, 0x07, 0x80, 0x04, 0x38])),
      ),
    ),
  );

  // Cluster 2 (UNKNOWN size 0x01FFFFFFFFFFFFFF, timecode=10000ms)
  const assFrame2 = new Uint8Array(zlib.deflateSync(utf8Encoder.encode('43,0,Default,,0,0,0,,Unknown Cluster ASS')));
  const cluster2 = ebmlUnknownEl(
    EBML_ID.CLUSTER,
    concatBytes(
      ebmlUint(EBML_ID.CLUSTER_TIMECODE, 10_000),
      ebmlEl(
        EBML_ID.BLOCK_GROUP,
        concatBytes(
          ebmlEl(EBML_ID.BLOCK, buildBlockBytes(2, 500, 0x00, assFrame2)),
          ebmlUint(EBML_ID.BLOCK_DURATION, 3000),
        ),
      ),
      ebmlEl(
        EBML_ID.BLOCK_GROUP,
        concatBytes(
          ebmlEl(EBML_ID.BLOCK, buildBlockBytes(4, 1000, 0x00, utf8Encoder.encode('WebVTT in unknown cluster'))),
          ebmlUint(EBML_ID.BLOCK_DURATION, 2000),
        ),
      ),
    ),
  );

  // Cluster 3 (known size, timecode=30000ms)
  const assFrame3 = new Uint8Array(zlib.deflateSync(utf8Encoder.encode('44,0,Default,,0,0,0,,After Seek ASS')));
  const cluster3 = ebmlEl(
    EBML_ID.CLUSTER,
    concatBytes(
      ebmlUint(EBML_ID.CLUSTER_TIMECODE, 30_000),
      ebmlEl(
        EBML_ID.BLOCK_GROUP,
        concatBytes(
          ebmlEl(EBML_ID.BLOCK, buildBlockBytes(2, 200, 0x00, assFrame3)),
          ebmlUint(EBML_ID.BLOCK_DURATION, 4000),
        ),
      ),
    ),
  );

  // Chapters (placed after Clusters, referenced ONLY by secondary EOF SeekHead)
  const hiddenEdition = ebmlEl(
    EBML_ID.EDITION_ENTRY,
    concatBytes(
      ebmlUint(EBML_ID.EDITION_FLAG_HIDDEN, 1),
      ebmlEl(
        EBML_ID.CHAPTER_ATOM,
        concatBytes(
          ebmlUint(EBML_ID.CHAPTER_TIME_START, 0),
          ebmlEl(EBML_ID.CHAPTER_DISPLAY, ebmlStr(EBML_ID.CHAP_STRING, 'Should Be Ignored')),
        ),
      ),
    ),
  );
  const defaultEdition = ebmlEl(
    EBML_ID.EDITION_ENTRY,
    concatBytes(
      ebmlUint(EBML_ID.EDITION_FLAG_DEFAULT, 1),
      ebmlEl(
        EBML_ID.CHAPTER_ATOM,
        concatBytes(
          ebmlUint(EBML_ID.CHAPTER_UID, 11),
          ebmlUint(EBML_ID.CHAPTER_TIME_START, 0),
          ebmlEl(
            EBML_ID.CHAPTER_DISPLAY,
            concatBytes(
              ebmlStr(EBML_ID.CHAP_STRING, 'プロローグ'),
              ebmlStr(EBML_ID.CHAP_LANGUAGE, 'jpn'),
            ),
          ),
          ebmlEl(
            EBML_ID.CHAPTER_DISPLAY,
            concatBytes(
              ebmlStr(EBML_ID.CHAP_STRING, 'Prologue'),
              ebmlStr(EBML_ID.CHAP_LANGUAGE_IETF, 'en'),
            ),
          ),
          // Nested sub-chapter atom
          ebmlEl(
            EBML_ID.CHAPTER_ATOM,
            concatBytes(
              ebmlUint(EBML_ID.CHAPTER_UID, 12),
              ebmlUint(EBML_ID.CHAPTER_TIME_START, 10_000_000_000), // 10s
              ebmlEl(EBML_ID.CHAPTER_DISPLAY, ebmlStr(EBML_ID.CHAP_STRING, 'Opening')),
            ),
          ),
        ),
      ),
      // Hidden chapter atom (skipped)
      ebmlEl(
        EBML_ID.CHAPTER_ATOM,
        concatBytes(
          ebmlUint(EBML_ID.CHAPTER_UID, 13),
          ebmlUint(EBML_ID.CHAPTER_TIME_START, 20_000_000_000),
          ebmlUint(EBML_ID.CHAPTER_FLAG_HIDDEN, 1),
          ebmlEl(EBML_ID.CHAPTER_DISPLAY, ebmlStr(EBML_ID.CHAP_STRING, 'Hidden')),
        ),
      ),
      ebmlEl(
        EBML_ID.CHAPTER_ATOM,
        concatBytes(
          ebmlUint(EBML_ID.CHAPTER_UID, 14),
          ebmlUint(EBML_ID.CHAPTER_TIME_START, 30_000_000_000), // 30s
          ebmlEl(EBML_ID.CHAPTER_DISPLAY, ebmlStr(EBML_ID.CHAP_STRING, 'Act II')),
        ),
      ),
    ),
  );
  const chaptersEl = ebmlEl(EBML_ID.CHAPTERS, concatBytes(hiddenEdition, defaultEdition));

  // Build SeekHead entries using fixed 4-byte SeekPosition values so offsets are deterministic
  const seekEntry = (targetId, pos) => ebmlEl(
    EBML_ID.SEEK,
    concatBytes(
      ebmlEl(EBML_ID.SEEK_ID, encodeEbmlId(targetId)),
      ebmlEl(EBML_ID.SEEK_POSITION, new Uint8Array([
        (pos >>> 24) & 0xFF,
        (pos >>> 16) & 0xFF,
        (pos >>> 8) & 0xFF,
        pos & 0xFF,
      ])),
    ),
  );

  // Measure primary SeekHead size using dummy positions
  const dummyPrimarySeekHead = ebmlEl(
    EBML_ID.SEEK_HEAD,
    concatBytes(
      seekEntry(EBML_ID.INFO, 0),
      seekEntry(EBML_ID.TRACKS, 0),
      seekEntry(EBML_ID.SEEK_HEAD, 0),
    ),
  );

  const infoPos = dummyPrimarySeekHead.length;
  const tracksPos = infoPos + infoEl.length;
  const cluster1Pos = tracksPos + tracksEl.length;
  const cluster2Pos = cluster1Pos + cluster1.length;
  const cluster3Pos = cluster2Pos + cluster2.length;
  const chaptersPos = cluster3Pos + cluster3.length;

  const buildCuePoint = (timeMs, clusterRelPos) => ebmlEl(
    EBML_ID.CUE_POINT,
    concatBytes(
      ebmlUint(EBML_ID.CUE_TIME, timeMs),
      ebmlEl(
        EBML_ID.CUE_TRACK_POSITIONS,
        concatBytes(
          ebmlUint(EBML_ID.CUE_TRACK, 1),
          ebmlUint(EBML_ID.CUE_CLUSTER_POSITION, clusterRelPos),
        ),
      ),
    ),
  );

  const cuesEl = ebmlEl(
    EBML_ID.CUES,
    concatBytes(
      buildCuePoint(0, cluster1Pos),
      buildCuePoint(10_000, cluster2Pos),
      buildCuePoint(30_000, cluster3Pos),
    ),
  );

  const cuesPos = chaptersPos + chaptersEl.length;
  const secondarySeekHeadPos = cuesPos + cuesEl.length;

  const secondarySeekHead = ebmlEl(
    EBML_ID.SEEK_HEAD,
    concatBytes(
      seekEntry(EBML_ID.CHAPTERS, chaptersPos),
      seekEntry(EBML_ID.CUES, cuesPos),
    ),
  );

  const primarySeekHead = ebmlEl(
    EBML_ID.SEEK_HEAD,
    concatBytes(
      seekEntry(EBML_ID.INFO, infoPos),
      seekEntry(EBML_ID.TRACKS, tracksPos),
      seekEntry(EBML_ID.SEEK_HEAD, secondarySeekHeadPos),
    ),
  );
  assert.equal(primarySeekHead.length, dummyPrimarySeekHead.length);

  const segmentPayload = concatBytes(
    primarySeekHead,
    infoEl,
    tracksEl,
    cluster1,
    cluster2,
    cluster3,
    chaptersEl,
    cuesEl,
    secondarySeekHead,
  );
  const segmentEl = ebmlEl(EBML_ID.SEGMENT, segmentPayload);
  const fullBytes = concatBytes(ebmlHeader, segmentEl);

  return {
    blob: new Blob([fullBytes]),
    assHeaderText,
    vobsubIdx,
    pgsStrippedHeader,
  };
}

// ============================================================================
// Tests
// ============================================================================

test('EBML low-level VINTs, signed VINTs, element headers, and unsigned ints', () => {
  // 1-byte, 2-byte, 3-byte, 4-byte Element IDs
  assert.deepEqual(readVintId(new Uint8Array([0xAE]), 0), { id: 0xAE, length: 1 });
  assert.deepEqual(readVintId(new Uint8Array([0x4D, 0xBB]), 0), { id: 0x4DBB, length: 2 });
  assert.deepEqual(readVintId(new Uint8Array([0x2A, 0xD7, 0xB1]), 0), { id: 0x2AD7B1, length: 3 });
  assert.deepEqual(readVintId(new Uint8Array([0x1A, 0x45, 0xDF, 0xA3]), 0), { id: 0x1A45DFA3, length: 4 });
  // Zero leading byte or >4-byte ID returns null
  assert.equal(readVintId(new Uint8Array([0x00]), 0), null);
  assert.equal(readVintId(new Uint8Array([0x08, 0x01, 0x02, 0x03, 0x04]), 0), null);

  // VINT sizes (known and unknown/indefinite)
  assert.deepEqual(readVintSize(encodeVintSize(42, 1), 0), { size: 42, length: 1, isUnknown: false });
  assert.deepEqual(readVintSize(encodeVintSize(500, 2), 0), { size: 500, length: 2, isUnknown: false });
  assert.deepEqual(readVintSize(encodeVintSize(70000, 4), 0), { size: 70000, length: 4, isUnknown: false });
  assert.deepEqual(readVintSize(new Uint8Array([0xFF]), 0), { size: -1, length: 1, isUnknown: true });
  assert.deepEqual(
    readVintSize(new Uint8Array([0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]), 0),
    { size: -1, length: 8, isUnknown: true },
  );

  // Signed VINTs for EBML lacing deltas
  assert.deepEqual(readSignedVint(encodeSignedVint(0, 1), 0), { value: 0, length: 1 });
  assert.deepEqual(readSignedVint(encodeSignedVint(15, 1), 0), { value: 15, length: 1 });
  assert.deepEqual(readSignedVint(encodeSignedVint(-17, 1), 0), { value: -17, length: 1 });
  assert.deepEqual(readSignedVint(encodeSignedVint(-1024, 2), 0), { value: -1024, length: 2 });

  // Element header & unsigned int
  const el = ebmlUint(EBML_ID.CLUSTER_TIMECODE, 0x123456);
  const hdr = readElementHeader(el, 0);
  assert.deepEqual(hdr, {
    id: EBML_ID.CLUSTER_TIMECODE,
    size: 3,
    isUnknown: false,
    headerLength: 2,
    dataOffset: 2,
  });
  assert.equal(readUnsignedInt(el, hdr.dataOffset, hdr.size), 0x123456);
});

test('parseMatroskaBlock supports No, Xiph (>255), Fixed, and EBML lacing + negative timecodes', () => {
  // No lacing + negative signed 16-bit relative timecode (-500)
  const noLace = buildBlockBytes(2, -500, 0x00, new Uint8Array([1, 2, 3, 4]));
  assert.equal(parseMatroskaBlock(noLace, 0, noLace.length, 99), null);
  const parsedNoLace = parseMatroskaBlock(noLace, 0, noLace.length, 2);
  assert.equal(parsedNoLace.trackNumber, 2);
  assert.equal(parsedNoLace.relativeTimecode, -500);
  assert.equal(parsedNoLace.frames.length, 1);
  assert.deepEqual(parsedNoLace.frames[0], new Uint8Array([1, 2, 3, 4]));

  // Xiph lacing (flags bits 1..2 = 01 -> 0x02): 3 frames of lengths 300, 3, 5
  const f1 = new Uint8Array(300).fill(0x11);
  const f2 = new Uint8Array([0x22, 0x23, 0x24]);
  const f3 = new Uint8Array([0x31, 0x32, 0x33, 0x34, 0x35]);
  const xiphPayload = concatBytes(
    new Uint8Array([2]), // frameCount - 1 = 2 -> 3 frames
    new Uint8Array([255, 45]), // 255 + 45 = 300
    new Uint8Array([3]), // 3
    f1, f2, f3,
  );
  const xiphBlock = buildBlockBytes(5, 100, 0x02, xiphPayload);
  const parsedXiph = parseMatroskaBlock(xiphBlock, 0, xiphBlock.length, 5);
  assert.equal(parsedXiph.frames.length, 3);
  assert.equal(parsedXiph.frames[0].length, 300);
  assert.deepEqual(parsedXiph.frames[1], f2);
  assert.deepEqual(parsedXiph.frames[2], f3);

  // Fixed-size lacing (flags = 0x04): 4 equal frames of 3 bytes
  const fixedPayload = concatBytes(
    new Uint8Array([3]), // 4 frames
    new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  );
  const fixedBlock = buildBlockBytes(3, 50, 0x04, fixedPayload);
  const parsedFixed = parseMatroskaBlock(fixedBlock, 0, fixedBlock.length);
  assert.equal(parsedFixed.frames.length, 4);
  assert.deepEqual(parsedFixed.frames[0], new Uint8Array([1, 2, 3]));
  assert.deepEqual(parsedFixed.frames[3], new Uint8Array([10, 11, 12]));

  // EBML lacing (flags = 0x06): 4 frames of sizes [10, 25 (+15), 8 (-17), 12 (remainder)]
  const e1 = new Uint8Array(10).fill(1);
  const e2 = new Uint8Array(25).fill(2);
  const e3 = new Uint8Array(8).fill(3);
  const e4 = new Uint8Array(12).fill(4);
  const ebmlPayload = concatBytes(
    new Uint8Array([3]), // 4 frames
    encodeVintSize(10, 1),
    encodeSignedVint(15, 1),
    encodeSignedVint(-17, 1),
    e1, e2, e3, e4,
  );
  const ebmlBlock = buildBlockBytes(4, 250, 0x06, ebmlPayload);
  const parsedEbml = parseMatroskaBlock(ebmlBlock, 0, ebmlBlock.length, 4);
  assert.equal(parsedEbml.frames.length, 4);
  assert.deepEqual(parsedEbml.frames.map((f) => f.length), [10, 25, 8, 12]);
  assert.deepEqual(parsedEbml.frames[2], e3);
  assert.deepEqual(parsedEbml.frames[3], e4);
});

test('decodeContentEncodings applies header-stripping and zlib in reverse Matroska order', async () => {
  const original = utf8Encoder.encode('HEADER::compressed subtitle payload');
  const stripped = original.subarray(8); // strip 'HEADER::'
  const compressed = new Uint8Array(zlib.deflateSync(stripped));

  // Mux order: order 0 = header-stripping, order 1 = zlib -> decode reverses: zlib first, then prepend header
  const decoded = await decodeContentEncodings(compressed, [
    { type: 'header-stripping', headerBytes: utf8Encoder.encode('HEADER::') },
    { type: 'zlib', headerBytes: null },
  ]);
  assert.deepEqual(decoded, original);
});

test('probeMkvExtras parses SeekHead + EOF secondary SeekHead, 5 subtitle formats, Chapters, Cues, and DV 8.1', async () => {
  const { blob, assHeaderText, vobsubIdx } = buildSyntheticMkv();
  const extras = await probeMkvExtras(blob);
  assert.ok(extras);

  // Info
  assert.equal(extras.timecodeScale, 1_000_000);
  assert.equal(extras.durationSec, 60);
  assert.equal(extras.title, 'Synthetic MKV Test');

  // Dolby Vision Profile 8.1 from BlockAdditionMapping dvcC
  assert.ok(extras.dolbyVision);
  assert.equal(extras.dolbyVision.profile, 8);
  assert.equal(extras.dolbyVision.level, 6);
  assert.equal(extras.dolbyVision.rpuPresent, true);
  assert.equal(extras.dolbyVision.elPresent, false);
  assert.equal(extras.dolbyVision.blPresent, true);
  assert.equal(extras.dolbyVision.blSignalCompatibilityId, 1);
  assert.equal(extras.dolbyVision.boxType, 'dvcC');

  // 5 Subtitle Tracks: ASS, SRT, VTT, PGS, VobSub
  assert.equal(extras.subtitleTracks.length, 5);
  const [ass, srt, vtt, pgs, vobsub] = extras.subtitleTracks;

  assert.equal(ass.format, SUBTITLE_FORMAT.ASS);
  assert.equal(ass.trackNumber, 2);
  assert.equal(ass.language, 'en-US');
  assert.equal(ass.disposition.default, true);
  assert.equal(ass.contentEncoding?.type, 'zlib');
  assert.equal(ass.codecPrivate, assHeaderText); // scope=3 decompressed CodecPrivate!

  assert.equal(srt.format, SUBTITLE_FORMAT.SRT);
  assert.equal(srt.disposition.hearingImpaired, true);

  assert.equal(vtt.format, SUBTITLE_FORMAT.VTT);
  assert.equal(vtt.codecPrivate, 'WEBVTT\n');

  assert.equal(pgs.format, SUBTITLE_FORMAT.PGS);
  assert.equal(pgs.isBitmap, true);
  assert.equal(pgs.disposition.forced, true);
  assert.equal(pgs.contentEncoding?.type, 'header-stripping');
  assert.deepEqual(pgs.contentEncoding?.headerBytes, new Uint8Array([0x16, 0x00]));

  assert.equal(vobsub.format, SUBTITLE_FORMAT.VOBSUB);
  assert.equal(vobsub.isBitmap, true);
  assert.equal(vobsub.codecPrivate, vobsubIdx);

  // Chapters loaded via EOF secondary SeekHead
  assert.equal(extras.chapters.length, 3);
  assert.deepEqual(
    extras.chapters.map((c) => ({ title: c.title, startTime: c.startTime, endTime: c.endTime })),
    [
      { title: 'Prologue', startTime: 0, endTime: 10 },
      { title: 'Opening', startTime: 10, endTime: 30 },
      { title: 'Act II', startTime: 30, endTime: 60 },
    ],
  );

  // Cues loaded via EOF secondary SeekHead
  assert.equal(extras.hasCues, true);
  assert.equal(extras.cues.length, 3);
  assert.deepEqual(extras.cues.map((c) => c.time), [0, 10, 30]);
  assert.equal(findCueOffsetForTime(extras.cues, 0), extras.cues[0].clusterOffset);
  assert.equal(findCueOffsetForTime(extras.cues, 15), extras.cues[1].clusterOffset);
  assert.equal(findCueOffsetForTime(extras.cues, 45), extras.cues[2].clusterOffset);
  assert.equal(findCueOffsetForTime([], 10), null);
});

test('streamMkvSubtitlePackets handles unknown-size Clusters, zlib, header-stripping, Cues seeking, and AbortSignal', async () => {
  const { blob } = buildSyntheticMkv();
  const extras = await probeMkvExtras(blob);
  const assTrack = extras.subtitleTracks.find((t) => t.format === SUBTITLE_FORMAT.ASS);
  const pgsTrack = extras.subtitleTracks.find((t) => t.format === SUBTITLE_FORMAT.PGS);
  const vttTrack = extras.subtitleTracks.find((t) => t.format === SUBTITLE_FORMAT.VTT);

  // Full ASS stream across known Cluster 1, unknown-size Cluster 2, and known Cluster 3
  const assPackets = [];
  for await (const pkt of streamMkvSubtitlePackets(blob, {
    ...extras,
    trackNumber: assTrack.trackNumber,
    trackId: assTrack.id,
    format: assTrack.format,
    contentEncodings: assTrack.contentEncodings,
    startTime: 0,
    generation: 7,
  })) {
    assPackets.push(pkt);
  }
  assert.equal(assPackets.length, 3);
  assert.equal(assPackets[0].pts, 1.5);
  assert.equal(assPackets[0].duration, 2.5);
  assert.equal(assPackets[0].readOrder, 42);
  assert.equal(assPackets[0].generation, 7);
  assert.match(assPackets[0].data, /Hello Zlib ASS!/);
  assert.equal(assPackets[1].pts, 10.5);
  assert.equal(assPackets[1].readOrder, 43);
  assert.match(assPackets[1].data, /Unknown Cluster ASS/);
  assert.equal(assPackets[2].pts, 30.2);
  assert.equal(assPackets[2].readOrder, 44);
  assert.match(assPackets[2].data, /After Seek ASS/);

  // Cues seeking to t=29s jumps to Cluster 2 (lookback 5s -> cueSeekTime=24s -> cue at 10s),
  // drops finished stale cue at 10.5..13.5s, and yields Cluster 3 cue at 30.2s!
  const seekedPackets = [];
  for await (const pkt of streamMkvSubtitlePackets(blob, {
    ...extras,
    trackNumber: assTrack.trackNumber,
    trackId: assTrack.id,
    format: assTrack.format,
    contentEncodings: assTrack.contentEncodings,
    startTime: 29,
    generation: 8,
  })) {
    seekedPackets.push(pkt);
  }
  assert.equal(seekedPackets.length, 1);
  assert.equal(seekedPackets[0].pts, 30.2);

  // PGS header-stripping restoration + standalone ArrayBuffer
  const pgsPackets = [];
  for await (const pkt of streamMkvSubtitlePackets(blob, {
    ...extras,
    trackNumber: pgsTrack.trackNumber,
    trackId: pgsTrack.id,
    format: pgsTrack.format,
    contentEncodings: pgsTrack.contentEncodings,
  })) {
    pgsPackets.push(pkt);
  }
  assert.equal(pgsPackets.length, 1);
  assert.equal(pgsPackets[0].pts, 3.0);
  assert.deepEqual(
    pgsPackets[0].data,
    new Uint8Array([0x16, 0x00, 0x0B, 0x07, 0x80, 0x04, 0x38]),
  );

  // VTT inside unknown-size Cluster 2
  const vttPackets = [];
  for await (const pkt of streamMkvSubtitlePackets(blob, {
    ...extras,
    trackNumber: vttTrack.trackNumber,
    format: vttTrack.format,
  })) {
    vttPackets.push(pkt);
  }
  assert.equal(vttPackets.length, 1);
  assert.equal(vttPackets[0].data, 'WebVTT in unknown cluster');

  // AbortSignal stops streaming immediately
  const ac = new AbortController();
  const aborted = [];
  for await (const pkt of streamMkvSubtitlePackets(blob, {
    ...extras,
    trackNumber: assTrack.trackNumber,
    format: assTrack.format,
    contentEncodings: assTrack.contentEncodings,
    signal: ac.signal,
  })) {
    aborted.push(pkt);
    ac.abort();
  }
  assert.equal(aborted.length, 1);
});

test('probeMp4DolbyVision parses Profile 5 dvcC & dvvC in EOF moov while skipping 64-bit mdat', async () => {
  const buildMp4WithDv = (sampleEntryType, dvBoxType, dvConfig) => {
    const ftyp = mp4Box('ftyp', utf8Encoder.encode('isom\0\0\x02\0isommp41'));
    // Large 64-bit mdat box placed BEFORE moov
    const mdat = mp4Box('mdat', new Uint8Array(4096).fill(0x55), true);

    const dvBox = mp4Box(dvBoxType, dvConfig);
    const visualSampleEntry = mp4Box(sampleEntryType, concatBytes(new Uint8Array(78), dvBox));

    // FullBox stsd: version(1)+flags(3)+entry_count(4)
    const stsdHeader = new Uint8Array(8);
    new DataView(stsdHeader.buffer).setUint32(4, 1, false);
    const stsd = mp4Box('stsd', concatBytes(stsdHeader, visualSampleEntry));
    const stbl = mp4Box('stbl', stsd);
    const minf = mp4Box('minf', stbl);
    const mdia = mp4Box('mdia', minf);
    const trak = mp4Box('trak', mdia);
    const moov = mp4Box('moov', trak);

    return new Blob([concatBytes(ftyp, mdat, moov)]);
  };

  // Profile 5 dvcC
  const p5Record = buildDolbyVisionRecord({
    profile: 5,
    level: 6,
    rpuPresent: true,
    elPresent: false,
    blPresent: true,
    blSignalCompatibilityId: 0,
  });
  const mp4P5 = buildMp4WithDv('dvh1', 'dvcC', p5Record);
  const parsedP5 = await probeMp4DolbyVision(mp4P5);
  assert.ok(parsedP5);
  assert.equal(parsedP5.profile, 5);
  assert.equal(parsedP5.level, 6);
  assert.equal(parsedP5.blSignalCompatibilityId, 0);
  assert.equal(parsedP5.boxType, 'dvcC');

  // Profile 8.1 dvvC inside dvhe
  const p8Record = buildDolbyVisionRecord({
    profile: 8,
    level: 9,
    rpuPresent: true,
    elPresent: false,
    blPresent: true,
    blSignalCompatibilityId: 1,
  });
  const mp4P8 = buildMp4WithDv('dvhe', 'dvvC', p8Record);
  const parsedP8 = await probeMp4DolbyVision(mp4P8);
  assert.ok(parsedP8);
  assert.equal(parsedP8.profile, 8);
  assert.equal(parsedP8.level, 9);
  assert.equal(parsedP8.blSignalCompatibilityId, 1);
  assert.equal(parsedP8.boxType, 'dvvC');

  // Short / non-MP4 input returns null cleanly
  assert.equal(parseDolbyVisionConfig(new Uint8Array(4)), null);
  assert.equal(await probeMp4DolbyVision(new Blob([new Uint8Array(32)])), null);
});
