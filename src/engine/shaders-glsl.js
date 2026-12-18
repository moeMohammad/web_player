/**
 * WebGL2 GLSL ES 3.00 video rendering and mpv/IINA-class post-processing shaders.
 *
 * Exact 1:1 mathematical mirror of `src/engine/shaders-wgsl.js`, consuming the exact
 * same 9 x vec4 (`Float32Array(36)`) uniform layout uploaded via `gl.uniform4fv`:
 *   u_params[0] : transform0 (scaleX, scaleY, offsetX, offsetY)
 *   u_params[1] : transform1 (cosR, sinR, flipX, flipY)
 *   u_params[2] : texInfo    (texWidth, texHeight, invTexWidth, invTexHeight)
 *   u_params[3] : yuvRange   (yOffset, yScale, cOffset, cScale)
 *   u_params[4] : yuvMeta    (yuvLayout, colorMatrix, invMaxSample, sourcePrimaries)
 *   u_params[5] : hdrParams  (toneMapModeId, transferFuncId, hdrPeakNits, outputExtendedHdr)
 *   u_params[6] : colorAdj0  (brightness, contrast, saturation, gamma)
 *   u_params[7] : colorAdj1  (hueRad, temperature, sharpen, deband)
 *   u_params[8] : miscParams (frameCounter, chromaWidth, chromaHeight, isSourceYuv)
 *
 * Pure ESM string module with zero DOM dependencies.
 */

export const GLSL_VERTEX_SHADER = `#version 300 es
precision highp float;

uniform vec4 u_params[9];

out vec2 v_uv;

void main() {
  vec2 quadPos;
  vec2 quadUv;

  if (gl_VertexID == 0) {
    quadPos = vec2(-1.0, 1.0);
    quadUv = vec2(0.0, 0.0);
  } else if (gl_VertexID == 1) {
    quadPos = vec2(1.0, 1.0);
    quadUv = vec2(1.0, 0.0);
  } else if (gl_VertexID == 2) {
    quadPos = vec2(-1.0, -1.0);
    quadUv = vec2(0.0, 1.0);
  } else {
    quadPos = vec2(1.0, -1.0);
    quadUv = vec2(1.0, 1.0);
  }

  vec2 scale = u_params[0].xy;
  vec2 offset = u_params[0].zw;
  float cosR = u_params[1].x;
  float sinR = u_params[1].y;
  vec2 flip = u_params[1].zw;

  vec2 pos = vec2(
    quadPos.x * scale.x + offset.x,
    quadPos.y * scale.y + offset.y
  );

  // Flip in display space, then inverse-rotate to sample source UV clockwise by R.
  vec2 centered = (quadUv - vec2(0.5)) * flip;
  vec2 rotUv = vec2(
    centered.x * cosR + centered.y * sinR,
    -centered.x * sinR + centered.y * cosR
  ) + vec2(0.5);

  gl_Position = vec4(pos, 0.0, 1.0);
  v_uv = rotUv;
}
`;

