import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIO_PIPELINE,
  CONTAINER_TYPE,
  ERROR_CODE,
  PLAYBACK_TIER,
  VIDEO_PIPELINE,
} from '../src/contracts.js';
import {
  annotateAudioTracksForBrowser,
  canMsePlayMimeType,
  detectBrowserCapabilities,
  normalizeVideoCodecForMse,
  planPlayback,
  queryMediaCapabilities,
  resolveAudioMp4CopyMime,
} from '../src/media/capabilities.js';
import {
  SourceBufferQueue,
  findBufferedEnd,
  isTimeBuffered,
} from '../src/media/streaming-engine.js';
import { BitmapLruCache } from '../src/media/thumbnail-service.js';

// ============================================================================
// Capability & Probe Factories
// ============================================================================

function makeCaps(overrides = {}) {
  return {
    mediaSource: true,
    managedMediaSource: false,
    webCodecsVideo: true,
    webCodecsAudio: true,
    audioEncoderAac: true,
    audioEncoderOpus: true,
    mseAacInMp4: true,
    mseOpusInMp4: true,
    mseMp3InMp4: true,
    mseFlacInMp4: true,
    mseAc3InMp4: false,
    mseEac3InMp4: false,
    mseVideo: { avc: true, hevc: true, hevcMain10: true, vp9: true, av1: true },
    webCodecsHevc: true,
    offscreenCanvas: true,
    requestVideoFrameCallback: true,
    crossOriginIsolated: true,
    decodingInfoSupported: true,
    isIOS: false,
    isSafari: false,
    isWebKit: false,
    isFirefox: false,
    isChromium: true,
    os: 'windows',
    ...overrides,
  };
}

function makeVideoTrack(overrides = {}) {
  return {
    id: 1,
    number: 1,
    codec: 'avc',
    internalCodecId: 'V_MPEG4/ISO/AVC',
    codecString: 'avc1.640028',
    codedWidth: 1920,
    codedHeight: 1080,
    displayWidth: 1920,
    displayHeight: 1080,
    rotation: 0,
    fps: 24,
    bitrate: 8_000_000,
    colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false, isHdr: false, hdrFormat: 'sdr' },
    isHdr: false,
    canDecodeWebCodecs: true,
    language: 'und',
    name: null,
    disposition: { default: true },
    ...overrides,
  };
}

function makeAudioTrack(overrides = {}) {
  return {
    id: 2,
    number: 1,
    codec: 'aac',
    internalCodecId: 'A_AAC',
    codecString: 'mp4a.40.2',
    channels: 2,
    sampleRate: 48000,
    bitrate: 192_000,
    language: 'eng',
    name: null,
    label: 'ENG (AAC 2.0)',
    disposition: { default: true },
    needsWasmDecoder: false,
    canCopyToMp4: true,
    ...overrides,
  };
}

function makeProbe({ container = CONTAINER_TYPE.MKV, videoTracks = [makeVideoTrack()], audioTracks = [makeAudioTrack()], dolbyVision = null } = {}) {
  return {
    fileName: `sample.${container}`,
    fileSize: 50_000_000,
    container,
    duration: 120,
    videoTracks,
    audioTracks,
    subtitleTracks: [],
    chapters: [],
    dolbyVision,
  };
}

// ============================================================================
// Mock SourceBuffer / TimeRanges for SourceBufferQueue Tests
// ============================================================================

function createTimeRanges(ranges) {
  return {
    get length() {
      return ranges.length;
    },
    start(i) {
      return ranges[i][0];
    },
    end(i) {
      return ranges[i][1];
    },
  };
}

function createMockSourceBuffer({ onAppend, onRemove } = {}) {
  const listeners = new Map();
  let ranges = [];

  const sb = {
    updating: false,
    get buffered() {
      return createTimeRanges(ranges);
    },
    _setRanges(next) {
      ranges = next;
    },
    _listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
    _totalListenerCount() {
      let sum = 0;
      for (const set of listeners.values()) sum += set.size;
      return sum;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, detail = {}) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of Array.from(set)) fn(detail);
    },
    abort() {},
    changeType(mime) {
      sb.lastChangedMime = mime;
    },
    appendBuffer(data) {
      if (onAppend) onAppend(sb, data);
      sb.updating = true;
      queueMicrotask(() => {
        sb.updating = false;
        sb.dispatch('updateend');
      });
    },
    remove(start, end) {
      if (onRemove) onRemove(sb, start, end);
      sb.updating = true;
      queueMicrotask(() => {
        // Shrink ranges cleanly
        const updated = [];
        for (const [rs, re] of ranges) {
          if (re <= start || rs >= end) {
            updated.push([rs, re]);
          } else {
            if (rs < start) updated.push([rs, start]);
            if (re > end) updated.push([end, re]);
          }
        }
        ranges = updated;
        sb.updating = false;
        sb.dispatch('updateend');
      });
    },
  };

  return sb;
}

