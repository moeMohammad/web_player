/**
 * WebGPU WGSL video rendering and mpv/IINA-class post-processing shaders.
 *
 * Pure ESM string module with zero DOM dependencies so it can be imported in
 * main-thread code, Web Workers, and Node.js verification/unit tests.
 *
 * Uniform buffer layout (9 x vec4<f32> = 36 floats = 144 bytes, strictly 16-byte aligned):
 *   u.transform0 : (scaleX, scaleY, offsetX, offsetY)
 *   u.transform1 : (cosR, sinR, flipX, flipY)
 *   u.texInfo    : (texWidth, texHeight, invTexWidth, invTexHeight)
 *   u.yuvRange   : (yOffset, yScale, cOffset, cScale)
 *   u.yuvMeta    : (yuvLayout, colorMatrix, invMaxSample, sourcePrimaries)
 *   u.hdrParams  : (toneMapModeId, transferFuncId, hdrPeakNits, outputExtendedHdr)
 *   u.colorAdj0  : (brightness, contrast, saturation, gamma)
 *   u.colorAdj1  : (hueRad, temperature, sharpen, deband)
 *   u.miscParams : (frameCounter, chromaWidth, chromaHeight, isSourceYuv)
 */

export const UNIFORM_FLOAT_COUNT = 36;
export const UNIFORM_BYTE_SIZE = UNIFORM_FLOAT_COUNT * 4;

/** Numeric shader enum constants shared between JS uniform packing, WGSL, and GLSL. */
export const SHADER_ENUM = Object.freeze({
  YUV_LAYOUT: Object.freeze({
    PLANAR_8BIT: 0,
    PLANAR_16BIT_LE: 1,
    NV12_8BIT: 2,
    P010_16BIT_MSB: 3,
  }),
  COLOR_MATRIX: Object.freeze({
    BT709: 0,
    BT2020: 1,
    BT601: 2,
    IDENTITY_GBR: 3,
  }),
  PRIMARIES: Object.freeze({
    BT709: 0,
    BT2020: 1,
    DISPLAY_P3: 2,
  }),
  TRANSFER: Object.freeze({
    SDR: 0,
    PQ: 1,
    HLG: 2,
  }),
  TONE_MAP: Object.freeze({
    OFF: 0,
    BT2390: 1,
    ACES: 2,
    REINHARD: 3,
    MOBIUS: 4,
    DV_PROFILE5: 5,
  }),
});

const WGSL_UNIFORMS_AND_VERTEX = /* wgsl */ `
struct Uniforms {
  transform0: vec4<f32>,
  transform1: vec4<f32>,
  texInfo: vec4<f32>,
  yuvRange: vec4<f32>,
  yuvMeta: vec4<f32>,
  hdrParams: vec4<f32>,
  colorAdj0: vec4<f32>,
  colorAdj1: vec4<f32>,
  miscParams: vec4<f32>,
};

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var uSampler: sampler;

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VertexOut {
  var quadPos: vec2<f32>;
  var quadUv: vec2<f32>;

  if (vid == 0u) {
    quadPos = vec2<f32>(-1.0, 1.0);
    quadUv = vec2<f32>(0.0, 0.0);
  } else if (vid == 1u) {
    quadPos = vec2<f32>(1.0, 1.0);
    quadUv = vec2<f32>(1.0, 0.0);
  } else if (vid == 2u) {
    quadPos = vec2<f32>(-1.0, -1.0);
    quadUv = vec2<f32>(0.0, 1.0);
  } else {
    quadPos = vec2<f32>(1.0, -1.0);
    quadUv = vec2<f32>(1.0, 1.0);
  }

  let scale = u.transform0.xy;
  let offset = u.transform0.zw;
  let cosR = u.transform1.x;
  let sinR = u.transform1.y;
  let flip = u.transform1.zw;

  let pos = vec2<f32>(
    quadPos.x * scale.x + offset.x,
    quadPos.y * scale.y + offset.y
  );

  // Flip in display space, then inverse-rotate to sample source UV clockwise by R.
  let centered = (quadUv - vec2<f32>(0.5, 0.5)) * flip;
  let rotUv = vec2<f32>(
    centered.x * cosR + centered.y * sinR,
    -centered.x * sinR + centered.y * cosR
  ) + vec2<f32>(0.5, 0.5);

  var out: VertexOut;
  out.position = vec4<f32>(pos, 0.0, 1.0);
  out.uv = rotUv;
  return out;
}
`;