export const GLSL_POST_PROCESS_FUNCTIONS = `
const float SDR_WHITE_NITS = 203.0;
const float PQ_M1 = 0.1593017578125;
const float PQ_M2 = 78.84375;
const float PQ_C1 = 0.8359375;
const float PQ_C2 = 18.8515625;
const float PQ_C3 = 18.6875;

const float HLG_A = 0.17883277;
const float HLG_B = 0.28466892;
const float HLG_C = 0.55991073;

const vec3 BT2020_LUMA = vec3(0.2627, 0.6780, 0.0593);
const vec3 BT709_LUMA = vec3(0.2126, 0.7152, 0.0722);

float pqEotfScalar(float e) {
  float c = clamp(e, 0.0, 1.0);
  if (c <= 0.0) {
    return 0.0;
  }
  float p = pow(c, 1.0 / PQ_M2);
  float num = max(p - PQ_C1, 0.0);
  if (num <= 0.0) {
    return 0.0;
  }
  float den = max(PQ_C2 - PQ_C3 * p, 1e-6);
  return pow(num / den, 1.0 / PQ_M1);
}

vec3 pqEotf(vec3 rgb) {
  return vec3(
    pqEotfScalar(rgb.r),
    pqEotfScalar(rgb.g),
    pqEotfScalar(rgb.b)
  );
}

float pqOetfScalar(float l) {
  float c = clamp(l, 0.0, 1.0);
  if (c <= 0.0) {
    return 0.0;
  }
  float y = pow(c, PQ_M1);
  float num = PQ_C1 + PQ_C2 * y;
  float den = 1.0 + PQ_C3 * y;
  return pow(max(num / den, 1e-7), PQ_M2);
}

float hlgInvOetfScalar(float e) {
  float c = clamp(e, 0.0, 1.0);
  if (c <= 0.5) {
    return (c * c) * (1.0 / 3.0);
  }
  return (exp((c - HLG_C) / HLG_A) + HLG_B) * (1.0 / 12.0);
}

vec3 hlgToLinearNits(vec3 rgb, float peakNits) {
  vec3 scene = vec3(
    hlgInvOetfScalar(rgb.r),
    hlgInvOetfScalar(rgb.g),
    hlgInvOetfScalar(rgb.b)
  );
  float lw = clamp(peakNits, 100.0, 10000.0);
  float sysGamma = clamp(1.2 + 0.42 * (log(lw / 1000.0) / log(10.0)), 1.0, 1.5);
  float ys = max(dot(scene, BT2020_LUMA), 1e-6);
  float ootfGain = lw * pow(ys, sysGamma - 1.0);
  return scene * ootfGain;
}

float srgbOetfScalar(float x) {
  float ax = abs(x);
  float res;
  if (ax <= 0.0031308) {
    res = 12.92 * ax;
  } else {
    res = 1.055 * pow(ax, 1.0 / 2.4) - 0.055;
  }
  return x >= 0.0 ? res : -res;
}

vec3 srgbOetf(vec3 rgb) {
  return vec3(
    srgbOetfScalar(rgb.r),
    srgbOetfScalar(rgb.g),
    srgbOetfScalar(rgb.b)
  );
}

vec3 bt2020ToBt709(vec3 rgb) {
  return vec3(
    dot(vec3(1.6604910, -0.5876411, -0.0728499), rgb),
    dot(vec3(-0.1245505, 1.1328999, -0.0083494), rgb),
    dot(vec3(-0.0181508, -0.1005789, 1.1187297), rgb)
  );
}

vec3 displayP3ToBt709(vec3 rgb) {
  return vec3(
    dot(vec3(1.2249401, -0.2249401, 0.0), rgb),
    dot(vec3(-0.0420569, 1.0420569, 0.0), rgb),
    dot(vec3(-0.0196376, -0.0786361, 1.0982737), rgb)
  );
}

vec3 softGamutClipSdr(vec3 rgbIn) {
  vec3 c = rgbIn;
  float y = dot(c, BT709_LUMA);
  float minC = min(c.r, min(c.g, c.b));
  if (minC < 0.0 && y > 0.0) {
    float t = clamp(y / max(y - minC, 1e-6), 0.0, 1.0);
    c = mix(vec3(y), c, t);
  }
  float maxC = max(c.r, max(c.g, c.b));
  if (maxC > 1.0) {
    if (y < 1.0) {
      float t = clamp((1.0 - y) / max(maxC - y, 1e-6), 0.0, 1.0);
      c = mix(vec3(y), c, t);
    } else {
      c = vec3(1.0);
    }
  }
  return clamp(c, 0.0, 1.0);
}

vec3 softHighlightDesat(vec3 rgb, vec3 lumaWeights) {
  float maxC = max(rgb.r, max(rgb.g, rgb.b));
  if (maxC <= 1.0) {
    return rgb;
  }
  float y = clamp(dot(rgb, lumaWeights), 0.0, 1.0);
  float t = clamp((1.0 - y) / max(maxC - y, 1e-6), 0.0, 1.0);
  return mix(vec3(y), rgb, t);
}

// ITU-R BT.2390-9 EETF Hermite spline in PQ space (mpv gold standard)
vec3 toneMapBt2390(vec3 rgbNits, float peakNits) {
  float srcPeak = clamp(peakNits, 100.0, 10000.0);
  if (srcPeak <= SDR_WHITE_NITS) {
    return max(rgbNits, vec3(0.0)) / max(srcPeak, 1.0);
  }

  float eMax = max(pqOetfScalar(srcPeak * 0.0001), 1e-5);
  float maxLum = pqOetfScalar(SDR_WHITE_NITS * 0.0001) / eMax;
  float ks = max(1.5 * maxLum - 0.5, 0.0);

  vec3 linIn = max(rgbNits, vec3(0.0));
  float lumaIn = dot(linIn, BT2020_LUMA);
  if (lumaIn <= 1e-6) {
    return vec3(0.0);
  }

  float e1 = clamp(pqOetfScalar(lumaIn * 0.0001) / eMax, 0.0, 1.0);
  float e2 = e1;
  if (e1 >= ks) {
    float t = clamp((e1 - ks) / max(1.0 - ks, 1e-6), 0.0, 1.0);
    float t2 = t * t;
    float t3 = t2 * t;
    e2 = (2.0 * t3 - 3.0 * t2 + 1.0) * ks
       + (t3 - 2.0 * t2 + t) * (1.0 - ks)
       + (-2.0 * t3 + 3.0 * t2) * maxLum;
  }

  float lumaOutNits = pqEotfScalar(e2 * eMax) * 10000.0;
  vec3 scaled = (linIn * (lumaOutNits / max(lumaIn, 1e-6))) / SDR_WHITE_NITS;
  return softHighlightDesat(scaled, BT2020_LUMA);
}

float acesNarkowiczScalar(float x) {
  float v = max(x, 0.0);
  return clamp((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14), 0.0, 1.0);
}

vec3 toneMapAces(vec3 rgbNits, float peakNits) {
  float srcPeak = clamp(peakNits, 100.0, 10000.0);
  vec3 rgbRel = max(rgbNits, vec3(0.0)) / SDR_WHITE_NITS;
  float peakRel = max(srcPeak / SDR_WHITE_NITS, 1.0);
  float exposure = 0.6;
  float whiteNorm = max(acesNarkowiczScalar(peakRel * exposure), 1e-4);
  vec3 mapped = vec3(
    acesNarkowiczScalar(rgbRel.r * exposure),
    acesNarkowiczScalar(rgbRel.g * exposure),
    acesNarkowiczScalar(rgbRel.b * exposure)
  ) / whiteNorm;
  return clamp(mapped, 0.0, 1.0);
}

// Extended luminance-preserving Reinhard (Reinhard 2002 Eq. 4)
vec3 toneMapReinhard(vec3 rgbNits, float peakNits) {
  float srcPeak = clamp(peakNits, 100.0, 10000.0);
  vec3 rgbRel = max(rgbNits, vec3(0.0)) / SDR_WHITE_NITS;
  float lWhite = max(srcPeak / SDR_WHITE_NITS, 1.0);
  float lumaIn = dot(rgbRel, BT2020_LUMA);
  if (lumaIn <= 1e-6) {
    return vec3(0.0);
  }
  float lumaOut = (lumaIn * (1.0 + lumaIn / (lWhite * lWhite))) / (1.0 + lumaIn);
  vec3 scaled = rgbRel * (lumaOut / lumaIn);
  return softHighlightDesat(scaled, BT2020_LUMA);
}

// mpv / libplacebo Mobius linear-knee rolloff (C1 smooth at j = 0.3)
vec3 toneMapMobius(vec3 rgbNits, float peakNits) {
  float srcPeak = clamp(peakNits, 100.0, 10000.0);
  vec3 rgbRel = max(rgbNits, vec3(0.0)) / SDR_WHITE_NITS;
  float peak = max(srcPeak / SDR_WHITE_NITS, 1.0);
  if (peak <= 1.0001) {
    return clamp(rgbRel, 0.0, 1.0);
  }
  float lumaIn = dot(rgbRel, BT2020_LUMA);
  if (lumaIn <= 1e-6) {
    return vec3(0.0);
  }
  float j = 0.3;
  float lumaOut = lumaIn;
  if (lumaIn > j) {
    float a = -j * j * (peak - 1.0) / max(j * j - 2.0 * j + peak, 1e-6);
    float b = (j * j - 2.0 * j * peak + peak) / max(peak - 1.0, 1e-6);
    float k = (b * b + 2.0 * b * j + j * j) / max(b - a, 1e-6);
    lumaOut = k * (lumaIn + a) / max(lumaIn + b, 1e-6);
  }
  vec3 scaled = rgbRel * (lumaOut / lumaIn);
  return softHighlightDesat(scaled, BT2020_LUMA);
}

// Dolby Vision Profile 5: IPTPQc0/c2 -> PQ-LMS -> Linear LMS -> Linear BT.2020 (nits)
vec3 dvProfile5IptToLinear2020Nits(vec3 ipt) {
  float I = clamp(ipt.x, 0.0, 1.0);
  float P = ipt.y;
  float T = ipt.z;

  vec3 lmsPq = vec3(
    I + 0.097569 * P + 0.205226 * T,
    I - 0.113880 * P + 0.133217 * T,
    I + 0.032615 * P - 0.676890 * T
  );

  vec3 lmsLin = pqEotf(clamp(lmsPq, 0.0, 1.0));

  vec3 rgb2020 = vec3(
    dot(vec3(3.4366067, -2.5064521, 0.0698454), lmsLin),
    dot(vec3(-0.7913296, 1.9836005, -0.1922709), lmsLin),
    dot(vec3(-0.0259499, -0.0989137, 1.1248636), lmsLin)
  );
  return max(rgb2020, vec3(0.0)) * 10000.0;
}

vec3 rgbToIptRecover(vec3 rgb, float colorMatrix) {
  if (colorMatrix > 0.5 && colorMatrix < 1.5) {
    return vec3(
      dot(vec3(0.262700, 0.678000, 0.059300), rgb),
      dot(vec3(-0.139630, -0.360370, 0.500000), rgb),
      dot(vec3(0.500000, -0.459786, -0.040214), rgb)
    );
  }
  if (colorMatrix >= 1.5 && colorMatrix < 2.5) {
    return vec3(
      dot(vec3(0.299000, 0.587000, 0.114000), rgb),
      dot(vec3(-0.168736, -0.331264, 0.500000), rgb),
      dot(vec3(0.500000, -0.418688, -0.081312), rgb)
    );
  }
  return vec3(
    dot(vec3(0.212600, 0.715200, 0.072200), rgb),
    dot(vec3(-0.114572, -0.385428, 0.500000), rgb),
    dot(vec3(0.500000, -0.454153, -0.045847), rgb)
  );
}

vec3 yuvToRgb(vec3 yuv, float colorMatrix) {
  float y = yuv.x;
  float uVal = yuv.y;
  float vVal = yuv.z;

  if (colorMatrix >= 2.5) {
    return vec3(vVal, y, uVal);
  }
  if (colorMatrix >= 1.5) {
    // BT.601
    return vec3(
      y + 1.402000 * vVal,
      y - 0.344136 * uVal - 0.714136 * vVal,
      y + 1.772000 * uVal
    );
  }
  if (colorMatrix >= 0.5) {
    // BT.2020 NCL
    return vec3(
      y + 1.474600 * vVal,
      y - 0.164553 * uVal - 0.571353 * vVal,
      y + 1.881400 * uVal
    );
  }
  // BT.709
  return vec3(
    y + 1.574800 * vVal,
    y - 0.187324 * uVal - 0.468124 * vVal,
    y + 1.855600 * uVal
  );
}

vec3 applyToneMappingAndGamut(vec3 colorIn) {
  float mode = u_params[5].x;
  float transfer = u_params[5].y;
  float peakNits = u_params[5].z;
  float primaries = u_params[4].w;

  // Dolby Vision Profile 5
  if (mode > 4.5) {
    vec3 rgb2020Nits = dvProfile5IptToLinear2020Nits(colorIn);
    vec3 mapped2020 = toneMapBt2390(rgb2020Nits, peakNits);
    vec3 mapped709 = softGamutClipSdr(bt2020ToBt709(mapped2020));
    return srgbOetf(mapped709);
  }

  // Tone-mapping OFF
  if (mode < 0.5) {
    return colorIn;
  }

  // HDR -> SDR Tone Mapping
  vec3 linNits;
  if (transfer > 1.5) {
    linNits = hlgToLinearNits(colorIn, peakNits);
  } else {
    linNits = pqEotf(colorIn) * 10000.0;
  }

  vec3 mappedLin;
  if (mode < 1.5) {
    mappedLin = toneMapBt2390(linNits, peakNits);
  } else if (mode < 2.5) {
    mappedLin = toneMapAces(linNits, peakNits);
  } else if (mode < 3.5) {
    mappedLin = toneMapReinhard(linNits, peakNits);
  } else {
    mappedLin = toneMapMobius(linNits, peakNits);
  }

  vec3 mapped709 = mappedLin;
  if (primaries > 0.5 && primaries < 1.5) {
    mapped709 = bt2020ToBt709(mappedLin);
  } else if (primaries >= 1.5) {
    mapped709 = displayP3ToBt709(mappedLin);
  } else if (transfer > 0.5) {
    mapped709 = bt2020ToBt709(mappedLin);
  }

  return srgbOetf(softGamutClipSdr(mapped709));
}

vec3 applyPictureAdjustments(vec3 rgbIn) {
  vec3 c = rgbIn;
  float brightness = u_params[6].x;
  float contrast = u_params[6].y;
  float saturation = u_params[6].z;
  float gamma = u_params[6].w;
  float hueRad = u_params[7].x;
  float temperature = u_params[7].y;

  if (abs(brightness) > 0.0001 || abs(contrast - 1.0) > 0.0001) {
    c = (c - vec3(0.5)) * contrast + vec3(0.5 + brightness);
  }

  if (abs(gamma - 1.0) > 0.0001) {
    float invGamma = 1.0 / max(gamma, 0.05);
    c = vec3(
      c.r <= 0.0 ? 0.0 : pow(c.r, invGamma),
      c.g <= 0.0 ? 0.0 : pow(c.g, invGamma),
      c.b <= 0.0 ? 0.0 : pow(c.b, invGamma)
    );
  }

  if (abs(saturation - 1.0) > 0.0001) {
    float luma = dot(c, BT709_LUMA);
    c = mix(vec3(luma), c, saturation);
  }

  if (abs(hueRad) > 0.0001) {
    float y = dot(vec3(0.299000, 0.587000, 0.114000), c);
    float i = dot(vec3(0.595716, -0.274453, -0.321263), c);
    float q = dot(vec3(0.211456, -0.522591, 0.311135), c);
    float cosH = cos(hueRad);
    float sinH = sin(hueRad);
    float i2 = i * cosH - q * sinH;
    float q2 = i * sinH + q * cosH;
    c = vec3(
      y + 0.956296 * i2 + 0.621024 * q2,
      y - 0.272122 * i2 - 0.647381 * q2,
      y - 1.106989 * i2 + 1.704615 * q2
    );
  }

  if (abs(temperature) > 0.0001) {
    float t = clamp(temperature, -1.0, 1.0);
    float lumaBefore = dot(max(c, vec3(0.0)), BT709_LUMA);
    vec3 gains = vec3(
      1.0 + 0.16 * t,
      1.0 + 0.02 * t,
      1.0 - 0.16 * t
    );
    vec3 shifted = c * gains;
    float lumaAfter = dot(max(shifted, vec3(0.0)), BT709_LUMA);
    float norm = lumaAfter > 1e-5 ? (lumaBefore / lumaAfter) : 1.0;
    c = shifted * norm;
  }

  return clamp(c, 0.0, 1.0);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, vec3(p3.y + 33.33, p3.z + 33.33, p3.x + 33.33));
  return fract((p3.x + p3.y) * p3.z);
}
`;