// ============================================================================
// Tier 0 vs Tier 1 Browser Matrix Routing Tests
// ============================================================================

test('Tier 0 vs Tier 1 routing across Chrome Win/Linux, Firefox, Safari macOS, and iOS ManagedMediaSource', () => {
  // Chrome Windows: MKV AVC + AAC -> Tier 0 Direct
  const chromeWin = makeCaps({ isChromium: true, os: 'windows' });
  const mkvAac = makeProbe({ container: CONTAINER_TYPE.MKV });
  const planChromeDirect = planPlayback(mkvAac, chromeWin);
  assert.equal(planChromeDirect.tier, PLAYBACK_TIER.DIRECT);
  assert.equal(planChromeDirect.videoPipeline, VIDEO_PIPELINE.NATIVE);
  assert.equal(planChromeDirect.audioPipeline, AUDIO_PIPELINE.NATIVE);

  // Chrome Linux: MP4 HEVC unlocked when mseVideo.hevc is true
  const chromeLinux = makeCaps({ isChromium: true, os: 'linux', mseVideo: { avc: true, hevc: true, hevcMain10: true, vp9: true, av1: true } });
  const mp4Hevc = makeProbe({
    container: CONTAINER_TYPE.MP4,
    videoTracks: [makeVideoTrack({ codec: 'hevc', codecString: 'hvc1.1.6.L120.90' })],
  });
  assert.equal(planPlayback(mp4Hevc, chromeLinux).tier, PLAYBACK_TIER.DIRECT);

  // Firefox: MKV MUST route to Tier 1 MSE remux (Firefox has no native MKV container support)
  const firefox = makeCaps({
    isChromium: false,
    isFirefox: true,
    os: 'linux',
    audioEncoderAac: false,
    audioEncoderOpus: true,
    mseVideo: { avc: true, hevc: false, hevcMain10: false, vp9: true, av1: true },
  });
  const planFfMkv = planPlayback(mkvAac, firefox);
  assert.equal(planFfMkv.tier, PLAYBACK_TIER.MSE_REMUX);
  assert.equal(planFfMkv.videoPipeline, VIDEO_PIPELINE.FMP4_COPY);
  assert.equal(planFfMkv.audioPipeline, AUDIO_PIPELINE.FMP4_COPY);
  // Firefox MP4 AVC+AAC still routes to Tier 0 Direct
  assert.equal(planPlayback(makeProbe({ container: CONTAINER_TYPE.MP4 }), firefox).tier, PLAYBACK_TIER.DIRECT);

  // Safari macOS: MKV -> Tier 1 MSE, AC-3 pass-through when MSE supports ac-3
  const safariMac = makeCaps({
    isChromium: false,
    isSafari: true,
    isWebKit: true,
    os: 'macos',
    mseAc3InMp4: true,
    mseEac3InMp4: true,
    mseOpusInMp4: false,
    audioEncoderAac: false,
    audioEncoderOpus: false,
  });
  const mkvHevcAc3 = makeProbe({
    container: CONTAINER_TYPE.MKV,
    videoTracks: [makeVideoTrack({ codec: 'hevc', codecString: 'hev1.1.6.L120.90' })],
    audioTracks: [makeAudioTrack({ codec: 'ac3', codecString: 'ac-3', channels: 6 })],
  });
  const planSafari = planPlayback(mkvHevcAc3, safariMac);
  assert.equal(planSafari.tier, PLAYBACK_TIER.MSE_REMUX);
  assert.equal(planSafari.videoMimeType, 'video/mp4; codecs="hvc1.1.6.L120.90"'); // hev1 normalized to hvc1!
  assert.equal(planSafari.audioPipeline, AUDIO_PIPELINE.FMP4_COPY);
  assert.equal(planSafari.audioMimeType, 'audio/mp4; codecs="ac-3"');

  // iOS Safari: ManagedMediaSource ONLY (`mediaSource: false, managedMediaSource: true`)
  const iosSafari = makeCaps({
    mediaSource: false,
    managedMediaSource: true,
    isChromium: false,
    isIOS: true,
    isSafari: true,
    isWebKit: true,
    os: 'ios',
    audioEncoderAac: false,
    audioEncoderOpus: false,
    mseOpusInMp4: false,
    mseVideo: { avc: true, hevc: true, hevcMain10: true, vp9: true, av1: false },
  });
  const planIosMkv = planPlayback(mkvAac, iosSafari);
  assert.equal(planIosMkv.tier, PLAYBACK_TIER.MSE_REMUX);
  assert.equal(planIosMkv.useManagedMediaSource, true);
  // WebM on iOS avoids unreliable native `<video>` and routes via ManagedMediaSource
  const webmVp9 = makeProbe({
    container: CONTAINER_TYPE.WEBM,
    videoTracks: [makeVideoTrack({ codec: 'vp9', codecString: 'vp09.00.41.08' })],
    audioTracks: [makeAudioTrack({ codec: 'opus', codecString: 'opus' })],
  });
  const planIosWebm = planPlayback(webmVp9, iosSafari);
  assert.equal(planIosWebm.tier, PLAYBACK_TIER.MSE_REMUX);
  assert.equal(planIosWebm.useManagedMediaSource, true);
});

