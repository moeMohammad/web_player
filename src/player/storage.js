/**
 * Rich IndexedDB playback resume & recent media library storage with automatic
 * `localStorage` / in-memory fallback for private browsing and Node.js tests.
 *
 * Pure ESM with zero DOM dependencies.
 */

export const DB_NAME = 'web-player-db';
export const DB_VERSION = 1;
export const STORE_NAME = 'resume';
export const MAX_STORED_RECORDS = 100;
export const FALLBACK_STORAGE_KEY = 'lmp.idbResumeRecords';
export const RESUME_MIN_SECONDS = 10;
export const RESUME_MAX_RATIO = 0.97;

/**
 * Build a deterministic storage key for a File-like object or existing key string.
 * Format: `name|size|lastModified`.
 *
 * @param {string | { name?: string, size?: number, lastModified?: number } | null | undefined} fileOrKey
 * @returns {string | null}
 */
export function buildMediaKey(fileOrKey) {
  if (typeof fileOrKey === 'string') {
    return fileOrKey.length > 0 ? fileOrKey : null;
  }
  if (!fileOrKey || typeof fileOrKey !== 'object') {
    return null;
  }
  const name = typeof fileOrKey.name === 'string' ? fileOrKey.name : '';
  const size = Number.isFinite(fileOrKey.size) ? Math.max(0, Math.floor(fileOrKey.size)) : 0;
  const lastModified = Number.isFinite(fileOrKey.lastModified)
    ? Math.floor(fileOrKey.lastModified)
    : 0;
  if (!name && size === 0) {
    return null;
  }
  return `${name}|${size}|${lastModified}`;
}

/**
 * Determine whether a saved record has a meaningful mid-file resume timestamp
 * (`>= 10s` and `<= 97%` of duration when duration is known).
 *
 * @param {{ position?: number, duration?: number } | null | undefined} record
 * @returns {boolean}
 */
export function isResumableRecord(record) {
  if (!record || !Number.isFinite(record.position)) return false;
  if (record.position < RESUME_MIN_SECONDS) return false;
  if (Number.isFinite(record.duration) && record.duration > 0) {
    return record.position / record.duration <= RESUME_MAX_RATIO;
  }
  return true;
}

/**
 * Normalize a resume record into a clean plain object safe for IndexedDB / JSON.
 *
 * @param {string} key
 * @param {Partial<Record<string, any>>} incoming
 * @param {Record<string, any> | null} [existing]
 * @param {{ name?: string, size?: number, lastModified?: number } | null} [fileMeta]
 */
function normalizeRecord(key, incoming = {}, existing = null, fileMeta = null) {
  const prev = existing || {};
  const parts = key.split('|');

  const name = typeof incoming.name === 'string' && incoming.name
    ? incoming.name
    : (typeof fileMeta?.name === 'string' && fileMeta.name)
      || (typeof prev.name === 'string' && prev.name)
      || parts[0]
      || 'Unknown Media';

  const size = Number.isFinite(incoming.size)
    ? Math.max(0, Math.floor(incoming.size))
    : Number.isFinite(fileMeta?.size)
      ? Math.max(0, Math.floor(fileMeta.size))
      : Number.isFinite(prev.size)
        ? prev.size
        : Number(parts[1]) || 0;

  const lastModified = Number.isFinite(incoming.lastModified)
    ? Math.floor(incoming.lastModified)
    : Number.isFinite(fileMeta?.lastModified)
      ? Math.floor(fileMeta.lastModified)
      : Number.isFinite(prev.lastModified)
        ? prev.lastModified
        : Number(parts[2]) || 0;

  const rawPos = incoming.position !== undefined ? incoming.position : prev.position;
  const position = Number.isFinite(rawPos) && rawPos >= 0
    ? Math.round(rawPos * 10) / 10
    : 0;

  const rawDur = incoming.duration !== undefined ? incoming.duration : prev.duration;
  const duration = Number.isFinite(rawDur) && rawDur >= 0
    ? Math.round(rawDur * 10) / 10
    : 0;

  const audioTrackId = incoming.audioTrackId !== undefined
    ? (Number.isFinite(incoming.audioTrackId) ? incoming.audioTrackId : null)
    : (Number.isFinite(prev.audioTrackId) ? prev.audioTrackId : null);

  const subtitleTrackId = incoming.subtitleTrackId !== undefined
    ? (incoming.subtitleTrackId === null ? null : String(incoming.subtitleTrackId))
    : (prev.subtitleTrackId !== undefined ? prev.subtitleTrackId : null);

  const rawDelay = incoming.subtitleDelayMs !== undefined
    ? incoming.subtitleDelayMs
    : prev.subtitleDelayMs;
  const subtitleDelayMs = Number.isFinite(rawDelay) ? Math.round(rawDelay) : 0;

  const thumbnailDataUrl = incoming.thumbnailDataUrl !== undefined
    ? (typeof incoming.thumbnailDataUrl === 'string' && incoming.thumbnailDataUrl.length > 0
      ? incoming.thumbnailDataUrl
      : null)
    : (typeof prev.thumbnailDataUrl === 'string' ? prev.thumbnailDataUrl : null);

  const updatedAt = Number.isFinite(incoming.updatedAt)
    ? Math.floor(incoming.updatedAt)
    : Date.now();

  return {
    key,
    name,
    size,
    lastModified,
    position,
    duration,
    audioTrackId,
    subtitleTrackId,
    subtitleDelayMs,
    thumbnailDataUrl,
    updatedAt,
  };
}

