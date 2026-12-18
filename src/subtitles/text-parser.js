/**
 * Pure ESM text subtitle parser, sanitizer, entity decoder, and interval index.
 * Zero DOM dependencies — usable identically in main thread, Web Workers, and Node tests.
 *
 * Fixes all verified text-subtitle defects:
 * - Normalizes CRLF/CR cleanly and strips UTF-8 BOM + trailing NUL bytes
 * - Handles `-->` inside dialogue without truncating cues
 * - Skips WebVTT STYLE / REGION / NOTE blocks cleanly
 * - Single-pass HTML entity decoder with ZERO double-unescaping (`&amp;quot;` -> `&quot;`)
 * - Safe inline tag parser preserving `<i>`, `<b>`, `<u>` as structured segments and
 *   stripping unknown valid tags without EVER truncating literal `<` (`x < 5`, `<3`)
 * - Drops ASS `\p1+` vector drawing paths, converts `\N` -> newline, `\n` -> space, `\h` -> NBSP
 * - O(log N + k) prefix-max interval index (`CueIndex`) with half-open `[startTime, endTime)`
 *   so overlapping long signs/songs never vanish when shorter cues end
 */

import { SUBTITLE_FORMAT, normalizeSubtitleFormat } from '../contracts.js';

// ============================================================================
// Constants & Regular Expressions
// ============================================================================

/**
 * Matches a valid SRT or WebVTT cue timing line (anchored so dialogue containing `-->`
 * does not accidentally match).
 *
 * Groups:
 *  1: start timestamp
 *  2: end timestamp
 *  3: optional cue settings / coordinates
 */
const TIMING_LINE_RE = /^\s*((?:\d{1,4}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,4}:)?\d{1,2}:\d{2}[.,]\d{1,3})(?:[ \t]+(.*))?$/;

const PURE_INTEGER_RE = /^\d+$/;

const VTT_TIMESTAMP_TAG_RE = /^<(?:\d{1,4}:)?\d{2}:\d{2}\.\d{3}>$/;

/**
 * Matches well-formed opening or closing HTML / WebVTT inline tags.
 * Rejects bare `<` followed by whitespace or digits (e.g. `x < 5`, `<3`, `a < b > c`).
 */
const VALID_TAG_RE = /^<(\/)?([a-zA-Z][a-zA-Z0-9-]*)(?:\.[a-zA-Z0-9_-]+)*(\s+[^<>]*)?\s*(\/?)>$/;

/**
 * Validates that an attribute tail on a non-WebVTT-annotation tag actually looks like
 * HTML attributes (`key=value` or known boolean attributes) rather than English prose
 * such as `a<b and c>d`.
 */
const HTML_ATTR_CHUNK_RE = /^(?:\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)+$/;

const NAMED_ENTITIES = Object.freeze({
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
  rlm: '\u200F',
  lrm: '\u200E',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  copy: '\u00A9',
  trade: '\u2122',
  zwj: '\u200D',
  zwnj: '\u200C',
  shy: '\u00AD',
});

const ENTITY_RE = /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g;

/** Tags that allow free-form WebVTT annotation text after the tag name (e.g. `<v Mary Jane>`). */
const VTT_ANNOTATION_TAGS = new Set(['v', 'lang']);

/** Known HTML/WebVTT tags that should always be recognized when well-formed. */
const KNOWN_INLINE_TAGS = new Set([
  'i', 'b', 'u', 'em', 'strong', 's', 'del', 'ins', 'small', 'sub', 'sup', 'mark',
  'br', 'c', 'v', 'lang', 'ruby', 'rt', 'rp', 'font', 'span', 'div', 'p',
  'script', 'style', 'img', 'svg', 'iframe', 'a', 'tt', 'blink', 'center',
]);

// ============================================================================
// Pure Helpers
// ============================================================================

/**
 * Strip UTF-8 BOM, NUL characters, and normalize `\r\n` / `\r` to `\n`.
 * @param {string} raw
 * @returns {string}
 */
