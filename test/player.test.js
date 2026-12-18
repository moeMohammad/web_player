import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clamp,
  findActiveChapter,
  findBufferedEndForTime,
  formatBytes,
  formatDelayMs,
  formatTime,
  shouldIgnoreKeyboardEvent,
} from '../src/player/player.js';
import {
  classifyDroppedFiles,
  dataTransferHasFiles,
} from '../src/main.js';
import {
  DEFAULT_PREFERENCES,
  MAX_RESUME_ENTRIES,
  PlayerPreferences,
  RESUME_STORAGE_KEY,
  getFileResumeKey,
} from '../src/player/preferences.js';
import {
  AUDIO_BOOST_MAX,
  AUDIO_BOOST_MIN,
  AudioBooster,
  clampBoostPercent,
} from '../src/player/audio-boost.js';

// ============================================================================
// 1. Time, Buffer, Chapter & Formatting Helpers
// ============================================================================

test('formatTime handles NaN, Infinity, negative, minutes, and H:MM:SS hours', () => {
  assert.equal(formatTime(NaN), '0:00');
  assert.equal(formatTime(Infinity), '0:00');
  assert.equal(formatTime(-Infinity), '0:00');
  assert.equal(formatTime(-5), '0:00');
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(9.9), '0:09');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(3600), '1:00:00');
  assert.equal(formatTime(3661.8), '1:01:01');
  assert.equal(formatTime(36000 + 125), '10:02:05');

  assert.equal(formatDelayMs(0), '0 ms');
  assert.equal(formatDelayMs(150), '+150 ms');
  assert.equal(formatDelayMs(-200), '-200 ms');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(clamp(NaN, 0, 10), 0);
  assert.equal(clamp(25, 0, 10), 10);
});

test('findBufferedEndForTime resolves exact containing disjoint range and minor MSE lead-in offset', () => {
  const mkRanges = (pairs) => ({
    length: pairs.length,
    start: (i) => pairs[i][0],
    end: (i) => pairs[i][1],
  });

  // Disjoint ranges after MSE seek
  const disjoint = mkRanges([[0, 12.5], [120, 165.4], [300, 340]]);
  assert.equal(findBufferedEndForTime(disjoint, 6), 12.5);
  assert.equal(findBufferedEndForTime(disjoint, 125), 165.4);
  assert.equal(findBufferedEndForTime(disjoint, 310), 340);
  assert.equal(findBufferedEndForTime(disjoint, 50), 0);

  // Minor MSE keyframe lead-in offset (range starts at 0.04s when currentTime is 0)
  const leadIn = mkRanges([[0.04, 18.2]]);
  assert.equal(findBufferedEndForTime(leadIn, 0), 18.2);

  // Null / empty / invalid time guards
  assert.equal(findBufferedEndForTime(null, 10), 0);
  assert.equal(findBufferedEndForTime(mkRanges([]), 10), 0);
  assert.equal(findBufferedEndForTime(disjoint, NaN), 0);
  assert.equal(findBufferedEndForTime(disjoint, -1), 0);

  // findActiveChapter
  const chapters = [
    { title: 'Intro', startTime: 0 },
    { title: 'Part 1', startTime: 30, endTime: 90 },
    { title: 'Credits', startTime: 90 },
  ];
  assert.equal(findActiveChapter(chapters, 15)?.title, 'Intro');
  assert.equal(findActiveChapter(chapters, 30)?.title, 'Part 1');
  assert.equal(findActiveChapter(chapters, 95)?.title, 'Credits');
  assert.equal(findActiveChapter([], 10), null);
});

// ============================================================================
// 2. Keyboard Shortcut Safety (`shouldIgnoreKeyboardEvent`)
// ============================================================================