const GLSL_POST_PROCESS_STAGE = `
vec3 applyDeband(vec2 uv, vec3 center, float strength) {
  vec2 texSize = u_params[2].xy;
  vec2 invTexSize = u_params[2].zw;
  vec2 pix = uv * texSize + vec2(u_params[8].x * 0.6180339, u_params[8].x * 0.3819660);

  float rnd1 = hash12(pix);
  float rnd2 = hash12(pix + vec2(19.37, 73.13));

  float angle = rnd1 * 6.2831853;
  float maxRadius = mix(4.0, 16.0, strength);
  float radius = (0.35 + 0.65 * rnd2) * maxRadius;

  vec2 dirA = vec2(cos(angle), sin(angle)) * radius * invTexSize;
  vec2 dirB = vec2(-dirA.y, dirA.x);

  vec3 s1 = sampleRawColor(clamp(uv + dirA, 0.0, 1.0));
  vec3 s2 = sampleRawColor(clamp(uv - dirA, 0.0, 1.0));
  vec3 s3 = sampleRawColor(clamp(uv + dirB, 0.0, 1.0));
  vec3 s4 = sampleRawColor(clamp(uv - dirB, 0.0, 1.0));

  vec3 avg = (s1 + s2 + s3 + s4) * 0.25;
  vec3 diffVec = abs(center - avg);
  float maxDiff = max(diffVec.r, max(diffVec.g, diffVec.b));

  float threshold = mix(0.008, 0.032, strength);
  float blend = smoothstep(threshold, threshold * 0.25, maxDiff);

  float dither = ((rnd1 + rnd2) - 1.0) * (0.5 / 255.0) * strength;
  return mix(center, avg, blend) + vec3(dither);
}

vec3 applyCasSharpen(vec2 uv, vec3 center, float strength) {
  vec2 inv = u_params[2].zw;
  vec3 b = sampleRawColor(clamp(uv + vec2(0.0, -inv.y), 0.0, 1.0));
  vec3 d = sampleRawColor(clamp(uv + vec2(-inv.x, 0.0), 0.0, 1.0));
  vec3 f = sampleRawColor(clamp(uv + vec2(inv.x, 0.0), 0.0, 1.0));
  vec3 h = sampleRawColor(clamp(uv + vec2(0.0, inv.y), 0.0, 1.0));

  if (u_params[5].x > 4.5) {
    float mn = min(min(b.x, d.x), min(f.x, min(h.x, center.x)));
    float mx = max(max(b.x, d.x), max(f.x, max(h.x, center.x)));
    float amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-4), 0.0, 1.0));
    float peak = -1.0 / mix(8.0, 5.0, strength);
    float w = amp * peak * strength;
    float sharpI = (center.x + w * (b.x + d.x + f.x + h.x)) / (1.0 + 4.0 * w);
    return vec3(clamp(sharpI, 0.0, 1.0), center.y, center.z);
  }

  vec3 mn = min(min(b, d), min(f, min(h, center)));
  vec3 mx = max(max(b, d), max(f, max(h, center)));
  vec3 amp = sqrt(clamp(min(mn, vec3(1.0) - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
  float peak = -1.0 / mix(8.0, 5.0, strength);
  vec3 w = amp * peak * strength;
  vec3 sharpened = (center + w * (b + d + f + h)) / (vec3(1.0) + 4.0 * w);
  return max(sharpened, vec3(0.0));
}

void main() {
  if (v_uv.x < 0.0 || v_uv.x > 1.0 || v_uv.y < 0.0 || v_uv.y > 1.0) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec3 color = sampleRawColor(v_uv);

  float deband = clamp(u_params[7].w, 0.0, 1.0);
  if (deband > 0.001) {
    color = applyDeband(v_uv, color, deband);
  }

  float sharpen = clamp(u_params[7].z, 0.0, 1.0);
  if (sharpen > 0.001) {
    color = applyCasSharpen(v_uv, color, sharpen);
  }

  color = applyToneMappingAndGamut(color);
  color = applyPictureAdjustments(color);
  outColor = vec4(color, 1.0);
}
`;