function normalizeNewlines(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let text = raw;
  if (text.charCodeAt(0) === 0xFEFF) {
    text = text.slice(1);
  }
  if (text.indexOf('\0') !== -1) {
    text = text.replace(/\0/g, '');
  }
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Parse an SRT or WebVTT timestamp (`HH:MM:SS,mmm` / `MM:SS.mmm`) into seconds.
 * @param {string} raw
 * @returns {number}
 */
export function parseTimestamp(raw) {
  if (typeof raw !== 'string') return NaN;
  const trimmed = raw.trim();
  const sepIdx = Math.max(trimmed.lastIndexOf('.'), trimmed.lastIndexOf(','));
  if (sepIdx === -1) return NaN;

  const msStr = trimmed.slice(sepIdx + 1);
  const hmsParts = trimmed.slice(0, sepIdx).split(':');
  if (hmsParts.length < 2 || hmsParts.length > 3) return NaN;

  let hours = 0;
  let minutes = 0;
  let seconds = 0;

  if (hmsParts.length === 3) {
    hours = Number(hmsParts[0]);
    minutes = Number(hmsParts[1]);
    seconds = Number(hmsParts[2]);
  } else {
    minutes = Number(hmsParts[0]);
    seconds = Number(hmsParts[1]);
  }

  // Right-pad fractional digits if fewer than 3 (e.g. `.5` -> 500ms, `.25` -> 250ms)
  const paddedMs = msStr.length === 3
    ? Number(msStr)
    : Number(msStr.padEnd(3, '0').slice(0, 3));

  if (
    !Number.isFinite(hours) || !Number.isFinite(minutes)
    || !Number.isFinite(seconds) || !Number.isFinite(paddedMs)
    || hours < 0 || minutes < 0 || seconds < 0 || paddedMs < 0
  ) {
    return NaN;
  }

  return hours * 3600 + minutes * 60 + seconds + paddedMs / 1000;
}

/**
 * Parse an ASS/SSA timestamp (`H:MM:SS.cc` centiseconds, or `.mmm`) into seconds.
 * @param {string} raw
 * @returns {number}
 */
export function parseAssTimestamp(raw) {
  if (typeof raw !== 'string') return NaN;
  const match = raw.trim().match(/^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (!match) return NaN;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fracStr = match[4] || '0';
  let fracSeconds = 0;
  if (fracStr.length === 1) {
    fracSeconds = Number(fracStr) / 10;
  } else if (fracStr.length === 2) {
    fracSeconds = Number(fracStr) / 100;
  } else {
    fracSeconds = Number(fracStr) / 1000;
  }

  return hours * 3600 + minutes * 60 + seconds + fracSeconds;
}

/**
 * Decode HTML/XML character entities in a single pass with zero double-unescaping.
 * Example: `&amp;quot;` -> `&quot;`, `&lt;b&gt;` -> `<b>`, `&#160;` -> `\u00A0`, `&#x200F;` -> `\u200F`.
 * @param {string} text
 * @returns {string}
 */
export function decodeHtmlEntities(text) {
  if (typeof text !== 'string' || text.indexOf('&') === -1) {
    return text || '';
  }

  return text.replace(ENTITY_RE, (match, dec, hex, named) => {
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      if (cp > 0 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }

    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (cp > 0 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }

    if (named !== undefined) {
      const lower = named.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
        return NAMED_ENTITIES[lower];
      }
    }

    return match;
  });
}

/**
 * Check whether a `<...>` token is a genuine inline tag rather than literal comparison text.
 * @param {string} token
 * @returns {{ kind: 'timestamp' | 'br' | 'format' | 'unknown', closing?: boolean, format?: 'italic' | 'bold' | 'underline' } | null}
 */
function classifyInlineTag(token) {
  if (VTT_TIMESTAMP_TAG_RE.test(token)) {
    return { kind: 'timestamp' };
  }

  const m = token.match(VALID_TAG_RE);
  if (!m) return null;

  const isClosing = m[1] === '/';
  const tagName = m[2].toLowerCase();
  const attrTail = m[3] || '';
  const isSelfClosing = m[4] === '/';

  // Closing tags cannot have attributes or self-closing slash
  if (isClosing && (attrTail.length > 0 || isSelfClosing)) {
    return null;
  }

  // Validate attribute tail when present so prose like `a<b and c>d` stays literal
  if (attrTail.length > 0 && !VTT_ANNOTATION_TAGS.has(tagName)) {
    const hasEquals = attrTail.indexOf('=') !== -1;
    if (!hasEquals || !HTML_ATTR_CHUNK_RE.test(attrTail)) {
      return null;
    }
  }

  if (tagName === 'br') {
    return isClosing ? { kind: 'unknown' } : { kind: 'br' };
  }
  if (tagName === 'i' || tagName === 'em') {
    return { kind: 'format', closing: isClosing, format: 'italic' };
  }
  if (tagName === 'b' || tagName === 'strong') {
    return { kind: 'format', closing: isClosing, format: 'bold' };
  }
  if (tagName === 'u') {
    return { kind: 'format', closing: isClosing, format: 'underline' };
  }

  // Strip known tags or well-formed tags with no suspicious prose tail
  if (KNOWN_INLINE_TAGS.has(tagName) || attrTail.length === 0 || attrTail.indexOf('=') !== -1) {
    return { kind: 'unknown' };
  }

  return null;
}

/**
 * Parse raw cue text into safe, structured inline formatting segments.
 *
 * - Tag parsing runs BEFORE single-pass HTML entity decoding so `&lt;b&gt;` stays
 *   literal text `<b>` instead of activating bold formatting.
 * - Preserves `<i>`, `<b>`, `<u>` (plus `<em>`, `<strong>`) as segment flags.
 * - Converts `<br>` / `<br/>` to `\n`.
 * - Strips unknown valid tags (`<c.yellow>`, `<font ...>`, `<v Speaker>`, `<00:01:02.000>`).
 * - NEVER truncates literal `<` (`"x < 5"`, `"<3"`, `"a < b > c"`).
 *
 * @typedef {Object} CueSegment
 * @property {string} text
 * @property {boolean} italic
 * @property {boolean} bold
 * @property {boolean} underline
 *
 * @param {string} rawText
 * @returns {CueSegment[]}
 */
export function sanitizeCueSegments(rawText) {
  const input = normalizeNewlines(rawText);
  if (input.length === 0) return [];

  /** @type {CueSegment[]} */
  const segments = [];
  let italicDepth = 0;
  let boldDepth = 0;
  let underlineDepth = 0;

  const pushText = (chunk, alreadyDecoded = false) => {
    if (!chunk) return;
    const decoded = alreadyDecoded ? chunk : decodeHtmlEntities(chunk);
    if (!decoded) return;

    const italic = italicDepth > 0;
    const bold = boldDepth > 0;
    const underline = underlineDepth > 0;

    const last = segments.length > 0 ? segments[segments.length - 1] : null;
    if (last && last.italic === italic && last.bold === bold && last.underline === underline) {
      last.text += decoded;
    } else {
      segments.push({ text: decoded, italic, bold, underline });
    }
  };

  let cursor = 0;
  const len = input.length;

  while (cursor < len) {
    const openIdx = input.indexOf('<', cursor);
    if (openIdx === -1) {
      pushText(input.slice(cursor));
      break;
    }

    if (openIdx > cursor) {
      pushText(input.slice(cursor, openIdx));
    }

    const closeIdx = input.indexOf('>', openIdx + 1);
    if (closeIdx === -1) {
      // No closing '>' anywhere after this '<' -> entire remainder is literal text
      pushText(input.slice(openIdx));
      break;
    }

    // Check if another '<' or a newline appears before '>' -> current '<' is literal
    const nextOpenIdx = input.indexOf('<', openIdx + 1);
    const nextNewlineIdx = input.indexOf('\n', openIdx + 1);

    if (
      (nextOpenIdx !== -1 && nextOpenIdx < closeIdx)
      || (nextNewlineIdx !== -1 && nextNewlineIdx < closeIdx)
    ) {
      let literalEnd = closeIdx;
      if (nextOpenIdx !== -1 && nextOpenIdx < literalEnd) literalEnd = nextOpenIdx;
      if (nextNewlineIdx !== -1 && nextNewlineIdx < literalEnd) literalEnd = nextNewlineIdx + 1;
      pushText(input.slice(openIdx, literalEnd));
      cursor = literalEnd;
      continue;
    }

    const token = input.slice(openIdx, closeIdx + 1);
    const classified = classifyInlineTag(token);

    if (!classified) {
      // Literal `<...>` (e.g. `<3>`, `< b >`, `a<b and c>d`)
      pushText('<', true);
      cursor = openIdx + 1;
      continue;
    }

    if (classified.kind === 'br') {
      pushText('\n', true);
    } else if (classified.kind === 'format') {
      const delta = classified.closing ? -1 : 1;
      if (classified.format === 'italic') {
        italicDepth = Math.max(0, italicDepth + delta);
      } else if (classified.format === 'bold') {
        boldDepth = Math.max(0, boldDepth + delta);
      } else if (classified.format === 'underline') {
        underlineDepth = Math.max(0, underlineDepth + delta);
      }
    }
    // 'timestamp' and 'unknown' valid tags are intentionally omitted

    cursor = closeIdx + 1;
  }

  return segments;
}

// ============================================================================
// SRT & WebVTT Parsers
// ============================================================================

/**
 * Shared block-level parser for SRT and WebVTT.
 * @param {string} rawText
 * @param {'srt' | 'vtt'} mode
 * @returns {import('../contracts.js').TextSubtitleCue[]}
 */
function parseSrtOrVtt(rawText, mode) {
  const normalized = normalizeNewlines(rawText);
  if (!normalized.trim()) return [];

  const lines = normalized.split('\n');
  /** @type {import('../contracts.js').TextSubtitleCue[]} */
  const cues = [];

  let i = 0;
  const totalLines = lines.length;

  // Skip leading blank lines
  while (i < totalLines && lines[i].trim() === '') i++;

  // Skip WebVTT file header block if present
  if (mode === 'vtt' && i < totalLines && /^WEBVTT(?:[ \t].*)?$/.test(lines[i])) {
    i++;
    while (i < totalLines && lines[i].trim() !== '') {
      i++;
    }
  }

  while (i < totalLines) {
    // Skip blank separator lines
    while (i < totalLines && lines[i].trim() === '') i++;
    if (i >= totalLines) break;

    // Collect one non-blank block
    const blockStart = i;
    while (i < totalLines && lines[i].trim() !== '') i++;
    const blockEnd = i;

    const firstTrimmed = lines[blockStart].trim();

    // Skip WebVTT NOTE / STYLE / REGION metadata blocks
    if (mode === 'vtt') {
      if (
        firstTrimmed === 'NOTE' || firstTrimmed.startsWith('NOTE ') || firstTrimmed.startsWith('NOTE\t')
        || firstTrimmed === 'STYLE' || firstTrimmed.startsWith('STYLE ') || firstTrimmed.startsWith('STYLE\t')
        || firstTrimmed === 'REGION' || firstTrimmed.startsWith('REGION ') || firstTrimmed.startsWith('REGION\t')
      ) {
        continue;
      }
    }

    // Walk inside the block: supports standard single-cue blocks AND malformed adjacent cues
    // without a blank separator line, while NEVER splitting on dialogue lines containing `-->`.
    let lineIdx = blockStart;
    /** @type {{ startTime: number, endTime: number, style?: string, bodyLines: string[] } | null} */
    let current = null;

    const flushCurrent = () => {
      if (!current) return;
      const text = current.bodyLines.join('\n').trim();
      if (
        text.length > 0
        && Number.isFinite(current.startTime)
        && Number.isFinite(current.endTime)
        && current.endTime > current.startTime
        && current.startTime >= 0
      ) {
        /** @type {import('../contracts.js').TextSubtitleCue} */
        const cue = {
          startTime: current.startTime,
          endTime: current.endTime,
          text,
        };
        if (current.style) {
          cue.style = current.style;
        }
        cues.push(cue);
      }
      current = null;
    };

    while (lineIdx < blockEnd) {
      const line = lines[lineIdx];
      const match = line.match(TIMING_LINE_RE);

      if (match) {
        // If we were already collecting a cue and the previous body line was a numeric SRT index,
        // pop it so it does not bleed into the previous cue's text.
        if (current && mode === 'srt' && current.bodyLines.length > 0) {
          const prevLine = current.bodyLines[current.bodyLines.length - 1].trim();
          if (PURE_INTEGER_RE.test(prevLine)) {
            current.bodyLines.pop();
          }
        }
        flushCurrent();

        const startTime = parseTimestamp(match[1]);
        const endTime = parseTimestamp(match[2]);
        const style = match[3] ? match[3].trim() : '';

        current = {
          startTime,
          endTime,
          style: style || undefined,
          bodyLines: [],
        };
      } else if (current) {
        current.bodyLines.push(line);
      }
      // Else: line before the first timing line in the block (cue sequence number or VTT cue ID)
      lineIdx++;
    }

    flushCurrent();
  }

  return cues;
}

/**
 * Parse an SRT subtitle file into `TextSubtitleCue[]`.
 * @param {string} text
 * @returns {import('../contracts.js').TextSubtitleCue[]}
 */
export function parseSrt(text) {
  return parseSrtOrVtt(text, 'srt');
}

/**
 * Parse a WebVTT subtitle file into `TextSubtitleCue[]`.
 * @param {string} text
 * @returns {import('../contracts.js').TextSubtitleCue[]}
 */
export function parseVtt(text) {
  return parseSrtOrVtt(text, 'vtt');
}

// ============================================================================
// ASS/SSA Plain-Cue Fallback Parser
// ============================================================================

/**
 * Split a comma-delimited ASS/SSA line into at most `fieldCount` fields, preserving
 * all commas inside the final `Text` field.
 * @param {string} payload
 * @param {number} fieldCount
 * @returns {string[]}
 */
function splitAssFields(payload, fieldCount) {
  const fields = new Array(fieldCount);
  let start = 0;
  for (let idx = 0; idx < fieldCount - 1; idx++) {
    const comma = payload.indexOf(',', start);
    if (comma === -1) {
      fields[idx] = payload.slice(start);
      return fields.slice(0, idx + 1);
    }
    fields[idx] = payload.slice(start, comma);
    start = comma + 1;
  }
  fields[fieldCount - 1] = payload.slice(start);
  return fields;
}

/**
 * Strip ASS `{...}` override blocks, drop `\p1+` vector drawing path payloads,
 * and convert ASS line/space escapes (`\N` -> `\n`, `\n` -> `' '`, `\h` -> `\u00A0`).
 * @param {string} rawText
 * @returns {string}
 */
export function stripAssOverrideTags(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) return '';

  let out = '';
  let drawingScale = 0;
  let i = 0;
  const len = rawText.length;

  while (i < len) {
    const open = rawText.indexOf('{', i);
    if (open === -1) {
      if (drawingScale === 0) {
        out += rawText.slice(i);
      }
      break;
    }

    if (open > i && drawingScale === 0) {
      out += rawText.slice(i, open);
    }

    const close = rawText.indexOf('}', open + 1);
    if (close === -1) {
      // Unclosed '{' -> treat remainder as literal text if not in drawing mode
      if (drawingScale === 0) {
        out += rawText.slice(open);
      }
      break;
    }

    const block = rawText.slice(open + 1, close);
    // Scan all `\p<digits>` tags in this override block (does NOT match `\pos` or `\pbo`)
    const pRe = /\\p(\d+)/g;
    let pm;
    while ((pm = pRe.exec(block)) !== null) {
      drawingScale = Number.parseInt(pm[1], 10);
    }

    i = close + 1;
  }

  if (out.length === 0) return '';

  // Single-pass ASS escape replacement
  return out.replace(/\\([Nnh])/g, (_, code) => {
    if (code === 'N') return '\n';
    if (code === 'n') return ' ';
    return '\u00A0'; // \h
  });
}