test('Silent-audio Chrome MKV trap prevention + alternate audio / forceMse / subtitleTrackId promotion', () => {
  const chrome = makeCaps({ isChromium: true, os: 'windows' });

  // Every unsupported MKV audio codec MUST leave Tier 0 and route to Tier 1 Hybrid MSE
  for (const codec of ['ac3', 'eac3', 'dts', 'truehd', 'pcm-s16']) {
    const probe = makeProbe({
      container: CONTAINER_TYPE.MKV,
      audioTracks: [makeAudioTrack({ codec, channels: 6 })],
    });
    const plan = planPlayback(probe, chrome);
    assert.equal(
      plan.tier,
      PLAYBACK_TIER.MSE_REMUX,
      `Chrome MKV with ${codec} must NEVER route to silent Tier 0`,
    );
    assert.notEqual(plan.audioPipeline, AUDIO_PIPELINE.NATIVE);
  }

  // Alternate audio track forces Tier 1 MSE
  const multiAudio = makeProbe({
    container: CONTAINER_TYPE.MKV,
    audioTracks: [
      makeAudioTrack({ id: 2, codec: 'aac', language: 'jpn', disposition: { default: true } }),
      makeAudioTrack({ id: 3, codec: 'aac', language: 'eng', disposition: { default: false } }),
    ],
  });
  assert.equal(planPlayback(multiAudio, chrome).tier, PLAYBACK_TIER.DIRECT);
  assert.equal(planPlayback(multiAudio, chrome, { audioTrackId: 3 }).tier, PLAYBACK_TIER.MSE_REMUX);

  // forceMse & embedded subtitleTrackId force Tier 1 MSE
  assert.equal(planPlayback(multiAudio, chrome, { forceMse: true }).tier, PLAYBACK_TIER.MSE_REMUX);
  assert.equal(planPlayback(multiAudio, chrome, { subtitleTrackId: 'mkv-4' }).tier, PLAYBACK_TIER.MSE_REMUX);
});

test('HW HEVC unlocking and OS-specific Windows/Linux/Firefox hints', () => {
  const hevcProbe = makeProbe({
    container: CONTAINER_TYPE.MKV,
    videoTracks: [makeVideoTrack({ codec: 'hevc', codecString: 'hvc1.1.6.L120.90', canDecodeWebCodecs: false })],
  });

  // Windows without HW HEVC -> HEVC_UNSUPPORTED with Microsoft Store hint
  const winNoHevc = makeCaps({
    os: 'windows',
    mseVideo: { avc: true, hevc: false, hevcMain10: false, vp9: true, av1: true },
  });
  const planWin = planPlayback(hevcProbe, winNoHevc);
  assert.equal(planWin.tier, PLAYBACK_TIER.UNSUPPORTED);
  assert.equal(planWin.errorCode, ERROR_CODE.HEVC_UNSUPPORTED);
  assert.match(planWin.userHint, /HEVC Video Extensions/i);
  assert.match(planWin.userHint, /Microsoft Store/i);

  // Linux without HW HEVC -> VA-API / Vulkan hint
  const linuxNoHevc = makeCaps({
    os: 'linux',
    mseVideo: { avc: true, hevc: false, hevcMain10: false, vp9: true, av1: true },
  });
  const planLinux = planPlayback(hevcProbe, linuxNoHevc);
  assert.equal(planLinux.tier, PLAYBACK_TIER.UNSUPPORTED);
  assert.equal(planLinux.errorCode, ERROR_CODE.HEVC_UNSUPPORTED);
  assert.match(planLinux.userHint, /VA-API|Vulkan/i);

  // Firefox without HW HEVC -> Firefox hint
  const ffNoHevc = makeCaps({
    os: 'macos',
    isChromium: false,
    isFirefox: true,
    mseVideo: { avc: true, hevc: false, hevcMain10: false, vp9: true, av1: true },
  });
  const planFf = planPlayback(hevcProbe, ffNoHevc);
  assert.equal(planFf.tier, PLAYBACK_TIER.UNSUPPORTED);
  assert.match(planFf.userHint, /Firefox/i);

  // HW HEVC unlocked -> plays cleanly
  const winWithHevc = makeCaps({
    os: 'windows',
    mseVideo: { avc: true, hevc: true, hevcMain10: true, vp9: true, av1: true },
  });
  assert.equal(planPlayback(hevcProbe, winWithHevc).tier, PLAYBACK_TIER.DIRECT);
});

