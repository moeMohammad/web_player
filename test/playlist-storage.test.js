import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PlaylistManager,
  REPEAT_MODE,
  extractFilesFromDataTransfer,
  matchSubtitleFilesToVideos,
  naturalCompare,
  partitionMediaFiles,
  readDirectoryHandle,
} from '../src/player/playlist.js';
import {
  FALLBACK_STORAGE_KEY,
  MAX_STORED_RECORDS,
  MediaStorage,
  buildMediaKey,
  createMediaStorage,
  isResumableRecord,
} from '../src/player/storage.js';

function fakeFile(name, { size = 1000, lastModified = 1700000000000, type = '', relativePath = '' } = {}) {
  const file = { name, size, lastModified, type };
  if (relativePath) {
    file._relativePath = relativePath;
  }
  return file;
}

// ============================================================================
// 1. naturalCompare
// ============================================================================

test('naturalCompare orders episodes naturally (S01E02 < S01E10, Ep 2 < Ep 10) with case-insensitive deterministic tie-breaking', () => {
  assert.ok(naturalCompare('Show.S01E02.mkv', 'Show.S01E10.mkv') < 0);
  assert.ok(naturalCompare('Show.S01E10.mkv', 'Show.S01E02.mkv') > 0);
  assert.ok(naturalCompare('Ep 2.mkv', 'Ep 10.mkv') < 0);
  assert.ok(naturalCompare('show.s01e01.mkv', 'SHOW.S01E02.mkv') < 0);
  assert.equal(naturalCompare('Same.mkv', 'Same.mkv'), 0);

  // Leading-zero tie-break is deterministic and antisymmetric
  const cmpLead = naturalCompare('Ep 1.mkv', 'Ep 01.mkv');
  assert.notEqual(cmpLead, 0);
  assert.equal(Math.sign(cmpLead), -Math.sign(naturalCompare('Ep 01.mkv', 'Ep 1.mkv')));

  // BigInt-safe huge numeric tokens
  assert.ok(
    naturalCompare('clip_9007199254740993.mp4', 'clip_9007199254740994.mp4') < 0,
  );

  // Accepts { name } objects and sorts shuffled season cleanly
  const unsorted = [
    { name: 'Anime - 10.mkv' },
    { name: 'Anime - 2.mkv' },
    { name: 'Anime - 100.mkv' },
    { name: 'Anime - 1.mkv' },
    { name: 'Anime - 11.mkv' },
    { name: 'anime - 3.mkv' },
  ];
  const sorted = [...unsorted].sort(naturalCompare).map((x) => x.name);
  assert.deepEqual(sorted, [
    'Anime - 1.mkv',
    'Anime - 2.mkv',
    'anime - 3.mkv',
    'Anime - 10.mkv',
    'Anime - 11.mkv',
    'Anime - 100.mkv',
  ]);
});

// ============================================================================
// 2. matchSubtitleFilesToVideos & partitionMediaFiles
// ============================================================================