test('shouldIgnoreKeyboardEvent ignores browser modifier combos, text inputs, selects, and focused buttons/ranges', () => {
  // Browser modifier combos MUST be ignored so Ctrl+F / Ctrl+C / Cmd+R / Alt+Left still work
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'f', ctrlKey: true }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'c', ctrlKey: true }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'r', metaKey: true }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'ArrowLeft', altKey: true }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: ' ', defaultPrevented: true }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'k', isComposing: true }), true);

  // Editable targets MUST be ignored
  assert.equal(shouldIgnoreKeyboardEvent({ key: ' ', target: { tagName: 'INPUT', type: 'text' } }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'm', target: { tagName: 'INPUT', type: 'search' } }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'f', target: { tagName: 'TEXTAREA' } }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'k', target: { tagName: 'DIV', isContentEditable: true } }), true);

  // <select> ignores playback keys except Escape
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'ArrowDown', target: { tagName: 'SELECT' } }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'Escape', target: { tagName: 'SELECT' } }), false);

  // <input type="range"> keeps native Arrow/Home/End navigation, but lets global M / Space work
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'ArrowRight', target: { tagName: 'INPUT', type: 'range' } }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'm', target: { tagName: 'INPUT', type: 'range' } }), false);

  // <button> ignores Space/Enter to avoid double-triggering native click + global handler
  assert.equal(shouldIgnoreKeyboardEvent({ key: ' ', target: { tagName: 'BUTTON' } }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'Enter', target: { tagName: 'BUTTON' } }), true);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'f', target: { tagName: 'BUTTON' } }), false);

  // Normal playback shortcuts on player/body are handled
  assert.equal(shouldIgnoreKeyboardEvent({ key: ' ', target: { tagName: 'DIV' } }), false);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'f', target: { tagName: 'BODY' } }), false);
  assert.equal(shouldIgnoreKeyboardEvent({ key: 'ArrowRight', target: { tagName: 'VIDEO' } }), false);
});

// ============================================================================
// 3. Multi-File Drag-and-Drop Classification (`classifyDroppedFiles`)
// ============================================================================

test('classifyDroppedFiles pairs videos with external subtitles and separates unsupported files', () => {
  const files = [
    { name: 'movie.mkv', type: '' },
    { name: 'movie.en.srt', type: 'text/plain' },
    { name: 'movie.jp.ass', type: '' },
    { name: 'movie.pgs.sup', type: 'application/octet-stream' },
    { name: 'custom-stream.bin', type: 'video/mp4' },
    { name: 'readme.pdf', type: 'application/pdf' },
  ];

  const { videos, subtitles, unsupported } = classifyDroppedFiles(files);
  assert.deepEqual(videos.map((f) => f.name), ['movie.mkv', 'custom-stream.bin']);
  assert.deepEqual(subtitles.map((f) => f.name), ['movie.en.srt', 'movie.jp.ass', 'movie.pgs.sup']);
  assert.deepEqual(unsupported.map((f) => f.name), ['readme.pdf']);

  assert.deepEqual(classifyDroppedFiles(null), { videos: [], subtitles: [], unsupported: [] });
  assert.equal(dataTransferHasFiles({ types: ['Files'] }), true);
  assert.equal(dataTransferHasFiles({ types: ['text/plain'], files: [] }), false);
  assert.equal(dataTransferHasFiles(null), false);
});

// ============================================================================
// 4. PlayerPreferences (Storage Fallback, 50-Entry LRU, <10s / >97% Skip)
// ============================================================================

test('PlayerPreferences falls back to in-memory storage on SecurityError/QuotaExceededError and clamps values', () => {
  // Storage that throws SecurityError on every read/write (e.g. restricted sandbox / private mode)
  const brokenStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); },
  };

  const prefs = new PlayerPreferences(brokenStorage);
  assert.equal(prefs.getVolume(), DEFAULT_PREFERENCES.volume);
  assert.equal(prefs.setVolume(1.8), 1);
  assert.equal(prefs.getVolume(), 1);
  assert.equal(prefs.setVolume(0.45), 0.45);
  assert.equal(prefs.getVolume(), 0.45);

  assert.equal(prefs.setAudioBoost(500), 300);
  assert.equal(prefs.getAudioBoost(), 300);
  assert.equal(prefs.setAudioBoost(50), 100);

  assert.equal(prefs.setSubtitleDelayMs(99999), 5000);
  assert.equal(prefs.setSubtitleDelayMs(-99999), -5000);

  assert.equal(prefs.hasCustomSubtitlePosition(), false);
  assert.equal(prefs.setSubtitlePosition(24), 24);
  assert.equal(prefs.hasCustomSubtitlePosition(), true);
  assert.equal(prefs.setSubtitlePosition(null), DEFAULT_PREFERENCES.subtitlePosition);
  assert.equal(prefs.hasCustomSubtitlePosition(), false);
});