export const WGSL_POST_PROCESS_FUNCTIONS = /* wgsl */ `
const SDR_WHITE_NITS: f32 = 203.0;
const PQ_M1: f32 = 0.1593017578125;
const PQ_M2: f32 = 78.84375;
const PQ_C1: f32 = 0.8359375;
const PQ_C2: f32 = 18.8515625;
const PQ_C3: f32 = 18.6875;

const HLG_A: f32 = 0.17883277;
const HLG_B: f32 = 0.28466892;
const HLG_C: f32 = 0.55991073;

const BT2020_LUMA: vec3<f32> = vec3<f32>(0.2627, 0.6780, 0.0593);
const BT709_LUMA: vec3<f32> = vec3<f32>(0.2126, 0.7152, 0.0722);

fn pqEotfScalar(e: f32) -> f32 {
  let c = clamp(e, 0.0, 1.0);
  if (c <= 0.0) {
    return 0.0;
  }
  let p = pow(c, 1.0 / PQ_M2);
  let num = max(p - PQ_C1, 0.0);
  let den = max(PQ_C2 - PQ_C3 * p, 1e-6);
  return pow(num / den, 1.0 / PQ_M1);
}

fn pqEotf(rgb: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    pqEotfScalar(rgb.x),
    pqEotfScalar(rgb.y),
    pqEotfScalar(rgb.z)
  );
}

fn pqOetfScalar(l: f32) -> f32 {
  let c = clamp(l, 0.0, 1.0);
  if (c <= 0.0) {
    return 0.0;
  }
  let y = pow(c, PQ_M1);
  let num = PQ_C1 + PQ_C2 * y;
  let den = 1.0 + PQ_C3 * y;
  return pow(max(num / den, 0.0), PQ_M2);
}

fn hlgInvOetfScalar(e: f32) -> f32 {
  let c = clamp(e, 0.0, 1.0);
  if (c <= 0.5) {
    return (c * c) * (1.0 / 3.0);
  }
  return (exp((c - HLG_C) / HLG_A) + HLG_B) * (1.0 / 12.0);
}

fn hlgToLinearNits(rgb: vec3<f32>, peakNits: f32) -> vec3<f32> {
  let scene = vec3<f32>(
    hlgInvOetfScalar(rgb.x),
    hlgInvOetfScalar(rgb.y),
    hlgInvOetfScalar(rgb.z)
  );
  let lw = clamp(peakNits, 100.0, 10000.0);
  let sysGamma = clamp(1.2 + 0.42 * (log(lw / 1000.0) / log(10.0)), 1.0, 1.5);
  let ys = max(dot(scene, BT2020_LUMA), 1e-6);
  let ootfGain = lw * pow(ys, sysGamma - 1.0);
  return scene * ootfGain;
}

fn srgbOetfScalar(x: f32) -> f32 {
  let ax = abs(x);
  var out: f32;
  if (ax <= 0.0031308) {
    out = 12.92 * ax;
  } else {
    out = 1.055 * pow(ax, 1.0 / 2.4) - 0.055;
  }
  return select(-out, out, x >= 0.0);
}

fn srgbOetf(rgb: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    srgbOetfScalar(rgb.x),
    srgbOetfScalar(rgb.y),
    srgbOetfScalar(rgb.z)
  );
}

fn bt2020ToBt709(rgb: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    dot(vec3<f32>(1.6604910, -0.5876411, -0.0728499), rgb),
    dot(vec3<f32>(-0.1245505, 1.1328999, -0.0083494), rgb),
    dot(vec3<f32>(-0.0181508, -0.1005789, 1.1187297), rgb)
  );
}

fn displayP3ToBt709(rgb: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    dot(vec3<f32>(1.2249401, -0.2249401, 0.0), rgb),
    dot(vec3<f32>(-0.0420569, 1.0420569, 0.0), rgb),
    dot(vec3<f32>(-0.0196376, -0.0786361, 1.0982737), rgb)
  );
}

fn softGamutClipSdr(rgbIn: vec3<f32>) -> vec3<f32> {
  var c = rgbIn;
  let y = dot(c, BT709_LUMA);
  let minC = min(c.x, min(c.y, c.z));
  if (minC < 0.0 && y > 0.0) {
    let t = clamp(y / max(y - minC, 1e-6), 0.0, 1.0);
    c = mix(vec3<f32>(y), c, t);
  }
  let maxC = max(c.x, max(c.y, c.z));
  if (maxC > 1.0) {
    if (y < 1.0) {
      let t = clamp((1.0 - y) / max(maxC - y, 1e-6), 0.0, 1.0);
      c = mix(vec3<f32>(y), c, t);
    } else {
      c = vec3<f32>(1.0);
    }
  }
  return clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
}

fn softHighlightDesat(rgb: vec3<f32>, lumaWeights: vec3<f32>) -> vec3<f32> {
  let maxC = max(rgb.x, max(rgb.y, rgb.z));
  if (maxC <= 1.0) {
    return rgb;
  }
  let y = clamp(dot(rgb, lumaWeights), 0.0, 1.0);
  let t = clamp((1.0 - y) / max(maxC - y, 1e-6), 0.0, 1.0);
  return mix(vec3<f32>(y), rgb, t);
}

// ITU-R BT.2390-9 EETF Hermite spline in PQ space (mpv gold standard)
fn toneMapBt2390(rgbNits: vec3<f32>, peakNits: f32) -> vec3<f32> {
  let srcPeak = clamp(peakNits, 100.0, 10000.0);
  if (srcPeak <= SDR_WHITE_NITS) {
    return max(rgbNits, vec3<f32>(0.0)) / max(srcPeak, 1.0);
  }

  let eMax = max(pqOetfScalar(srcPeak * 0.0001), 1e-5);
  let maxLum = pqOetfScalar(SDR_WHITE_NITS * 0.0001) / eMax;
  let ks = max(1.5 * maxLum - 0.5, 0.0);

  let linIn = max(rgbNits, vec3<f32>(0.0));
  let lumaIn = dot(linIn, BT2020_LUMA);
  if (lumaIn <= 1e-6) {
    return vec3<f32>(0.0);
  }

  let e1 = clamp(pqOetfScalar(lumaIn * 0.0001) / eMax, 0.0, 1.0);
  var e2 = e1;
  if (e1 >= ks) {
    let t = clamp((e1 - ks) / max(1.0 - ks, 1e-6), 0.0, 1.0);
    let t2 = t * t;
    let t3 = t2 * t;
    e2 = (2.0 * t3 - 3.0 * t2 + 1.0) * ks
       + (t3 - 2.0 * t2 + t) * (1.0 - ks)
       + (-2.0 * t3 + 3.0 * t2) * maxLum;
  }

  let lumaOutNits = pqEotfScalar(e2 * eMax) * 10000.0;
  let scaled = (linIn * (lumaOutNits / max(lumaIn, 1e-6))) / SDR_WHITE_NITS;
  return softHighlightDesat(scaled, BT2020_LUMA);
}

fn acesNarkowiczScalar(x: f32) -> f32 {
  let v = max(x, 0.0);
  return clamp((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14), 0.0, 1.0);
}

fn toneMapAces(rgbNits: vec3<f32>, peakNits: f32) -> vec3<f32> {
  let srcPeak = clamp(peakNits, 100.0, 10000.0);
  let rgbRel = max(rgbNits, vec3<f32>(0.0)) / SDR_WHITE_NITS;
  let peakRel = max(srcPeak / SDR_WHITE_NITS, 1.0);
  let exposure = 0.6;
  let whiteNorm = max(acesNarkowiczScalar(peakRel * exposure), 1e-4);
  let mapped = vec3<f32>(
    acesNarkowiczScalar(rgbRel.x * exposure),
    acesNarkowiczScalar(rgbRel.y * exposure),
    acesNarkowiczScalar(rgbRel.z * exposure)
  ) / whiteNorm;
  return clamp(mapped, vec3<f32>(0.0), vec3<f32>(1.0));
}

// Extended luminance-preserving Reinhard (Reinhard 2002 Eq. 4)
fn toneMapReinhard(rgbNits: vec3<f32>, peakNits: f32) -> vec3<f32> {
  let srcPeak = clamp(peakNits, 100.0, 10000.0);
  let rgbRel = max(rgbNits, vec3<f32>(0.0)) / SDR_WHITE_NITS;
  let lWhite = max(srcPeak / SDR_WHITE_NITS, 1.0);
  let lumaIn = dot(rgbRel, BT2020_LUMA);
  if (lumaIn <= 1e-6) {
    return vec3<f32>(0.0);
  }
  let lumaOut = (lumaIn * (1.0 + lumaIn / (lWhite * lWhite))) / (1.0 + lumaIn);
  let scaled = rgbRel * (lumaOut / lumaIn);
  return softHighlightDesat(scaled, BT2020_LUMA);
}

// mpv / libplacebo Mobius linear-knee rolloff (C1 smooth at j = 0.3)
fn toneMapMobius(rgbNits: vec3<f32>, peakNits: f32) -> vec3<f32> {
  let srcPeak = clamp(peakNits, 100.0, 10000.0);
  let rgbRel = max(rgbNits, vec3<f32>(0.0)) / SDR_WHITE_NITS;
  let peak = max(srcPeak / SDR_WHITE_NITS, 1.0);
  if (peak <= 1.0001) {
    return clamp(rgbRel, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let lumaIn = dot(rgbRel, BT2020_LUMA);
  if (lumaIn <= 1e-6) {
    return vec3<f32>(0.0);
  }
  let j = 0.3;
  var lumaOut = lumaIn;
  if (lumaIn > j) {
    let a = -j * j * (peak - 1.0) / max(j * j - 2.0 * j + peak, 1e-6);
    let b = (j * j - 2.0 * j * peak + peak) / max(peak - 1.0, 1e-6);
    let k = (b * b + 2.0 * b * j + j * j) / max(b - a, 1e-6);
    lumaOut = k * (lumaIn + a) / max(lumaIn + b, 1e-6);
  }
  let scaled = rgbRel * (lumaOut / lumaIn);
  return softHighlightDesat(scaled, BT2020_LUMA);
}

// Dolby Vision Profile 5: IPTPQc0/c2 -> PQ-LMS -> Linear LMS -> Linear BT.2020 (nits)
fn dvProfile5IptToLinear2020Nits(ipt: vec3<f32>) -> vec3<f32> {
  let I = clamp(ipt.x, 0.0, 1.0);
  let P = ipt.y;
  let T = ipt.z;

  // IPTPQc2 -> PQ-encoded LMS (Ebner-Fairchild / Dolby Vision Profile 5 baseline)
  let lmsPq = vec3<f32>(
    I + 0.097569 * P + 0.205226 * T,
    I - 0.113880 * P + 0.133217 * T,
    I + 0.032615 * P - 0.676890 * T
  );

  let lmsLin = pqEotf(clamp(lmsPq, vec3<f32>(0.0), vec3<f32>(1.0)));

  // Linear LMS -> Linear Rec.2020 (exact BT.2100 inverse LMS matrix)
  let rgb2020 = vec3<f32>(
    dot(vec3<f32>(3.4366067, -2.5064521, 0.0698454), lmsLin),
    dot(vec3<f32>(-0.7913296, 1.9836005, -0.1922709), lmsLin),
    dot(vec3<f32>(-0.0259499, -0.0989137, 1.1248636), lmsLin)
  );
  return max(rgb2020, vec3<f32>(0.0)) * 10000.0;
}

// Recover (I, P, T) from RGB when browser already decoded DV Profile 5 via standard YCbCr->RGB
fn rgbToIptRecover(rgb: vec3<f32>, colorMatrix: f32) -> vec3<f32> {
  if (colorMatrix > 0.5 && colorMatrix < 1.5) {
    // BT.2020 RGB -> YCbCr
    return vec3<f32>(
      dot(vec3<f32>(0.262700, 0.678000, 0.059300), rgb),
      dot(vec3<f32>(-0.139630, -0.360370, 0.500000), rgb),
      dot(vec3<f32>(0.500000, -0.459786, -0.040214), rgb)
    );
  }
  if (colorMatrix >= 1.5 && colorMatrix < 2.5) {
    // BT.601 RGB -> YCbCr
    return vec3<f32>(
      dot(vec3<f32>(0.299000, 0.587000, 0.114000), rgb),
      dot(vec3<f32>(-0.168736, -0.331264, 0.500000), rgb),
      dot(vec3<f32>(0.500000, -0.418688, -0.081312), rgb)
    );
  }
  // BT.709 RGB -> YCbCr (default browser decode for untagged DV P5)
  return vec3<f32>(
    dot(vec3<f32>(0.212600, 0.715200, 0.072200), rgb),
    dot(vec3<f32>(-0.114572, -0.385428, 0.500000), rgb),
    dot(vec3<f32>(0.500000, -0.454153, -0.045847), rgb)
  );
}

fn yuvToRgb(yuv: vec3<f32>, colorMatrix: f32) -> vec3<f32> {
  let y = yuv.x;
  let uVal = yuv.y;
  let vVal = yuv.z;

  if (colorMatrix >= 2.5) {
    // Identity GBR: plane0 = G, plane1 = B, plane2 = R
    return vec3<f32>(vVal, y, uVal);
  }
  if (colorMatrix >= 1.5) {
    // BT.601
    return vec3<f32>(
      y + 1.402000 * vVal,
      y - 0.344136 * uVal - 0.714136 * vVal,
      y + 1.772000 * uVal
    );
  }
  if (colorMatrix >= 0.5) {
    // BT.2020 NCL
    return vec3<f32>(
      y + 1.474600 * vVal,
      y - 0.164553 * uVal - 0.571353 * vVal,
      y + 1.881400 * uVal
    );
  }
  // BT.709
  return vec3<f32>(
    y + 1.574800 * vVal,
    y - 0.187324 * uVal - 0.468124 * vVal,
    y + 1.855600 * uVal
  );
}

fn applyToneMappingAndGamut(colorIn: vec3<f32>) -> vec3<f32> {
  let mode = u.hdrParams.x;
  let transfer = u.hdrParams.y;
  let peakNits = u.hdrParams.z;
  let extendedHdr = u.hdrParams.w > 0.5;
  let primaries = u.yuvMeta.w;

  // Dolby Vision Profile 5 (input is IPTPQc0/c2)
  if (mode > 4.5) {
    let rgb2020Nits = dvProfile5IptToLinear2020Nits(colorIn);
    if (extendedHdr) {
      let lin709 = bt2020ToBt709(rgb2020Nits / SDR_WHITE_NITS);
      return srgbOetf(max(lin709, vec3<f32>(0.0)));
    }
    let mapped2020 = toneMapBt2390(rgb2020Nits, peakNits);
    let mapped709 = softGamutClipSdr(bt2020ToBt709(mapped2020));
    return srgbOetf(mapped709);
  }

  // Tone-mapping OFF
  if (mode < 0.5) {
    if (extendedHdr && transfer > 0.5) {
      var linNits: vec3<f32>;
      if (transfer > 1.5) {
        linNits = hlgToLinearNits(colorIn, peakNits);
      } else {
        linNits = pqEotf(colorIn) * 10000.0;
      }
      var linOut = linNits / SDR_WHITE_NITS;
      if (primaries > 0.5 && primaries < 1.5) {
        linOut = bt2020ToBt709(linOut);
      } else if (primaries >= 1.5) {
        linOut = displayP3ToBt709(linOut);
      }
      return srgbOetf(max(linOut, vec3<f32>(0.0)));
    }
    return colorIn;
  }

  // HDR -> SDR Tone Mapping (BT.2390 / ACES / Reinhard / Mobius)
  var linNits: vec3<f32>;
  if (transfer > 1.5) {
    linNits = hlgToLinearNits(colorIn, peakNits);
  } else {
    linNits = pqEotf(colorIn) * 10000.0;
  }

  var mappedLin: vec3<f32>;
  if (mode < 1.5) {
    mappedLin = toneMapBt2390(linNits, peakNits);
  } else if (mode < 2.5) {
    mappedLin = toneMapAces(linNits, peakNits);
  } else if (mode < 3.5) {
    mappedLin = toneMapReinhard(linNits, peakNits);
  } else {
    mappedLin = toneMapMobius(linNits, peakNits);
  }

  // Convert BT.2020 (or Display P3) gamut to Rec.709 with soft gamut clipping
  var mapped709 = mappedLin;
  if (primaries > 0.5 && primaries < 1.5) {
    mapped709 = bt2020ToBt709(mappedLin);
  } else if (primaries >= 1.5) {
    mapped709 = displayP3ToBt709(mappedLin);
  } else if (transfer > 0.5) {
    // HDR PQ/HLG streams without explicit primaries default to BT.2020
    mapped709 = bt2020ToBt709(mappedLin);
  }

  return srgbOetf(softGamutClipSdr(mapped709));
}

fn applyPictureAdjustments(rgbIn: vec3<f32>) -> vec3<f32> {
  var c = rgbIn;
  let brightness = u.colorAdj0.x;
  let contrast = u.colorAdj0.y;
  let saturation = u.colorAdj0.z;
  let gamma = u.colorAdj0.w;
  let hueRad = u.colorAdj1.x;
  let temperature = u.colorAdj1.y;

  // Brightness & contrast
  if (abs(brightness) > 0.0001 || abs(contrast - 1.0) > 0.0001) {
    c = (c - vec3<f32>(0.5)) * contrast + vec3<f32>(0.5 + brightness);
  }

  // Gamma curve (higher gamma brightens midtones)
  if (abs(gamma - 1.0) > 0.0001) {
    let invGamma = 1.0 / max(gamma, 0.05);
    c = vec3<f32>(
      pow(max(c.x, 0.0), invGamma),
      pow(max(c.y, 0.0), invGamma),
      pow(max(c.z, 0.0), invGamma)
    );
  }

  // Saturation
  if (abs(saturation - 1.0) > 0.0001) {
    let luma = dot(c, BT709_LUMA);
    c = mix(vec3<f32>(luma), c, saturation);
  }

  // Hue rotation in YIQ space (luminance-preserving)
  if (abs(hueRad) > 0.0001) {
    let y = dot(vec3<f32>(0.299000, 0.587000, 0.114000), c);
    let i = dot(vec3<f32>(0.595716, -0.274453, -0.321263), c);
    let q = dot(vec3<f32>(0.211456, -0.522591, 0.311135), c);
    let cosH = cos(hueRad);
    let sinH = sin(hueRad);
    let i2 = i * cosH - q * sinH;
    let q2 = i * sinH + q * cosH;
    c = vec3<f32>(
      y + 0.956296 * i2 + 0.621024 * q2,
      y - 0.272122 * i2 - 0.647381 * q2,
      y - 1.106989 * i2 + 1.704615 * q2
    );
  }

  // Warm / cool color temperature white balance (luminance-preserving)
  if (abs(temperature) > 0.0001) {
    let t = clamp(temperature, -1.0, 1.0);
    let lumaBefore = dot(max(c, vec3<f32>(0.0)), BT709_LUMA);
    let gains = vec3<f32>(
      1.0 + 0.16 * t,
      1.0 + 0.02 * t,
      1.0 - 0.16 * t
    );
    let shifted = c * gains;
    let lumaAfter = dot(max(shifted, vec3<f32>(0.0)), BT709_LUMA);
    let norm = select(1.0, lumaBefore / lumaAfter, lumaAfter > 1e-5);
    c = shifted * norm;
  }

  if (u.hdrParams.w > 0.5) {
    return max(c, vec3<f32>(0.0));
  }
  return clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
}

fn hash12(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
  p3 = p3 + vec3<f32>(dot(p3, vec3<f32>(p3.y + 33.33, p3.z + 33.33, p3.x + 33.33)));
  return fract((p3.x + p3.y) * p3.z);
}
`;

