import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIO_PIPELINE,
  CONTAINER_TYPE,
  ERROR_CODE,
  GPU_BACKEND,
  PLAYBACK_TIER,
  TONE_MAP_MODE,
  VIDEO_PIPELINE,
} from '../src/contracts.js';
import {
  detectWasmSimdSupport,
  isHi10pH264,
  planPlayback,
  resolveWasmVideoCodec,
} from '../src/media/capabilities.js';
import {
  computeMaxVideoQueueDepth,
  downmixAndResamplePlanar,
  insertFrameSortedByPts,
} from '../src/engine/webcodecs-engine.js';

function assertClose(actual, expected, eps = 1e-4, label = '') {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label ? `${label}: ` : ''}expected ${actual} to be within ${eps} of ${expected}`,
  );
}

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
    webgpu: true,
    webGpu: true,
    webgl2: true,
    webGl2: true,
    audioWorklet: true,
    sharedArrayBuffer: true,
    wasmSimd: true,
    wasmThreads: true,
    wasmVideoDecoder: true,
    fileHandling: true,
    isIOS: false,
    isSafari: false,
    isWebKit: false,
    isFirefox: false,
    isChromium: true,
    os: 'linux',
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
    colorSpace: {
      primaries: 'bt709',
      transfer: 'bt709',
      matrix: 'bt709',
      fullRange: false,
      isHdr: false,
      hdrFormat: 'sdr',
    },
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

function makeProbe({
  container = CONTAINER_TYPE.MKV,
  videoTracks = [makeVideoTrack()],
  audioTracks = [makeAudioTrack()],
  dolbyVision = null,
} = {}) {
  return {
    fileName: `sample.${container}`,
    fileSize: 80_000_000,
    container,
    duration: 180,
    videoTracks,
    audioTracks,
    subtitleTracks: [],
    chapters: [],
    dolbyVision,
  };
}

// ============================================================================
// 1. isHi10pH264, resolveWasmVideoCodec & detectWasmSimdSupport
// ============================================================================

test('isHi10pH264 accurately identifies 10-bit H.264 profiles while excluding 8-bit H.264 and 10-bit HEVC/AV1', () => {
  // True for High 10 (0x6E), High 4:2:2 (0x7A), High 4:4:4 Predictive (0xF4), CAVLC 4:4:4 (0x2C)
  assert.equal(isHi10pH264({ codec: 'avc', codecString: 'avc1.6e0028' }), true);
  assert.equal(isHi10pH264({ codec: 'avc', codecString: 'avc1.6E0033' }), true);
  assert.equal(isHi10pH264({ codec: 'h264', codecString: 'avc3.7a0028' }), true);
  assert.equal(isHi10pH264({ codec: 'avc', codecString: 'avc1.f40028' }), true);
  assert.equal(isHi10pH264({ codec: 'avc', codecString: 'avc1.2c0028' }), true);
  assert.equal(isHi10pH264({ codec: 'avc', codecString: 'avc1.640028', bitDepth: 10 }), true);
  assert.equal(isHi10pH264({ internalCodecId: 'V_MPEG4/ISO/AVC', bitsPerComponent: 10 }), true);

  // False for 8-bit AVC (Baseline/Main/High)
  assert.equal(isHi10pH264({ codec: 'avc', codecString: 'avc1.640028' }), false);
  assert.equal(isHi10pH264({ codec: 'avc', codecString: 'avc1.42E01E' }), false);
  assert.equal(isHi10pH264({ codec: 'avc', codecString: 'avc1.4d401f', bitDepth: 8 }), false);

  // False for 10-bit HEVC / AV1 / VP9 or null
  assert.equal(isHi10pH264({ codec: 'hevc', codecString: 'hvc1.2.4.L150.B0', bitDepth: 10 }), false);
  assert.equal(isHi10pH264({ codec: 'av1', codecString: 'av01.0.08M.10', bitDepth: 10 }), false);
  assert.equal(isHi10pH264(null), false);
  assert.equal(isHi10pH264(undefined), false);
});

test('resolveWasmVideoCodec maps all supported Tier 3 LGPL WASM codec families and rejects unknown codecs', () => {
  const cases = [
    [{ codec: 'avc' }, 'h264'],
    [{ codecString: 'avc1.6e0028' }, 'h264'],
    [{ internalCodecId: 'V_MPEG4/ISO/AVC' }, 'h264'],
    [{ codec: 'hevc' }, 'hevc'],
    [{ codecString: 'hvc1.2.4.L150.B0' }, 'hevc'],
    [{ codecString: 'dvh1.05.06' }, 'hevc'],
    [{ internalCodecId: 'V_MPEGH/ISO/HEVC' }, 'hevc'],
    [{ codec: 'av1' }, 'av1'],
    [{ codecString: 'av01.0.08M.10' }, 'av1'],
    [{ internalCodecId: 'V_AV1' }, 'av1'],
    [{ codec: 'vp9' }, 'vp9'],
    [{ codecString: 'vp09.00.41.08' }, 'vp9'],
    [{ codec: 'vp8' }, 'vp8'],
    [{ codec: 'mpeg2' }, 'mpeg2video'],
    [{ internalCodecId: 'V_MPEG2' }, 'mpeg2video'],
    [{ codec: 'mpeg4' }, 'mpeg4'],
    [{ internalCodecId: 'V_MPEG4/ISO/ASP' }, 'mpeg4'],
    [{ codec: 'xvid' }, 'mpeg4'],
    [{ codec: 'divx' }, 'mpeg4'],
    [{ codec: 'msmpeg4v3' }, 'msmpeg4'],
    [{ internalCodecId: 'V_MPEG4/MS/V3' }, 'msmpeg4'],
    [{ codec: 'vc-1' }, 'vc1'],
    [{ codec: 'wvc1' }, 'vc1'],
    [{ codec: 'wmv1' }, 'wmv1'],
    [{ codec: 'wmv2' }, 'wmv2'],
    [{ codec: 'wmv3' }, 'wmv3'],
    [{ codec: 'vvc' }, 'vvc'],
    [{ codecString: 'vvc1.1.L51' }, 'vvc'],
    [{ codec: 'theora' }, 'theora'],
    [{ internalCodecId: 'V_THEORA' }, 'theora'],
  ];

  for (const [track, expected] of cases) {
    assert.equal(
      resolveWasmVideoCodec(track),
      expected,
      `Failed mapping for ${JSON.stringify(track)}`,
    );
  }

  assert.equal(resolveWasmVideoCodec({ codec: 'prores' }), null);
  assert.equal(resolveWasmVideoCodec({ codec: 'unknown-xyz' }), null);
  assert.equal(resolveWasmVideoCodec(null), null);

  assert.equal(typeof detectWasmSimdSupport(), 'boolean');
  assert.equal(detectWasmSimdSupport(), true);
});

// ============================================================================
// 2. 4-Tier planPlayback Routing (Hi10P, WASM Fallbacks, DV Profile 5, preferredEngine)
// ============================================================================

test('planPlayback routes 10-bit H.264 Hi10P directly to Tier 3 WASM SW decode and fails cleanly when WASM disabled', () => {
  const hi10pProbe = makeProbe({
    container: CONTAINER_TYPE.MKV,
    videoTracks: [makeVideoTrack({ codec: 'avc', codecString: 'avc1.6e0028', bitDepth: 10, canDecodeWebCodecs: true })],
    audioTracks: [makeAudioTrack({ codec: 'flac', channels: 6, sampleRate: 48000 })],
  });

  const plan = planPlayback(hi10pProbe, makeCaps());
  assert.equal(plan.tier, PLAYBACK_TIER.WASM_SW_VIDEO);
  assert.equal(plan.videoPipeline, VIDEO_PIPELINE.WASM_SW_DECODE);
  assert.equal(plan.requiresWasmVideoDecoder, 'h264');
  assert.equal(plan.audioPipeline, AUDIO_PIPELINE.AUDIOWORKLET_PCM);
  assert.equal(plan.audioWorkletChannels, 2); // 5.1 downmixed to 2.0
  assert.equal(plan.gpuBackend, GPU_BACKEND.WEBGPU);
  assert.equal(plan.reason, 'h264-hi10p-wasm-sw');

  // When WASM video decoding is explicitly unavailable, report clean UNSUPPORTED
  const noWasmCaps = makeCaps({ wasmVideoDecoder: false, wasmSimd: false, wasmThreads: false });
  const unsupported = planPlayback(hi10pProbe, noWasmCaps);
  assert.equal(unsupported.tier, PLAYBACK_TIER.UNSUPPORTED);
  assert.equal(unsupported.videoPipeline, VIDEO_PIPELINE.UNSUPPORTED);
  assert.equal(unsupported.reason, 'h264-hi10p-unsupported');
  assert.equal(unsupported.errorCode, ERROR_CODE.UNSUPPORTED_VIDEO_CODEC);
});

test('planPlayback falls back to Tier 3 WASM for unsupported HEVC, AV1, MPEG-2, MPEG-4, VC-1, VVC, and Theora', () => {
  const noHwCaps = makeCaps({
    isChromium: false,
    isFirefox: true,
    webgpu: false,
    webGpu: false,
    webgl2: true,
    webGl2: true,
    mseVideo: { avc: true, hevc: false, hevcMain10: false, vp9: true, av1: false },
    webCodecsHevc: false,
    wasmVideoDecoder: true,
  });

  const codecScenarios = [
    {
      track: { codec: 'hevc', codecString: 'hvc1.2.4.L150.B0', internalCodecId: 'V_MPEGH/ISO/HEVC', canDecodeWebCodecs: false },
      expectedWasm: 'hevc',
      expectedReason: 'hevc-wasm-sw-fallback',
    },
    {
      track: { codec: 'av1', codecString: 'av01.0.08M.10', internalCodecId: 'V_AV1', canDecodeWebCodecs: false },
      expectedWasm: 'av1',
      expectedReason: 'wasm-sw-video-fallback',
    },
    {
      track: { codec: 'mpeg2', codecString: null, internalCodecId: 'V_MPEG2', canDecodeWebCodecs: false },
      expectedWasm: 'mpeg2video',
      expectedReason: 'wasm-sw-video-fallback',
    },
    {
      track: { codec: 'mpeg4', codecString: null, internalCodecId: 'V_MPEG4/ISO/ASP', canDecodeWebCodecs: false },
      expectedWasm: 'mpeg4',
      expectedReason: 'wasm-sw-video-fallback',
    },
    {
      track: { codec: 'vc1', codecString: null, internalCodecId: 'WVC1', canDecodeWebCodecs: false },
      expectedWasm: 'vc1',
      expectedReason: 'wasm-sw-video-fallback',
    },
    {
      track: { codec: 'vvc', codecString: 'vvc1.1.L51', internalCodecId: 'V_MPEGI/ISO/VVC', canDecodeWebCodecs: false },
      expectedWasm: 'vvc',
      expectedReason: 'wasm-sw-video-fallback',
    },
    {
      track: { codec: 'theora', codecString: null, internalCodecId: 'V_THEORA', canDecodeWebCodecs: false },
      expectedWasm: 'theora',
      expectedReason: 'wasm-sw-video-fallback',
    },
  ];

  for (const { track, expectedWasm, expectedReason } of codecScenarios) {
    const probe = makeProbe({
      container: CONTAINER_TYPE.MKV,
      videoTracks: [makeVideoTrack(track)],
      audioTracks: [makeAudioTrack({ codec: 'dts', channels: 6, sampleRate: 48000 })],
    });
    const plan = planPlayback(probe, noHwCaps);
    assert.equal(plan.tier, PLAYBACK_TIER.WASM_SW_VIDEO, `Failed tier for ${expectedWasm}`);
    assert.equal(plan.videoPipeline, VIDEO_PIPELINE.WASM_SW_DECODE);
    assert.equal(plan.requiresWasmVideoDecoder, expectedWasm);
    assert.equal(plan.audioPipeline, AUDIO_PIPELINE.AUDIOWORKLET_PCM);
    assert.equal(plan.requiresWasmAudioDecoder, 'dts');
    assert.equal(plan.gpuBackend, GPU_BACKEND.WEBGL2);
    assert.equal(plan.reason, expectedReason);
  }
});

test('planPlayback routes Dolby Vision Profile 5 to Tier 2 WebCodecs GPU with DV_PROFILE5 tone mapping', () => {
  const dv5Probe = makeProbe({
    container: CONTAINER_TYPE.MKV,
    videoTracks: [makeVideoTrack({ codec: 'hevc', codecString: 'dvh1.05.06', isHdr: true, canDecodeWebCodecs: true })],
    audioTracks: [makeAudioTrack({ codec: 'eac3', channels: 6, sampleRate: 48000 })],
    dolbyVision: { profile: 5, elPresent: false, blSignalCompatibilityId: 0 },
  });

  const plan = planPlayback(dv5Probe, makeCaps());
  assert.equal(plan.tier, PLAYBACK_TIER.WEBCODECS_GPU);
  assert.equal(plan.videoPipeline, VIDEO_PIPELINE.WEBCODECS_HW);
  assert.equal(plan.audioPipeline, AUDIO_PIPELINE.AUDIOWORKLET_PCM);
  assert.equal(plan.requiresWasmAudioDecoder, 'ac3');
  assert.equal(plan.requiresWasmVideoDecoder, null);
  assert.equal(plan.recommendedToneMap, TONE_MAP_MODE.DV_PROFILE5);
  assert.equal(plan.warningCode, 'DOLBY_VISION_PROFILE_5');
  assert.equal(plan.reason, 'dv-profile5-webcodecs-gpu');

  // If user forces preferredEngine='native', DV Profile 5 must NOT jump into Tier 2
  const nativePlan = planPlayback(dv5Probe, makeCaps(), { preferredEngine: 'native' });
  assert.notEqual(nativePlan.tier, PLAYBACK_TIER.WEBCODECS_GPU);
  assert.equal(nativePlan.recommendedToneMap, TONE_MAP_MODE.DV_PROFILE5);
});

test('planPlayback respects preferredEngine overrides (auto / native / webcodecs / wasm) and Tier 2/3 audio edge cases', () => {
  const mp4AvcAac = makeProbe({
    container: CONTAINER_TYPE.MP4,
    videoTracks: [makeVideoTrack({ codec: 'avc', codecString: 'avc1.640028', canDecodeWebCodecs: true })],
    audioTracks: [makeAudioTrack({ codec: 'aac', channels: 2 })],
  });
  const caps = makeCaps();

  // auto -> Tier 0 Direct
  assert.equal(planPlayback(mp4AvcAac, caps, { preferredEngine: 'auto' }).tier, PLAYBACK_TIER.DIRECT);

  // wasm -> forces Tier 3 WASM SW even when native/MSE works
  const forcedWasm = planPlayback(mp4AvcAac, caps, { preferredEngine: 'wasm' });
  assert.equal(forcedWasm.tier, PLAYBACK_TIER.WASM_SW_VIDEO);
  assert.equal(forcedWasm.requiresWasmVideoDecoder, 'h264');
  assert.equal(forcedWasm.reason, 'user-preferred-wasm');

  // webcodecs -> forces Tier 2 WebCodecs HW
  const forcedWc = planPlayback(mp4AvcAac, caps, { preferredEngine: 'webcodecs' });
  assert.equal(forcedWc.tier, PLAYBACK_TIER.WEBCODECS_GPU);
  assert.equal(forcedWc.videoPipeline, VIDEO_PIPELINE.WEBCODECS_HW);
  assert.equal(forcedWc.reason, 'user-preferred-webcodecs');

  // webcodecs when WebCodecs cannot decode -> gracefully falls back to Tier 3 WASM SW
  const nonWcProbe = makeProbe({
    container: CONTAINER_TYPE.MKV,
    videoTracks: [makeVideoTrack({ codec: 'mpeg2', codecString: null, canDecodeWebCodecs: false })],
    audioTracks: [],
  });
  const wcFallback = planPlayback(nonWcProbe, caps, { preferredEngine: 'webcodecs' });
  assert.equal(wcFallback.tier, PLAYBACK_TIER.WASM_SW_VIDEO);
  assert.equal(wcFallback.requiresWasmVideoDecoder, 'mpeg2video');
  assert.equal(wcFallback.audioPipeline, AUDIO_PIPELINE.NONE);
  assert.equal(wcFallback.reason, 'webcodecs-unavailable-wasm-fallback');

  // native -> refuses Tier 3 WASM fallback when HEVC hardware decode is unavailable
  const hevcNoHw = makeProbe({
    container: CONTAINER_TYPE.MKV,
    videoTracks: [makeVideoTrack({ codec: 'hevc', codecString: 'hvc1.1.6.L120.90', canDecodeWebCodecs: false })],
  });
  const noHevcCaps = makeCaps({
    mseVideo: { avc: true, hevc: false, hevcMain10: false, vp9: true, av1: true },
    wasmVideoDecoder: true,
  });
  const forcedNative = planPlayback(hevcNoHw, noHevcCaps, { preferredEngine: 'native' });
  assert.equal(forcedNative.tier, PLAYBACK_TIER.UNSUPPORTED);
  assert.equal(forcedNative.errorCode, ERROR_CODE.HEVC_UNSUPPORTED);

  // When MSE is unavailable (mediaSource: false), auto falls back to Tier 2 WebCodecs GPU
  const noMseCaps = makeCaps({
    mediaSource: false,
    managedMediaSource: false,
    isChromium: false,
    isFirefox: true,
    webgpu: false,
    webGpu: false,
    webgl2: false,
    webGl2: false,
  });
  const mkvNoMse = planPlayback(
    makeProbe({ container: CONTAINER_TYPE.MKV, audioTracks: [makeAudioTrack({ codec: 'weird-audio', channels: 2 })] }),
    noMseCaps,
  );
  assert.equal(mkvNoMse.tier, PLAYBACK_TIER.WEBCODECS_GPU);
  assert.equal(mkvNoMse.gpuBackend, GPU_BACKEND.CANVAS2D);
  assert.equal(mkvNoMse.audioPipeline, AUDIO_PIPELINE.UNSUPPORTED);
  assert.equal(mkvNoMse.warningCode, ERROR_CODE.UNSUPPORTED_AUDIO_CODEC);
});

// ============================================================================
// 3. downmixAndResamplePlanar (ITU-R BS.775 5.1/7.1 -> 2.0 + Resampling) & Queue Helpers
// ============================================================================

test('downmixAndResamplePlanar implements ITU-R BS.775 5.1 & 7.1 to stereo 2.0 with distinct ArrayBuffers and soft-limiting', () => {
  const SQRT1_2 = Math.SQRT1_2;

  // 1. Mono -> Stereo duplicates into two independent ArrayBuffers
  const mono = new Float32Array([0.25, -0.5, 0.75]);
  const monoOut = downmixAndResamplePlanar(mono, 1, 3, 48000, 2, 48000);
  assert.equal(monoOut.frameCount, 3);
  assert.equal(monoOut.sampleRate, 48000);
  assert.equal(monoOut.planes.length, 2);
  assert.notEqual(monoOut.planes[0].buffer, monoOut.planes[1].buffer);
  assert.deepEqual([...monoOut.planes[0]], [0.25, -0.5, 0.75]);
  assert.deepEqual([...monoOut.planes[1]], [0.25, -0.5, 0.75]);

  // 2. ITU-R BS.775 5.1 (L, R, C, LFE, SL, SR) -> 2.0
  // Frames: [pure L, pure R, pure C, pure LFE, pure SL, pure SR, hot full-scale peak]
  const pcm51 = new Float32Array([
    1, 0, 0, 0, 0, 0, // Pure L
    0, 1, 0, 0, 0, 0, // Pure R
    0, 0, 1, 0, 0, 0, // Pure C (-3 dB into both L & R)
    0, 0, 0, 1, 0, 0, // Pure LFE (dropped per BS.775)
    0, 0, 0, 0, 1, 0, // Pure SL (-3 dB into L)
    0, 0, 0, 0, 0, 1, // Pure SR (-3 dB into R)
    1, 1, 1, 1, 1, 1, // Hot peak -> must soft-limit <= 1.0
  ]);
  const out51 = downmixAndResamplePlanar(pcm51, 6, 7, 48000, 2, 48000);
  assert.equal(out51.frameCount, 7);
  assert.notEqual(out51.planes[0].buffer, out51.planes[1].buffer);

  const [l51, r51] = out51.planes;
  assertClose(l51[0], 0.58);
  assertClose(r51[0], 0.0);
  assertClose(l51[1], 0.0);
  assertClose(r51[1], 0.58);
  assertClose(l51[2], SQRT1_2 * 0.58);
  assertClose(r51[2], SQRT1_2 * 0.58);
  assertClose(l51[3], 0.0);
  assertClose(r51[3], 0.0);
  assertClose(l51[4], SQRT1_2 * 0.58);
  assertClose(r51[4], 0.0);
  assertClose(l51[5], 0.0);
  assertClose(r51[5], SQRT1_2 * 0.58);
  assert.ok(l51[6] > 0.95 && l51[6] <= 1.0, `Expected soft-limited peak in (0.95, 1.0], got ${l51[6]}`);
  assert.ok(r51[6] > 0.95 && r51[6] <= 1.0);

  // 3. ITU-R BS.775 7.1 (L, R, C, LFE, BL, BR, SL, SR) -> 2.0
  const pcm71 = new Float32Array([
    1, 0, 0, 0, 0, 0, 0, 0, // Pure L
    0, 0, 1, 0, 0, 0, 0, 0, // Pure C
    0, 0, 0, 1, 0, 0, 0, 0, // Pure LFE (dropped)
    0, 0, 0, 0, 1, 0, 0, 0, // Pure BL -> 0.5 * 0.52 on L
    0, 0, 0, 0, 0, 1, 0, 0, // Pure BR -> 0.5 * 0.52 on R
    0, 0, 0, 0, 0, 0, 1, 0, // Pure SL -> 0.5 * 0.52 on L
    0, 0, 0, 0, 0, 0, 0, 1, // Pure SR -> 0.5 * 0.52 on R
  ]);
  const out71 = downmixAndResamplePlanar(pcm71, 8, 7, 48000, 2, 48000);
  const [l71, r71] = out71.planes;
  assertClose(l71[0], 0.52);
  assertClose(r71[0], 0.0);
  assertClose(l71[1], SQRT1_2 * 0.52);
  assertClose(r71[1], SQRT1_2 * 0.52);
  assertClose(l71[2], 0.0);
  assertClose(r71[2], 0.0);
  assertClose(l71[3], 0.5 * 0.52);
  assertClose(r71[3], 0.0);
  assertClose(l71[4], 0.0);
  assertClose(r71[4], 0.5 * 0.52);
  assertClose(l71[5], 0.5 * 0.52);
  assertClose(r71[5], 0.0);
  assertClose(l71[6], 0.0);
  assertClose(r71[6], 0.5 * 0.52);
});

test('downmixAndResamplePlanar resamples 44.1kHz -> 48kHz & 96kHz -> 48kHz accurately and handles empty input', () => {
  // Linear ramp at 44100 Hz upsampled to 48000 Hz
  const srcFrames = 441;
  const stereo = new Float32Array(srcFrames * 2);
  for (let i = 0; i < srcFrames; i++) {
    stereo[i * 2] = i / (srcFrames - 1);
    stereo[i * 2 + 1] = -(i / (srcFrames - 1));
  }

  const up = downmixAndResamplePlanar(stereo, 2, srcFrames, 44100, 2, 48000);
  assert.equal(up.sampleRate, 48000);
  assert.equal(up.frameCount, 480);
  assert.equal(up.planes[0].length, 480);
  assert.notEqual(up.planes[0].buffer, up.planes[1].buffer);
  assertClose(up.planes[0][0], 0.0, 1e-5);
  assertClose(up.planes[0][240], (240 * (44100 / 48000)) / (srcFrames - 1), 1e-4);
  assertClose(up.planes[0][479], 1.0, 1e-3);
  assertClose(up.planes[1][240], -up.planes[0][240], 1e-6);

  // 96 kHz -> 48 kHz 2:1 downsample
  const downIn = new Float32Array(100 * 2);
  for (let i = 0; i < 100; i++) {
    downIn[i * 2] = i / 99;
    downIn[i * 2 + 1] = 0.5;
  }
  const down = downmixAndResamplePlanar(downIn, 2, 100, 96000, 2, 48000);
  assert.equal(down.sampleRate, 48000);
  assert.equal(down.frameCount, 50);
  assertClose(down.planes[0][0], 0.0, 1e-5);
  assertClose(down.planes[0][25], 50 / 99, 1e-5);
  assertClose(down.planes[1][25], 0.5, 1e-5);

  // Empty frames handled safely
  const empty = downmixAndResamplePlanar(new Float32Array(0), 2, 0, 48000, 2, 48000);
  assert.equal(empty.frameCount, 0);
  assert.equal(empty.planes.length, 2);
  assert.equal(empty.planes[0].length, 0);
});

test('insertFrameSortedByPts orders B-frames ascending and computeMaxVideoQueueDepth bounds RAM by tier/resolution', () => {
  const queue = [];
  for (const pts of [0.0, 0.125, 0.0416, 0.0833, 0.1666, 0.25, 0.2083]) {
    insertFrameSortedByPts(queue, { pts });
  }
  assert.deepEqual(
    queue.map((f) => f.pts),
    [0.0, 0.0416, 0.0833, 0.125, 0.1666, 0.2083, 0.25],
  );

  assert.deepEqual(computeMaxVideoQueueDepth(PLAYBACK_TIER.WEBCODECS_GPU, 3840), {
    maxFrames: 12,
    lowWaterFrames: 5,
  });
  assert.deepEqual(computeMaxVideoQueueDepth(PLAYBACK_TIER.WASM_SW_VIDEO, 1920), {
    maxFrames: 8,
    lowWaterFrames: 3,
  });
  assert.deepEqual(computeMaxVideoQueueDepth(PLAYBACK_TIER.WASM_SW_VIDEO, 3840), {
    maxFrames: 5,
    lowWaterFrames: 2,
  });
});
