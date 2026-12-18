/**
 * Persistent playback preferences and per-file resume positions.
 *
 * Pure ESM with safe storage fallbacks so it runs identically in browsers
 * (including Safari Private Browsing / quota-constrained origins) and
 * Node.js unit tests.
 */

import { STORAGE_KEYS } from '../contracts.js';

export const RESUME_STORAGE_KEY = 'lmp.resumePositions';
export const MAX_RESUME_ENTRIES = 50;
export const RESUME_MIN_SECONDS = 10;
export const RESUME_MAX_RATIO = 0.97;

export const DEFAULT_PREFERENCES = Object.freeze({
  volume: 1,
  muted: false,
  playbackRate: 1,
  audioBoost: 100,
  subtitleScale: 1,
  subtitlePosition: 12,
  subtitleDelayMs: 0,
});

/**
 * Clamp a numeric value to `[min, max]`, returning `fallback` when non-finite.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampFinite(value, min, max, fallback) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Build a deterministic per-file resume key from a File-like object.
 * Format: `file.name|file.size|file.lastModified`.
 * @param {{ name?: string, size?: number, lastModified?: number } | null | undefined} file
 * @returns {string | null}
 */
export function getFileResumeKey(file) {
  if (!file || typeof file !== 'object') return null;
  const name = typeof file.name === 'string' ? file.name : '';
  const size = Number.isFinite(file.size) ? file.size : 0;
  const lastModified = Number.isFinite(file.lastModified) ? file.lastModified : 0;
  if (!name && size === 0) return null;
  return `${name}|${size}|${lastModified}`;
}

/**
 * Safely resolve `globalThis.localStorage` without throwing in restricted contexts.
 * @returns {Storage | null}
 */
function resolveDefaultStorage() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Accessing localStorage can throw SecurityError in sandboxed frames / private mode.
  }
  return null;
}

export class PlayerPreferences {
  /**
   * @param {Storage | null | undefined} [storage] - Optional Storage override (useful for tests)
   */
  constructor(storage) {
    this._storage = storage === undefined ? resolveDefaultStorage() : storage;
    /** @type {Map<string, string>} */
    this._memory = new Map();
  }

  /**
   * @param {string} key
   * @returns {string | null}
   */
  _readRaw(key) {
    if (this._storage) {
      try {
        const val = this._storage.getItem(key);
        if (val !== null && val !== undefined) {
          this._memory.set(key, val);
          return val;
        }
        return null;
      } catch {
        // Fall through to in-memory cache when storage is inaccessible.
      }
    }
    return this._memory.has(key) ? this._memory.get(key) : null;
  }