test('PlayerPreferences enforces 50-entry resume LRU, <10s / >97% skip & clear, and quota half-trim retry', () => {
  const backing = new Map();
  let failOnceOnLargeResume = false;
  const mockStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => {
      if (failOnceOnLargeResume && k === RESUME_STORAGE_KEY) {
        failOnceOnLargeResume = false;
        throw new Error('QuotaExceededError');
      }
      backing.set(k, String(v));
    },
    removeItem: (k) => { backing.delete(k); },
  };

  const prefs = new PlayerPreferences(mockStorage);
  const fileA = { name: 'ep01.mkv', size: 123456, lastModified: 1700000000 };
  assert.equal(getFileResumeKey(fileA), 'ep01.mkv|123456|1700000000');

  // < 10s skipped
  assert.equal(prefs.saveResumePosition(fileA, 9.9, 1000), false);
  assert.equal(prefs.getResumePosition(fileA), null);

  // Valid mid-file save
  assert.equal(prefs.saveResumePosition(fileA, 120.44, 1000), true);
  assert.equal(prefs.getResumePosition(fileA), 120.4);

  // > 97% skipped AND clears prior saved entry!
  assert.equal(prefs.saveResumePosition(fileA, 975, 1000), false);
  assert.equal(prefs.getResumePosition(fileA), null);

  // 50-entry LRU cap + touch recency on getResumePosition
  for (let i = 0; i < MAX_RESUME_ENTRIES; i++) {
    prefs.saveResumePosition({ name: `video-${i}.mkv`, size: 1000 + i, lastModified: i }, 60, 600);
  }
  assert.equal(prefs.getResumeEntryCount(), MAX_RESUME_ENTRIES);

  // Touch video-0 so it moves to MRU and video-1 becomes oldest LRU
  assert.equal(prefs.getResumePosition({ name: 'video-0.mkv', size: 1000, lastModified: 0 }), 60);

  // Adding entry 51 evicts video-1 (NOT video-0!)
  prefs.saveResumePosition({ name: 'video-50.mkv', size: 1050, lastModified: 50 }, 90, 600);
  assert.equal(prefs.getResumeEntryCount(), MAX_RESUME_ENTRIES);
  assert.equal(prefs.getResumePosition({ name: 'video-0.mkv', size: 1000, lastModified: 0 }), 60);
  assert.equal(prefs.getResumePosition({ name: 'video-1.mkv', size: 1001, lastModified: 1 }), null);

  // Quota retry half-trims entries when storage throws QuotaExceededError once
  failOnceOnLargeResume = true;
  prefs.saveResumePosition({ name: 'video-51.mkv', size: 1051, lastModified: 51 }, 120, 600);
  assert.equal(prefs.getResumeEntryCount(), Math.ceil(MAX_RESUME_ENTRIES / 2));
  assert.equal(prefs.getResumePosition({ name: 'video-51.mkv', size: 1051, lastModified: 51 }), 120);
});

// ============================================================================
// 5. AudioBooster (Lazy Web Audio Graph Initialization Strictly > 100%)
// ============================================================================