test('matchSubtitleFilesToVideos handles exact stem, delimiter prefixes, Subs/<stem>/ folders, and single-video fallback', () => {
  const ep1 = fakeFile('Show.S01E01.mkv', { relativePath: 'Show/Show.S01E01.mkv' });
  const ep10 = fakeFile('Show.S01E10.mkv', { relativePath: 'Show/Show.S01E10.mkv' });
  const ep2 = fakeFile('Show.S01E02.mkv', { relativePath: 'Show/Show.S01E02.mkv' });

  const subExact = fakeFile('Show.S01E01.srt', { relativePath: 'Show/Show.S01E01.srt' });
  const subEn = fakeFile('Show.S01E01.en.srt', { relativePath: 'Show/Show.S01E01.en.srt' });
  const subForced = fakeFile('Show.S01E01.forced.ass', { relativePath: 'Show/Show.S01E01.forced.ass' });
  const subEp10 = fakeFile('Show.S01E10_jpn.vtt', { relativePath: 'Show/Show.S01E10_jpn.vtt' });
  const subFolder2 = fakeFile('2_English.srt', { relativePath: 'Show/Subs/Show.S01E02/2_English.srt' });
  const subFolder3 = fakeFile('3_Spanish.srt', { relativePath: 'Show/Subs/Show.S01E02/3_Spanish.srt' });
  const subUnrelated = fakeFile('RandomCommentary.srt', { relativePath: 'Show/RandomCommentary.srt' });

  const map = matchSubtitleFilesToVideos(
    [ep1, ep2, ep10],
    [subForced, subEn, subExact, subEp10, subFolder3, subFolder2, subUnrelated],
  );

  // Exact stem comes first, followed by natural order of language variants
  assert.deepEqual(
    map.get(ep1).map((s) => s.name),
    ['Show.S01E01.srt', 'Show.S01E01.en.srt', 'Show.S01E01.forced.ass'],
  );
  // Release-folder convention: Subs/<stem>/
  assert.deepEqual(
    map.get(ep2).map((s) => s.name),
    ['2_English.srt', '3_Spanish.srt'],
  );
  // Show.S01E10 matches ep10 ONLY (never false-matches ep1!)
  assert.deepEqual(map.get(ep10).map((s) => s.name), ['Show.S01E10_jpn.vtt']);

  // Non-delimiter prefix MUST NOT false-match (`Show.S01E1.mkv` vs `Show.S01E10.srt`)
  const v1 = fakeFile('Show.S01E1.mkv');
  const v10 = fakeFile('Show.S01E10.mkv');
  const s10 = fakeFile('Show.S01E10.srt');
  const strictMap = matchSubtitleFilesToVideos([v1, v10], [s10]);
  assert.deepEqual(strictMap.get(v1), []);
  assert.deepEqual(strictMap.get(v10), [s10]);

  // Directory affinity disambiguates identical filenames across Season 1 / Season 2
  const s1v = fakeFile('E01.mkv', { relativePath: 'Show/Season 1/E01.mkv' });
  const s2v = fakeFile('E01.mkv', { relativePath: 'Show/Season 2/E01.mkv' });
  const s1s = fakeFile('E01.srt', { relativePath: 'Show/Season 1/E01.srt' });
  const s2s = fakeFile('E01.srt', { relativePath: 'Show/Season 2/E01.srt' });
  const dirMap = matchSubtitleFilesToVideos([s1v, s2v], [s1s, s2s]);
  assert.deepEqual(dirMap.get(s1v), [s1s]);
  assert.deepEqual(dirMap.get(s2v), [s2s]);

  // Single-video unmatched fallback attaches arbitrary subtitle filename to lone video
  const loneVideo = fakeFile('Inception.2010.2160p.mkv');
  const looseSub = fakeFile('english.srt');
  const loneMap = matchSubtitleFilesToVideos([loneVideo], [looseSub]);
  assert.deepEqual(loneMap.get(loneVideo), [looseSub]);

  // partitionMediaFiles filters videos vs subtitles vs ignored files
  const part = partitionMediaFiles([
    fakeFile('movie.mkv'),
    fakeFile('clip.mp4'),
    fakeFile('subs.ass'),
    fakeFile('bluray.sup'),
    fakeFile('readme.txt'),
    fakeFile('poster.jpg'),
  ]);
  assert.deepEqual(part.videos.map((f) => f.name), ['movie.mkv', 'clip.mp4']);
  assert.deepEqual(part.subtitles.map((f) => f.name), ['subs.ass', 'bluray.sup']);
});

// ============================================================================
// 3. PlaylistManager (Shuffle, Repeat Off/One/All, Reorder, Next/Prev, Remove)
// ============================================================================