/**
 * Parse an ASS/SSA file into plain `TextSubtitleCue[]` (used as fallback when JASSUB/WASM fails).
 * Handles missing or reordered `Format:` headers, vector drawing (`\p1`) removal,
 * and proper `\N`/`\n`/`\h` semantics.
 * @param {string} text
 * @returns {import('../contracts.js').TextSubtitleCue[]}
 */
export function parseAssToPlainCues(text) {
  const normalized = normalizeNewlines(text);
  if (!normalized.trim()) return [];

  const lines = normalized.split('\n');
  /** @type {import('../contracts.js').TextSubtitleCue[]} */
  const cues = [];

  let inEventsSection = false;
  let seenAnySection = false;

  // Default standard ASS v4+ [Events] column indices (used if Format: is omitted)
  let fieldCount = 10;
  let startIdx = 1;
  let endIdx = 2;
  let styleIdx = 3;
  let textIdx = 9;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith(';')) continue;

    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      seenAnySection = true;
      inEventsSection = trimmed.toLowerCase() === '[events]';
      continue;
    }

    if (seenAnySection && !inEventsSection) {
      continue;
    }

    if (/^Format\s*:/i.test(trimmed)) {
      const colon = trimmed.indexOf(':');
      const cols = trimmed.slice(colon + 1).split(',').map((c) => c.trim().toLowerCase());
      const sIdx = cols.indexOf('start');
      const eIdx = cols.indexOf('end');
      const tIdx = cols.indexOf('text');
      if (sIdx !== -1 && eIdx !== -1 && tIdx !== -1) {
        fieldCount = cols.length;
        startIdx = sIdx;
        endIdx = eIdx;
        styleIdx = cols.indexOf('style');
        textIdx = tIdx;
      }
      continue;
    }

    if (/^Dialogue\s*:/i.test(trimmed)) {
      const colon = rawLine.indexOf(':');
      const payload = rawLine.slice(colon + 1).trimStart();
      const fields = splitAssFields(payload, fieldCount);
      if (fields.length <= Math.max(startIdx, endIdx, textIdx)) continue;

      const startTime = parseAssTimestamp(fields[startIdx]);
      const endTime = parseAssTimestamp(fields[endIdx]);
      if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime || startTime < 0) {
        continue;
      }

      const plainText = stripAssOverrideTags(fields[textIdx]).trim();
      if (plainText.length === 0) continue;

      /** @type {import('../contracts.js').TextSubtitleCue} */
      const cue = {
        startTime,
        endTime,
        text: plainText,
      };
      if (styleIdx >= 0 && fields[styleIdx]) {
        const styleName = fields[styleIdx].trim();
        if (styleName) cue.style = styleName;
      }
      cues.push(cue);
    }
  }

  return cues;
}

