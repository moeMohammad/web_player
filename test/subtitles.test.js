import test from 'node:test';
import assert from 'node:assert/strict';

import { SUBTITLE_FORMAT, SUBTITLE_RENDERER_MODE } from '../src/contracts.js';
import {
  CueIndex,
  decodeHtmlEntities,
  parseAssToPlainCues,
  parseExternalTextSubtitle,
  parseSrt,
  parseStreamingAssPacketToPlainCue,
  parseVtt,
  sanitizeCueSegments,
  stripAssOverrideTags,
} from '../src/subtitles/text-parser.js';
import { TextSubtitleRenderer } from '../src/subtitles/text-renderer.js';
import {
  PGS_COMPOSITION_STATE,
  PGS_SEGMENT_TYPE,
  PgsStreamDecoder,
  composePgsDisplaySet,
  decodePgsObjectRle,
  indexSupFile,
  isHdResolution,
  packRgba,
  setEndTimes,
  ycbcrToRgba,
} from '../src/subtitles/pgs-parser.js';
import {
  VobSubDecoder,
  decodeVobSubPacket,
  parseVobSubCodecPrivate,
  parseVobSubControlTable,
} from '../src/subtitles/vobsub-parser.js';
import {
  BitmapSubtitleRenderer,
  computeVideoDisplayRect,
} from '../src/subtitles/bitmap-renderer.js';
import {
  AssSubtitleRenderer,
  normalizeAssHeader,
  normalizeFontAttachments,
} from '../src/subtitles/ass-renderer.js';
import { SubtitleManager } from '../src/subtitles/subtitle-manager.js';

// ============================================================================
// Lightweight Mock DOM Helpers (Zero External Dependencies)
// ============================================================================

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cls) { cls.forEach((c) => set.add(c)); },
    remove(...cls) { cls.forEach((c) => set.delete(c)); },
    contains(c) { return set.has(c); },
    toArray() { return Array.from(set); },
  };
}

function createMockStyle() {
  const props = new Map();
  return {
    props,
    setProperty(k, v) { props.set(k, String(v)); },
    removeProperty(k) { props.delete(k); },
    getPropertyValue(k) { return props.get(k) || ''; },
  };
}

function createMockElement(tagName, ownerDocument, { id = '', classes = [] } = {}) {
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    className: classes.join(' '),
    classList: createClassList(classes),
    style: createMockStyle(),
    attributes: new Map(),
    children: [],
    parentElement: null,
    isConnected: true,
    ownerDocument,
    replaceChildrenCount: 0,
    width: 0,
    height: 0,
    addEventListener() {},
    removeEventListener() {},
    getContext() {
      return {
        setTransform() {},
        clearRect() {},
        drawImage() {},
      };
    },
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    getAttribute(k) { return this.attributes.get(k) ?? null; },
    appendChild(child) {
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentElement = this;
      child.isConnected = true;
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    },
    insertAdjacentElement(pos, child) {
      if (pos === 'afterend' && this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        child.parentElement = this.parentElement;
        child.isConnected = true;
        this.parentElement.children.splice(idx + 1, 0, child);
      }
      return child;
    },
    replaceChildren(...nodes) {
      this.replaceChildrenCount += 1;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    },
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx !== -1) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      this.isConnected = false;
    },
    querySelector(sel) {
      if (sel.startsWith('#')) {
        const targetId = sel.slice(1);
        return this.children.find((c) => c.id === targetId) || null;
      }
      return null;
    },
    get textContent() {
      return this.children.map((c) => (c.nodeType === 3 ? c.data : c.textContent)).join('');
    },
  };
  return el;
}

function createMockDocument() {
  const doc = {
    createElement(tag) {
      return createMockElement(tag, doc);
    },
    createTextNode(text) {
      return { nodeType: 3, data: String(text) };
    },
  };
  return doc;
}

// ============================================================================
// PGS Binary Segment Builders
// ============================================================================