test('Dolby Vision Profile 8.1 hvc1 normalization, Profile 7 base-layer notice, and Profile 5 warning', () => {
  // Normalize DV Profile 8.1 dvh1 -> hvc1 Main10
  const norm81 = normalizeVideoCodecForMse(
    makeVideoTrack({ codec: 'hevc', codecString: 'dvh1.08.06', isHdr: true }),
    { profile: 8, elPresent: false, blSignalCompatibilityId: 1 },
  );
  assert.equal(norm81.codecString, 'hvc1.2.4.L150.B0');
  assert.equal(norm81.normalizedFromDv, true);
  assert.equal(norm81.dvProfile, 8);

  // Preserve valid hev1 string as hvc1 when DV 8.1 detected
  const normHev1 = normalizeVideoCodecForMse(
    makeVideoTrack({ codec: 'hevc', codecString: 'hev1.2.4.L153.B0', isHdr: true }),
    { profile: 8, elPresent: false, blSignalCompatibilityId: 1 },
  );
  assert.equal(normHev1.codecString, 'hvc1.2.4.L153.B0');
  assert.equal(normHev1.normalizedFromDv, true);

  // MKV DV 8.1 routes to Tier 1 MSE with normalized hvc1 codec string
  const chrome = makeCaps();
  const mkvDv81 = makeProbe({
    container: CONTAINER_TYPE.MKV,
    videoTracks: [makeVideoTrack({ codec: 'hevc', codecString: 'dvh1.08.06', isHdr: true })],
    dolbyVision: { profile: 8, elPresent: false, blSignalCompatibilityId: 1 },
  });
  const plan81 = planPlayback(mkvDv81, chrome);
  assert.equal(plan81.tier, PLAYBACK_TIER.MSE_REMUX);
  assert.equal(plan81.videoMimeType, 'video/mp4; codecs="hvc1.2.4.L150.B0"');
  assert.equal(plan81.reason, 'mkv-dv-base-layer-fmp4-copy');
  assert.equal(plan81.warningCode, null);

  // DV Profile 5 attaches DOLBY_VISION_PROFILE_5 warning
  const mp4Dv5 = makeProbe({
    container: CONTAINER_TYPE.MP4,
    videoTracks: [makeVideoTrack({ codec: 'hevc', codecString: 'dvhe.05.06', isHdr: true })],
    dolbyVision: { profile: 5, elPresent: false, blSignalCompatibilityId: 0 },
  });
  const plan5 = planPlayback(mp4Dv5, chrome);
  assert.equal(plan5.warningCode, 'DOLBY_VISION_PROFILE_5');
  assert.match(plan5.warningMessage, /Profile 5/i);
  assert.match(plan5.warningMessage, /purple\/green/i);

  // DV Profile 7 with enhancement layer attaches base-layer warning
  const mkvDv7 = makeProbe({
    container: CONTAINER_TYPE.MKV,
    videoTracks: [makeVideoTrack({ codec: 'hevc', codecString: 'hev1.2.4.L150.B0', isHdr: true })],
    dolbyVision: { profile: 7, elPresent: true, blSignalCompatibilityId: 6 },
  });
  const plan7 = planPlayback(mkvDv7, chrome);
  assert.equal(plan7.warningCode, 'DOLBY_VISION_PROFILE_7_BASE_LAYER');
});

