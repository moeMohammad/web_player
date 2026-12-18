/**
 * High-performance DOM text subtitle renderer.
 *
 * - Renders into `#subtitle-overlay` using DOM nodes only (ZERO `innerHTML`, zero XSS).
 * - Strict dirty-checking (`lastRenderedKey`): zero DOM mutations when active cue set is unchanged.
 * - Driven exclusively by `sync(mediaTimeSeconds)` from `requestVideoFrameCallback` (NO `setInterval`).
 * - Supports RTL/bidi (`dir="auto"`), safe inline formatting (`.subtitle-italic`, `.subtitle-bold`,
 *   `.subtitle-underline`), overlapping simultaneous cues, incremental streaming (`pushCue`),
 *   bulk loading (`loadCues`), delay, scale, and CSS-scoped position.
 */

import { CueIndex, sanitizeCueSegments } from './text-parser.js';

const DEFAULT_SUBTITLE_POSITION = 12;
const MIN_SCALE = 0.5;
const MAX_SCALE = 2.5;
const MIN_POSITION = 0;
const MAX_POSITION = 90;

/**
 * Clamp numeric value to `[min, max]`.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

export class TextSubtitleRenderer {
  /**
   * @param {HTMLElement | null} overlayElement - `#subtitle-overlay`
   */
  constructor(overlayElement) {
    /** @type {HTMLElement | null} */
    this.overlay = overlayElement || null;
    this.index = new CueIndex();
    this.delayMs = 0;
    this.scale = 1;
    /** @type {number | null} */
    this.position = null;
    this.active = false;
    this.lastRenderedKey = '';
    /** @type {number | null} */
    this.lastMediaTime = null;
    /** @type {WeakMap<object, import('./text-parser.js').CueSegment[]>} */
    this._segmentCache = new WeakMap();
    this._destroyed = false;
  }

  /**
   * Bulk load text cues and activate DOM rendering.
   * @param {import('../contracts.js').TextSubtitleCue[]} cues
   */
  loadCues(cues) {
    if (this._destroyed) return;
    this.index.setCues(cues || []);
    this.active = true;
    this._applyStyleProperties();

    if (this.lastMediaTime !== null) {
      this.sync(this.lastMediaTime);
    }
  }

  /**
   * Activate streaming mode (ready to receive incremental cues via `pushCue`).
   */
  startStreaming() {
    if (this._destroyed) return;
    this.index.clear();
    this.active = true;
    this._clearDomIfNeeded();
    this._applyStyleProperties();
  }

  /**
   * Incrementally append a streamed text cue.
   * @param {import('../contracts.js').TextSubtitleCue} cue
   */
  pushCue(cue) {
    if (this._destroyed || !cue) return;
    this.active = true;
    const inserted = this.index.addCue(cue);
    if (!inserted) return;

    // Immediately re-sync if the newly arrived cue spans the current playback timestamp
    if (this.lastMediaTime !== null) {
      const effectiveTime = this.lastMediaTime - this.delayMs / 1000;
      if (cue.startTime <= effectiveTime && effectiveTime < cue.endTime) {
        this.sync(this.lastMediaTime);
      }
    }
  }

  /**
   * Clear all loaded/streamed cues and empty `#subtitle-overlay` (`:empty` hides it for MPO safety).
   */
  clearCues() {
    this.index.clear();
    this._clearDomIfNeeded();
  }

  /**
   * Synchronize rendered DOM to `mediaTimeSeconds`.
   * Strictly dirty-checked: performs ZERO DOM mutations when the active cue set is unchanged.
   *
   * @param {number} mediaTimeSeconds
   * @returns {boolean} True if a DOM mutation occurred, false otherwise.
   */
  sync(mediaTimeSeconds) {
    if (this._destroyed) return false;
    if (Number.isFinite(mediaTimeSeconds)) {
      this.lastMediaTime = mediaTimeSeconds;
    }

    if (!this.active || !this.overlay || !Number.isFinite(mediaTimeSeconds)) {
      return this._clearDomIfNeeded();
    }

    const effectiveTime = mediaTimeSeconds - this.delayMs / 1000;
    const activeCues = this.index.query(effectiveTime);

    if (activeCues.length === 0) {
      return this._clearDomIfNeeded();
    }

    let renderKey = activeCues[0].text;
    for (let i = 1; i < activeCues.length; i++) {
      renderKey += '\u001F' + activeCues[i].text;
    }

    // Strict dirty check: ZERO DOM writes when visible cues are unchanged
    if (renderKey === this.lastRenderedKey) {
      return false;
    }

    this.lastRenderedKey = renderKey;
    this._renderCues(activeCues);
    return true;
  }

  /**
   * Set subtitle timing delay in milliseconds.
   * Positive delay shows subtitles later (`effectiveTime = mediaTime - delayMs / 1000`).
   * @param {number} delayMs
   */
  setDelay(delayMs) {
    const parsed = Number(delayMs);
    const next = Number.isFinite(parsed) ? parsed : 0;
    if (next === this.delayMs) return;
    this.delayMs = next;

    if (this.active && this.lastMediaTime !== null) {
      this.sync(this.lastMediaTime);
    }
  }

  /**
   * Set subtitle scale multiplier scoped strictly on `#subtitle-overlay`.
   * @param {number | null | undefined} scale
   */
  setScale(scale) {
    if (scale == null || !Number.isFinite(Number(scale))) {
      this.scale = 1;
    } else {
      this.scale = clamp(Number(scale), MIN_SCALE, MAX_SCALE);
    }
    this._applyScaleProperty();
  }

  /**
   * Set subtitle bottom offset percentage scoped strictly on `#subtitle-overlay`.
   * Passes `removeProperty('--subtitle-position')` when default (`null`, `undefined`, `'default'`,
   * or `12`) so CSS windowed `12%` / fullscreen `14%` defaults apply cleanly.
   * @param {number | string | null | undefined} percent
   */
  setPosition(percent) {
    if (
      percent == null
      || percent === ''
      || percent === 'default'
      || !Number.isFinite(Number(percent))
      || Math.abs(Number(percent) - DEFAULT_SUBTITLE_POSITION) < 1e-6
    ) {
      this.position = null;
    } else {
      this.position = clamp(Number(percent), MIN_POSITION, MAX_POSITION);
    }
    this._applyPositionProperty();
  }

  /**
   * Deactivate renderer and clear overlay DOM.
   */
  clear() {
    this.active = false;
    this.index.clear();
    this._clearDomIfNeeded();
  }

  /**
   * Tear down renderer and release references.
   */
  destroy() {
    this.clear();
    this._destroyed = true;
    this.overlay = null;
    this.lastMediaTime = null;
  }

  // --------------------------------------------------------------------------
  // Internal DOM Rendering Helpers
  // --------------------------------------------------------------------------

  _applyStyleProperties() {
    this._applyScaleProperty();
    this._applyPositionProperty();
  }

  _applyScaleProperty() {
    const style = this.overlay?.style;
    if (!style) return;
    if (Math.abs(this.scale - 1) < 1e-6) {
      style.removeProperty('--subtitle-scale');
    } else {
      style.setProperty('--subtitle-scale', String(this.scale));
    }
  }

  _applyPositionProperty() {
    const style = this.overlay?.style;
    if (!style) return;
    if (this.position === null) {
      style.removeProperty('--subtitle-position');
    } else {
      style.setProperty('--subtitle-position', `${this.position}%`);
    }
  }

  /**
   * @returns {boolean} True if DOM was cleared, false if already empty.
   */
  _clearDomIfNeeded() {
    if (this.lastRenderedKey === '') {
      return false;
    }
    this.lastRenderedKey = '';
    if (this.overlay) {
      this.overlay.replaceChildren();
    }
    return true;
  }

  /**
   * @param {import('../contracts.js').TextSubtitleCue} cue
   * @returns {import('./text-parser.js').CueSegment[]}
   */
  _getSegments(cue) {
    let cached = this._segmentCache.get(cue);
    if (!cached) {
      cached = sanitizeCueSegments(cue.text);
      this._segmentCache.set(cue, cached);
    }
    return cached;
  }

  /**
   * Build safe DOM nodes for all active cues (zero `innerHTML`).
   * @param {import('../contracts.js').TextSubtitleCue[]} activeCues
   */
  _renderCues(activeCues) {
    if (!this.overlay) return;
    const doc = this.overlay.ownerDocument || globalThis.document;
    if (!doc) return;

    const multiple = activeCues.length > 1;
    const nodes = new Array(activeCues.length);

    for (let c = 0; c < activeCues.length; c++) {
      const cue = activeCues[c];
      const container = doc.createElement('div');
      container.className = 'subtitle-text';
      container.dir = 'auto';
      if (typeof container.setAttribute === 'function') {
        container.setAttribute('dir', 'auto');
      }

      if (multiple && container.style) {
        container.style.display = 'block';
        container.style.width = 'fit-content';
        container.style.marginLeft = 'auto';
        container.style.marginRight = 'auto';
      }

      const segments = this._getSegments(cue);
      for (let s = 0; s < segments.length; s++) {
        const seg = segments[s];
        const styled = seg.italic || seg.bold || seg.underline;
        const lines = seg.text.split('\n');

        for (let l = 0; l < lines.length; l++) {
          if (l > 0) {
            container.appendChild(doc.createElement('br'));
          }
          const lineText = lines[l];
          if (lineText.length === 0) continue;

          if (!styled) {
            container.appendChild(doc.createTextNode(lineText));
          } else {
            const span = doc.createElement('span');
            const classes = [];
            if (seg.italic) classes.push('subtitle-italic');
            if (seg.bold) classes.push('subtitle-bold');
            if (seg.underline) classes.push('subtitle-underline');
            span.className = classes.join(' ');
            span.appendChild(doc.createTextNode(lineText));
            container.appendChild(span);
          }
        }
      }

      nodes[c] = container;
    }

    this.overlay.replaceChildren(...nodes);
  }
}