const WGSL_POST_PROCESS_STAGE = /* wgsl */ `
fn applyDeband(uv: vec2<f32>, center: vec3<f32>, strength: f32) -> vec3<f32> {
  let texSize = u.texInfo.xy;
  let invTexSize = u.texInfo.zw;
  let pix = uv * texSize + vec2<f32>(u.miscParams.x * 0.6180339, u.miscParams.x * 0.3819660);

  let rnd1 = hash12(pix);
  let rnd2 = hash12(pix + vec2<f32>(19.37, 73.13));

  let angle = rnd1 * 6.2831853;
  let maxRadius = mix(4.0, 16.0, strength);
  let radius = (0.35 + 0.65 * rnd2) * maxRadius;

  let dirA = vec2<f32>(cos(angle), sin(angle)) * radius * invTexSize;
  let dirB = vec2<f32>(-dirA.y, dirA.x);

  let s1 = sampleRawColor(clamp(uv + dirA, vec2<f32>(0.0), vec2<f32>(1.0)));
  let s2 = sampleRawColor(clamp(uv - dirA, vec2<f32>(0.0), vec2<f32>(1.0)));
  let s3 = sampleRawColor(clamp(uv + dirB, vec2<f32>(0.0), vec2<f32>(1.0)));
  let s4 = sampleRawColor(clamp(uv - dirB, vec2<f32>(0.0), vec2<f32>(1.0)));

  let avg = (s1 + s2 + s3 + s4) * 0.25;
  let diffVec = abs(center - avg);
  let maxDiff = max(diffVec.x, max(diffVec.y, diffVec.z));

  let threshold = mix(0.008, 0.032, strength);
  let blend = smoothstep(threshold, threshold * 0.25, maxDiff);

  // Subtle TPDF dither in smooth regions to prevent residual 8-bit contour steps
  let dither = ((rnd1 + rnd2) - 1.0) * (0.5 / 255.0) * strength;
  return mix(center, avg, blend) + vec3<f32>(dither);
}

fn applyCasSharpen(uv: vec2<f32>, center: vec3<f32>, strength: f32) -> vec3<f32> {
  let inv = u.texInfo.zw;
  let b = sampleRawColor(clamp(uv + vec2<f32>(0.0, -inv.y), vec2<f32>(0.0), vec2<f32>(1.0)));
  let d = sampleRawColor(clamp(uv + vec2<f32>(-inv.x, 0.0), vec2<f32>(0.0), vec2<f32>(1.0)));
  let f = sampleRawColor(clamp(uv + vec2<f32>(inv.x, 0.0), vec2<f32>(0.0), vec2<f32>(1.0)));
  let h = sampleRawColor(clamp(uv + vec2<f32>(0.0, inv.y), vec2<f32>(0.0), vec2<f32>(1.0)));

  // For Dolby Vision Profile 5 (IPT space), sharpen intensity I only to avoid chroma fringing
  if (u.hdrParams.x > 4.5) {
    let mn = min(min(b.x, d.x), min(f.x, min(h.x, center.x)));
    let mx = max(max(b.x, d.x), max(f.x, max(h.x, center.x)));
    let amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-4), 0.0, 1.0));
    let peak = -1.0 / mix(8.0, 5.0, strength);
    let w = amp * peak * strength;
    let sharpI = (center.x + w * (b.x + d.x + f.x + h.x)) / (1.0 + 4.0 * w);
    return vec3<f32>(clamp(sharpI, 0.0, 1.0), center.y, center.z);
  }

  let mn = min(min(b, d), min(f, min(h, center)));
  let mx = max(max(b, d), max(f, max(h, center)));
  let amp = sqrt(clamp(min(mn, vec3<f32>(1.0) - mx) / max(mx, vec3<f32>(1e-4)), vec3<f32>(0.0), vec3<f32>(1.0)));
  let peak = -1.0 / mix(8.0, 5.0, strength);
  let w = amp * peak * strength;
  let sharpened = (center + w * (b + d + f + h)) / (vec3<f32>(1.0) + 4.0 * w);
  return max(sharpened, vec3<f32>(0.0));
}

@fragment
fn fsMain(in: VertexOut) -> @location(0) vec4<f32> {
  if (in.uv.x < 0.0 || in.uv.x > 1.0 || in.uv.y < 0.0 || in.uv.y > 1.0) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }

  var color = sampleRawColor(in.uv);

  let deband = clamp(u.colorAdj1.w, 0.0, 1.0);
  if (deband > 0.001) {
    color = applyDeband(in.uv, color, deband);
  }

  let sharpen = clamp(u.colorAdj1.z, 0.0, 1.0);
  if (sharpen > 0.001) {
    color = applyCasSharpen(in.uv, color, sharpen);
  }

  color = applyToneMappingAndGamut(color);
  color = applyPictureAdjustments(color);
  return vec4<f32>(color, 1.0);
}
`;