test('Single-container fMP4 Hybrid Audio selection order: copy -> WebCodecs AAC -> WebCodecs Opus -> WASM AAC', () => {
  const dtsProbe = makeProbe({
    container: CONTAINER_TYPE.MKV,
    audioTracks: [makeAudioTrack({ codec: 'dts', codecString: 'dtsc', channels: 6, sampleRate: 44100 })],
  });

  // 1. Pass-through copy when browser MSE supports codec directly (AAC / FLAC / Safari AC-3)
  const aacCopy = resolveAudioMp4CopyMime(makeAudioTrack({ codec: 'aac', codecString: 'mp4a.40.2' }), makeCaps());
  assert.equal(aacCopy.canCopy, true);
  assert.equal(aacCopy.mimeType, 'audio/mp4; codecs="mp4a.40.2"');

  // 2. WebCodecs AAC preferred first when copy unavailable
  const planWebCodecsAac = planPlayback(dtsProbe, makeCaps({
    audioEncoderAac: true,
    audioEncoderOpus: true,
    mseAacInMp4: true,
    mseOpusInMp4: true,
  }));
  assert.equal(planWebCodecsAac.audioPipeline, AUDIO_PIPELINE.HYBRID_AAC);
  assert.equal(planWebCodecsAac.audioMimeType, 'audio/mp4; codecs="mp4a.40.2"');
  assert.equal(planWebCodecsAac.audioTargetCodec, 'aac');
  assert.equal(planWebCodecsAac.requiresWasmAudioDecoder, 'dts');
  assert.equal(planWebCodecsAac.requiresWasmAacEncoder, false);
  assert.equal(planWebCodecsAac.audioTargetChannels, 2); // 5.1 -> 2.0 downmix
  assert.equal(planWebCodecsAac.audioTargetSampleRate, 44100);

  // 3. WebCodecs Opus in `audio/mp4` when WebCodecs AAC unavailable (e.g. Firefox/Linux Chrome)
  const planWebCodecsOpus = planPlayback(dtsProbe, makeCaps({
    audioEncoderAac: false,
    audioEncoderOpus: true,
    mseAacInMp4: true,
    mseOpusInMp4: true,
  }));
  assert.equal(planWebCodecsOpus.audioPipeline, AUDIO_PIPELINE.HYBRID_OPUS);
  assert.equal(planWebCodecsOpus.audioMimeType, 'audio/mp4; codecs="opus"');
  assert.equal(planWebCodecsOpus.audioTargetCodec, 'opus');
  assert.equal(planWebCodecsOpus.requiresWasmAacEncoder, false);
  assert.equal(planWebCodecsOpus.audioTargetSampleRate, 48000); // 44.1kHz normalized to 48kHz for RFC 7845 Opus!

  // 4. Lazy `@mediabunny/aac-encoder` fallback on Safari <26 (no WebCodecs AAC, no Opus-in-MP4)
  const safariOld = makeCaps({
    isChromium: false,
    isSafari: true,
    isWebKit: true,
    os: 'macos',
    audioEncoderAac: false,
    audioEncoderOpus: false,
    mseOpusInMp4: false,
    mseAacInMp4: true,
  });
  const planWasmAac = planPlayback(dtsProbe, safariOld);
  assert.equal(planWasmAac.audioPipeline, AUDIO_PIPELINE.HYBRID_AAC);
  assert.equal(planWasmAac.audioMimeType, 'audio/mp4; codecs="mp4a.40.2"');
  assert.equal(planWasmAac.audioTargetCodec, 'aac');
  assert.equal(planWasmAac.requiresWasmAudioDecoder, 'dts');
  assert.equal(planWasmAac.requiresWasmAacEncoder, true);

  // Track annotation helper marks WASM requirement accurately
  const annotated = annotateAudioTracksForBrowser(
    [
      makeAudioTrack({ codec: 'ac3' }),
      makeAudioTrack({ codec: 'truehd' }),
      makeAudioTrack({ codec: 'aac' }),
    ],
    makeCaps({ mseAc3InMp4: true }),
  );
  assert.equal(annotated[0].canCopyToMp4, true);
  assert.equal(annotated[0].needsWasmDecoder, false);
  assert.equal(annotated[1].canCopyToMp4, false);
  assert.equal(annotated[1].needsWasmDecoder, true);
  assert.equal(annotated[2].canCopyToMp4, true);
  assert.equal(annotated[2].needsWasmDecoder, false);

  // Custom isTypeSupported hook works on canMsePlayMimeType
  assert.equal(
    canMsePlayMimeType('video/mp4; codecs="hvc1.1.6.L120.90"', {
      mediaSource: true,
      isTypeSupported: (m) => m.includes('hvc1'),
    }),
    true,
  );
});