test('PlaylistManager handles natural sort, subtitle attachment, repeat modes (off/one/all), shuffle, reorder, and remove', () => {
  const pm = new PlaylistManager();
  let changeEvents = 0;
  const unsub = pm.onChange(() => { changeEvents += 1; });

  const f10 = fakeFile('Show.S01E10.mkv', { size: 100 });
  const f1 = fakeFile('Show.S01E01.mkv', { size: 101 });
  const f2 = fakeFile('Show.S01E02.mkv', { size: 102 });
  const f3 = fakeFile('Show.S01E03.mkv', { size: 103 });
  const sub2 = fakeFile('Show.S01E02.en.srt', { size: 50 });

  const added = pm.addItems([f10, f2, f1, f3], { subtitles: [sub2] });
  assert.equal(added.length, 4);
  assert.deepEqual(pm.getItems().map((it) => it.name), [
    'Show.S01E01.mkv',
    'Show.S01E02.mkv',
    'Show.S01E03.mkv',
    'Show.S01E10.mkv',
  ]);
  assert.equal(pm.getItems()[1].subtitleFiles.length, 1);
  assert.equal(pm.getItems()[1].subtitleFiles[0].name, 'Show.S01E02.en.srt');
  assert.equal(pm.getCurrentIndex(), 0);
  assert.equal(pm.getCurrent().name, 'Show.S01E01.mkv');

  // Deduplication merges new subtitle without adding duplicate video item
  const sub2Alt = fakeFile('Show.S01E02.forced.ass', { size: 40 });
  assert.equal(pm.addItems([f2], { subtitles: [sub2Alt] }).length, 0);
  assert.equal(pm.getLength(), 4);
  assert.equal(pm.getItems()[1].subtitleFiles.length, 2);

  // REPEAT_MODE.OFF: peek does not mutate; stops at boundaries
  assert.equal(pm.getRepeatMode(), REPEAT_MODE.OFF);
  assert.equal(pm.getPrevious(), null);
  assert.equal(pm.getNext().name, 'Show.S01E02.mkv');
  assert.equal(pm.getCurrentIndex(), 0); // pure peek

  assert.equal(pm.advanceNext().name, 'Show.S01E02.mkv');
  assert.equal(pm.advanceNext().name, 'Show.S01E03.mkv');
  assert.equal(pm.advanceNext().name, 'Show.S01E10.mkv');
  assert.equal(pm.getCurrentIndex(), 3);
  assert.equal(pm.advanceNext(), null); // end of queue in OFF mode
  assert.equal(pm.advancePrevious().name, 'Show.S01E03.mkv');

  // REPEAT_MODE.ALL: wraps forward & backward
  assert.equal(pm.cycleRepeatMode(), REPEAT_MODE.ALL);
  pm.setCurrentIndex(3);
  assert.equal(pm.advanceNext().name, 'Show.S01E01.mkv');
  assert.equal(pm.getCurrentIndex(), 0);
  assert.equal(pm.advancePrevious().name, 'Show.S01E10.mkv');
  assert.equal(pm.getCurrentIndex(), 3);

  // REPEAT_MODE.ONE: respectRepeatOne repeats current item; manual next still advances
  assert.equal(pm.cycleRepeatMode(), REPEAT_MODE.ONE);
  pm.setCurrentIndex(1);
  assert.equal(pm.getNext({ respectRepeatOne: true }).name, 'Show.S01E02.mkv');
  assert.equal(pm.advanceNext({ respectRepeatOne: true }).name, 'Show.S01E02.mkv');
  assert.equal(pm.getCurrentIndex(), 1);
  assert.equal(pm.advanceNext().name, 'Show.S01E03.mkv'); // manual next skips repeat-one
  assert.equal(pm.cycleRepeatMode(), REPEAT_MODE.OFF);

  // Shuffle: visits every track exactly once without duplicates, and previous retraces exact shuffle path
  pm.setCurrentIndex(0);
  assert.equal(pm.toggleShuffle(), true);
  assert.equal(pm.isShuffled(), true);

  const visited = [pm.getCurrent().name];
  for (let i = 0; i < 3; i++) {
    const nxt = pm.advanceNext();
    assert.ok(nxt);
    visited.push(nxt.name);
  }
  assert.equal(visited.length, 4);
  assert.equal(new Set(visited).size, 4);
  assert.equal(pm.advanceNext(), null); // OFF mode stops at end of shuffle

  // Previous walks backward along the exact shuffle sequence
  assert.equal(pm.advancePrevious().name, visited[2]);
  assert.equal(pm.advancePrevious().name, visited[1]);
  assert.equal(pm.advancePrevious().name, visited[0]);
  assert.equal(pm.advancePrevious(), null);
  assert.equal(pm.toggleShuffle(), false);

  // Reorder (`moveItem`) preserves active playback pointer
  pm.setCurrentIndex(1); // Show.S01E02.mkv
  const activeBefore = pm.getCurrent();
  assert.equal(pm.moveItem(1, 3), true);
  assert.equal(pm.getCurrent(), activeBefore);
  assert.equal(pm.getCurrentIndex(), 3);
  assert.equal(pm.moveItem(0, 2), true);
  assert.equal(pm.getCurrent(), activeBefore);
  assert.equal(pm.moveItem(2, 2), false);
  assert.equal(pm.moveItem(-1, 2), false);

  // Remove (`removeAt`) updates currentIndex safely
  pm.setCurrentIndex(2);
  const keptActive = pm.getCurrent();
  assert.ok(pm.removeAt(0)); // remove before active -> currentIndex shifts 2 -> 1
  assert.equal(pm.getCurrentIndex(), 1);
  assert.equal(pm.getCurrent(), keptActive);

  assert.ok(pm.removeAt(1)); // remove active item -> clamps cleanly
  assert.equal(pm.getCurrentIndex(), 1);
  assert.equal(pm.removeAt(99), null);

  // Clear & unsubscribe
  const prevChanges = changeEvents;
  pm.clear();
  assert.equal(pm.getLength(), 0);
  assert.equal(pm.getCurrentIndex(), -1);
  assert.equal(pm.getCurrent(), null);
  assert.ok(changeEvents > prevChanges);

  unsub();
  const afterUnsub = changeEvents;
  pm.addItems([f1]);
  assert.equal(changeEvents, afterUnsub);
});