/**
 * Safely resolve `globalThis.localStorage` without throwing in sandboxed/private modes.
 * @returns {Storage | null}
 */
function resolveLocalStorage() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Restricted storage access
  }
  return null;
}

/**
 * Safely resolve `globalThis.indexedDB`.
 * @returns {IDBFactory | null}
 */
function resolveIndexedDB() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
      return globalThis.indexedDB;
    }
  } catch {
    // Restricted storage access
  }
  return null;
}

export class MediaStorage {
  /**
   * @param {{
   *   dbName?: string,
   *   maxEntries?: number,
   *   indexedDB?: IDBFactory | null,
   *   localStorage?: Storage | null,
   * }} [options]
   */
  constructor(options = {}) {
    this._dbName = options.dbName || DB_NAME;
    this._maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0
      ? Math.floor(options.maxEntries)
      : MAX_STORED_RECORDS;
    this._idbFactory = options.indexedDB === undefined ? resolveIndexedDB() : options.indexedDB;
    this._localStorage = options.localStorage === undefined
      ? resolveLocalStorage()
      : options.localStorage;

    /** @type {IDBDatabase | null} */
    this._db = null;
    /** @type {Promise<IDBDatabase | null> | null} */
    this._openPromise = null;
    this._useFallback = !this._idbFactory;
    /** @type {Map<string, any>} */
    this._memory = new Map();
    this._fallbackHydrated = false;
  }