  /**
   * @param {string} key
   * @param {string} value
   * @returns {boolean} True if persisted to backing storage
   */
  _writeRaw(key, value) {
    const str = String(value);
    this._memory.set(key, str);
    if (!this._storage) return false;
    try {
      this._storage.setItem(key, str);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param {string} key
   */
  _removeRaw(key) {
    this._memory.delete(key);
    if (!this._storage) return;
    try {
      this._storage.removeItem(key);
    } catch {
      // Ignore storage errors in private browsing / read-only contexts.
    }
  }

  // --------------------------------------------------------------------------
  // Playback & UI Settings
  // --------------------------------------------------------------------------

  getVolume() {
    const raw = this._readRaw(STORAGE_KEYS.VOLUME);
    if (raw === null) return DEFAULT_PREFERENCES.volume;
    return Math.round(clampFinite(raw, 0, 1, DEFAULT_PREFERENCES.volume) * 100) / 100;
  }

  setVolume(volume) {
    const clamped = Math.round(clampFinite(volume, 0, 1, DEFAULT_PREFERENCES.volume) * 100) / 100;
    this._writeRaw(STORAGE_KEYS.VOLUME, String(clamped));
    return clamped;
  }

  getMuted() {
    const raw = this._readRaw(STORAGE_KEYS.MUTED);
    if (raw === null) return DEFAULT_PREFERENCES.muted;
    return raw === 'true' || raw === '1';
  }

  setMuted(muted) {
    const bool = Boolean(muted);
    this._writeRaw(STORAGE_KEYS.MUTED, bool ? 'true' : 'false');
    return bool;
  }

  getPlaybackRate() {
    const raw = this._readRaw(STORAGE_KEYS.PLAYBACK_RATE);
    if (raw === null) return DEFAULT_PREFERENCES.playbackRate;
    return clampFinite(raw, 0.25, 4, DEFAULT_PREFERENCES.playbackRate);
  }

  setPlaybackRate(rate) {
    const clamped = clampFinite(rate, 0.25, 4, DEFAULT_PREFERENCES.playbackRate);
    this._writeRaw(STORAGE_KEYS.PLAYBACK_RATE, String(clamped));
    return clamped;
  }

  getAudioBoost() {
    const raw = this._readRaw(STORAGE_KEYS.AUDIO_BOOST);
    if (raw === null) return DEFAULT_PREFERENCES.audioBoost;
    return Math.round(clampFinite(raw, 100, 300, DEFAULT_PREFERENCES.audioBoost));
  }

  setAudioBoost(percent) {
    const clamped = Math.round(clampFinite(percent, 100, 300, DEFAULT_PREFERENCES.audioBoost));
    this._writeRaw(STORAGE_KEYS.AUDIO_BOOST, String(clamped));
    return clamped;
  }

  getSubtitleScale() {
    const raw = this._readRaw(STORAGE_KEYS.SUBTITLE_SCALE);
    if (raw === null) return DEFAULT_PREFERENCES.subtitleScale;
    return Math.round(clampFinite(raw, 0.5, 2.5, DEFAULT_PREFERENCES.subtitleScale) * 100) / 100;
  }

  setSubtitleScale(scale) {
    const clamped = Math.round(clampFinite(scale, 0.5, 2.5, DEFAULT_PREFERENCES.subtitleScale) * 100) / 100;
    this._writeRaw(STORAGE_KEYS.SUBTITLE_SCALE, String(clamped));
    return clamped;
  }

  hasCustomSubtitlePosition() {
    return this._readRaw(STORAGE_KEYS.SUBTITLE_POSITION) !== null;
  }

  getSubtitlePosition() {
    const raw = this._readRaw(STORAGE_KEYS.SUBTITLE_POSITION);
    if (raw === null) return DEFAULT_PREFERENCES.subtitlePosition;
    return Math.round(clampFinite(raw, 4, 40, DEFAULT_PREFERENCES.subtitlePosition));
  }

  /**
   * Persist subtitle bottom offset percent (`4..40`), or pass `null` to restore
   * responsive CSS defaults (`12%` windowed / `14%` fullscreen).
   * @param {number | null | undefined} percent
   * @returns {number}
   */
  setSubtitlePosition(percent) {
    if (percent === null || percent === undefined) {
      this._removeRaw(STORAGE_KEYS.SUBTITLE_POSITION);
      return DEFAULT_PREFERENCES.subtitlePosition;
    }
    const clamped = Math.round(clampFinite(percent, 4, 40, DEFAULT_PREFERENCES.subtitlePosition));
    this._writeRaw(STORAGE_KEYS.SUBTITLE_POSITION, String(clamped));
    return clamped;
  }

  getSubtitleDelayMs() {
    const raw = this._readRaw(STORAGE_KEYS.SUBTITLE_DELAY_MS);
    if (raw === null) return DEFAULT_PREFERENCES.subtitleDelayMs;
    return Math.round(clampFinite(raw, -5000, 5000, DEFAULT_PREFERENCES.subtitleDelayMs));
  }

  setSubtitleDelayMs(delayMs) {
    const clamped = Math.round(clampFinite(delayMs, -5000, 5000, DEFAULT_PREFERENCES.subtitleDelayMs));
    this._writeRaw(STORAGE_KEYS.SUBTITLE_DELAY_MS, String(clamped));
    return clamped;
  }

  resetSubtitleAndAudio() {
    this.setSubtitleScale(DEFAULT_PREFERENCES.subtitleScale);
    this.setSubtitlePosition(null);
    this.setSubtitleDelayMs(DEFAULT_PREFERENCES.subtitleDelayMs);
    this.setAudioBoost(DEFAULT_PREFERENCES.audioBoost);
    return this.loadAll();
  }

  loadAll() {
    return {
      volume: this.getVolume(),
      muted: this.getMuted(),
      playbackRate: this.getPlaybackRate(),
      audioBoost: this.getAudioBoost(),
      subtitleScale: this.getSubtitleScale(),
      subtitlePosition: this.getSubtitlePosition(),
      hasCustomSubtitlePosition: this.hasCustomSubtitlePosition(),
      subtitleDelayMs: this.getSubtitleDelayMs(),
    };
  }

  // --------------------------------------------------------------------------
  // Per-File Resume Positions (50-Entry LRU)
  // --------------------------------------------------------------------------

  /**
   * @returns {Array<[string, { t: number, d: number, u: number }]>}
   */
  _readResumeEntries() {
    const raw = this._readRaw(RESUME_STORAGE_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      const entries = [];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            Array.isArray(item)
            && typeof item[0] === 'string'
            && item[1]
            && Number.isFinite(item[1].t)
          ) {
            entries.push([
              item[0],
              {
                t: item[1].t,
                d: Number.isFinite(item[1].d) ? item[1].d : 0,
                u: Number.isFinite(item[1].u) ? item[1].u : 0,
              },
            ]);
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [key, val] of Object.entries(parsed)) {
          if (val && Number.isFinite(val.t)) {
            entries.push([
              key,
              {
                t: val.t,
                d: Number.isFinite(val.d) ? val.d : 0,
                u: Number.isFinite(val.u) ? val.u : 0,
              },
            ]);
          }
        }
      }
      return entries.slice(-MAX_RESUME_ENTRIES);
    } catch {
      return [];
    }
  }