function concatBytes(...parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function makeMkvPgsSegment(type, payload) {
  const out = new Uint8Array(3 + payload.length);
  out[0] = type;
  out[1] = (payload.length >>> 8) & 0xFF;
  out[2] = payload.length & 0xFF;
  out.set(payload, 3);
  return out;
}

function makeSupSegment(pts90k, type, payload) {
  const out = new Uint8Array(13 + payload.length);
  const view = new DataView(out.buffer);
  out[0] = 0x50; // 'P'
  out[1] = 0x47; // 'G'
  view.setUint32(2, pts90k >>> 0, false);
  view.setUint32(6, 0, false);
  out[10] = type;
  view.setUint16(11, payload.length, false);
  out.set(payload, 13);
  return out;
}

function makePcsPayload({
  width = 1920,
  height = 1080,
  compNumber = 1,
  state = PGS_COMPOSITION_STATE.EPOCH_START,
  paletteUpdateFlag = 0,
  paletteId = 0,
  objects = [],
}) {
  const objChunks = objects.map((o) => {
    const cropped = Boolean(o.crop);
    const forced = Boolean(o.forced);
    const flag = (cropped ? 0x80 : 0) | (forced ? 0x40 : 0);
    const buf = new Uint8Array(cropped ? 16 : 8);
    const v = new DataView(buf.buffer);
    v.setUint16(0, o.objectId, false);
    buf[2] = o.windowId ?? 0;
    buf[3] = flag;
    v.setUint16(4, o.x ?? 0, false);
    v.setUint16(6, o.y ?? 0, false);
    if (cropped) {
      v.setUint16(8, o.crop.x, false);
      v.setUint16(10, o.crop.y, false);
      v.setUint16(12, o.crop.width, false);
      v.setUint16(14, o.crop.height, false);
    }
    return buf;
  });

  const hdr = new Uint8Array(11);
  const v = new DataView(hdr.buffer);
  v.setUint16(0, width, false);
  v.setUint16(2, height, false);
  hdr[4] = 0x10;
  v.setUint16(5, compNumber, false);
  hdr[7] = state;
  hdr[8] = paletteUpdateFlag;
  hdr[9] = paletteId;
  hdr[10] = objects.length;
  return concatBytes(hdr, ...objChunks);
}

function makeWdsPayload(windows) {
  const buf = new Uint8Array(1 + windows.length * 9);
  const v = new DataView(buf.buffer);
  buf[0] = windows.length;
  let off = 1;
  for (const w of windows) {
    buf[off] = w.id;
    v.setUint16(off + 1, w.x, false);
    v.setUint16(off + 3, w.y, false);
    v.setUint16(off + 5, w.width, false);
    v.setUint16(off + 7, w.height, false);
    off += 9;
  }
  return buf;
}

function makePdsPayload(paletteId, version, entries) {
  const buf = new Uint8Array(2 + entries.length * 5);
  buf[0] = paletteId;
  buf[1] = version;
  let off = 2;
  for (const [id, y, cr, cb, a] of entries) {
    buf[off++] = id;
    buf[off++] = y;
    buf[off++] = cr;
    buf[off++] = cb;
    buf[off++] = a;
  }
  return buf;
}

function makeOdsPayload(objectId, version, width, height, rleBytes) {
  const objDataLen = 4 + rleBytes.length;
  const buf = new Uint8Array(11 + rleBytes.length);
  const v = new DataView(buf.buffer);
  v.setUint16(0, objectId, false);
  buf[2] = version;
  buf[3] = 0xC0; // first & last
  buf[4] = (objDataLen >>> 16) & 0xFF;
  buf[5] = (objDataLen >>> 8) & 0xFF;
  buf[6] = objDataLen & 0xFF;
  v.setUint16(7, width, false);
  v.setUint16(9, height, false);
  buf.set(rleBytes, 11);
  return buf;
}

// ============================================================================
// 1. text-parser Tests
// ============================================================================

test('text-parser: SRT/VTT/ASS, CRLF/BOM, --> in dialogue, literal <, single-pass entities, XSS-safe tags', () => {
  // SRT with UTF-8 BOM, CRLF, and `-->` inside dialogue line
  const srt = '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\nArrow A --> B stays intact\r\nLine 2\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,000\r\n<i>Italic</i> and <b>Bold</b>\r\n';
  const srtCues = parseSrt(srt);
  assert.equal(srtCues.length, 2);
  assert.equal(srtCues[0].startTime, 1);
  assert.equal(srtCues[0].endTime, 3.5);
  assert.equal(srtCues[0].text, 'Arrow A --> B stays intact\nLine 2');

  // WebVTT skips STYLE / REGION / NOTE and parses cues with settings
  const vtt = [
    'WEBVTT - Demo',
    '',
    'STYLE',
    '::cue { color: yellow; }',
    '',
    'REGION',
    'id:top width:40%',
    '',
    'NOTE this is a comment',
    '00:00:01.000 --> 00:00:02.000',
    'Ignored inside NOTE',
    '',
    'cue-1',
    '00:05.500 --> 00:08.000 align:center',
    '<v Speaker>Hello <00:06.000>world</v>',
  ].join('\r\n');
  const vttCues = parseVtt(vtt);
  assert.equal(vttCues.length, 1);
  assert.equal(vttCues[0].startTime, 5.5);
  assert.equal(vttCues[0].endTime, 8);
  assert.equal(vttCues[0].style, 'align:center');

  // Single-pass entity decoding: ZERO double-unescaping
  assert.equal(decodeHtmlEntities('&amp;quot; &amp;lt;b&amp;gt;'), '&quot; &lt;b&gt;');
  assert.equal(decodeHtmlEntities('&#160;&#x200F;&mdash;&hellip;'), '\u00A0\u200F\u2014\u2026');

  // Safe inline tag parser: literal `<`, `<3`, `x < 5`, `&lt;b&gt;`, XSS stripping, safe <i>/<b>/<u>/<br>
  const literalSegs = sanitizeCueSegments('x < 5 and I <3 math &amp;quot; a < b > c');
  assert.equal(literalSegs.length, 1);
  assert.equal(literalSegs[0].text, 'x < 5 and I <3 math &quot; a < b > c');

  // Escaped HTML `&lt;b&gt;` stays literal `<b>` with bold: false
  const escapedSegs = sanitizeCueSegments('&lt;b&gt;not bold&lt;/b&gt;');
  assert.deepEqual(escapedSegs, [{ text: '<b>not bold</b>', italic: false, bold: false, underline: false }]);

  // Valid <i>/<b>/<u> preserved as flags; dangerous tags stripped cleanly
  const xssSegs = sanitizeCueSegments('<i>Hello</i> <script>alert(1)</script><img src="x" onerror="pwn()"><b><u>World</u></b><br/>Next');
  assert.deepEqual(xssSegs, [
    { text: 'Hello', italic: true, bold: false, underline: false },
    { text: ' alert(1)', italic: false, bold: false, underline: false },
    { text: 'World', italic: false, bold: true, underline: true },
    { text: '\nNext', italic: false, bold: false, underline: false },
  ]);

  // ASS plain cue parser: vector drawing (\p1) dropped, \N/\n/\h handled, reordered Format supported
  assert.equal(stripAssOverrideTags('{\\pos(100,200)}Hello\\NWorld\\nline\\hgap'), 'Hello\nWorld line\u00A0gap');
  assert.equal(stripAssOverrideTags('{\\p1}m 0 0 l 100 0 100 100{\\p0}Visible'), 'Visible');
  assert.equal(stripAssOverrideTags('{\\p1}m 0 0 l 100 100'), '');

  const ass = [
    '[Script Info]',
    'Title: Demo',
    '[Events]',
    'Format: Start, End, Style, Text',
    'Dialogue: 0:00:01.50,0:00:04.25,Sign,{\\an8}Top Sign\\NLine 2, with comma',
    'Dialogue: 0:00:05.00,0:00:06.00,Draw,{\\p1}m 0 0 l 50 50',
  ].join('\n');
  const assCues = parseAssToPlainCues(ass);
  assert.equal(assCues.length, 1);
  assert.equal(assCues[0].startTime, 1.5);
  assert.equal(assCues[0].endTime, 4.25);
  assert.equal(assCues[0].text, 'Top Sign\nLine 2, with comma');
  assert.equal(assCues[0].style, 'Sign');

  const streamAssCue = parseStreamingAssPacketToPlainCue('7,0,Default,,0,0,0,,{\\i1}Streamed, text', 12.5, 3.0);
  assert.deepEqual(streamAssCue, { startTime: 12.5, endTime: 15.5, text: 'Streamed, text', style: 'Default' });

  // Auto-sniffing via parseExternalTextSubtitle
  assert.equal(parseExternalTextSubtitle(vtt).length, 1);
  assert.equal(parseExternalTextSubtitle(ass).length, 1);
});

test('CueIndex: overlapping long+short cues, half-open [start, end) boundaries, and out-of-order dedup', () => {
  const index = new CueIndex([
    { startTime: 0, endTime: 20, text: 'Long Song Lyric' },
    { startTime: 2, endTime: 4, text: 'Short Dialogue 1' },
    { startTime: 4, endTime: 6, text: 'Back-to-Back Dialogue 2' },
  ]);

  // At t=3: both Long Song and Short Dialogue 1 are active
  assert.deepEqual(index.query(3).map((c) => c.text), ['Long Song Lyric', 'Short Dialogue 1']);

  // At exact boundary t=4: half-open [2, 4) ended, [4, 6) started — NO stacking! Long cue remains!
  assert.deepEqual(index.query(4).map((c) => c.text), ['Long Song Lyric', 'Back-to-Back Dialogue 2']);

  // At t=10 (after short cues ended): Long Song Lyric MUST STILL be active (prefix-max works!)
  assert.deepEqual(index.query(10).map((c) => c.text), ['Long Song Lyric']);

  // Exact endTime t=20 is excluded by half-open interval
  assert.deepEqual(index.query(20), []);

  // Out-of-order insertion + duplicate rejection
  assert.equal(index.addCue({ startTime: 2, endTime: 4, text: 'Short Dialogue 1' }), false);
  assert.equal(index.addCue({ startTime: 1, endTime: 15, text: 'Inserted Sign' }), true);
  assert.deepEqual(index.query(10).map((c) => c.text), ['Long Song Lyric', 'Inserted Sign']);
});

// ============================================================================
// 2. text-renderer Tests
// ============================================================================

test('TextSubtitleRenderer: dirty checking, dir="auto", scoped CSS vars, and delay sign', () => {
  const doc = createMockDocument();
  const overlay = createMockElement('div', doc, { id: 'subtitle-overlay' });
  const renderer = new TextSubtitleRenderer(overlay);

  renderer.loadCues([
    { startTime: 1, endTime: 5, text: 'مرحبا <i>World</i>' },
  ]);

  // First sync mutates DOM
  assert.equal(renderer.sync(2.0), true);
  assert.equal(overlay.replaceChildrenCount, 1);
  assert.equal(overlay.children.length, 1);
  assert.equal(overlay.children[0].className, 'subtitle-text');
  assert.equal(overlay.children[0].dir, 'auto');
  assert.equal(overlay.children[0].getAttribute('dir'), 'auto');
  assert.equal(overlay.children[0].textContent, 'مرحبا World');

  // Strict dirty checking: repeated syncs inside same cue perform ZERO DOM mutations
  assert.equal(renderer.sync(2.5), false);
  assert.equal(renderer.sync(4.9), false);
  assert.equal(overlay.replaceChildrenCount, 1);

  // Positive delay (+1500ms) delays subtitle: effectiveTime = 2.0 - 1.5 = 0.5 -> cue [1, 5) not yet visible!
  renderer.setDelay(1500);
  renderer.sync(2.0);
  assert.equal(overlay.children.length, 0);
  // At mediaTime = 2.6 -> effectiveTime = 1.1 -> visible!
  assert.equal(renderer.sync(2.6), true);
  assert.equal(overlay.children.length, 1);

  // Scoped CSS vars on `#subtitle-overlay` (default position 12 or null removes property)
  renderer.setScale(1.4);
  assert.equal(overlay.style.getPropertyValue('--subtitle-scale'), '1.4');
  renderer.setScale(1);
  assert.equal(overlay.style.getPropertyValue('--subtitle-scale'), '');

  renderer.setPosition(22);
  assert.equal(overlay.style.getPropertyValue('--subtitle-position'), '22%');
  renderer.setPosition(12);
  assert.equal(overlay.style.getPropertyValue('--subtitle-position'), '');
  renderer.setPosition(25);
  renderer.setPosition(null);
  assert.equal(overlay.style.getPropertyValue('--subtitle-position'), '');

  renderer.destroy();
});

// ============================================================================
// 3. pgs-parser Tests
// ============================================================================

test('pgs-parser: BT.709 vs BT.601 color, opaque color-0, RLE double-height wrap fix, PCS crop + WDS clip', () => {
  // HD vs SD resolution classification & distinct BT.709 vs BT.601 matrices
  assert.equal(isHdResolution(1920, 1080), true);
  assert.equal(isHdResolution(1280, 720), true);
  assert.equal(isHdResolution(720, 480), false);
  assert.equal(isHdResolution(720, 576), false);

  const hdRed = ycbcrToRgba(81, 240, 90, 255, true);
  const sdRed = ycbcrToRgba(81, 240, 90, 255, false);
  assert.notEqual(hdRed.packed, sdRed.packed);
  assert.equal(hdRed.a, 255);

  // RLE double-height wrap fix + opaque color-0:
  // 4x2 object:
  // Row 0: 4 pixels of opaque color 0 (`00 04`) + EOL (`00 00`) -> must stay on row 0, advance to row 1 (NOT row 2!)
  // Row 1: 4 pixels of color 1 (`00 84 01`) + EOL (`00 00`)
  const palette = new Uint32Array(256);
  palette[0] = packRgba(10, 20, 30, 255); // opaque color-0!
  palette[1] = packRgba(200, 210, 220, 255);

  const rle = new Uint8Array([
    0x00, 0x04, 0x00, 0x00,
    0x00, 0x84, 0x01, 0x00, 0x00,
  ]);
  const rgba = decodePgsObjectRle(rle, 4, 2, palette);
  assert.equal(rgba.byteLength, 4 * 2 * 4);
  // Row 0 pixel 0 must be opaque color-0 (10,20,30,255)
  assert.deepEqual(Array.from(rgba.slice(0, 4)), [10, 20, 30, 255]);
  // Row 1 pixel 0 must be color-1 (200,210,220,255) — proves NO skipped row from double-increment!
  assert.deepEqual(Array.from(rgba.slice(4 * 4, 4 * 4 + 4)), [200, 210, 220, 255]);

  // PCS crop (0x80) + WDS window clipping
  // 4x4 object where row 1 has color-1, row 2 has color-2
  palette[2] = packRgba(50, 150, 250, 255);
  const rle4x4 = new Uint8Array([
    0x00, 0x04, 0x00, 0x00, // row 0: color 0
    0x00, 0x84, 0x01, 0x00, 0x00, // row 1: color 1
    0x00, 0x84, 0x02, 0x00, 0x00, // row 2: color 2
    0x00, 0x04, 0x00, 0x00, // row 3: color 0
  ]);
  const composed = composePgsDisplaySet({
    isClear: false,
    videoWidth: 1920,
    videoHeight: 1080,
    palette,
    objects: [
      {
        objectId: 1,
        x: 100,
        y: 200,
        width: 4,
        height: 4,
        rle: rle4x4,
        crop: { x: 1, y: 1, width: 3, height: 2 }, // takes rows 1..2, cols 1..3 (3x2)
        window: { id: 0, x: 101, y: 200, width: 2, height: 1 }, // clips to x=101..103, y=200..201 -> 2x1 from row 1!
      },
    ],
  });
  assert.ok(composed);
  assert.equal(composed.x, 101);
  assert.equal(composed.y, 200);
  assert.equal(composed.width, 2);
  assert.equal(composed.height, 1);
  assert.deepEqual(Array.from(composed.rgba.slice(0, 4)), [200, 210, 220, 255]);
});

test('pgs-parser: epoch 0x00/0x40/0x80 persistence, partial PDS cloning, trailing 13-byte END, high PTS, sort-before-setEndTimes', () => {
  const decoder = new PgsStreamDecoder();

  // Display set 1: Epoch Start (0x80) defines PDS(id=0, entry 1=white, entry 2=red) + ODS(id=1) + WDS(id=0)
  const ds1Bytes = concatBytes(
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.PCS, makePcsPayload({
      compNumber: 1,
      state: PGS_COMPOSITION_STATE.EPOCH_START,
      paletteId: 0,
      objects: [{ objectId: 1, windowId: 0, x: 10, y: 20, forced: true }],
    })),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.WDS, makeWdsPayload([{ id: 0, x: 0, y: 0, width: 100, height: 100 }])),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.PDS, makePdsPayload(0, 0, [
      [1, 235, 128, 128, 255], // white opaque
      [2, 81, 240, 90, 255], // red opaque
    ])),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.ODS, makeOdsPayload(1, 0, 2, 1, new Uint8Array([1, 2, 0, 0]))),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.END, new Uint8Array(0)),
  );
  const [ds1] = decoder.pushPacket(ds1Bytes, 1.0);
  assert.ok(ds1);
  assert.equal(ds1.objects.length, 1);
  const ds1Entry1Color = ds1.palette[1];
  const ds1Entry2Color = ds1.palette[2];

  // Display set 2: Normal (0x00) palette fade updates ONLY entry 1 alpha to 128; MUST reuse ODS(id=1) & preserve entry 2!
  const ds2Bytes = concatBytes(
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.PCS, makePcsPayload({
      compNumber: 2,
      state: PGS_COMPOSITION_STATE.NORMAL,
      paletteUpdateFlag: 0x80,
      paletteId: 0,
      objects: [{ objectId: 1, windowId: 0, x: 10, y: 20 }],
    })),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.PDS, makePdsPayload(0, 1, [
      [1, 235, 128, 128, 128], // only entry 1 patched!
    ])),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.END, new Uint8Array(0)),
  );
  const [ds2] = decoder.pushPacket(ds2Bytes, 2.0);
  assert.ok(ds2);
  assert.equal(ds2.objects.length, 1); // ODS reused across Normal state!
  assert.notEqual(ds2.palette[1], ds1Entry1Color); // entry 1 faded
  assert.equal(ds2.palette[2], ds1Entry2Color); // untouched entry 2 preserved!
  assert.equal(ds1.palette[1], ds1Entry1Color); // ds1 snapshot remained immutable!

  // Display set 3: Acquisition Point (0x40) also preserves epoch objects without re-sending ODS
  const ds3Bytes = concatBytes(
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.PCS, makePcsPayload({
      compNumber: 3,
      state: PGS_COMPOSITION_STATE.ACQUISITION,
      paletteId: 0,
      objects: [{ objectId: 1, windowId: 0, x: 10, y: 20 }],
    })),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.END, new Uint8Array(0)),
  );
  const [ds3] = decoder.pushPacket(ds3Bytes, 3.0);
  assert.equal(ds3.objects.length, 1);

  // Display set 4: New Epoch Start (0x80) clears old ODS(id=1) -> referencing id=1 without new ODS yields clear!
  const ds4Bytes = concatBytes(
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.PCS, makePcsPayload({
      compNumber: 4,
      state: PGS_COMPOSITION_STATE.EPOCH_START,
      paletteId: 0,
      objects: [{ objectId: 1, windowId: 0, x: 10, y: 20 }],
    })),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.END, new Uint8Array(0)),
  );
  const [ds4] = decoder.pushPacket(ds4Bytes, 4.0);
  assert.equal(ds4.isClear, true);
  assert.equal(ds4.objects.length, 0);

  // `.sup` file test: unsigned 32-bit PTS > 0x80000000, out-of-order display sets, AND trailing 13-byte END!
  const highPts1 = 0x90000000; // 2415919104 / 90000 = 26843.5456 s (would be negative if signed!)
  const highPts2 = 0x88000000; // earlier than highPts1 -> tests sort-before-setEndTimes!
  const supBytes = concatBytes(
    makeSupSegment(highPts1, PGS_SEGMENT_TYPE.PCS, makePcsPayload({
      width: 1920,
      height: 1080,
      state: PGS_COMPOSITION_STATE.EPOCH_START,
      objects: [{ objectId: 1, x: 0, y: 0 }],
    })),
    makeSupSegment(highPts1, PGS_SEGMENT_TYPE.PDS, makePdsPayload(0, 0, [[1, 235, 128, 128, 255]])),
    makeSupSegment(highPts1, PGS_SEGMENT_TYPE.ODS, makeOdsPayload(1, 0, 1, 1, new Uint8Array([1, 0, 0]))),
    makeSupSegment(highPts1, PGS_SEGMENT_TYPE.END, new Uint8Array(0)),
    // Second display set (earlier timestamp) ending with an exact trailing 13-byte END at EOF
    makeSupSegment(highPts2, PGS_SEGMENT_TYPE.PCS, makePcsPayload({
      width: 1920,
      height: 1080,
      state: PGS_COMPOSITION_STATE.EPOCH_START,
      objects: [],
    })),
    makeSupSegment(highPts2, PGS_SEGMENT_TYPE.END, new Uint8Array(0)),
  );

  const indexed = indexSupFile(supBytes);
  assert.equal(indexed.displaySets.length, 2);
  assert.ok(indexed.displaySets[0].startTime > 25000); // unsigned PTS!
  assert.ok(indexed.displaySets[0].startTime < indexed.displaySets[1].startTime); // sorted chronologically!
  assert.equal(indexed.displaySets[0].endTime, indexed.displaySets[1].startTime); // endTime computed AFTER sort!
  assert.equal(indexed.displaySets[1].endTime, Infinity);

  // Direct setEndTimes sort test
  const unsorted = [
    { startTime: 10, endTime: 0, isClear: true, _seq: 0 },
    { startTime: 2, endTime: 0, isClear: false, _seq: 1 },
    { startTime: 5, endTime: 0, isClear: false, _seq: 2 },
  ];
  setEndTimes(unsorted);
  assert.deepEqual(unsorted.map((d) => [d.startTime, d.endTime]), [[2, 5], [5, 10], [10, 10]]);
});