/**
 * Parse a single streaming Matroska `S_TEXT/ASS` or `S_TEXT/SSA` block payload into a plain cue
 * (used only when falling back from JASSUB to DOM text rendering).
 * Matroska block format: `ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text`
 * @param {string} rawPayload
 * @param {number} ptsSec
 * @param {number} durationSec
 * @returns {import('../contracts.js').TextSubtitleCue | null}
 */
export function parseStreamingAssPacketToPlainCue(rawPayload, ptsSec, durationSec) {
  if (typeof rawPayload !== 'string' || !Number.isFinite(ptsSec)) return null;
  const trimmed = normalizeNewlines(rawPayload).trim();
  if (!trimmed) return null;

  let rawTextField = trimmed;
  let styleName;

  if (/^Dialogue\s*:/i.test(trimmed)) {
    const colon = trimmed.indexOf(':');
    const fields = splitAssFields(trimmed.slice(colon + 1).trimStart(), 10);
    if (fields.length >= 10) {
      styleName = fields[3]?.trim();
      rawTextField = fields[9];
    }
  } else {
    // Matroska ASS block: 9 comma-separated fields (ReadOrder..Effect, Text)
    const fields = splitAssFields(trimmed, 9);
    if (fields.length >= 9) {
      styleName = fields[2]?.trim();
      rawTextField = fields[8];
    }
  }

  const plainText = stripAssOverrideTags(rawTextField).trim();
  if (!plainText) return null;

  const endTime = ptsSec + (Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 4);
  /** @type {import('../contracts.js').TextSubtitleCue} */
  const cue = { startTime: Math.max(0, ptsSec), endTime, text: plainText };
  if (styleName) cue.style = styleName;
  return cue;
}

