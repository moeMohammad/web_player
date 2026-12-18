/**
 * Playlist queue manager, natural episode sorting, automatic sibling subtitle
 * matching, and recursive folder/DataTransfer file extraction.
 *
 * Pure ESM with zero DOM dependencies so every algorithm is unit-testable in Node.
 */

import {
  isSupportedSubtitleFileName,
  isSupportedVideoFileName,
} from '../contracts.js';

export const REPEAT_MODE = Object.freeze({
  OFF: 'off',
  ONE: 'one',
  ALL: 'all',
});

const SUBTITLE_DELIMITERS = new Set(['.', '_', '-', ' ', '[', '(', '{']);
const MAX_RECURSION_DEPTH = 10;
const MAX_EXTRACTED_FILES = 4000;

let nextPlaylistItemSeq = 1;

// ============================================================================
// Natural Episode Sorting
// ============================================================================

/**
 * Tokenize a string into alternating non-digit and digit chunks.
 * @param {string} str
 * @returns {Array<{ isNum: boolean, raw: string, lower: string, value: bigint }>}
 */
function tokenizeNatural(str) {
  const tokens = [];
  const regex = /(\d+|\D+)/g;
  let match;
  while ((match = regex.exec(str)) !== null) {
    const raw = match[0];
    const first = raw.charCodeAt(0);
    const isNum = first >= 48 && first <= 57;
    tokens.push({
      isNum,
      raw,
      lower: isNum ? raw : raw.toLowerCase(),
      value: isNum ? BigInt(raw) : 0n,
    });
  }
  return tokens;
}

/**
 * Case-insensitive natural numeric comparator for episodes & filenames.
 * Ensures `S01E02` < `S01E10` and `Ep 2` < `Ep 10`.
 *
 * @param {string | { name?: string } | null | undefined} a
 * @param {string | { name?: string } | null | undefined} b
 * @returns {number}
 */
export function naturalCompare(a, b) {
  const strA = typeof a === 'string' ? a : (typeof a?.name === 'string' ? a.name : '');
  const strB = typeof b === 'string' ? b : (typeof b?.name === 'string' ? b.name : '');

  if (strA === strB) return 0;

  const tokensA = tokenizeNatural(strA);
  const tokensB = tokenizeNatural(strB);
  const len = Math.min(tokensA.length, tokensB.length);

  for (let i = 0; i < len; i += 1) {
    const ta = tokensA[i];
    const tb = tokensB[i];

    if (ta.isNum && tb.isNum) {
      if (ta.value !== tb.value) {
        return ta.value < tb.value ? -1 : 1;
      }
      continue;
    }

    if (ta.lower !== tb.lower) {
      return ta.lower < tb.lower ? -1 : 1;
    }
  }

  if (tokensA.length !== tokensB.length) {
    return tokensA.length - tokensB.length;
  }

  // Deterministic tie-break on leading zeros or casing.
  for (let i = 0; i < len; i += 1) {
    const ta = tokensA[i];
    const tb = tokensB[i];
    if (ta.isNum && tb.isNum && ta.raw.length !== tb.raw.length) {
      return ta.raw.length - tb.raw.length;
    }
    if (ta.raw !== tb.raw) {
      return ta.raw < tb.raw ? -1 : 1;
    }
  }

  return 0;
}

// ============================================================================
// Automatic Sibling Subtitle Matching (mpv / IINA / VLC style)
// ============================================================================

/**
 * Extract lowercase basename without its final extension.
 * @param {string} name
 * @returns {string}
 */
function getBaseStem(name) {
  if (!name || typeof name !== 'string') return '';
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const fileOnly = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = fileOnly.lastIndexOf('.');
  return (dot > 0 ? fileOnly.slice(0, dot) : fileOnly).toLowerCase();
}

/**
 * Extract normalized lowercase directory segments from a File's relative path if available.
 * @param {any} file
 * @returns {string[]}
 */