// ============================================================================
// 4. vobsub-parser Tests
// ============================================================================

test('vobsub-parser: IDX CodecPrivate palette + MPEG-2 SPU control table & interlaced 2-bit RLE', () => {
  const idx = [
    'size: 720x576',
    'palette: 000000, ff0000, 00ff00, 0000ff, ffffff, 111111, 222222, 333333, 444444, 555555, 666666, 777777, 888888, 999999, aaaaaa, bbbbbb',
  ].join('\n');
  const header = parseVobSubCodecPrivate(idx);
  assert.equal(header.videoWidth, 720);
  assert.equal(header.videoHeight, 576);
  assert.deepEqual(header.paletteRgb[1], [255, 0, 0]);
  assert.deepEqual(header.paletteRgb[2], [0, 255, 0]);

  // Build 4x2 DVD SPU packet:
  // Top field (y=0, byte 4): 2px color-1 (`(2<<2)|1 = 0x9`) + 2px color-2 (`(2<<2)|2 = 0xA`) -> byte 0x9A
  // Bottom field (y=1, byte 5): 4-nibble 0-run fill-to-EOL color-3 (`0x00, 0x03`) -> 4px of color-3!
  const topField = new Uint8Array([0x9A]);
  const bottomField = new Uint8Array([0x00, 0x03]);
  const topOffset = 4;
  const bottomOffset = topOffset + topField.length; // 5
  const ctrlOffset = bottomOffset + bottomField.length; // 7

  // Control sequence 0 at offset 7 (delay=0): FSTA_DSP, SET_COLOR([3,2,1,0]), SET_CONTR([F,F,F,0]), SET_DAREA(10..13, 20..21), SET_DSPXA(4,5), CMD_END
  // Next sequence offset = 7 + 4 + 1 + 3 + 3 + 7 + 5 + 1 = 31
  const seq1Offset = ctrlOffset + 24;
  const seq0 = new Uint8Array([
    0x00, 0x00, // delay=0
    (seq1Offset >>> 8) & 0xFF, seq1Offset & 0xFF,
    0x00, // FSTA_DSP (forced)
    0x03, 0x32, 0x10, // SET_COLOR: c3=3, c2=2, c1=1, c0=0
    0x04, 0xFF, 0xF0, // SET_CONTR: a3=15, a2=15, a1=15, a0=0
    0x05, 0x00, 0xA0, 0x0D, 0x01, 0x40, 0x15, // SET_DAREA: x1=10, x2=13 (w=4), y1=20, y2=21 (h=2)
    0x06, 0x00, topOffset, 0x00, bottomOffset, // SET_DSPXA
    0xFF, // CMD_END
  ]);
  // Control sequence 1 at seq1Offset: delay=90 (~1.024s), nextOffset=seq1Offset (self-link terminator), STP_DSP, CMD_END
  const seq1 = new Uint8Array([
    0x00, 90,
    (seq1Offset >>> 8) & 0xFF, seq1Offset & 0xFF,
    0x02, // STP_DSP
    0xFF, // CMD_END
  ]);

  const totalSize = 4 + topField.length + bottomField.length + seq0.length + seq1.length;
  const spuHdr = new Uint8Array(4);
  const v = new DataView(spuHdr.buffer);
  v.setUint16(0, totalSize, false);
  v.setUint16(2, ctrlOffset, false);

  const spuPacket = concatBytes(spuHdr, topField, bottomField, seq0, seq1);
  const ctrl = parseVobSubControlTable(spuPacket);
  assert.ok(ctrl);
  assert.equal(ctrl.width, 4);
  assert.equal(ctrl.height, 2);
  assert.equal(ctrl.forced, true);
  assert.ok(Math.abs(ctrl.duration - (90 * 1024) / 90000) < 1e-6);

  const decoder = new VobSubDecoder(idx);
  const decoded = decoder.decodePacket(spuPacket);
  assert.ok(decoded);
  assert.equal(decoded.x, 10);
  assert.equal(decoded.y, 20);
  assert.equal(decoded.videoWidth, 720);
  assert.equal(decoded.videoHeight, 576);
  // Row 0: [red, red, green, green]
  assert.deepEqual(Array.from(decoded.rgba.slice(0, 4)), [255, 0, 0, 255]);
  assert.deepEqual(Array.from(decoded.rgba.slice(8, 12)), [0, 255, 0, 255]);
  // Row 1 (bottom field fill-to-EOL): [blue, blue, blue, blue]
  assert.deepEqual(Array.from(decoded.rgba.slice(16, 20)), [0, 0, 255, 255]);
  assert.deepEqual(Array.from(decoded.rgba.slice(28, 32)), [0, 0, 255, 255]);
  assert.equal(decodeVobSubPacket(new Uint8Array(4)), null);
});