/**
 * Parse an external text subtitle payload using explicit format or content sniffing.
 * @param {string} text
 * @param {string} [format]
 * @returns {import('../contracts.js').TextSubtitleCue[]}
 */
export function parseExternalTextSubtitle(text, format) {
  const normalizedFormat = normalizeSubtitleFormat(format);

  if (normalizedFormat === SUBTITLE_FORMAT.VTT) {
    return parseVtt(text);
  }
  if (normalizedFormat === SUBTITLE_FORMAT.SRT || normalizedFormat === SUBTITLE_FORMAT.TEXT) {
    return parseSrt(text);
  }
  if (normalizedFormat === SUBTITLE_FORMAT.ASS || normalizedFormat === SUBTITLE_FORMAT.SSA) {
    return parseAssToPlainCues(text);
  }

  // Auto-sniff if format was omitted or unknown
  const head = normalizeNewlines(text).trimStart();
  if (/^WEBVTT(?:[ \t\n]|$)/.test(head)) {
    return parseVtt(text);
  }
  if (/^\[Script Info\]/i.test(head) || /^Dialogue\s*:/im.test(head)) {
    return parseAssToPlainCues(text);
  }
  return parseSrt(text);
}

// ============================================================================
// Prefix-Max Interval Index (`CueIndex`)
// ============================================================================

