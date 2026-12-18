import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ASPECT_MODE,
  DEFAULT_VIDEO_FILTERS,
  GPU_BACKEND,
  SW_VIDEO_PIX_FMT,
  TONE_MAP_MODE,
  areVideoFiltersNeutral,
  createDefaultVideoFilters,
} from '../src/contracts.js';
import {
  SHADER_ENUM,
  UNIFORM_BYTE_SIZE,
  UNIFORM_FLOAT_COUNT,
  WGSL_EXTERNAL_SHADER,
  WGSL_POST_PROCESS_FUNCTIONS,
  WGSL_RGBA_SHADER,
  WGSL_YUV_SHADER,
} from '../src/engine/shaders-wgsl.js';
import {
  GLSL_POST_PROCESS_FUNCTIONS,
  GLSL_RGBA_FRAGMENT_SHADER,
  GLSL_VERTEX_SHADER,
  GLSL_YUV_FRAGMENT_SHADER,
} from '../src/engine/shaders-glsl.js';
import {
  GpuVideoRenderer,
  computeVideoTransformMatrix,
  detectGpuSupport,
  resolveEffectiveToneMapMode,
} from '../src/engine/gpu-renderer.js';

function assertClose(actual, expected, eps = 1e-5, label = '') {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label ? `${label}: ` : ''}expected ${actual} to be within ${eps} of ${expected}`,
  );
}

// ============================================================================
// 1. WGSL & GLSL Shader Exports and 16-Byte Uniform Layout Contracts
// ============================================================================

test('WGSL & GLSL shader exports share strictly 16-byte aligned 9xvec4 (144-byte) uniform layout', () => {
  assert.equal(UNIFORM_FLOAT_COUNT, 36);
  assert.equal(UNIFORM_BYTE_SIZE, 144);
  assert.equal(UNIFORM_BYTE_SIZE % 16, 0);

  // Verify SHADER_ENUM discriminants are contiguous integers matching shader thresholds
  assert.deepEqual(SHADER_ENUM.YUV_LAYOUT, {
    PLANAR_8BIT: 0,
    PLANAR_16BIT_LE: 1,
    NV12_8BIT: 2,
    P010_16BIT_MSB: 3,
  });
  assert.deepEqual(SHADER_ENUM.COLOR_MATRIX, {
    BT709: 0,
    BT2020: 1,
    BT601: 2,
    IDENTITY_GBR: 3,
  });
  assert.deepEqual(SHADER_ENUM.PRIMARIES, {
    BT709: 0,
    BT2020: 1,
    DISPLAY_P3: 2,
  });
  assert.deepEqual(SHADER_ENUM.TRANSFER, {
    SDR: 0,
    PQ: 1,
    HLG: 2,
  });
  assert.deepEqual(SHADER_ENUM.TONE_MAP, {
    OFF: 0,
    BT2390: 1,
    ACES: 2,
    REINHARD: 3,
    MOBIUS: 4,
    DV_PROFILE5: 5,
  });

  // WGSL exports
  const wgslShaders = [WGSL_EXTERNAL_SHADER, WGSL_RGBA_SHADER, WGSL_YUV_SHADER];
  assert.equal(typeof WGSL_POST_PROCESS_FUNCTIONS, 'string');
  assert.ok(WGSL_POST_PROCESS_FUNCTIONS.length > 500);

  const requiredUniformFields = [
    'transform0: vec4<f32>',
    'transform1: vec4<f32>',
    'texInfo: vec4<f32>',
    'yuvRange: vec4<f32>',
    'yuvMeta: vec4<f32>',
    'hdrParams: vec4<f32>',
    'colorAdj0: vec4<f32>',
    'colorAdj1: vec4<f32>',
    'miscParams: vec4<f32>',
  ];
  const sharedFunctions = [
    'pqEotfScalar',
    'hlgToLinearNits',
    'srgbOetf',
    'bt2020ToBt709',
    'displayP3ToBt709',
    'toneMapBt2390',
    'toneMapAces',
    'toneMapReinhard',
    'toneMapMobius',
    'dvProfile5IptToLinear2020Nits',
    'rgbToIptRecover',
    'yuvToRgb',
    'applyToneMappingAndGamut',
    'applyPictureAdjustments',
    'applyDeband',
    'applyCasSharpen',
  ];

  for (const wgsl of wgslShaders) {
    assert.equal(typeof wgsl, 'string');
    assert.match(wgsl, /@vertex\s+fn\s+vsMain/);
    assert.match(wgsl, /@fragment\s+fn\s+fsMain/);
    for (const field of requiredUniformFields) {
      assert.ok(wgsl.includes(field), `WGSL missing uniform field: ${field}`);
    }
    for (const fn of sharedFunctions) {
      assert.ok(wgsl.includes(`fn ${fn}(`), `WGSL missing function: ${fn}`);
    }
    // Enforce zero uniformity-unsafe bare `textureSample(` calls in WGSL
    assert.equal(
      /\btextureSample\s*\(/.test(wgsl),
      false,
      'WGSL must use textureSampleBaseClampToEdge / textureSampleLevel / textureLoad instead of bare textureSample',
    );
  }

  assert.ok(WGSL_EXTERNAL_SHADER.includes('texture_external'));
  assert.ok(WGSL_EXTERNAL_SHADER.includes('textureSampleBaseClampToEdge'));
  assert.ok(WGSL_RGBA_SHADER.includes('var uTexRgba: texture_2d<f32>'));
  assert.ok(WGSL_RGBA_SHADER.includes('textureSampleLevel'));
  assert.ok(WGSL_YUV_SHADER.includes('var uTexY: texture_2d<f32>'));
  assert.ok(WGSL_YUV_SHADER.includes('var uTexU: texture_2d<f32>'));
  assert.ok(WGSL_YUV_SHADER.includes('var uTexV: texture_2d<f32>'));
  assert.ok(WGSL_YUV_SHADER.includes('fn unpackLe16('));
  assert.ok(WGSL_YUV_SHADER.includes('fn unpackP010('));
  assert.ok(WGSL_YUV_SHADER.includes('fn samplePacked16Bilinear('));
  assert.ok(WGSL_YUV_SHADER.includes('fn sampleP010UvBilinear('));

  // GLSL ES 3.00 exports (1:1 mathematical mirror)
  assert.ok(GLSL_VERTEX_SHADER.startsWith('#version 300 es'));
  assert.ok(GLSL_VERTEX_SHADER.includes('uniform vec4 u_params[9];'));
  assert.equal(typeof GLSL_POST_PROCESS_FUNCTIONS, 'string');
  assert.ok(GLSL_POST_PROCESS_FUNCTIONS.length > 500);

  for (const frag of [GLSL_RGBA_FRAGMENT_SHADER, GLSL_YUV_FRAGMENT_SHADER]) {
    assert.ok(frag.startsWith('#version 300 es'));
    assert.ok(frag.includes('uniform vec4 u_params[9];'));
    for (const fn of sharedFunctions) {
      assert.ok(frag.includes(`${fn}(`), `GLSL fragment shader missing function: ${fn}`);
    }
  }

  assert.ok(GLSL_RGBA_FRAGMENT_SHADER.includes('uniform sampler2D u_tex0;'));
  assert.ok(GLSL_YUV_FRAGMENT_SHADER.includes('uniform sampler2D u_texY;'));
  assert.ok(GLSL_YUV_FRAGMENT_SHADER.includes('uniform sampler2D u_texU;'));
  assert.ok(GLSL_YUV_FRAGMENT_SHADER.includes('uniform sampler2D u_texV;'));
  assert.ok(GLSL_YUV_FRAGMENT_SHADER.includes('texelFetch('));
});

// ============================================================================
// 2. computeVideoTransformMatrix (Aspect, Zoom, Pan, Rotation, Flip)
// ============================================================================

test('computeVideoTransformMatrix handles aspect modes (auto/16:9/21:9/4:3/fill/cover)', () => {
  // Neutral 16:9 video inside 16:9 canvas
  const neutral = computeVideoTransformMatrix(1920, 1080, 1280, 720);
  assert.deepEqual(neutral, {
    scaleX: 1,
    scaleY: 1,
    offsetX: 0,
    offsetY: 0,
    cosR: 1,
    sinR: 0,
    flipX: 1,
    flipY: 1,
  });

  // Auto letterbox: 21:9 (2520x1080) inside 16:9 canvas
  const letterbox = computeVideoTransformMatrix(2520, 1080, 1920, 1080, { aspectMode: ASPECT_MODE.AUTO });
  assertClose(letterbox.scaleX, 1);
  assertClose(letterbox.scaleY, (16 / 9) / (21 / 9));

  // Auto pillarbox: 4:3 (1440x1080) inside 16:9 canvas
  const pillarbox = computeVideoTransformMatrix(1440, 1080, 1920, 1080, { aspectMode: ASPECT_MODE.AUTO });
  assertClose(pillarbox.scaleX, (4 / 3) / (16 / 9));
  assertClose(pillarbox.scaleY, 1);

  // Forced 16:9 on 4:3 video inside 16:9 canvas -> fills 16:9
  const force169 = computeVideoTransformMatrix(1440, 1080, 1920, 1080, { aspectMode: ASPECT_MODE.RATIO_16_9 });
  assertClose(force169.scaleX, 1);
  assertClose(force169.scaleY, 1);

  // Forced 21:9 on 16:9 video inside 16:9 canvas -> letterboxed to 21:9
  const force219 = computeVideoTransformMatrix(1920, 1080, 1920, 1080, { aspectMode: ASPECT_MODE.RATIO_21_9 });
  assertClose(force219.scaleX, 1);
  assertClose(force219.scaleY, 16 / 21);

  // Forced 4:3 on 16:9 video inside 16:9 canvas -> pillarboxed to 4:3
  const force43 = computeVideoTransformMatrix(1920, 1080, 1920, 1080, { aspectMode: ASPECT_MODE.RATIO_4_3 });
  assertClose(force43.scaleX, 0.75);
  assertClose(force43.scaleY, 1);

  // Fill stretches regardless of aspect mismatch
  const fill = computeVideoTransformMatrix(1440, 1080, 1920, 1080, { aspectMode: ASPECT_MODE.FILL });
  assertClose(fill.scaleX, 1);
  assertClose(fill.scaleY, 1);

  // Cover: 21:9 inside 16:9 expands X beyond 1.0 to crop left/right
  const coverWide = computeVideoTransformMatrix(2520, 1080, 1920, 1080, { aspectMode: ASPECT_MODE.COVER });
  assertClose(coverWide.scaleX, 21 / 16);
  assertClose(coverWide.scaleY, 1);

  // Cover: 4:3 inside 16:9 expands Y beyond 1.0 to crop top/bottom
  const coverTall = computeVideoTransformMatrix(1440, 1080, 1920, 1080, { aspectMode: ASPECT_MODE.COVER });
  assertClose(coverTall.scaleX, 1);
  assertClose(coverTall.scaleY, 4 / 3);
});

test('computeVideoTransformMatrix handles zoom, pan, 90/180/270 rotation, flipH/flipV, and bounds clamping', () => {
  // Zoom + pan + flip
  const zpf = computeVideoTransformMatrix(1920, 1080, 1920, 1080, {
    zoom: 2.0,
    panX: 0.35,
    panY: -0.4,
    flipH: true,
    flipV: true,
  });
  assertClose(zpf.scaleX, 2.0);
  assertClose(zpf.scaleY, 2.0);
  assertClose(zpf.offsetX, 0.35);
  assertClose(zpf.offsetY, -0.4);
  assert.equal(zpf.flipX, -1);
  assert.equal(zpf.flipY, -1);

  // Clamping out-of-range zoom & pan
  const clampedHigh = computeVideoTransformMatrix(1920, 1080, 1920, 1080, {
    zoom: 99,
    panX: 5,
    panY: -5,
  });
  assertClose(clampedHigh.scaleX, 3.0);
  assertClose(clampedHigh.scaleY, 3.0);
  assertClose(clampedHigh.offsetX, 1.0);
  assertClose(clampedHigh.offsetY, -1.0);

  const clampedLow = computeVideoTransformMatrix(1920, 1080, 1920, 1080, { zoom: 0.1 });
  assertClose(clampedLow.scaleX, 0.5);
  assertClose(clampedLow.scaleY, 0.5);

  // 90 deg rotation swaps 16:9 into 9:16 inside 16:9 canvas
  const rot90 = computeVideoTransformMatrix(1920, 1080, 1920, 1080, { rotation: 90 });
  assert.equal(rot90.cosR, 0);
  assert.equal(rot90.sinR, 1);
  assert.equal(Object.is(rot90.cosR, -0), false);
  assertClose(rot90.scaleX, (9 / 16) / (16 / 9));
  assertClose(rot90.scaleY, 1);

  // 180 deg rotation preserves aspect
  const rot180 = computeVideoTransformMatrix(1920, 1080, 1920, 1080, { rotation: 180 });
  assert.equal(rot180.cosR, -1);
  assert.equal(rot180.sinR, 0);
  assert.equal(Object.is(rot180.sinR, -0), false);
  assertClose(rot180.scaleX, 1);
  assertClose(rot180.scaleY, 1);

  // 270 deg (and -90 deg equivalence)
  const rot270 = computeVideoTransformMatrix(1920, 1080, 1920, 1080, { rotation: 270 });
  const rotNeg90 = computeVideoTransformMatrix(1920, 1080, 1920, 1080, { rotation: -90 });
  assert.equal(rot270.cosR, 0);
  assert.equal(rot270.sinR, -1);
  assertClose(rot270.scaleX, (9 / 16) / (16 / 9));
  assert.deepEqual(rotNeg90, rot270);

  // Only flipH vs only flipV
  assert.equal(computeVideoTransformMatrix(1920, 1080, 1920, 1080, { flipH: true }).flipX, -1);
  assert.equal(computeVideoTransformMatrix(1920, 1080, 1920, 1080, { flipH: true }).flipY, 1);
  assert.equal(computeVideoTransformMatrix(1920, 1080, 1920, 1080, { flipV: true }).flipX, 1);
  assert.equal(computeVideoTransformMatrix(1920, 1080, 1920, 1080, { flipV: true }).flipY, -1);

  // Invalid dimensions fall back cleanly without NaN
  const invalid = computeVideoTransformMatrix(0, NaN, -10, 0, { zoom: NaN, panX: Infinity });
  assert.equal(invalid.scaleX, 1);
  assert.equal(invalid.scaleY, 1);
  assert.equal(invalid.offsetX, 0);
  assert.equal(invalid.offsetY, 0);
});

// ============================================================================
// 3. resolveEffectiveToneMapMode
// ============================================================================

test('resolveEffectiveToneMapMode resolves auto HDR PQ/HLG, DV Profile 5/8, off, and manual overrides', () => {
  // Missing / SDR colorInfo -> OFF
  assert.equal(resolveEffectiveToneMapMode(null, null), TONE_MAP_MODE.OFF);
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { transfer: 'bt709', isHdr: false, hdrFormat: 'sdr' }),
    TONE_MAP_MODE.OFF,
  );

  // Auto HDR PQ / HDR10 -> BT.2390
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { transfer: 'pq', isHdr: true, hdrFormat: 'hdr10' }),
    TONE_MAP_MODE.BT2390,
  );
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { transfer: 'pq' }),
    TONE_MAP_MODE.BT2390,
  );

  // Auto HDR HLG -> BT.2390
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { transfer: 'hlg', isHdr: true, hdrFormat: 'hlg' }),
    TONE_MAP_MODE.BT2390,
  );

  // Auto Dolby Vision Profile 5 (by dvProfile, codecString, or untagged dolby-vision) -> DV_PROFILE5
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { dvProfile: 5, hdrFormat: 'dolby-vision' }),
    TONE_MAP_MODE.DV_PROFILE5,
  );
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { codecString: 'dvh1.05.06' }),
    TONE_MAP_MODE.DV_PROFILE5,
  );
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { codecString: 'dvhe.05.09' }),
    TONE_MAP_MODE.DV_PROFILE5,
  );
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { hdrFormat: 'dolby-vision', transfer: null }),
    TONE_MAP_MODE.DV_PROFILE5,
  );

  // Dolby Vision Profile 8.1 / 7 with HDR10/HLG base layer -> BT.2390
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { hdrFormat: 'dolby-vision', dvProfile: 8, transfer: 'pq' }),
    TONE_MAP_MODE.BT2390,
  );
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.AUTO }, { hdrFormat: 'dolby-vision', dvProfile: 7 }),
    TONE_MAP_MODE.BT2390,
  );

  // Manual OFF overrides HDR10 and DV Profile 5
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.OFF }, { transfer: 'pq', isHdr: true, hdrFormat: 'hdr10' }),
    TONE_MAP_MODE.OFF,
  );
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: TONE_MAP_MODE.OFF }, { dvProfile: 5, hdrFormat: 'dolby-vision' }),
    TONE_MAP_MODE.OFF,
  );

  // Explicit manual tone-mapping overrides work regardless of colorInfo
  for (const explicitMode of [
    TONE_MAP_MODE.BT2390,
    TONE_MAP_MODE.ACES,
    TONE_MAP_MODE.REINHARD,
    TONE_MAP_MODE.MOBIUS,
    TONE_MAP_MODE.DV_PROFILE5,
  ]) {
    assert.equal(
      resolveEffectiveToneMapMode({ toneMapMode: explicitMode }, { hdrFormat: 'sdr', isHdr: false }),
      explicitMode,
    );
  }

  // Unknown toneMapMode falls back to AUTO resolution
  assert.equal(
    resolveEffectiveToneMapMode({ toneMapMode: 'unknown-mapper' }, { transfer: 'pq' }),
    TONE_MAP_MODE.BT2390,
  );
});

// ============================================================================
// 4. detectGpuSupport & areVideoFiltersNeutral
// ============================================================================

test('detectGpuSupport safely detects headless Node and mocked browser capabilities', () => {
  // In pure Node without DOM/WebGPU globals
  assert.deepEqual(detectGpuSupport(), {
    webgpu: false,
    webgl2: false,
    canvas2d: false,
  });

  // Mock document + navigator.gpu and verify temporary WebGL2 context is released
  const prevDoc = globalThis.document;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let loseContextCalled = 0;

  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { gpu: { requestAdapter: async () => null } },
    });
    globalThis.document = {
      createElement(tag) {
        assert.equal(tag, 'canvas');
        return {
          getContext(kind) {
            if (kind === 'webgl2') {
              return {
                getExtension(name) {
                  if (name === 'WEBGL_lose_context') {
                    return { loseContext: () => { loseContextCalled += 1; } };
                  }
                  return null;
                },
              };
            }
            if (kind === '2d') return {};
            return null;
          },
        };
      },
    };

    assert.deepEqual(detectGpuSupport(), {
      webgpu: true,
      webgl2: true,
      canvas2d: true,
    });
    assert.equal(loseContextCalled, 1);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
  }
});

test('areVideoFiltersNeutral detects every non-neutral picture, tone-map, and geometry change', () => {
  assert.equal(areVideoFiltersNeutral(null), true);
  assert.equal(areVideoFiltersNeutral(undefined), true);
  assert.equal(areVideoFiltersNeutral({}), true);
  assert.equal(areVideoFiltersNeutral(DEFAULT_VIDEO_FILTERS), true);
  assert.equal(areVideoFiltersNeutral(createDefaultVideoFilters()), true);
  assert.equal(areVideoFiltersNeutral({ rotation: 360 }), true);
  assert.equal(areVideoFiltersNeutral({ rotation: -360 }), true);

  const nonNeutralMutations = [
    { brightness: 0.1 },
    { contrast: 1.2 },
    { saturation: 0.8 },
    { gamma: 1.15 },
    { hue: 15 },
    { temperature: -0.25 },
    { sharpen: 0.4 },
    { deband: true },
    { toneMapMode: TONE_MAP_MODE.ACES },
    { toneMapMode: TONE_MAP_MODE.OFF },
    { hdrPeakNits: 4000 },
    { aspectMode: ASPECT_MODE.RATIO_21_9 },
    { zoom: 1.25 },
    { panX: 0.1 },
    { panY: -0.1 },
    { rotation: 90 },
    { rotation: 180 },
    { flipH: true },
    { flipV: true },
  ];

  for (const patch of nonNeutralMutations) {
    assert.equal(
      areVideoFiltersNeutral(createDefaultVideoFilters(patch)),
      false,
      `Expected non-neutral for ${JSON.stringify(patch)}`,
    );
  }
});

// ============================================================================
// 5. GpuVideoRenderer Canvas2D Fallback & Lifecycle Cleanup
// ============================================================================

function createMock2dContext() {
  const calls = [];
  const ctx = {
    calls,
    fillStyle: '',
    filter: 'none',
    lastImageData: null,
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    fillRect(x, y, w, h) { calls.push(['fillRect', x, y, w, h, this.fillStyle]); },
    translate(x, y) { calls.push(['translate', x, y]); },
    scale(x, y) { calls.push(['scale', x, y]); },
    rotate(rad) { calls.push(['rotate', rad]); },
    drawImage(...args) { calls.push(['drawImage', ...args]); },
    createImageData(w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    putImageData(imgData, x, y) {
      this.lastImageData = imgData;
      calls.push(['putImageData', imgData.width, imgData.height, x, y]);
    },
  };
  return ctx;
}

test('GpuVideoRenderer falls back to Canvas2D, renders VideoFrame & YUV without closing caller frame, and cleans up on destroy', async () => {
  const mainCtx = createMock2dContext();
  const offscreenContexts = [];
  const mainCanvas = {
    width: 0,
    height: 0,
    getContext(kind) {
      if (kind === '2d') return mainCtx;
      return null; // Force WebGPU & WebGL2 unavailable -> Canvas2D fallback
    },
  };

  const prevDoc = globalThis.document;
  try {
    globalThis.document = {
      createElement(tag) {
        assert.equal(tag, 'canvas');
        const c2d = createMock2dContext();
        offscreenContexts.push(c2d);
        return {
          width: 0,
          height: 0,
          getContext(kind) {
            return kind === '2d' ? c2d : null;
          },
        };
      },
    };

    const backendChanges = [];
    const renderer = new GpuVideoRenderer(mainCanvas, {
      preferWebGPU: true,
      onBackendChange: (b) => backendChanges.push(b),
    });

    assert.equal(renderer.getBackend(), GPU_BACKEND.NONE);

    const backend = await renderer.init();
    assert.equal(backend, GPU_BACKEND.CANVAS2D);
    assert.equal(renderer.getBackend(), GPU_BACKEND.CANVAS2D);
    assert.deepEqual(backendChanges, [GPU_BACKEND.CANVAS2D]);

    // Idempotent second init returns same backend without duplicate callback
    assert.equal(await renderer.init(), GPU_BACKEND.CANVAS2D);
    assert.deepEqual(backendChanges, [GPU_BACKEND.CANVAS2D]);

    // Resize respects DPR
    renderer.resize(640, 360, 2);
    assert.equal(mainCanvas.width, 1280);
    assert.equal(mainCanvas.height, 720);

    // setFilters / getFilters returns defensive copy
    renderer.setFilters({ brightness: 0.2, contrast: 1.2, flipH: true, rotation: 90 });
    const f1 = renderer.getFilters();
    assert.equal(f1.brightness, 0.2);
    assert.equal(f1.flipH, true);
    f1.brightness = -0.9;
    assert.equal(renderer.getFilters().brightness, 0.2);

    // renderVideoFrame MUST NOT call close() on caller's VideoFrame
    let videoFrameClosed = false;
    const fakeVideoFrame = {
      displayWidth: 1920,
      displayHeight: 1080,
      codedWidth: 1920,
      codedHeight: 1080,
      close() { videoFrameClosed = true; },
    };
    assert.equal(renderer.renderVideoFrame(fakeVideoFrame), true);
    assert.equal(videoFrameClosed, false);
    assert.ok(mainCtx.calls.some(([op]) => op === 'drawImage'));
    assert.ok(mainCtx.calls.some(([op, fx, fy]) => op === 'scale' && fx === -1 && fy === 1));
    assert.match(mainCtx.filter, /brightness\(1\.200\)/);
    assert.match(mainCtx.filter, /contrast\(1\.200\)/);

    // Rejects HTMLVideoElement with readyState < 2 or zero dimensions
    assert.equal(renderer.renderVideoFrame({ videoWidth: 1920, videoHeight: 1080, readyState: 1 }), false);
    assert.equal(renderer.renderVideoFrame({ displayWidth: 0, displayHeight: 0 }), false);

    // renderYuvFrame on Canvas2D converts 8-bit limited-range YUV420P white (Y=235, U=128, V=128) -> ~(255,255,255,255)
    renderer.setFilters(DEFAULT_VIDEO_FILTERS);
    renderer.setColorInfo({ primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false });
    const w = 4;
    const h = 4;
    const yPlane = new Uint8Array(w * h).fill(235);
    const uPlane = new Uint8Array((w / 2) * (h / 2)).fill(128);
    const vPlane = new Uint8Array((w / 2) * (h / 2)).fill(128);
    const yuvOk = renderer.renderYuvFrame({
      width: w,
      height: h,
      format: SW_VIDEO_PIX_FMT.YUV420P,
      bitDepth: 8,
      ptsUs: 0,
      durationUs: 41666,
      planes: [yPlane, uPlane, vPlane],
      linesize: [w, w / 2, w / 2],
      colorPrimaries: 1,
      colorTrc: 1,
      colorSpace: 1,
      colorRange: 1,
    });
    assert.equal(yuvOk, true);
    assert.ok(offscreenContexts.length >= 1);
    const px = offscreenContexts[0].lastImageData.data;
    assert.equal(px[0], 255);
    assert.equal(px[1], 255);
    assert.equal(px[2], 255);
    assert.equal(px[3], 255);

    // Also verify 10-bit YUV420P10LE (Y=940, U=512, V=512 limited -> white) & NV12 on Canvas2D fallback
    const y10 = new Uint8Array(w * h * 2);
    const u10 = new Uint8Array((w / 2) * (h / 2) * 2);
    const v10 = new Uint8Array((w / 2) * (h / 2) * 2);
    for (let i = 0; i < w * h; i++) { y10[i * 2] = 940 & 0xff; y10[i * 2 + 1] = (940 >> 8) & 0xff; }
    for (let i = 0; i < (w / 2) * (h / 2); i++) {
      u10[i * 2] = 512 & 0xff; u10[i * 2 + 1] = (512 >> 8) & 0xff;
      v10[i * 2] = 512 & 0xff; v10[i * 2 + 1] = (512 >> 8) & 0xff;
    }
    assert.equal(renderer.renderYuvFrame({
      width: w,
      height: h,
      format: SW_VIDEO_PIX_FMT.YUV420P10LE,
      bitDepth: 10,
      ptsUs: 1000,
      durationUs: 41666,
      planes: [y10, u10, v10],
      linesize: [w * 2, w, w],
      colorPrimaries: 1,
      colorTrc: 1,
      colorSpace: 1,
      colorRange: 1,
    }), true);
    assert.equal(offscreenContexts[0].lastImageData.data[0], 255);

    const nv12Y = new Uint8Array(w * h).fill(16); // limited black
    const nv12Uv = new Uint8Array((w / 2) * (h / 2) * 2).fill(128);
    assert.equal(renderer.renderYuvFrame({
      width: w,
      height: h,
      format: SW_VIDEO_PIX_FMT.NV12,
      bitDepth: 8,
      ptsUs: 2000,
      durationUs: 41666,
      planes: [nv12Y, nv12Uv],
      linesize: [w, w],
      colorPrimaries: 1,
      colorTrc: 1,
      colorSpace: 1,
      colorRange: 1,
    }), true);
    assert.equal(offscreenContexts[0].lastImageData.data[0], 0);
    assert.equal(offscreenContexts[0].lastImageData.data[3], 255);

    // Rejects malformed YUV frame (missing planes)
    assert.equal(
      renderer.renderYuvFrame({ width: 4, height: 4, format: SW_VIDEO_PIX_FMT.YUV420P, planes: [yPlane] }),
      false,
    );

    // clear() paints black
    mainCtx.calls.length = 0;
    renderer.clear();
    assert.ok(mainCtx.calls.some(([op, x, y, cw, ch, style]) => (
      op === 'fillRect' && x === 0 && y === 0 && cw === 1280 && ch === 720 && style === '#000'
    )));

    // destroy() cleans up state, is idempotent, and prevents post-destroy rendering/init
    renderer.destroy();
    assert.equal(renderer.getBackend(), GPU_BACKEND.NONE);
    renderer.destroy(); // idempotent
    assert.equal(renderer.renderVideoFrame(fakeVideoFrame), false);
    assert.equal(await renderer.init(), GPU_BACKEND.NONE);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('GpuVideoRenderer returns GPU_BACKEND.NONE cleanly when canvas provides no contexts', async () => {
  const emptyCanvas = { width: 320, height: 180, getContext: () => null };
  const renderer = new GpuVideoRenderer(emptyCanvas);
  assert.equal(await renderer.init(), GPU_BACKEND.NONE);
  assert.equal(renderer.getBackend(), GPU_BACKEND.NONE);
  assert.equal(renderer.renderVideoFrame({ displayWidth: 320, displayHeight: 180 }), false);
  renderer.destroy();
});