// ============================================================================
// 5. bitmap-renderer Tests
// ============================================================================

test('BitmapSubtitleRenderer: fractional DPR zero recursion, dpr < 1 clear transform, 20-entry LRU .close(), stop() & .hidden MPO', () => {
  const ops = [];
  const mockCtx = {
    setTransform(...args) { ops.push(['setTransform', ...args]); },
    clearRect(...args) { ops.push(['clearRect', ...args]); },
    drawImage(...args) { ops.push(['drawImage', ...args]); },
  };
  let widthWrites = 0;
  let _w = 0;
  let _h = 0;
  const mockCanvas = {
    classList: createClassList(['pgs-canvas', 'hidden']),
    get width() { return _w; },
    set width(v) { widthWrites += 1; _w = v; },
    get height() { return _h; },
    set height(v) { _h = v; },
    getContext() { return mockCtx; },
  };
  const mockVideo = {
    clientWidth: 1001,
    clientHeight: 563,
    videoWidth: 1920,
    videoHeight: 1080,
    addEventListener() {},
    removeEventListener() {},
  };

  let workerListener = null;
  const posted = [];
  const mockWorker = {
    addEventListener(type, fn) { if (type === 'message') workerListener = fn; },
    removeEventListener() {},
    postMessage(msg) { posted.push(msg); },
    terminate() { posted.push({ cmd: 'TERMINATED' }); },
  };

  const prevWindow = globalThis.window;
  globalThis.window = {
    devicePixelRatio: 1.25,
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const renderer = new BitmapSubtitleRenderer(mockVideo, mockCanvas, {
      workerFactory: () => mockWorker,
    });

    // Starts hidden (MPO preservation!)
    assert.equal(mockCanvas.classList.contains('hidden'), true);
    // Fractional DPR rounded canonically: Math.round(1001 * 1.25) = 1251
    assert.equal(mockCanvas.width, 1251);
    assert.equal(mockCanvas.height, 704);
    const writesBeforeDraw = widthWrites;

    // Seed streaming session + timeline with 25 frames to test 20-entry ImageBitmap LRU `.close()`
    renderer.startStreamingPgs();
    const sessionId = posted[posted.length - 1].sessionId;

    const entries = [];
    for (let i = 1; i <= 25; i++) {
      entries.push({ id: i, startTime: i, endTime: i + 0.8, isClear: false });
    }
    workerListener({
      data: {
        event: 'index-updated',
        sessionId,
        incremental: true,
        entries,
        videoWidth: 1920,
        videoHeight: 1080,
      },
    });

    const closedIds = [];
    for (let i = 1; i <= 25; i++) {
      workerListener({
        data: {
          event: 'frame',
          sessionId,
          frameId: i,
          frame: {
            x: 100,
            y: 900,
            width: 400,
            height: 80,
            screenWidth: 1920,
            screenHeight: 1080,
            bitmap: {
              id: i,
              close() { closedIds.push(i); },
            },
          },
        },
      });
    }

    // 20-entry LRU evicted frames 1..5 and called .close() on every evicted bitmap!
    assert.equal(renderer.cacheSize, 20);
    assert.deepEqual(closedIds, [1, 2, 3, 4, 5]);

    // Sync to frame 25 -> draws frame, un-hides canvas, NEVER mutates canvas dimensions (zero recursion!)
    ops.length = 0;
    renderer.sync(25.2);
    assert.equal(mockCanvas.classList.contains('hidden'), false);
    assert.equal(widthWrites, writesBeforeDraw);
    assert.deepEqual(ops[0], ['setTransform', 1, 0, 0, 1, 0, 0]);
    assert.deepEqual(ops[1], ['clearRect', 0, 0, 1251, 704]);
    assert.equal(ops[2][0], 'drawImage');

    // Test dpr < 1 clear resets identity transform BEFORE clearRect and restores `.hidden`
    globalThis.window.devicePixelRatio = 0.75;
    renderer._updateCanvasDimensions(1000, 500);
    assert.equal(mockCanvas.width, 750);
    assert.equal(mockCanvas.height, 375);

    ops.length = 0;
    renderer.sync(25.9); // outside [25, 25.8) -> clears canvas & re-hides for MPO safety!
    assert.equal(mockCanvas.classList.contains('hidden'), true);
    assert.deepEqual(ops[0], ['setTransform', 1, 0, 0, 1, 0, 0]);
    assert.deepEqual(ops[1], ['clearRect', 0, 0, 750, 375]);

    // stop() closes all 20 remaining cached ImageBitmaps and hides canvas
    renderer.stop();
    assert.equal(renderer.cacheSize, 0);
    assert.equal(closedIds.length, 25);
    assert.equal(mockCanvas.classList.contains('hidden'), true);

    renderer.destroy();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }

  // computeVideoDisplayRect letterbox / pillarbox math
  assert.deepEqual(computeVideoDisplayRect(1000, 1000, 1920, 1080, 'contain'), {
    x: 0,
    y: 218.75,
    width: 1000,
    height: 562.5,
  });
});