/**
 * Interval index for text subtitle cues.
 *
 * - Maintains cues sorted by `startTime` ascending (preserving insertion order on ties).
 * - Maintains prefix-max `maxEndUpTo[i] = max(cues[0..i].endTime)`.
 * - `query(time)` runs in O(log N + k) using half-open `[startTime, endTime)` boundaries:
 *   long signs/songs NEVER vanish when a shorter overlapping cue finishes, and
 *   back-to-back cues NEVER stack at exact boundary timestamps.
 */
export class CueIndex {
  /**
   * @param {import('../contracts.js').TextSubtitleCue[]} [initialCues]
   */
  constructor(initialCues = []) {
    /** @type {Array<import('../contracts.js').TextSubtitleCue & { _order: number }>} */
    this._cues = [];
    /** @type {number[]} */
    this._maxEndUpTo = [];
    this._nextOrder = 0;

    if (initialCues && initialCues.length > 0) {
      this.setCues(initialCues);
    }
  }

  /** Number of indexed cues. */
  get size() {
    return this._cues.length;
  }

  /** Read-only view of sorted cues. */
  get cues() {
    return this._cues;
  }

  /** Remove all indexed cues. */
  clear() {
    this._cues.length = 0;
    this._maxEndUpTo.length = 0;
    this._nextOrder = 0;
  }