/** WebGL2 GLSL ES 3.00 fragment shader for RGBA `VideoFrame` / `HTMLVideoElement` textures. */
export const GLSL_RGBA_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform vec4 u_params[9];
uniform sampler2D u_tex0;

in vec2 v_uv;
out vec4 outColor;
${GLSL_POST_PROCESS_FUNCTIONS}

vec3 sampleRawColor(vec2 uv) {
  vec3 rgb = texture(u_tex0, uv).rgb;
  if (u_params[5].x > 4.5) {
    return rgbToIptRecover(rgb, u_params[4].y);
  }
  return rgb;
}

${GLSL_POST_PROCESS_STAGE}
`;

/**
 * WebGL2 GLSL ES 3.00 fragment shader for 3-plane & 2-plane 8-bit/10-bit/12-bit YUV & GBRP.
 * Uses lossless little-endian RG8 reconstruction + manual fp32 bilinear interpolation for
 * 10-bit/12-bit planes so Firefox, Safari, and older GPUs render 10/12-bit HDR identically
 * to WebGPU.
 */
export const GLSL_YUV_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform vec4 u_params[9];
uniform sampler2D u_texY;
uniform sampler2D u_texU;
uniform sampler2D u_texV;

in vec2 v_uv;
out vec4 outColor;
${GLSL_POST_PROCESS_FUNCTIONS}

float unpackLe16(vec2 rg, float invMaxSample) {
  float raw16 = floor(rg.x * 255.0 + 0.5) + floor(rg.y * 255.0 + 0.5) * 256.0;
  return clamp(raw16 * invMaxSample, 0.0, 1.0);
}

float unpackP010(vec2 rg) {
  float raw16 = floor(rg.x * 255.0 + 0.5) + floor(rg.y * 255.0 + 0.5) * 256.0;
  return clamp(floor((raw16 + 0.5) * (1.0 / 64.0)) * (1.0 / 1023.0), 0.0, 1.0);
}

float samplePacked16Bilinear(sampler2D tex, vec2 uv, float invMaxSample, bool isP010) {
  ivec2 dimsI = textureSize(tex, 0);
  vec2 dimsF = vec2(dimsI);
  vec2 pos = clamp(uv, 0.0, 1.0) * dimsF - vec2(0.5);
  vec2 baseF = floor(pos);
  ivec2 base = ivec2(baseF);
  vec2 f = clamp(pos - baseF, 0.0, 1.0);
  ivec2 maxC = max(dimsI - ivec2(1), ivec2(0));

  vec2 t00 = texelFetch(tex, clamp(base, ivec2(0), maxC), 0).rg;
  vec2 t10 = texelFetch(tex, clamp(base + ivec2(1, 0), ivec2(0), maxC), 0).rg;
  vec2 t01 = texelFetch(tex, clamp(base + ivec2(0, 1), ivec2(0), maxC), 0).rg;
  vec2 t11 = texelFetch(tex, clamp(base + ivec2(1, 1), ivec2(0), maxC), 0).rg;

  float v00;
  float v10;
  float v01;
  float v11;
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

vec2 sampleP010UvBilinear(sampler2D tex, vec2 uv) {
  ivec2 dimsI = textureSize(tex, 0);
  vec2 dimsF = vec2(dimsI);
  vec2 pos = clamp(uv, 0.0, 1.0) * dimsF - vec2(0.5);
  vec2 baseF = floor(pos);
  ivec2 base = ivec2(baseF);
  vec2 f = clamp(pos - baseF, 0.0, 1.0);
  ivec2 maxC = max(dimsI - ivec2(1), ivec2(0));

  vec4 t00 = texelFetch(tex, clamp(base, ivec2(0), maxC), 0);
  vec4 t10 = texelFetch(tex, clamp(base + ivec2(1, 0), ivec2(0), maxC), 0);
  vec4 t01 = texelFetch(tex, clamp(base + ivec2(0, 1), ivec2(0), maxC), 0);
  vec4 t11 = texelFetch(tex, clamp(base + ivec2(1, 1), ivec2(0), maxC), 0);

  vec2 v00 = vec2(unpackP010(t00.rg), unpackP010(t00.ba));
  vec2 v10 = vec2(unpackP010(t10.rg), unpackP010(t10.ba));
  vec2 v01 = vec2(unpackP010(t01.rg), unpackP010(t01.ba));
  vec2 v11 = vec2(unpackP010(t11.rg), unpackP010(t11.ba));
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}

vec3 sampleRawColor(vec2 uv) {
  float yuvLayout = u_params[4].x;
  float invMaxSample = u_params[4].z;

  float yRaw;
  float uRaw;
  float vRaw;

  if (yuvLayout < 0.5) {
    // 0: 3-plane 8-bit
    yRaw = texture(u_texY, uv).r;
    uRaw = texture(u_texU, uv).r;
    vRaw = texture(u_texV, uv).r;
  } else if (yuvLayout < 1.5) {
    // 1: 3-plane 10-bit/12-bit LSB packed into RG8
    yRaw = samplePacked16Bilinear(u_texY, uv, invMaxSample, false);
    uRaw = samplePacked16Bilinear(u_texU, uv, invMaxSample, false);
    vRaw = samplePacked16Bilinear(u_texV, uv, invMaxSample, false);
  } else if (yuvLayout < 2.5) {
    // 2: 2-plane 8-bit NV12
    yRaw = texture(u_texY, uv).r;
    vec2 uvSample = texture(u_texU, uv).rg;
    uRaw = uvSample.x;
    vRaw = uvSample.y;
  } else {
    // 3: 2-plane 10-bit MSB P010LE
    yRaw = samplePacked16Bilinear(u_texY, uv, invMaxSample, true);
    vec2 uvSample = sampleP010UvBilinear(u_texU, uv);
    uRaw = uvSample.x;
    vRaw = uvSample.y;
  }

  // Dolby Vision Profile 5 raw IPTPQc0/c2 planes directly
  if (u_params[5].x > 4.5) {
    return vec3(yRaw, uRaw - u_params[3].z, vRaw - u_params[3].z);
  }

  float colorMatrix = u_params[4].y;
  if (colorMatrix >= 2.5) {
    float g = (yRaw - u_params[3].x) * u_params[3].y;
    float b = (uRaw - u_params[3].x) * u_params[3].y;
    float r = (vRaw - u_params[3].x) * u_params[3].y;
    return vec3(r, g, b);
  }

  float yNorm = (yRaw - u_params[3].x) * u_params[3].y;
  float uNorm = (uRaw - u_params[3].z) * u_params[3].w;
  float vNorm = (vRaw - u_params[3].z) * u_params[3].w;
  return yuvToRgb(vec3(yNorm, uNorm, vNorm), colorMatrix);
}

${GLSL_POST_PROCESS_STAGE}
`;