// ============================================================================
// 6. ass-renderer & SubtitleManager Tests
// ============================================================================

test('AssSubtitleRenderer: fresh canvas per session, queryFonts local, delay sign, streaming, and DOM fallback', async () => {
  const doc = createMockDocument();
  const wrapper = createMockElement('div', doc, { classes: ['video-wrapper'] });
  const video = createMockElement('video', doc, { id: 'video-player' });
  video.videoWidth = 1920;
  video.videoHeight = 1080;
  video.paused = true;
  video.currentTime = 5;
  const placeholderCanvas = createMockElement('canvas', doc, { id: 'ass-canvas', classes: ['ass-canvas', 'hidden'] });
  const textOverlay = createMockElement('div', doc, { id: 'subtitle-overlay' });
  wrapper.appendChild(video);
  wrapper.appendChild(placeholderCanvas);
  wrapper.appendChild(textOverlay);

  const createdInstances = [];
  class FakeJassub {
    constructor(opts) {
      this.opts = opts;
      this.timeOffset = opts.timeOffset;
      this.destroyed = false;
      this.chunks = [];
      this.prunedDelay = null;
      this.removedAll = false;
      this.ready = Promise.resolve();
      this.renderer = {
        configurePrune: async (ms) => { this.prunedDelay = ms; },
        processChunk: async (line, ptsMs, durMs) => { this.chunks.push({ line, ptsMs, durMs }); },
        processData: async (data) => { this.chunks.push({ data }); },
        removeAllEvents: async () => { this.removedAll = true; },
        pruneEvents: async (ms) => { this.lastPruneDeadline = ms; },
        addFonts: async () => {},
      };
      createdInstances.push(this);
    }
    async resize() {}
    async manualRender() {}
    async destroy() {
      this.destroyed = true;
      this.opts.canvas.remove();
    }
  }

  const assRenderer = new AssSubtitleRenderer(video, placeholderCanvas, {
    jassubLoader: async () => FakeJassub,
  });

  // Session 1: streaming ASS with MKV font attachment
  const fontBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x42]);
  const loadPromise = assRenderer.loadStreamingHeader('[Script Info]\nPlayResX: 1920', SUBTITLE_FORMAT.ASS, [
    { name: 'Test.ttf', mimeType: 'font/ttf', data: fontBytes },
  ]);
  // Push early packet BEFORE ready resolves (standard 9-field Matroska ASS payload)
  assRenderer.pushPacket({ pts: 2.5, duration: 3.0, data: '1,0,Default,,0,0,0,,Early Line', readOrder: 1 });
  await loadPromise;

  assert.equal(createdInstances.length, 1);
  const inst1 = createdInstances[0];
  assert.equal(inst1.opts.queryFonts, 'local');
  assert.notEqual(inst1.opts.canvas, placeholderCanvas); // fresh session canvas, NOT placeholder!
  assert.equal(placeholderCanvas.classList.contains('hidden'), true); // static placeholder stays hidden!
  assert.equal(inst1.opts.fonts.length, 1);
  assert.notEqual(inst1.opts.fonts[0], fontBytes); // cloned copy so caller buffer isn't detached!
  assert.equal(inst1.prunedDelay, 30_000);
  assert.equal(inst1.chunks.length, 1);
  assert.equal(inst1.chunks[0].line, '1,0,Default,,0,0,0,,Early Line');
  assert.equal(inst1.chunks[0].ptsMs, 2500);
  assert.equal(inst1.chunks[0].durMs, 3000);

  // Delay sign: positive +750ms -> JASSUB timeOffset = -0.75
  assRenderer.setDelay(750);
  assert.equal(inst1.timeOffset, -0.75);

  // Large backward seek triggers removeAllEvents
  assRenderer.sync(40);
  assRenderer.notifySeek(5);
  assert.equal(inst1.removedAll, true);

  // Session 2 creates a BRAND-NEW canvas (never reuses session 1's canvas)
  await assRenderer.loadFullContent('[Script Info]\n[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hi');
  assert.equal(createdInstances.length, 2);
  assert.equal(inst1.destroyed, true);
  assert.notEqual(createdInstances[1].opts.canvas, inst1.opts.canvas);
  assert.equal(createdInstances[1].opts.timeOffset, -0.75);

  await assRenderer.destroy();

  // Helpers
  assert.match(normalizeAssHeader('', SUBTITLE_FORMAT.ASS), /\[Events\]/);
  assert.equal(normalizeFontAttachments([{ data: new Uint8Array([1, 2]) }]).length, 1);

  // SubtitleManager fallback: when JASSUB throws, automatically falls back to DOM TextSubtitleRenderer!
  const manager = new SubtitleManager({
    video,
    textOverlay,
    pgsCanvas: createMockElement('canvas', doc, { id: 'pgs-canvas', classes: ['hidden'] }),
    assHost: wrapper,
    jassubLoader: async () => {
      throw new Error('WASM unavailable in test');
    },
  });

  const assTrack = {
    id: 'mkv-2',
    trackNumber: 2,
    source: 'embedded',
    format: SUBTITLE_FORMAT.ASS,
    codecPrivate: '[Script Info]\nScriptType: v4.00+',
    label: 'ENG (ASS)',
  };

  const origWarn = console.warn;
  const fallbackWarns = [];
  console.warn = (...args) => fallbackWarns.push(args);
  try {
    await manager.selectTrack(assTrack);
  } finally {
    console.warn = origWarn;
  }
  assert.equal(fallbackWarns.length, 1);
  assert.equal(manager.getActiveMode(), SUBTITLE_RENDERER_MODE.DOM);
  assert.match(manager.getStatusText(), /ASS Fallback/);

  manager.pushPacket({
    trackId: 'mkv-2',
    format: SUBTITLE_FORMAT.ASS,
    pts: 10,
    duration: 4,
    data: '1,0,Default,,0,0,0,,{\\b1}Fallback Rendered!',
    generation: 1,
  });
  manager.sync(11);
  assert.equal(textOverlay.textContent, 'Fallback Rendered!');

  manager.destroy();
});