  /**
   * Open IndexedDB lazily, falling back seamlessly to `localStorage` + in-memory Map
   * whenever IndexedDB is unavailable or blocked.
   * @returns {Promise<IDBDatabase | null>}
   */
  async _getDb() {
    if (this._useFallback) {
      this._hydrateFallback();
      return null;
    }
    if (this._db) return this._db;
    if (this._openPromise) return this._openPromise;

    this._openPromise = new Promise((resolve) => {
      try {
        const req = this._idbFactory.open(this._dbName, DB_VERSION);

        req.onupgradeneeded = () => {
          try {
            const db = req.result;
            let store;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            } else {
              store = req.transaction.objectStore(STORE_NAME);
            }
            if (!store.indexNames.contains('updatedAt')) {
              store.createIndex('updatedAt', 'updatedAt', { unique: false });
            }
          } catch {
            // Upgrade error handled via onerror/fallback
          }
        };

        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            try { db.close(); } catch { /* noop */ }
            if (this._db === db) this._db = null;
          };
          this._db = db;
          resolve(db);
        };

        req.onerror = () => {
          this._useFallback = true;
          this._hydrateFallback();
          resolve(null);
        };

        req.onblocked = () => {
          this._useFallback = true;
          this._hydrateFallback();
          resolve(null);
        };
      } catch {
        this._useFallback = true;
        this._hydrateFallback();
        resolve(null);
      }
    }).finally(() => {
      this._openPromise = null;
    });

    return this._openPromise;
  }

  _hydrateFallback() {
    if (this._fallbackHydrated) return;
    this._fallbackHydrated = true;
    if (!this._localStorage) return;

    try {
      const raw = this._localStorage.getItem(FALLBACK_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (item && typeof item.key === 'string' && item.key.length > 0) {
          this._memory.set(item.key, normalizeRecord(item.key, item));
        }
      }
    } catch {
      // Ignore corrupt fallback JSON
    }
  }

  _persistFallback() {
    if (!this._localStorage) return;
    const sorted = Array.from(this._memory.values())
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, this._maxEntries);

    this._memory.clear();
    for (const item of sorted) {
      this._memory.set(item.key, item);
    }

    try {
      this._localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(sorted));
      return;
    } catch {
      // Retry without heavy thumbnails if localStorage quota was exceeded.
    }

    try {
      const stripped = sorted.map((r) => ({ ...r, thumbnailDataUrl: null }));
      this._localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(stripped));
      return;
    } catch {
      // Retry with half the entries on very tight storage quotas.
    }

    try {
      const half = sorted
        .slice(0, Math.max(1, Math.floor(sorted.length / 2)))
        .map((r) => ({ ...r, thumbnailDataUrl: null }));
      this._localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(half));
    } catch {
      // Keep in-memory state only.
    }
  }

  /**
   * Retrieve a stored resume record for a File or key.
   * @param {string | File | { name?: string, size?: number, lastModified?: number } | null | undefined} fileOrKey
   * @returns {Promise<any | null>}
   */
  async getResume(fileOrKey) {
    const key = buildMediaKey(fileOrKey);
    if (!key) return null;

    const db = await this._getDb();
    if (!db) {
      const hit = this._memory.get(key);
      return hit ? { ...hit } : null;
    }

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result ? { ...req.result } : null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  /**
   * Upsert a rich resume record and enforce the LRU cap (default 100 items).
   * Preserves previously saved fields (such as `thumbnailDataUrl`) when omitted.
   *
   * @param {string | File | { name?: string, size?: number, lastModified?: number } | null | undefined} fileOrKey
   * @param {Partial<{
   *   name: string,
   *   size: number,
   *   lastModified: number,
   *   position: number,
   *   duration: number,
   *   audioTrackId: number | null,
   *   subtitleTrackId: string | null,
   *   subtitleDelayMs: number,
   *   thumbnailDataUrl: string | null,
   *   updatedAt: number,
   * }>} record
   * @returns {Promise<any | null>}
   */
  async saveResume(fileOrKey, record = {}) {
    const key = buildMediaKey(fileOrKey);
    if (!key) return null;

    const fileMeta = typeof fileOrKey === 'object' && fileOrKey !== null ? fileOrKey : null;
    const existing = await this.getResume(key);
    const normalized = normalizeRecord(key, record, existing, fileMeta);

    const db = await this._getDb();
    if (!db) {
      this._memory.set(key, normalized);
      this._enforceMemoryLru();
      this._persistFallback();
      return { ...normalized };
    }

    const written = await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(normalized);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });

    if (!written) {
      // Fallback safely to memory/localStorage if IndexedDB write fails (e.g. quota/closed).
      this._memory.set(key, normalized);
      this._enforceMemoryLru();
      this._persistFallback();
      return { ...normalized };
    }

    await this._pruneIdbLru(db);
    return { ...normalized };
  }

  _enforceMemoryLru() {
    if (this._memory.size <= this._maxEntries) return;
    const sorted = Array.from(this._memory.values())
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, this._maxEntries);
    this._memory.clear();
    for (const rec of sorted) {
      this._memory.set(rec.key, rec);
    }
  }

  /**
   * Prune oldest records by `updatedAt` when the IndexedDB store exceeds `_maxEntries`.
   * @param {IDBDatabase} db
   */
  async _pruneIdbLru(db) {
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const countReq = store.count();

        countReq.onsuccess = () => {
          const excess = (countReq.result || 0) - this._maxEntries;
          if (excess <= 0) {
            return;
          }
          let deleted = 0;
          const idx = store.index('updatedAt');
          const cursorReq = idx.openCursor(null, 'next');
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor || deleted >= excess) return;
            cursor.delete();
            deleted += 1;
            cursor.continue();
          };
        };

        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  /**
   * List most recently played media records ordered newest-first.
   * @param {number} [limit=12]
   * @returns {Promise<any[]>}
   */
  async listRecent(limit = 12) {
    const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 12;
    const db = await this._getDb();

    if (!db) {
      return Array.from(this._memory.values())
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, cap)
        .map((item) => ({ ...item }));
    }

    return new Promise((resolve) => {
      try {
        const results = [];
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const idx = store.index('updatedAt');
        const req = idx.openCursor(null, 'prev');

        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor || results.length >= cap) {
            resolve(results);
            return;
          }
          results.push({ ...cursor.value });
          cursor.continue();
        };
        req.onerror = () => resolve(results);
      } catch {
        resolve([]);
      }
    });
  }

  /**
   * Delete a single resume entry by key or File object.
   * @param {string | File | { name?: string, size?: number, lastModified?: number } | null | undefined} fileOrKey
   * @returns {Promise<boolean>}
   */
  async deleteResume(fileOrKey) {
    const key = buildMediaKey(fileOrKey);
    if (!key) return false;

    const db = await this._getDb();
    if (!db) {
      const existed = this._memory.delete(key);
      if (existed) this._persistFallback();
      return existed;
    }

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }

  /**
   * Clear all stored resume & recent library records.
   * @returns {Promise<void>}
   */
  async clearAll() {
    this._memory.clear();
    if (this._localStorage) {
      try {
        this._localStorage.removeItem(FALLBACK_STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
    }

    const db = await this._getDb();
    if (!db) return;

    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  /**
   * Close any open IndexedDB connection.
   */
  close() {
    if (this._db) {
      try {
        this._db.close();
      } catch {
        // Ignore
      }
      this._db = null;
    }
  }
}

/**
 * Factory helper for `MediaStorage`.
 * @param {ConstructorParameters<typeof MediaStorage>[0]} [options]
 * @returns {MediaStorage}
 */
export function createMediaStorage(options) {
  return new MediaStorage(options);
}