test('SourceBufferQueue cleans up listeners on sync throw and retries QuotaExceededError via eviction', async () => {
  // Part A: Synchronous throw inside appendBuffer leaves ZERO dangling updateend/error/abort listeners
  const syncErrors = [];
  const throwingSb = createMockSourceBuffer({
    onAppend() {
      const err = new Error('Sync InvalidStateError');
      err.name = 'InvalidStateError';
      throw err;
    },
  });
  const mediaSource = { readyState: 'open' };
  const q1 = new SourceBufferQueue({
    sourceBuffer: throwingSb,
    mediaSource,
    kind: 'video',
    mimeType: 'video/mp4; codecs="avc1.640028"',
    maxBytes: 1024 * 1024,
    getCurrentTime: () => 10,
    onError: (err) => syncErrors.push(err),
  });

  // Only the constructor's `bufferedchange` listener should exist
  assert.equal(throwingSb._listenerCount('bufferedchange'), 1);
  assert.equal(throwingSb._listenerCount('updateend'), 0);

  q1.enqueueAppend(new Uint8Array(100), { startTime: 0, endTime: 2 });
  await q1.whenIdle();

  assert.equal(syncErrors.length, 1);
  assert.equal(syncErrors[0].name, 'InvalidStateError');
  assert.equal(throwingSb._listenerCount('updateend'), 0);
  assert.equal(throwingSb._listenerCount('error'), 0);
  assert.equal(throwingSb._listenerCount('abort'), 0);
  q1.dispose();
  assert.equal(throwingSb._totalListenerCount(), 0);

  // Part B: QuotaExceededError triggers progressive shrink-and-retry and succeeds once space freed
  let appendCalls = 0;
  const removals = [];
  const quotaSb = createMockSourceBuffer({
    onAppend() {
      appendCalls += 1;
      if (appendCalls === 1) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
    },
    onRemove(_sb, start, end) {
      removals.push([start, end]);
    },
  });
  // Simulate existing buffered range [0, 30] while currentTime = 20
  quotaSb._setRanges([[0, 30]]);

  const quotaErrors = [];
  const q2 = new SourceBufferQueue({
    sourceBuffer: quotaSb,
    mediaSource,
    kind: 'video',
    mimeType: 'video/mp4; codecs="avc1.640028"',
    maxBytes: 10 * 1024 * 1024,
    getCurrentTime: () => 20,
    onQuotaError: (err) => quotaErrors.push(err),
  });
  // Seed tracked segment metadata
  q2.segments.push({ start: 0, end: 15, bytes: 5000 });
  q2.trackedBytes = 5000;

  q2.enqueueAppend(new Uint8Array(2048), { startTime: 30, endTime: 32 });
  await q2.whenIdle();

  assert.equal(appendCalls, 2); // 1st threw QuotaExceededError, 2nd succeeded after eviction
  assert.equal(quotaErrors.length, 0);
  assert.equal(removals.length, 1);
  assert.equal(removals[0][0], 0);
  assert.equal(removals[0][1], 15); // currentTime (20) - 5s
  assert.equal(q2.trackedBytes, 2048); // evicted [0,15] 5000B, kept new 2048B

  // Part C: resetForSeekOrSwitch drops stale generation appends and calls changeType
  await q2.resetForSeekOrSwitch({
    newGeneration: 2,
    changeMimeType: 'audio/mp4; codecs="opus"',
  });
  assert.equal(quotaSb.lastChangedMime, 'audio/mp4; codecs="opus"');
  assert.equal(q2.trackedBytes, 0);
  q2.dispose();
});

test('SourceBufferQueue handles readyState === "ended" without calling abort(), allowing remove/changeType/appendBuffer', async () => {
  const ops = [];
  let abortCalls = 0;
  const mediaSource = { readyState: 'ended' };

  const sb = createMockSourceBuffer({
    onAppend(_sb, data) {
      ops.push(['append', data.byteLength, mediaSource.readyState]);
      // W3C MSE spec: appendBuffer transitions 'ended' -> 'open'
      if (mediaSource.readyState === 'ended') mediaSource.readyState = 'open';
    },
    onRemove(_sb, start, end) {
      ops.push(['remove', start, end, mediaSource.readyState]);
      // W3C MSE spec: remove transitions 'ended' -> 'open'
      if (mediaSource.readyState === 'ended') mediaSource.readyState = 'open';
    },
  });
  sb.abort = () => {
    abortCalls += 1;
    const err = new Error('abort() is invalid when readyState !== "open"');
    err.name = 'InvalidStateError';
    throw err;
  };
  const origChangeType = sb.changeType.bind(sb);
  sb.changeType = (mime) => {
    ops.push(['changeType', mime]);
    origChangeType(mime);
  };

  // Seed buffered range [8, 12] from previous endOfStream()
  sb._setRanges([[8, 12]]);

  const errors = [];
  const queue = new SourceBufferQueue({
    sourceBuffer: sb,
    mediaSource,
    kind: 'audio',
    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
    maxBytes: 1024 * 1024,
    getCurrentTime: () => 8,
    onError: (err) => errors.push(err),
  });

  // isOpen() MUST accept 'ended' and reject 'closed'
  assert.equal(queue.isOpen(), true);
  mediaSource.readyState = 'closed';
  assert.equal(queue.isOpen(), false);
  mediaSource.readyState = 'ended';
  assert.equal(queue.isOpen(), true);

  // Reset from 'ended' (e.g. cache-miss seek or audio hot-swap after endOfStream())
  await queue.resetForSeekOrSwitch({
    newGeneration: 2,
    changeMimeType: 'audio/mp4; codecs="opus"',
  });
  assert.equal(abortCalls, 0); // MUST skip sb.abort() when readyState === 'ended'!
  assert.equal(errors.length, 0);
  assert.equal(sb.lastChangedMime, 'audio/mp4; codecs="opus"');
  assert.equal(sb.buffered.length, 0);
  assert.deepEqual(ops[0], ['remove', 8, 12.5, 'ended']);
  assert.deepEqual(ops[1], ['changeType', 'audio/mp4; codecs="opus"']);

  // Direct append while readyState === 'ended' also succeeds and reopens MediaSource
  mediaSource.readyState = 'ended';
  queue.enqueueAppend(new Uint8Array(512), { startTime: 0, endTime: 2, generation: 2 });
  await queue.whenIdle();
  assert.equal(errors.length, 0);
  assert.equal(mediaSource.readyState, 'open');
  assert.equal(queue.trackedBytes, 512);
  assert.deepEqual(ops[2], ['append', 512, 'ended']);

  queue.dispose();
});