test('SubtitleManager monotonic selectionId race guard prevents slow ASS load from overriding newer SRT track', async () => {
  const doc = createMockDocument();
  const wrapper = createMockElement('div', doc, { classes: ['video-wrapper'] });
  const video = createMockElement('video', doc, { id: 'video-player' });
  video.videoWidth = 1920;
  video.videoHeight = 1080;
  video.paused = true;
  video.currentTime = 2;
  const textOverlay = createMockElement('div', doc, { id: 'subtitle-overlay' });
  const pgsCanvas = createMockElement('canvas', doc, { id: 'pgs-canvas', classes: ['hidden'] });
  wrapper.appendChild(video);
  wrapper.appendChild(textOverlay);

  let resolveSlowReady;
  let slowDestroyed = false;

  class SlowFakeJassub {
    constructor(opts) {
      this.opts = opts;
      this.ready = new Promise((r) => { resolveSlowReady = r; });
      this.renderer = { configurePrune: async () => {}, processChunk: async () => {} };
    }
    async resize() {}
    async manualRender() {}
    async destroy() {
      slowDestroyed = true;
      this.opts.canvas.remove();
    }
  }

  const manager = new SubtitleManager({
    video,
    textOverlay,
    pgsCanvas,
    assHost: wrapper,
    jassubLoader: async () => SlowFakeJassub,
  });

  // Start slow ASS track load, then immediately switch to SRT before ASS finishes booting!
  const assTrack = { id: 'mkv-2', trackNumber: 2, source: 'embedded', format: SUBTITLE_FORMAT.ASS, label: 'ASS' };
  const srtTrack = { id: 'mkv-3', trackNumber: 3, source: 'embedded', format: SUBTITLE_FORMAT.SRT, label: 'SRT' };

  const pSlowAss = manager.selectTrack(assTrack);
  // Let microtask start SlowFakeJassub construction
  await Promise.resolve();
  await Promise.resolve();

  // Rapid user switch to SRT
  const pFastSrt = manager.selectTrack(srtTrack);
  await pFastSrt;
  assert.equal(manager.getActiveTrack()?.id, 'mkv-3');
  assert.equal(manager.getActiveMode(), SUBTITLE_RENDERER_MODE.DOM);

  // Now the superseded ASS WASM finally finishes loading — it MUST destroy itself and NOT steal state!
  resolveSlowReady();
  await pSlowAss;

  assert.equal(slowDestroyed, true);
  assert.equal(manager.getActiveTrack()?.id, 'mkv-3');
  assert.equal(manager.getActiveMode(), SUBTITLE_RENDERER_MODE.DOM);

  manager.destroy();
});