test('AudioBooster stays completely lazy at 100%, builds graph only >100%, ramps gain/compressor, and cleans up', async () => {
  assert.equal(clampBoostPercent(50), AUDIO_BOOST_MIN);
  assert.equal(clampBoostPercent(450), AUDIO_BOOST_MAX);
  assert.equal(clampBoostPercent(NaN), AUDIO_BOOST_MIN);

  let createdContexts = 0;
  let lastCtx = null;

  function makeParam(initial = 0) {
    return {
      value: initial,
      ramps: [],
      setTargetAtTime(target, now, tc) {
        this.value = target;
        this.ramps.push({ target, now, tc });
      },
    };
  }

  class FakeAudioContext {
    constructor() {
      createdContexts += 1;
      this.state = 'suspended';
      this.currentTime = 1.25;
      this.destination = { kind: 'destination' };
      this.connections = [];
      this.closed = false;
      this.resumed = 0;
      lastCtx = this;
    }
    createMediaElementSource(video) {
      this.sourceNode = {
        video,
        disconnected: false,
        connect: (dst) => this.connections.push(['source', dst]),
        disconnect: () => { this.sourceNode.disconnected = true; },
      };
      return this.sourceNode;
    }
    createGain() {
      this.gainNode = {
        gain: makeParam(1),
        disconnected: false,
        connect: (dst) => this.connections.push(['gain', dst]),
        disconnect: () => { this.gainNode.disconnected = true; },
      };
      return this.gainNode;
    }
    createDynamicsCompressor() {
      this.compressorNode = {
        threshold: makeParam(0),
        knee: makeParam(0),
        ratio: makeParam(1),
        attack: makeParam(0),
        release: makeParam(0),
        disconnected: false,
        connect: (dst) => this.connections.push(['compressor', dst]),
        disconnect: () => { this.compressorNode.disconnected = true; },
      };
      return this.compressorNode;
    }
    async resume() {
      this.resumed += 1;
      this.state = 'running';
    }
    async close() {
      this.closed = true;
      this.state = 'closed';
    }
  }

  const fakeVideo = { tagName: 'VIDEO' };
  const booster = new AudioBooster(fakeVideo, { AudioContextCtor: FakeAudioContext });

  // Staying at 100% MUST NOT create AudioContext (zero-overhead native audio pipeline!)
  const r100 = booster.setBoostPercent(100);
  assert.deepEqual(r100, { boostPercent: 100, gain: 1, active: false, supported: true });
  assert.equal(createdContexts, 0);
  assert.equal(booster.isGraphInitialized(), false);
  assert.equal(await booster.resumeIfNeeded(), false);

  // Boosting > 100% (220%) lazily initializes AudioContext + Gain + DynamicsCompressor
  const r220 = booster.setBoostPercent(220);
  assert.deepEqual(r220, { boostPercent: 220, gain: 2.2, active: true, supported: true });
  assert.equal(createdContexts, 1);
  assert.equal(booster.isGraphInitialized(), true);
  assert.equal(lastCtx.gainNode.gain.value, 2.2);
  assert.equal(lastCtx.compressorNode.threshold.value, -6);
  assert.equal(lastCtx.compressorNode.ratio.value, 8);
  assert.equal(lastCtx.connections.length, 3); // source -> gain -> compressor -> destination

  // Dialing back down to 100% keeps graph alive at unity 1.0x gain & 1:1 compressor ratio
  const rBack100 = booster.setBoostPercent(100);
  assert.equal(rBack100.active, false);
  assert.equal(lastCtx.gainNode.gain.value, 1);
  assert.equal(lastCtx.compressorNode.ratio.value, 1);

  // Resumes Safari/iOS 'interrupted' state cleanly
  lastCtx.state = 'interrupted';
  assert.equal(await booster.resumeIfNeeded(), true);
  assert.equal(lastCtx.state, 'running');

  // destroy() disconnects all nodes and closes AudioContext
  booster.destroy();
  assert.equal(booster.isGraphInitialized(), false);
  assert.equal(lastCtx.sourceNode.disconnected, true);
  assert.equal(lastCtx.gainNode.disconnected, true);
  assert.equal(lastCtx.compressorNode.disconnected, true);
  assert.equal(lastCtx.closed, true);

  // Unsupported / throwing AudioContext emits single warning and gracefully falls back to 100%
  const warnings = [];
  const consoleWarns = [];
  const origWarn = console.warn;
  console.warn = (...args) => consoleWarns.push(args);
  try {
    const failingBooster = new AudioBooster(fakeVideo, {
      AudioContextCtor: class {
        constructor() { throw new Error('AudioContext blocked'); }
      },
      onWarning: (msg) => warnings.push(msg),
    });
    const failRes1 = failingBooster.setBoostPercent(200);
    const failRes2 = failingBooster.setBoostPercent(250);
    assert.equal(failRes1.supported, false);
    assert.equal(failRes1.boostPercent, 100);
    assert.equal(failRes2.supported, false);
    assert.equal(warnings.length, 1); // single warning only!
    assert.equal(consoleWarns.length, 1);
  } finally {
    console.warn = origWarn;
  }
});