function getRelativeDirParts(file) {
  const rel = typeof file?._relativePath === 'string' && file._relativePath
    ? file._relativePath
    : (typeof file?.webkitRelativePath === 'string' ? file.webkitRelativePath : '');
  if (!rel) return [];
  const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  // Drop the filename itself.
  parts.pop();
  return parts.map((p) => p.toLowerCase());
}

/**
 * Match companion external subtitle files (`.srt/.vtt/.ass/.ssa/.sup`) to videos
 * by exact basename or basename-prefix (e.g. `Show.S01E01.en.srt` -> `Show.S01E01.mkv`),
 * supporting `Subs/<videoStem>/*.srt` release folder conventions too.
 *
 * When a single video is provided, any unmatched subtitles are also attached to it
 * (matching single-movie + `english.srt` drag-and-drop ergonomics).
 *
 * @template {{ name?: string }} V
 * @template {{ name?: string }} S
 * @param {V[]} videos
 * @param {S[]} subtitles
 * @returns {Map<V, S[]>}
 */
export function matchSubtitleFilesToVideos(videos, subtitles) {
  /** @type {Map<V, S[]>} */
  const matched = new Map();
  const videoList = Array.isArray(videos) ? videos.filter(Boolean) : [];
  const subList = Array.isArray(subtitles) ? subtitles.filter(Boolean) : [];

  for (const video of videoList) {
    matched.set(video, []);
  }

  if (videoList.length === 0 || subList.length === 0) {
    return matched;
  }

  const videoMeta = videoList.map((video) => {
    const stem = getBaseStem(video.name || '');
    const dirParts = getRelativeDirParts(video);
    return {
      video,
      stem,
      dirPath: dirParts.join('/'),
    };
  });

  /** @type {S[]} */
  const unmatched = [];

  for (const sub of subList) {
    const subStem = getBaseStem(sub.name || '');
    const subDirs = getRelativeDirParts(sub);
    const subDirPath = subDirs.join('/');
    const parentFolder = subDirs.length > 0 ? subDirs[subDirs.length - 1] : '';

    let bestVideo = null;
    let bestScore = -1;

    for (const vm of videoMeta) {
      if (!vm.stem) continue;

      let matchQuality = 0;
      if (subStem === vm.stem) {
        // Exact basename match (e.g. Movie.mkv + Movie.srt)
        matchQuality = 1000 + vm.stem.length;
      } else if (
        subStem.startsWith(vm.stem)
        && subStem.length > vm.stem.length
        && SUBTITLE_DELIMITERS.has(subStem[vm.stem.length])
      ) {
        // Basename prefix + delimiter (e.g. Show.S01E01.en.forced.ass)
        matchQuality = 600 + vm.stem.length;
      } else if (parentFolder && parentFolder === vm.stem) {
        // Release-folder convention: Subs/<VideoStem>/2_English.srt
        matchQuality = 400 + vm.stem.length;
      }

      if (matchQuality <= 0) continue;

      // Directory affinity bonus when relative paths are available.
      if (vm.dirPath && subDirPath) {
        if (vm.dirPath === subDirPath) {
          matchQuality += 200;
        } else if (subDirPath.startsWith(`${vm.dirPath}/`)) {
          matchQuality += 100;
        } else {
          // Different sibling folder — still allow if unique, but lower score.
          matchQuality -= 150;
        }
      }

      if (matchQuality > bestScore) {
        bestScore = matchQuality;
        bestVideo = vm.video;
      }
    }

    if (bestVideo && bestScore > 0) {
      matched.get(bestVideo).push(sub);
    } else {
      unmatched.push(sub);
    }
  }

  // Single-video ergonomics: attach all remaining dropped subtitles to the lone video.
  if (videoList.length === 1 && unmatched.length > 0) {
    matched.get(videoList[0]).push(...unmatched);
  }

  // Sort matched subtitles per video (exact stem match first, then natural order).
  for (const vm of videoMeta) {
    const list = matched.get(vm.video);
    if (list && list.length > 1) {
      list.sort((a, b) => {
        const aExact = getBaseStem(a.name || '') === vm.stem ? 0 : 1;
        const bExact = getBaseStem(b.name || '') === vm.stem ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return naturalCompare(a.name || '', b.name || '');
      });
    }
  }

  return matched;
}