/** WebGPU shader for zero-copy `GPUExternalTexture` (`VideoFrame` / `HTMLVideoElement`). */
export const WGSL_EXTERNAL_SHADER = /* wgsl */ `
${WGSL_UNIFORMS_AND_VERTEX}
@group(0) @binding(2) var uTexExternal: texture_external;
${WGSL_POST_PROCESS_FUNCTIONS}

fn sampleRawColor(uv: vec2<f32>) -> vec3<f32> {
  let rgb = textureSampleBaseClampToEdge(uTexExternal, uSampler, uv).rgb;
  if (u.hdrParams.x > 4.5) {
    return rgbToIptRecover(rgb, u.yuvMeta.y);
  }
  return rgb;
}

${WGSL_POST_PROCESS_STAGE}
`;

/** WebGPU shader for 2D RGBA `GPUTexture` fallback (`copyExternalImageToTexture`). */
export const WGSL_RGBA_SHADER = /* wgsl */ `
${WGSL_UNIFORMS_AND_VERTEX}
@group(0) @binding(2) var uTexRgba: texture_2d<f32>;
${WGSL_POST_PROCESS_FUNCTIONS}

fn sampleRawColor(uv: vec2<f32>) -> vec3<f32> {
  let rgb = textureSampleLevel(uTexRgba, uSampler, uv, 0.0).rgb;
  if (u.hdrParams.x > 4.5) {
    return rgbToIptRecover(rgb, u.yuvMeta.y);
  }
  return rgb;
}

${WGSL_POST_PROCESS_STAGE}
`;