test('SourceBufferQueue QuotaExceededError forward eviction never removes ranges prior to task.endTime + 1', async () => {
  const mediaSource = { readyState: 'open' };

  // Scenario A: buffered [0, 30], currentTime = 5, incoming segment [30, 32] (endTime + 1 = 33).
  // Even across ALL 3 QuotaExceededError retries, forward eviction MUST NOT punch a hole in [15, 30] or [25, 30]!
  let attemptsA = 0;
  const removalsA = [];
  const sbA = createMockSourceBuffer({
    onAppend() {
      attemptsA += 1;
      if (attemptsA <= 3) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
    },
    onRemove(_sb, start, end) {
      removalsA.push([start, end]);
    },
  });
  sbA._setRanges([[0, 30]]);

  const qA = new SourceBufferQueue({
    sourceBuffer: sbA,
    mediaSource,
    kind: 'video',
    mimeType: 'video/mp4; codecs="avc1.640028"',
    maxBytes: 50 * 1024 * 1024,
    getCurrentTime: () => 5,
  });

  qA.enqueueAppend(new Uint8Array(4096), { startTime: 30, endTime: 32 });
  await qA.whenIdle();

  assert.equal(attemptsA, 4);
  // Every removal must be strictly behind currentTime (<= 4.5); zero removals intersecting [5, 33)!
  assert.ok(removalsA.length >= 1);
  for (const [start, end] of removalsA) {
    assert.ok(
      end <= 5 || start >= 33,
      `Eviction [${start}, ${end}] illegally punched a hole inside [5, 33) before task.endTime + 1!`,
    );
  }
  qA.dispose();

  // Scenario B: buffered [0, 60], currentTime = 5, incoming segment [22, 24] (endTime + 1 = 25).
  // Forward eviction MAY evict >= 25 (strictly after task.endTime + 1), NEVER < 25!
  let attemptsB = 0;
  const removalsB = [];
  const sbB = createMockSourceBuffer({
    onAppend() {
      attemptsB += 1;
      if (attemptsB <= 2) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
    },
    onRemove(_sb, start, end) {
      removalsB.push([start, end]);
    },
  });
  sbB._setRanges([[0, 60]]);

  const qB = new SourceBufferQueue({
    sourceBuffer: sbB,
    mediaSource,
    kind: 'video',
    mimeType: 'video/mp4; codecs="avc1.640028"',
    maxBytes: 50 * 1024 * 1024,
    getCurrentTime: () => 5,
  });

  qB.enqueueAppend(new Uint8Array(4096), { startTime: 22, endTime: 24 });
  await qB.whenIdle();

  assert.equal(attemptsB, 3);
  const forwardRemovals = removalsB.filter(([start]) => start >= 5);
  assert.equal(forwardRemovals.length, 1);
  assert.ok(forwardRemovals[0][0] >= 25, `Forward eviction started at ${forwardRemovals[0][0]} < task.endTime + 1 (25)`);
  qB.dispose();

  // Scenario C: init segment (isInit: true) NEVER performs forward eviction
  let attemptsC = 0;
  const removalsC = [];
  const sbC = createMockSourceBuffer({
    onAppend() {
      attemptsC += 1;
      if (attemptsC <= 3) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
    },
    onRemove(_sb, start, end) {
      removalsC.push([start, end]);
    },
  });
  sbC._setRanges([[0, 60]]);

  const qC = new SourceBufferQueue({
    sourceBuffer: sbC,
    mediaSource,
    kind: 'video',
    mimeType: 'video/mp4; codecs="avc1.640028"',
    maxBytes: 50 * 1024 * 1024,
    getCurrentTime: () => 5,
  });

  qC.enqueueAppend(new Uint8Array(256), { isInit: true, startTime: 0, endTime: 0 });
  await qC.whenIdle();

  assert.equal(attemptsC, 4);
  for (const [start, end] of removalsC) {
    assert.ok(end <= 5, `Init segment unexpectedly evicted forward range [${start}, ${end}]`);
  }
  qC.dispose();
});