test('extractFilesFromDataTransfer and readDirectoryHandle recursively walk multi-batch nested folders', async () => {
  // Simulate Chrome's multi-batch readEntries() + nested Subs directory
  const epFile = fakeFile('Ep01.mkv');
  const subFile = fakeFile('Ep01.en.srt');

  const subDirEntry = {
    isFile: false,
    isDirectory: true,
    fullPath: '/Season 1/Subs',
    createReader() {
      let called = 0;
      return {
        readEntries(onSuccess) {
          called += 1;
          if (called === 1) {
            onSuccess([{ isFile: true, isDirectory: false, fullPath: '/Season 1/Subs/Ep01.en.srt', file: (ok) => ok(subFile) }]);
          } else {
            onSuccess([]);
          }
        },
      };
    },
  };

  const rootDirEntry = {
    isFile: false,
    isDirectory: true,
    fullPath: '/Season 1',
    createReader() {
      let batch = 0;
      return {
        readEntries(onSuccess) {
          batch += 1;
          if (batch === 1) {
            onSuccess([{ isFile: true, isDirectory: false, fullPath: '/Season 1/Ep01.mkv', file: (ok) => ok(epFile) }]);
          } else if (batch === 2) {
            onSuccess([subDirEntry]);
          } else {
            onSuccess([]);
          }
        },
      };
    },
  };

  const extracted = await extractFilesFromDataTransfer({
    items: [{ kind: 'file', webkitGetAsEntry: () => rootDirEntry }],
    files: [],
  });
  assert.deepEqual(extracted.map((f) => f.name), ['Ep01.mkv', 'Ep01.en.srt']);
  assert.equal(extracted[0]._relativePath, 'Season 1/Ep01.mkv');
  assert.equal(extracted[1]._relativePath, 'Season 1/Subs/Ep01.en.srt');

  // File System Access API readDirectoryHandle
  const handleFile1 = fakeFile('Movie.mkv');
  const handleSub1 = fakeFile('Movie.srt');
  const mockDirHandle = {
    name: 'Library',
    async *entries() {
      yield ['Movie.mkv', { kind: 'file', getFile: async () => handleFile1 }];
      yield [
        'Subs',
        {
          kind: 'directory',
          async *entries() {
            yield ['Movie.srt', { kind: 'file', getFile: async () => handleSub1 }];
          },
        },
      ];
    },
  };
  const fromHandle = await readDirectoryHandle(mockDirHandle);
  assert.deepEqual(fromHandle.map((f) => f.name), ['Movie.mkv', 'Movie.srt']);
  assert.equal(fromHandle[0]._relativePath, 'Library/Movie.mkv');
  assert.equal(fromHandle[1]._relativePath, 'Library/Subs/Movie.srt');
});