  /**
   * @param {Array<[string, { t: number, d: number, u: number }]>} entries
   */
  _writeResumeEntries(entries) {
    let list = entries.slice(-MAX_RESUME_ENTRIES);
    if (this._writeRaw(RESUME_STORAGE_KEY, JSON.stringify(list))) {
      return true;
    }
    // Retry once with half the LRU entries if storage quota was exceeded.
    if (list.length > 1) {
      list = list.slice(Math.floor(list.length / 2));
      return this._writeRaw(RESUME_STORAGE_KEY, JSON.stringify(list));
    }
    return false;
  }

  /**
   * @param {string | { name?: string, size?: number, lastModified?: number } | null | undefined} fileOrKey
   * @returns {string | null}
   */
  _resolveResumeKey(fileOrKey) {
    if (typeof fileOrKey === 'string') {
      return fileOrKey.length > 0 ? fileOrKey : null;
    }
    return getFileResumeKey(fileOrKey);
  }

  /**
   * Look up a saved resume position in seconds (and touch its LRU recency).
   * @param {string | File | null | undefined} fileOrKey
   * @returns {number | null}
   */
  getResumePosition(fileOrKey) {
    const key = this._resolveResumeKey(fileOrKey);
    if (!key) return null;

    const entries = this._readResumeEntries();
    const idx = entries.findIndex(([k]) => k === key);
    if (idx === -1) return null;

    const [, entry] = entries[idx];
    if (!Number.isFinite(entry.t) || entry.t < RESUME_MIN_SECONDS) {
      return null;
    }
    if (entry.d > 0 && entry.t / entry.d > RESUME_MAX_RATIO) {
      return null;
    }

    // Touch LRU position (move to most-recent end).
    if (idx !== entries.length - 1) {
      entries.splice(idx, 1);
      entries.push([key, { ...entry, u: Date.now() }]);
      this._writeResumeEntries(entries);
    }

    return entry.t;
  }

  /**
   * Save per-file resume position. Skips (and clears any prior entry) when near
   * the start (`< 10s`) or near the end (`> 97%`). Caps history to 50 LRU entries.
   * @param {string | File | null | undefined} fileOrKey
   * @param {number} currentTime
   * @param {number} duration
   * @returns {boolean} True if a position was saved
   */
  saveResumePosition(fileOrKey, currentTime, duration) {
    const key = this._resolveResumeKey(fileOrKey);
    if (!key || !Number.isFinite(currentTime) || !Number.isFinite(duration) || duration <= 0) {
      return false;
    }

    const ratio = currentTime / duration;
    if (currentTime < RESUME_MIN_SECONDS || ratio > RESUME_MAX_RATIO) {
      this.clearResumePosition(key);
      return false;
    }

    const entries = this._readResumeEntries();
    const filtered = entries.filter(([k]) => k !== key);
    filtered.push([
      key,
      {
        t: Math.round(currentTime * 10) / 10,
        d: Math.round(duration * 10) / 10,
        u: Date.now(),
      },
    ]);

    this._writeResumeEntries(filtered);
    return true;
  }

  /**
   * Clear a saved resume entry for a specific file.
   * @param {string | File | null | undefined} fileOrKey
   */
  clearResumePosition(fileOrKey) {
    const key = this._resolveResumeKey(fileOrKey);
    if (!key) return;
    const entries = this._readResumeEntries();
    const filtered = entries.filter(([k]) => k !== key);
    if (filtered.length !== entries.length) {
      this._writeResumeEntries(filtered);
    }
  }

  /**
   * Return the number of currently stored resume entries.
   * @returns {number}
   */
  getResumeEntryCount() {
    return this._readResumeEntries().length;
  }
}

export function createPreferences(storage) {
  return new PlayerPreferences(storage);
}