// ============================================================================
// Recursive Folder & DataTransfer Readers
// ============================================================================

/**
 * Safely annotate a File with its relative folder path without mutating read-only
 * `webkitRelativePath`.
 * @param {File} file
 * @param {string} relPath
 * @returns {File}
 */
function tagRelativePath(file, relPath) {
  if (!file || !relPath) return file;
  try {
    Object.defineProperty(file, '_relativePath', {
      value: relPath.replace(/^\/+/, ''),
      configurable: true,
      enumerable: false,
      writable: true,
    });
  } catch {
    // Ignore frozen/sealed File instances.
  }
  return file;
}

/**
 * Recursively read all files inside a File System Access API `FileSystemDirectoryHandle`.
 *
 * @param {FileSystemDirectoryHandle | null | undefined} dirHandle
 * @param {{ maxDepth?: number, maxFiles?: number }} [options]
 * @returns {Promise<File[]>}
 */
export async function readDirectoryHandle(dirHandle, options = {}) {
  const files = [];
  if (!dirHandle || typeof dirHandle.entries !== 'function') {
    return files;
  }

  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : MAX_RECURSION_DEPTH;
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : MAX_EXTRACTED_FILES;

  /**
   * @param {FileSystemDirectoryHandle} handle
   * @param {string} prefix
   * @param {number} depth
   */
  const walk = async (handle, prefix, depth) => {
    if (depth > maxDepth || files.length >= maxFiles) return;

    try {
      for await (const [name, entry] of handle.entries()) {
        if (files.length >= maxFiles) break;
        if (!entry) continue;

        const relPath = prefix ? `${prefix}/${name}` : name;
        if (entry.kind === 'file' && typeof entry.getFile === 'function') {
          try {
            const file = await entry.getFile();
            if (file) {
              tagRelativePath(file, relPath);
              try {
                Object.defineProperty(file, '_fileHandle', {
                  value: entry,
                  configurable: true,
                  enumerable: false,
                  writable: true,
                });
              } catch { /* noop */ }
              files.push(file);
            }
          } catch {
            // Skip unreadable individual files cleanly.
          }
        } else if (entry.kind === 'directory' && depth < maxDepth) {
          await walk(entry, relPath, depth + 1);
        }
      }
    } catch {
      // Skip unreadable directories cleanly.
    }
  };

  await walk(dirHandle, dirHandle.name || '', 0);
  return files;
}

/**
 * Recursively read a WebKit `FileSystemEntry` (file or directory from drag-and-drop).
 * Calls `readEntries()` repeatedly until empty (Chrome returns max 100 per batch).
 *
 * @param {any} entry
 * @param {File[]} out
 * @param {number} depth
 * @param {number} maxDepth
 * @param {number} maxFiles
 */
async function readWebkitEntry(entry, out, depth, maxDepth, maxFiles) {
  if (!entry || depth > maxDepth || out.length >= maxFiles) return;

  if (entry.isFile && typeof entry.file === 'function') {
    await new Promise((resolve) => {
      entry.file(
        (file) => {
          if (file) {
            if (typeof entry.fullPath === 'string' && entry.fullPath) {
              tagRelativePath(file, entry.fullPath);
            }
            out.push(file);
          }
          resolve();
        },
        () => resolve(),
      );
    });
    return;
  }

  if (entry.isDirectory && typeof entry.createReader === 'function' && depth < maxDepth) {
    const reader = entry.createReader();
    const readBatch = () => new Promise((resolve) => {
      try {
        reader.readEntries(
          (entries) => resolve(Array.isArray(entries) ? entries : []),
          () => resolve([]),
        );
      } catch {
        resolve([]);
      }
    });

    while (out.length < maxFiles) {
      const batch = await readBatch();
      if (batch.length === 0) break;
      for (const child of batch) {
        if (out.length >= maxFiles) break;
        await readWebkitEntry(child, out, depth + 1, maxDepth, maxFiles);
      }
    }
  }
}