/**
 * WebGPU shader for direct 3-plane & 2-plane 8-bit/10-bit/12-bit YUV & GBRP textures.
 * 10-bit/12-bit planes are always packed into `rg8unorm` (little-endian low byte in `.r`,
 * high byte in `.g`) and reconstructed via exact fp32 bilinear interpolation so 10/12-bit
 * works on 100% of WebGPU GPUs without requiring optional `r16unorm` extensions.
 */
export const WGSL_YUV_SHADER = /* wgsl */ `
${WGSL_UNIFORMS_AND_VERTEX}
@group(0) @binding(2) var uTexY: texture_2d<f32>;
@group(0) @binding(3) var uTexU: texture_2d<f32>;
@group(0) @binding(4) var uTexV: texture_2d<f32>;
${WGSL_POST_PROCESS_FUNCTIONS}

fn unpackLe16(rg: vec2<f32>, invMaxSample: f32) -> f32 {
  let raw16 = floor(rg.x * 255.0 + 0.5) + floor(rg.y * 255.0 + 0.5) * 256.0;
  return clamp(raw16 * invMaxSample, 0.0, 1.0);
}

fn unpackP010(rg: vec2<f32>) -> f32 {
  let raw16 = floor(rg.x * 255.0 + 0.5) + floor(rg.y * 255.0 + 0.5) * 256.0;
  return clamp(floor((raw16 + 0.5) * (1.0 / 64.0)) * (1.0 / 1023.0), 0.0, 1.0);
}

fn samplePacked16Bilinear(tex: texture_2d<f32>, uv: vec2<f32>, invMaxSample: f32, isP010: bool) -> f32 {
  let dimsU = textureDimensions(tex, 0);
  let dimsI = vec2<i32>(dimsU);
  let dimsF = vec2<f32>(dimsU);
  let pos = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * dimsF - vec2<f32>(0.5);
  let baseF = floor(pos);
  let base = vec2<i32>(baseF);
  let f = clamp(pos - baseF, vec2<f32>(0.0), vec2<f32>(1.0));
  let maxC = max(dimsI - vec2<i32>(1), vec2<i32>(0));

  let t00 = textureLoad(tex, clamp(base, vec2<i32>(0), maxC), 0).xy;
  let t10 = textureLoad(tex, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), maxC), 0).xy;
  let t01 = textureLoad(tex, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), maxC), 0).xy;
  let t11 = textureLoad(tex, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), maxC), 0).xy;

  var v00: f32;
  var v10: f32;
  var v01: f32;
  var v11: f32;
  if (isP010) {
    v00 = unpackP010(t00);
    v10 = unpackP010(t10);
    v01 = unpackP010(t01);
    v11 = unpackP010(t11);
  } else {
    v00 = unpackLe16(t00, invMaxSample);
    v10 = unpackLe16(t10, invMaxSample);
    v01 = unpackLe16(t01, invMaxSample);
    v11 = unpackLe16(t11, invMaxSample);
  }
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}

fn sampleP010UvBilinear(tex: texture_2d<f32>, uv: vec2<f32>) -> vec2<f32> {
  let dimsU = textureDimensions(tex, 0);
  let dimsI = vec2<i32>(dimsU);
  let dimsF = vec2<f32>(dimsU);
  let pos = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * dimsF - vec2<f32>(0.5);
  let baseF = floor(pos);
  let base = vec2<i32>(baseF);
  let f = clamp(pos - baseF, vec2<f32>(0.0), vec2<f32>(1.0));
  let maxC = max(dimsI - vec2<i32>(1), vec2<i32>(0));

  let t00 = textureLoad(tex, clamp(base, vec2<i32>(0), maxC), 0);
  let t10 = textureLoad(tex, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), maxC), 0);
  let t01 = textureLoad(tex, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), maxC), 0);
  let t11 = textureLoad(tex, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), maxC), 0);

  let v00 = vec2<f32>(unpackP010(t00.xy), unpackP010(t00.zw));
  let v10 = vec2<f32>(unpackP010(t10.xy), unpackP010(t10.zw));
  let v01 = vec2<f32>(unpackP010(t01.xy), unpackP010(t01.zw));
  let v11 = vec2<f32>(unpackP010(t11.xy), unpackP010(t11.zw));
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}

fn sampleRawColor(uv: vec2<f32>) -> vec3<f32> {
  let yuvLayout = u.yuvMeta.x;
  let invMaxSample = u.yuvMeta.z;

  var yRaw: f32;
  var uRaw: f32;
  var vRaw: f32;

  if (yuvLayout < 0.5) {
    // 0: 3-plane 8-bit (YUV420P / YUVJ420P / YUV422P / YUV444P / GBRP)
    yRaw = textureSampleLevel(uTexY, uSampler, uv, 0.0).r;
    uRaw = textureSampleLevel(uTexU, uSampler, uv, 0.0).r;
    vRaw = textureSampleLevel(uTexV, uSampler, uv, 0.0).r;
  } else if (yuvLayout < 1.5) {
    // 1: 3-plane 10-bit/12-bit LSB packed into rg8unorm
    yRaw = samplePacked16Bilinear(uTexY, uv, invMaxSample, false);
    uRaw = samplePacked16Bilinear(uTexU, uv, invMaxSample, false);
    vRaw = samplePacked16Bilinear(uTexV, uv, invMaxSample, false);
  } else if (yuvLayout < 2.5) {
    // 2: 2-plane 8-bit NV12
    yRaw = textureSampleLevel(uTexY, uSampler, uv, 0.0).r;
    let uvSample = textureSampleLevel(uTexU, uSampler, uv, 0.0).rg;
    uRaw = uvSample.x;
    vRaw = uvSample.y;
  } else {
    // 3: 2-plane 10-bit MSB P010LE
    yRaw = samplePacked16Bilinear(uTexY, uv, invMaxSample, true);
    let uvSample = sampleP010UvBilinear(uTexU, uv);
    uRaw = uvSample.x;
    vRaw = uvSample.y;
  }

  // Dolby Vision Profile 5 raw IPTPQc0/c2 planes directly (bypass standard YCbCr->RGB)
  if (u.hdrParams.x > 4.5) {
    return vec3<f32>(yRaw, uRaw - u.yuvRange.z, vRaw - u.yuvRange.z);
  }

  let colorMatrix = u.yuvMeta.y;
  if (colorMatrix >= 2.5) {
    // Identity GBR (G=plane0, B=plane1, R=plane2)
    let g = (yRaw - u.yuvRange.x) * u.yuvRange.y;
    let b = (uRaw - u.yuvRange.x) * u.yuvRange.y;
    let r = (vRaw - u.yuvRange.x) * u.yuvRange.y;
    return vec3<f32>(r, g, b);
  }

  let yNorm = (yRaw - u.yuvRange.x) * u.yuvRange.y;
  let uNorm = (uRaw - u.yuvRange.z) * u.yuvRange.w;
  let vNorm = (vRaw - u.yuvRange.z) * u.yuvRange.w;
  return yuvToRgb(vec3<f32>(yNorm, uNorm, vNorm), colorMatrix);
}

${WGSL_POST_PROCESS_STAGE}
`;