  /**
   * Replace all cues in bulk (O(N log N) sort + O(N) prefix-max build).
   * @param {import('../contracts.js').TextSubtitleCue[]} cues
   */
  setCues(cues) {
    this.clear();
    if (!Array.isArray(cues) || cues.length === 0) return;

    const valid = [];
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (
        !cue
        || !Number.isFinite(cue.startTime)
        || !Number.isFinite(cue.endTime)
        || cue.endTime <= cue.startTime
        || typeof cue.text !== 'string'
        || cue.text.length === 0
      ) {
        continue;
      }
      valid.push({
        startTime: cue.startTime,
        endTime: cue.endTime,
        text: cue.text,
        style: cue.style,
        _order: this._nextOrder++,
      });
    }

    valid.sort((a, b) => (a.startTime - b.startTime) || (a._order - b._order));

    this._cues = valid;
    const maxArr = new Array(valid.length);
    let runningMax = -Infinity;
    for (let i = 0; i < valid.length; i++) {
      if (valid[i].endTime > runningMax) {
        runningMax = valid[i].endTime;
      }
      maxArr[i] = runningMax;
    }
    this._maxEndUpTo = maxArr;
  }

  /**
   * Incrementally add a single cue (O(1) amortized for in-order streaming packets;
   * deduplicates identical re-streamed cues after backward seeks).
   * @param {import('../contracts.js').TextSubtitleCue} cue
   * @returns {boolean} True if inserted, false if invalid or duplicate.
   */
  addCue(cue) {
    if (
      !cue
      || !Number.isFinite(cue.startTime)
      || !Number.isFinite(cue.endTime)
      || cue.endTime <= cue.startTime
      || typeof cue.text !== 'string'
      || cue.text.length === 0
    ) {
      return false;
    }

    const n = this._cues.length;

    // Fast path: monotonic append
    if (n === 0 || cue.startTime >= this._cues[n - 1].startTime) {
      // Check duplicates among trailing cues sharing startTime
      for (let i = n - 1; i >= 0 && Math.abs(this._cues[i].startTime - cue.startTime) < 1e-4; i--) {
        if (
          Math.abs(this._cues[i].endTime - cue.endTime) < 1e-4
          && this._cues[i].text === cue.text
        ) {
          return false;
        }
      }

      const entry = {
        startTime: cue.startTime,
        endTime: cue.endTime,
        text: cue.text,
        style: cue.style,
        _order: this._nextOrder++,
      };
      this._cues.push(entry);
      const prevMax = n > 0 ? this._maxEndUpTo[n - 1] : -Infinity;
      this._maxEndUpTo.push(entry.endTime > prevMax ? entry.endTime : prevMax);
      return true;
    }

    // Out-of-order insertion (e.g. after seeking backward in a streamed MKV)
    const insertIdx = this._upperBound(cue.startTime) + 1;

    // Dedup check around insertion point
    for (let i = insertIdx - 1; i >= 0 && Math.abs(this._cues[i].startTime - cue.startTime) < 1e-4; i--) {
      if (
        Math.abs(this._cues[i].endTime - cue.endTime) < 1e-4
        && this._cues[i].text === cue.text
      ) {
        return false;
      }
    }
    for (let i = insertIdx; i < n && Math.abs(this._cues[i].startTime - cue.startTime) < 1e-4; i++) {
      if (
        Math.abs(this._cues[i].endTime - cue.endTime) < 1e-4
        && this._cues[i].text === cue.text
      ) {
        return false;
      }
    }

    const entry = {
      startTime: cue.startTime,
      endTime: cue.endTime,
      text: cue.text,
      style: cue.style,
      _order: this._nextOrder++,
    };
    this._cues.splice(insertIdx, 0, entry);

    const prevMax = insertIdx > 0 ? this._maxEndUpTo[insertIdx - 1] : -Infinity;
    let runningMax = entry.endTime > prevMax ? entry.endTime : prevMax;
    this._maxEndUpTo.splice(insertIdx, 0, runningMax);

    for (let i = insertIdx + 1; i < this._maxEndUpTo.length; i++) {
      if (this._maxEndUpTo[i] >= runningMax) {
        break;
      }
      this._maxEndUpTo[i] = runningMax;
    }

    return true;
  }

  /**
   * Binary search returning the largest index `i` with `cues[i].startTime <= time`,
   * or `-1` if every cue starts strictly after `time`.
   * @param {number} time
   * @returns {number}
   */
  _upperBound(time) {
    let lo = 0;
    let hi = this._cues.length - 1;
    let ans = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this._cues[mid].startTime <= time) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    return ans;
  }

  /**
   * Query all cues active at `time` using half-open `[startTime, endTime)` intervals.
   * Returned in chronological (`startTime`, then insertion) order.
   * @param {number} time - Seconds
   * @returns {import('../contracts.js').TextSubtitleCue[]}
   */
  query(time) {
    if (!Number.isFinite(time) || this._cues.length === 0) {
      return [];
    }

    const hi = this._upperBound(time);
    if (hi < 0) return [];

    /** @type {import('../contracts.js').TextSubtitleCue[]} */
    const active = [];
    for (let i = hi; i >= 0; i--) {
      // Prefix-max pruning: no cue at index <= i has endTime > time
      if (this._maxEndUpTo[i] <= time) {
        break;
      }
      const cue = this._cues[i];
      if (time < cue.endTime) {
        active.push(cue);
      }
    }

    if (active.length > 1) {
      active.reverse();
    }
    return active;
  }
}