/**
 * Extract all dropped files from a `DataTransfer`, recursively descending into
 * dropped folders via `webkitGetAsEntry()` (Chrome / Firefox / Safari).
 *
 * CRITICAL: Snapshots `DataTransferItem` entries synchronously BEFORE awaiting
 * because browsers clear `DataTransfer` once the `drop` event handler yields.
 *
 * @param {DataTransfer | null | undefined} dataTransfer
 * @param {{ maxDepth?: number, maxFiles?: number }} [options]
 * @returns {Promise<File[]>}
 */
export async function extractFilesFromDataTransfer(dataTransfer, options = {}) {
  if (!dataTransfer) return [];

  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : MAX_RECURSION_DEPTH;
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : MAX_EXTRACTED_FILES;

  // Snapshot synchronously before any `await`!
  const fallbackFiles = dataTransfer.files ? Array.from(dataTransfer.files) : [];
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];

  const entries = [];
  const directFiles = [];
  for (const item of items) {
    if (!item || (item.kind && item.kind !== 'file')) continue;
    if (typeof item.webkitGetAsEntry === 'function') {
      try {
        const entry = item.webkitGetAsEntry();
        if (entry) {
          entries.push(entry);
          continue;
        }
      } catch {
        // Fall through to getAsFile()
      }
    }
    if (typeof item.getAsFile === 'function') {
      const f = item.getAsFile();
      if (f) directFiles.push(f);
    }
  }

  if (entries.length === 0) {
    return directFiles.length > 0 ? directFiles : fallbackFiles;
  }

  const out = [...directFiles];
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    await readWebkitEntry(entry, out, 0, maxDepth, maxFiles);
  }

  return out.length > 0 ? out : fallbackFiles;
}

// ============================================================================
// PlaylistManager
// ============================================================================

/**
 * Build a dedupe fingerprint for a File or PlaylistItem.
 * @param {any} item
 * @returns {string}
 */
function itemFingerprint(item) {
  const f = item?.file || item;
  const name = typeof f?.name === 'string' ? f.name : (item?.name || '');
  const size = Number.isFinite(f?.size) ? f.size : (Number.isFinite(item?.size) ? item.size : 0);
  const lm = Number.isFinite(f?.lastModified) ? f.lastModified : 0;
  return `${name}|${size}|${lm}`;
}

export class PlaylistManager {
  /**
   * @param {{ repeatMode?: 'off' | 'one' | 'all', shuffled?: boolean }} [options]
   */
  constructor(options = {}) {
    /** @type {import('../contracts.js').PlaylistItem[]} */
    this._items = [];
    this._currentIndex = -1;
    this._repeatMode = Object.values(REPEAT_MODE).includes(options.repeatMode)
      ? options.repeatMode
      : REPEAT_MODE.OFF;
    this._shuffled = Boolean(options.shuffled);
    /** @type {number[]} */
    this._shuffleOrder = [];
    /** @type {Set<() => void>} */
    this._listeners = new Set();
  }