// ============================================================================
// 4. MediaStorage (LRU 100-Cap, Partial Merge, <10s / >97% Resumable, Quota Fallback)
// ============================================================================

function createMockLocalStorage({ maxBytes = Infinity, failOnThumb = false } = {}) {
  const store = new Map();
  let setCalls = 0;
  return {
    store,
    get setCalls() { return setCalls; },
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      setCalls += 1;
      const str = String(value);
      if (failOnThumb && str.includes('data:image/jpeg')) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      if (str.length > maxBytes) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      store.set(key, str);
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

test('buildMediaKey and isResumableRecord enforce deterministic keys and <10s / >97% resume thresholds', () => {
  assert.equal(buildMediaKey(null), null);
  assert.equal(buildMediaKey(''), null);
  assert.equal(buildMediaKey({ name: '', size: 0 }), null);
  assert.equal(buildMediaKey('custom-key'), 'custom-key');
  assert.equal(
    buildMediaKey({ name: 'Movie.mkv', size: 123456, lastModified: 1700000001 }),
    'Movie.mkv|123456|1700000001',
  );

  // < 10s -> not resumable
  assert.equal(isResumableRecord({ position: 0, duration: 100 }), false);
  assert.equal(isResumableRecord({ position: 9.9, duration: 100 }), false);
  // 10s .. 97% -> resumable
  assert.equal(isResumableRecord({ position: 10, duration: 100 }), true);
  assert.equal(isResumableRecord({ position: 50, duration: 100 }), true);
  assert.equal(isResumableRecord({ position: 97, duration: 100 }), true);
  // > 97% -> not resumable (completed)
  assert.equal(isResumableRecord({ position: 97.1, duration: 100 }), false);
  assert.equal(isResumableRecord({ position: 100, duration: 100 }), false);
  // Unknown duration with position >= 10 -> resumable
  assert.equal(isResumableRecord({ position: 15, duration: 0 }), true);
  assert.equal(isResumableRecord(null), false);
});

test('MediaStorage supports partial merge, enforces 100-entry LRU cap, and handles quota thumbnail-strip retry & hydration', async () => {
  assert.equal(MAX_STORED_RECORDS, 100);

  // 1. Partial merge preserves untouched fields (thumbnail, tracks, delay, duration)
  const lsNormal = createMockLocalStorage();
  const storage = createMediaStorage({ indexedDB: null, localStorage: lsNormal });
  const movie = fakeFile('Dune.2021.mkv', { size: 5_000_000, lastModified: 1700000000 });

  await storage.saveResume(movie, {
    position: 120.34,
    duration: 9300,
    audioTrackId: 2,
    subtitleTrackId: 'mkv-4',
    subtitleDelayMs: -150,
    thumbnailDataUrl: 'data:image/jpeg;base64,AAAA',
    updatedAt: 1000,
  });

  // Partial position-only update must preserve all previously stored fields
  const merged = await storage.saveResume(movie, { position: 345.67, updatedAt: 2000 });
  assert.equal(merged.position, 345.7);
  assert.equal(merged.duration, 9300);
  assert.equal(merged.audioTrackId, 2);
  assert.equal(merged.subtitleTrackId, 'mkv-4');
  assert.equal(merged.subtitleDelayMs, -150);
  assert.equal(merged.thumbnailDataUrl, 'data:image/jpeg;base64,AAAA');

  // Verify persistence hydrated cleanly in a new MediaStorage instance
  const rehydrated = new MediaStorage({ indexedDB: null, localStorage: lsNormal });
  const loaded = await rehydrated.getResume(movie);
  assert.equal(loaded.position, 345.7);
  assert.equal(loaded.thumbnailDataUrl, 'data:image/jpeg;base64,AAAA');
  assert.equal(await rehydrated.deleteResume(movie), true);
  assert.equal(await rehydrated.getResume(movie), null);

  // 2. Enforce exact 100-entry LRU cap (evicts oldest by updatedAt)
  const lruStorage = new MediaStorage({ indexedDB: null, localStorage: createMockLocalStorage() });
  for (let i = 1; i <= 105; i++) {
    await lruStorage.saveResume(
      fakeFile(`Ep${i}.mkv`, { size: 1000 + i, lastModified: 100 }),
      { position: 42, duration: 1200, updatedAt: i * 1000 },
    );
  }

  const allRecent = await lruStorage.listRecent(200);
  assert.equal(allRecent.length, 100);
  // Ordered newest-first: Ep105 down to Ep6; Ep1..Ep5 evicted
  assert.equal(allRecent[0].name, 'Ep105.mkv');
  assert.equal(allRecent[99].name, 'Ep6.mkv');
  assert.equal(await lruStorage.getResume(fakeFile('Ep1.mkv', { size: 1001, lastModified: 100 })), null);
  assert.equal(await lruStorage.getResume(fakeFile('Ep5.mkv', { size: 1005, lastModified: 100 })), null);
  assert.ok(await lruStorage.getResume(fakeFile('Ep6.mkv', { size: 1006, lastModified: 100 })));

  // 3. QuotaExceededError triggers thumbnail-strip retry cleanly
  const lsQuotaThumb = createMockLocalStorage({ failOnThumb: true });
  const quotaStorage = new MediaStorage({ indexedDB: null, localStorage: lsQuotaThumb });
  await quotaStorage.saveResume(movie, {
    position: 88,
    duration: 500,
    thumbnailDataUrl: 'data:image/jpeg;base64,HUGE_PAYLOAD',
    updatedAt: 5000,
  });
  // First setItem threw on thumbnail -> retried with stripped thumbnailDataUrl: null
  assert.equal(lsQuotaThumb.setCalls, 2);
  const persisted = JSON.parse(lsQuotaThumb.getItem(FALLBACK_STORAGE_KEY));
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].position, 88);
  assert.equal(persisted[0].thumbnailDataUrl, null);

  // 3b. Extreme tight quota triggers half-entries retry cleanly when full stripped JSON exceeds maxBytes
  const lsTinyQuota = createMockLocalStorage({ maxBytes: 750 });
  const tinyStorage = new MediaStorage({ indexedDB: null, localStorage: lsTinyQuota });
  for (let i = 1; i <= 4; i++) {
    await tinyStorage.saveResume(
      fakeFile(`Clip${i}.mkv`, { size: 500 + i, lastModified: 100 }),
      { position: 30, duration: 200, thumbnailDataUrl: 'data:image/jpeg;base64,XYZ', updatedAt: i * 1000 },
    );
  }
  const trimmed = JSON.parse(lsTinyQuota.getItem(FALLBACK_STORAGE_KEY));
  assert.ok(trimmed.length >= 1 && trimmed.length < 4, `Expected half-trimmed persistence, got ${trimmed.length}`);
  assert.equal(trimmed[0].name, 'Clip4.mkv');
  assert.equal(trimmed[0].thumbnailDataUrl, null);

  // 4. IndexedDB open failure seamlessly falls back to localStorage/in-memory
  const lsFallback = createMockLocalStorage();
  const brokenIdb = {
    open() {
      const req = {};
      queueMicrotask(() => req.onerror?.());
      return req;
    },
  };
  const idbFallbackStorage = new MediaStorage({ indexedDB: brokenIdb, localStorage: lsFallback });
  await idbFallbackStorage.saveResume(movie, { position: 25, duration: 300, updatedAt: 9000 });
  const hit = await idbFallbackStorage.getResume(movie);
  assert.equal(hit.position, 25);

  await idbFallbackStorage.clearAll();
  assert.equal(await idbFallbackStorage.getResume(movie), null);
  assert.equal(lsFallback.getItem(FALLBACK_STORAGE_KEY), null);
  idbFallbackStorage.close();
});