test('PgsStreamDecoder reassembles multi-segment fragmented ODS and VobSubDecoder honors custom colors override', () => {
  // Multi-segment fragmented ODS: first (0x80) + middle (0x00) + last (0x40)
  const decoder = new PgsStreamDecoder();
  const rleFull = new Uint8Array([0x01, 0x01, 0x00, 0x00, 0x01, 0x01, 0x00, 0x00]); // 2x2 of color 1
  const frag1 = new Uint8Array(11 + 3);
  const v1 = new DataView(frag1.buffer);
  v1.setUint16(0, 7, false); // objectId=7
  frag1[2] = 0; // version
  frag1[3] = 0x80; // first only
  frag1[6] = 4 + rleFull.length;
  v1.setUint16(7, 2, false); // width=2
  v1.setUint16(9, 2, false); // height=2
  frag1.set(rleFull.subarray(0, 3), 11);

  const frag2 = new Uint8Array(4 + 2);
  new DataView(frag2.buffer).setUint16(0, 7, false);
  frag2[3] = 0x00; // continuation
  frag2.set(rleFull.subarray(3, 5), 4);

  const frag3 = new Uint8Array(4 + 3);
  new DataView(frag3.buffer).setUint16(0, 7, false);
  frag3[3] = 0x40; // last
  frag3.set(rleFull.subarray(5, 8), 4);

  const pkt = concatBytes(
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.PCS, makePcsPayload({
      state: PGS_COMPOSITION_STATE.EPOCH_START,
      paletteId: 0,
      objects: [{ objectId: 7, x: 0, y: 0 }],
    })),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.PDS, makePdsPayload(0, 0, [[1, 235, 128, 128, 255]])),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.ODS, frag1),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.ODS, frag2),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.ODS, frag3),
    makeMkvPgsSegment(PGS_SEGMENT_TYPE.END, new Uint8Array(0)),
  );
  const [ds] = decoder.pushPacket(pkt, 5.0);
  assert.ok(ds);
  assert.equal(ds.objects.length, 1);
  assert.deepEqual(ds.objects[0].rle, rleFull);
  const composed = composePgsDisplaySet(ds);
  assert.equal(composed.width, 2);
  assert.equal(composed.height, 2);
  assert.equal(composed.rgba[3], 255); // opaque white pixel decoded from reassembled RLE

  // VobSub custom colors override
  const customIdx = 'size: 720x480\ncustom colors: ON, tridx: 1000, colors: 000000, 112233, 445566, 778899\n';
  const hdr = parseVobSubCodecPrivate(customIdx);
  assert.equal(hdr.customColorsEnabled, true);
  assert.deepEqual(hdr.customTridx, [1, 0, 0, 0]);
  assert.deepEqual(hdr.customColorsRgb[1], [0x11, 0x22, 0x33]);
});