test('findBufferedEnd and isTimeBuffered handle disjoint TimeRanges accurately', () => {
  const ranges = createTimeRanges([[0, 10], [30, 50]]);
  assert.equal(findBufferedEnd(ranges, 5), 10);
  assert.equal(findBufferedEnd(ranges, 35), 50);
  assert.equal(findBufferedEnd(ranges, 20), 20);
  assert.equal(isTimeBuffered(ranges, 9.5), true);
  assert.equal(isTimeBuffered(ranges, 20), false);
  assert.equal(isTimeBuffered(ranges, 49.95, 0.1), false);
});

test('BitmapLruCache calls .close() on LRU eviction, key replacement, and clear()', () => {
  const closed = [];
  const makeBmp = (id) => ({
    id,
    close() {
      closed.push(id);
    },
  });

  const cache = new BitmapLruCache(3);
  cache.set('1', makeBmp('a'));
  cache.set('2', makeBmp('b'));
  cache.set('3', makeBmp('c'));

  // Touch '1' so '2' becomes the LRU entry
  assert.equal(cache.get('1').id, 'a');

  // Adding '4' evicts '2' ('b') and calls b.close()
  cache.set('4', makeBmp('d'));
  assert.equal(cache.size, 3);
  assert.deepEqual(closed, ['b']);
  assert.equal(cache.get('2'), null);

  // Overwriting existing key '3' closes old 'c'
  cache.set('3', makeBmp('c2'));
  assert.deepEqual(closed, ['b', 'c']);

  // clear() closes all remaining cached bitmaps
  cache.clear();
  assert.equal(cache.size, 0);
  assert.deepEqual(closed.sort(), ['a', 'b', 'c', 'c2', 'd']);
});

test('detectBrowserCapabilities detects iOS ManagedMediaSource & queryMediaCapabilities queries decodingInfo', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevMms = globalThis.ManagedMediaSource;
  const prevMs = globalThis.MediaSource;
  const prevAudioEnc = globalThis.AudioEncoder;
  const prevAudioDec = globalThis.AudioDecoder;
  const prevVideoDec = globalThis.VideoDecoder;

  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        maxTouchPoints: 5,
        mediaCapabilities: {
          decodingInfo: async (cfg) => ({
            supported: cfg.video.contentType.includes('hvc1'),
            smooth: true,
            powerEfficient: true,
          }),
        },
      },
    });
    delete globalThis.MediaSource;
    globalThis.ManagedMediaSource = {
      isTypeSupported: (mime) => mime.includes('mp4a.40.2') || mime.includes('hvc1') || mime.includes('avc1'),
    };
    globalThis.AudioEncoder = { isConfigSupported: async () => ({ supported: false }) };
    globalThis.AudioDecoder = function AudioDecoder() {};
    globalThis.VideoDecoder = { isConfigSupported: async ({ codec }) => ({ supported: codec.startsWith('hvc1') }) };

    const caps = await detectBrowserCapabilities();
    assert.equal(caps.isIOS, true);
    assert.equal(caps.isSafari, true);
    assert.equal(caps.os, 'ios');
    assert.equal(caps.mediaSource, false);
    assert.equal(caps.managedMediaSource, true);
    assert.equal(caps.mseAacInMp4, true);
    assert.equal(caps.mseOpusInMp4, false);
    assert.equal(caps.mseVideo.hevc, true);
    assert.equal(caps.webCodecsHevc, true);

    const info = await queryMediaCapabilities(
      makeVideoTrack({ codec: 'hevc', codedWidth: 3840, codedHeight: 2160 }),
      'video/mp4; codecs="hvc1.2.4.L150.B0"',
    );
    assert.deepEqual(info, { supported: true, smooth: true, powerEfficient: true });
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    if (prevMms === undefined) delete globalThis.ManagedMediaSource;
    else globalThis.ManagedMediaSource = prevMms;
    if (prevMs === undefined) delete globalThis.MediaSource;
    else globalThis.MediaSource = prevMs;
    if (prevAudioEnc === undefined) delete globalThis.AudioEncoder;
    else globalThis.AudioEncoder = prevAudioEnc;
    if (prevAudioDec === undefined) delete globalThis.AudioDecoder;
    else globalThis.AudioDecoder = prevAudioDec;
    if (prevVideoDec === undefined) delete globalThis.VideoDecoder;
    else globalThis.VideoDecoder = prevVideoDec;
  }
});