  /**
   * Subscribe to playlist queue / cursor / mode mutations.
   * @param {() => void} listener
   * @returns {() => void}
   */
  onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit() {
    for (const fn of this._listeners) {
      try {
        fn();
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  _rebuildShuffleOrder() {
    const n = this._items.length;
    const indices = [];
    for (let i = 0; i < n; i += 1) {
      if (i !== this._currentIndex) indices.push(i);
    }
    // Fisher-Yates shuffle
    for (let i = indices.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = indices[i];
      indices[i] = indices[j];
      indices[j] = tmp;
    }
    if (this._currentIndex >= 0 && this._currentIndex < n) {
      this._shuffleOrder = [this._currentIndex, ...indices];
    } else {
      this._shuffleOrder = indices;
    }
  }

  /**
   * Add video files or PlaylistItems to the queue with optional natural sorting
   * and automatic sibling subtitle matching.
   *
   * @param {Array<File | import('../contracts.js').PlaylistItem>} filesOrItems
   * @param {{ subtitles?: File[], sort?: boolean, replace?: boolean }} [options]
   * @returns {import('../contracts.js').PlaylistItem[]}
   */
  addItems(filesOrItems, options = {}) {
    const list = Array.isArray(filesOrItems) ? filesOrItems.filter(Boolean) : [];
    const subtitles = Array.isArray(options.subtitles) ? options.subtitles.filter(Boolean) : [];
    const sort = options.sort !== false;
    const replace = Boolean(options.replace);

    if (replace) {
      this._items = [];
      this._currentIndex = -1;
    }

    // Separate File inputs vs pre-built PlaylistItem objects.
    const rawItems = list.map((entry) => {
      if (entry && typeof entry === 'object' && 'id' in entry && 'addedAt' in entry) {
        return {
          ...entry,
          subtitleFiles: Array.isArray(entry.subtitleFiles) ? [...entry.subtitleFiles] : [],
        };
      }
      const file = /** @type {File} */ (entry);
      return {
        id: `pl-${nextPlaylistItemSeq++}`,
        name: typeof file.name === 'string' ? file.name : 'Untitled Media',
        size: Number.isFinite(file.size) ? file.size : 0,
        type: typeof file.type === 'string' ? file.type : '',
        duration: null,
        file,
        fileHandle: /** @type {any} */ (file)._fileHandle || null,
        addedAt: Date.now(),
        lastPositionSec: 0,
        completed: false,
        thumbnailUrl: null,
        subtitleFiles: [],
      };
    });

    if (sort && rawItems.length > 1) {
      rawItems.sort((a, b) => naturalCompare(a.name, b.name));
    }

    // Match companion subtitle files to newly added video items.
    if (subtitles.length > 0 && rawItems.length > 0) {
      const matchTargets = rawItems.map((it) => it.file || it);
      const map = matchSubtitleFilesToVideos(matchTargets, subtitles);
      for (let i = 0; i < rawItems.length; i += 1) {
        const subs = map.get(matchTargets[i]);
        if (subs && subs.length > 0) {
          rawItems[i].subtitleFiles.push(...subs);
        }
      }
    }

    const existingByFp = new Map();
    for (const existing of this._items) {
      existingByFp.set(itemFingerprint(existing), existing);
    }

    const added = [];
    for (const item of rawItems) {
      const fp = itemFingerprint(item);
      const dup = existingByFp.get(fp);
      if (dup) {
        // Merge any newly dropped companion subtitles without duplicating the episode.
        if (item.subtitleFiles.length > 0) {
          const existingSubNames = new Set((dup.subtitleFiles || []).map((s) => s.name));
          for (const s of item.subtitleFiles) {
            if (!existingSubNames.has(s.name)) {
              dup.subtitleFiles.push(s);
              existingSubNames.add(s.name);
            }
          }
        }
        continue;
      }
      this._items.push(item);
      existingByFp.set(fp, item);
      added.push(item);
    }

    if (this._currentIndex === -1 && this._items.length > 0) {
      this._currentIndex = 0;
    }

    if (this._shuffled) {
      this._rebuildShuffleOrder();
    }

    this._emit();
    return added;
  }

  /**
   * Remove item at `index`, keeping `currentIndex` consistent.
   * @param {number} index
   * @returns {import('../contracts.js').PlaylistItem | null}
   */
  removeAt(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this._items.length) {
      return null;
    }
    const [removed] = this._items.splice(index, 1);

    if (this._items.length === 0) {
      this._currentIndex = -1;
    } else if (index < this._currentIndex) {
      this._currentIndex -= 1;
    } else if (index === this._currentIndex) {
      this._currentIndex = Math.min(this._currentIndex, this._items.length - 1);
    }

    if (this._shuffled) {
      this._rebuildShuffleOrder();
    }

    this._emit();
    return removed || null;
  }

  /**
   * Move an item from `fromIndex` to `toIndex`, preserving active playback pointer.
   * @param {number} fromIndex
   * @param {number} toIndex
   * @returns {boolean}
   */
  moveItem(fromIndex, toIndex) {
    const n = this._items.length;
    if (
      !Number.isInteger(fromIndex)
      || !Number.isInteger(toIndex)
      || fromIndex < 0
      || fromIndex >= n
      || toIndex < 0
      || toIndex >= n
      || fromIndex === toIndex
    ) {
      return false;
    }

    const activeItem = this.getCurrent();
    const [moved] = this._items.splice(fromIndex, 1);
    this._items.splice(toIndex, 0, moved);

    if (activeItem) {
      this._currentIndex = this._items.indexOf(activeItem);
    }

    if (this._shuffled) {
      this._rebuildShuffleOrder();
    }

    this._emit();
    return true;
  }

  clear() {
    this._items = [];
    this._currentIndex = -1;
    this._shuffleOrder = [];
    this._emit();
  }

  getItems() {
    return [...this._items];
  }

  getLength() {
    return this._items.length;
  }

  getCurrentIndex() {
    return this._currentIndex;
  }

  getCurrent() {
    if (this._currentIndex < 0 || this._currentIndex >= this._items.length) {
      return null;
    }
    return this._items[this._currentIndex];
  }

  /**
   * Move playback pointer to `index`.
   * @param {number} index
   * @returns {import('../contracts.js').PlaylistItem | null}
   */
  setCurrentIndex(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this._items.length) {
      return null;
    }
    this._currentIndex = index;
    if (this._shuffled && !this._shuffleOrder.includes(index)) {
      this._rebuildShuffleOrder();
    }
    this._emit();
    return this._items[index];
  }

  /**
   * Compute the next index without mutating state.
   * @param {{ respectRepeatOne?: boolean, wrap?: boolean }} [opts]
   * @returns {number} `-1` if no next item exists
   */
  _computeNextIndex({ respectRepeatOne = false, wrap = false } = {}) {
    const n = this._items.length;
    if (n === 0) return -1;

    if (respectRepeatOne && this._repeatMode === REPEAT_MODE.ONE && this._currentIndex >= 0) {
      return this._currentIndex;
    }

    const allowWrap = wrap || this._repeatMode === REPEAT_MODE.ALL;

    if (this._shuffled) {
      if (this._shuffleOrder.length !== n) {
        this._rebuildShuffleOrder();
      }
      const pos = this._shuffleOrder.indexOf(this._currentIndex);
      if (pos === -1) return this._shuffleOrder[0] ?? -1;
      if (pos + 1 < this._shuffleOrder.length) {
        return this._shuffleOrder[pos + 1];
      }
      return allowWrap ? this._shuffleOrder[0] : -1;
    }

    if (this._currentIndex + 1 < n) {
      return this._currentIndex + 1;
    }
    return allowWrap ? 0 : -1;
  }

  /**
   * Compute the previous index without mutating state.
   * @param {{ wrap?: boolean }} [opts]
   * @returns {number} `-1` if no previous item exists
   */
  _computePrevIndex({ wrap = false } = {}) {
    const n = this._items.length;
    if (n === 0) return -1;

    const allowWrap = wrap || this._repeatMode === REPEAT_MODE.ALL;

    if (this._shuffled) {
      if (this._shuffleOrder.length !== n) {
        this._rebuildShuffleOrder();
      }
      const pos = this._shuffleOrder.indexOf(this._currentIndex);
      if (pos > 0) return this._shuffleOrder[pos - 1];
      return allowWrap ? this._shuffleOrder[this._shuffleOrder.length - 1] : -1;
    }

    if (this._currentIndex > 0) {
      return this._currentIndex - 1;
    }
    return allowWrap ? n - 1 : -1;
  }

  /**
   * Return the next playlist item (pure peek — does not mutate `currentIndex`).
   * @param {{ respectRepeatOne?: boolean, wrap?: boolean }} [opts]
   * @returns {import('../contracts.js').PlaylistItem | null}
   */
  getNext(opts = {}) {
    const idx = this._computeNextIndex(opts);
    return idx >= 0 ? this._items[idx] : null;
  }

  /**
   * Return the previous playlist item (pure peek — does not mutate `currentIndex`).
   * @param {{ wrap?: boolean }} [opts]
   * @returns {import('../contracts.js').PlaylistItem | null}
   */
  getPrevious(opts = {}) {
    const idx = this._computePrevIndex(opts);
    return idx >= 0 ? this._items[idx] : null;
  }

  /**
   * Advance `currentIndex` to the next item and return it, or `null` if at end.
   * @param {{ respectRepeatOne?: boolean, wrap?: boolean }} [opts]
   * @returns {import('../contracts.js').PlaylistItem | null}
   */
  advanceNext(opts = {}) {
    const idx = this._computeNextIndex(opts);
    if (idx < 0) return null;
    this._currentIndex = idx;
    this._emit();
    return this._items[idx];
  }

  /**
   * Move `currentIndex` to the previous item and return it, or `null` if at start.
   * @param {{ wrap?: boolean }} [opts]
   * @returns {import('../contracts.js').PlaylistItem | null}
   */
  advancePrevious(opts = {}) {
    const idx = this._computePrevIndex(opts);
    if (idx < 0) return null;
    this._currentIndex = idx;
    this._emit();
    return this._items[idx];
  }

  /**
   * Set repeat mode (`'off' | 'one' | 'all'`).
   * @param {'off' | 'one' | 'all'} mode
   * @returns {'off' | 'one' | 'all'}
   */
  setRepeatMode(mode) {
    if (!Object.values(REPEAT_MODE).includes(mode)) {
      return this._repeatMode;
    }
    this._repeatMode = mode;
    this._emit();
    return this._repeatMode;
  }

  cycleRepeatMode() {
    const order = [REPEAT_MODE.OFF, REPEAT_MODE.ALL, REPEAT_MODE.ONE];
    const next = order[(order.indexOf(this._repeatMode) + 1) % order.length];
    return this.setRepeatMode(next);
  }

  getRepeatMode() {
    return this._repeatMode;
  }

  /**
   * Toggle shuffle mode.
   * @returns {boolean}
   */
  toggleShuffle() {
    return this.setShuffle(!this._shuffled);
  }

  /**
   * @param {boolean} enabled
   * @returns {boolean}
   */
  setShuffle(enabled) {
    this._shuffled = Boolean(enabled);
    if (this._shuffled) {
      this._rebuildShuffleOrder();
    } else {
      this._shuffleOrder = [];
    }
    this._emit();
    return this._shuffled;
  }

  isShuffled() {
    return this._shuffled;
  }

  /**
   * Update metadata (duration, progress, thumbnail, subtitles) on a queued item.
   * @param {number | string} indexOrId
   * @param {Partial<import('../contracts.js').PlaylistItem>} patch
   */
  updateItemMeta(indexOrId, patch) {
    if (!patch || typeof patch !== 'object') return;
    const item = typeof indexOrId === 'number'
      ? this._items[indexOrId]
      : this._items.find((it) => it.id === indexOrId);
    if (!item) return;
    Object.assign(item, patch);
    this._emit();
  }
}

/**
 * Filter a raw File list into videos and external subtitles using contract helpers.
 * @param {File[]} files
 * @returns {{ videos: File[], subtitles: File[] }}
 */
export function partitionMediaFiles(files) {
  const videos = [];
  const subtitles = [];
  for (const file of files || []) {
    if (!file || typeof file.name !== 'string') continue;
    if (isSupportedSubtitleFileName(file.name)) {
      subtitles.push(file);
    } else if (
      isSupportedVideoFileName(file.name)
      || (typeof file.type === 'string' && file.type.startsWith('video/'))
    ) {
      videos.push(file);
    }
  }
  return { videos, subtitles };
}
