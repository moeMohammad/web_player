import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MkvOutputFormat,
  Mp4OutputFormat,
  NullTarget,
  Output,
} from 'mediabunny';

// ============================================================================
// ISO BMFF Box Inspection Helpers
// ============================================================================

function readAscii4(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

/**
 * Iterate direct ISO BMFF boxes within `[start, end)`.
 * @param {Uint8Array} bytes
 * @param {number} [start=0]
 * @param {number} [end=bytes.length]
 */
function listBoxes(bytes, start = 0, end = bytes.length) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = readAscii4(bytes, pos + 4);
    let headerSize = 8;
    if (size === 1 && pos + 16 <= end) {
      size = view.getUint32(pos + 8, false) * 4294967296 + view.getUint32(pos + 12, false);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({
      type,
      offset: pos,
      size,
      dataStart: pos + headerSize,
      dataEnd: pos + size,
    });
    pos += size;
  }
  return boxes;
}

function findNestedBox(bytes, pathTypes, start = 0, end = bytes.length) {
  const [head, ...rest] = pathTypes;
  for (const box of listBoxes(bytes, start, end)) {
    if (box.type === head) {
      if (rest.length === 0) return box;
      const found = findNestedBox(bytes, rest, box.dataStart, box.dataEnd);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Parse `mdhd` timescale from a `moov` box.
 */
function readMoovTimescale(moovBytes) {
  const mdhd = findNestedBox(moovBytes, ['moov', 'trak', 'mdia', 'mdhd']);
  assert.ok(mdhd, 'Expected moov -> trak -> mdia -> mdhd box');
  const view = new DataView(moovBytes.buffer, moovBytes.byteOffset + mdhd.dataStart);
  const version = view.getUint8(0);
  // v0: version(1)+flags(3)+creation(4)+modification(4)+timescale(4) => offset 12
  // v1: version(1)+flags(3)+creation(8)+modification(8)+timescale(4) => offset 20
  return version === 1 ? view.getUint32(20, false) : view.getUint32(12, false);
}

/**
 * Parse `tfdt` baseMediaDecodeTime from a `moof` box.
 */
function readMoofTfdt(moofBytes) {
  const tfdt = findNestedBox(moofBytes, ['moof', 'traf', 'tfdt']);
  assert.ok(tfdt, 'Expected moof -> traf -> tfdt box');
  const view = new DataView(moofBytes.buffer, moofBytes.byteOffset + tfdt.dataStart);
  const version = view.getUint8(0);
  if (version === 1) {
    const hi = view.getUint32(4, false);
    const lo = view.getUint32(8, false);
    return hi * 4294967296 + lo;
  }
  return view.getUint32(4, false);
}

/**
 * Minimal syntactically valid AVCDecoderConfigurationRecord (`avcC`) for 1280x720 High Profile L3.1.
 */
function createMinimalAvcDescription() {
  // Minimal SPS (NAL type 7) + PPS (NAL type 8) bytes
  const sps = new Uint8Array([0x67, 0x64, 0x00, 0x1F, 0xAC, 0xD9, 0x40, 0x50, 0x05, 0xBB, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x00, 0xF1, 0x83, 0x19, 0x60]);
  const pps = new Uint8Array([0x68, 0xEB, 0xEC, 0xB2, 0x2C]);

  const out = new Uint8Array(6 + 2 + sps.length + 1 + 2 + pps.length);
  let p = 0;
  out[p++] = 1; // configurationVersion
  out[p++] = sps[1]; // AVCProfileIndication (0x64 = High)
  out[p++] = sps[2]; // profile_compatibility
  out[p++] = sps[3]; // AVCLevelIndication (0x1F = 3.1)
  out[p++] = 0xFF; // lengthSizeMinusOne = 3 (4-byte NAL length prefix)
  out[p++] = 0xE1; // numOfSequenceParameterSets = 1
  out[p++] = (sps.length >>> 8) & 0xFF;
  out[p++] = sps.length & 0xFF;
  out.set(sps, p);
  p += sps.length;
  out[p++] = 1; // numOfPictureParameterSets = 1
  out[p++] = (pps.length >>> 8) & 0xFF;
  out[p++] = pps.length & 0xFF;
  out.set(pps, p);
  return out;
}

/**
 * Create a minimal 4-byte length-prefixed AVCC IDR or non-IDR NAL packet.
 */
function createAvccPacketData(isKey, payloadSize = 32) {
  const out = new Uint8Array(4 + payloadSize);
  new DataView(out.buffer).setUint32(0, payloadSize, false);
  out[4] = isKey ? 0x65 : 0x41; // IDR slice (5) vs non-IDR slice (1)
  out.fill(isKey ? 0xAA : 0x55, 5);
  return out;
}

/**
 * Create a minimal valid OpusHead (`OpusHead` 19-byte RFC 7845 identification header).
 */
function createOpusHeadDescription(channels = 2, sampleRate = 48000, preSkip = 312) {
  const out = new Uint8Array(19);
  out.set(new TextEncoder().encode('OpusHead'), 0);
  const v = new DataView(out.buffer);
  out[8] = 1; // version
  out[9] = channels;
  v.setUint16(10, preSkip, true);
  v.setUint32(12, sampleRate, true);
  v.setInt16(16, 0, true); // output gain
  out[18] = 0; // channel mapping family 0
  return out;
}

// ============================================================================
// End-to-End Mediabunny Integration Tests in Node
// ============================================================================

test('Mediabunny fragmented Mp4OutputFormat emits ftyp/moov/moof/mdat and preserves non-zero tfdt on seek timestamps', async () => {
  const ftypChunks = [];
  const moovChunks = [];
  const moofChunks = [];
  const mdatChunks = [];

  const format = new Mp4OutputFormat({
    fastStart: 'fragmented',
    minimumFragmentDuration: 2,
    onFtyp: (data) => ftypChunks.push(data.slice()),
    onMoov: (data) => moovChunks.push(data.slice()),
    onMoof: (data, _pos, ts) => moofChunks.push({ data: data.slice(), ts }),
    onMdat: (data) => mdatChunks.push(data.slice()),
  });

  const videoSource = new EncodedVideoPacketSource('avc');
  const output = new Output({ format, target: new NullTarget() });
  output.addVideoTrack(videoSource);
  await output.start();

  const avcConfig = {
    codec: 'avc1.64001F',
    codedWidth: 1280,
    codedHeight: 720,
    description: createMinimalAvcDescription(),
  };

  // Feed packets starting at seek timestamp t = 42.5s across 2 fragments (42.5..44.5 and 44.5..46.5)
  const seekStart = 42.5;
  const frameDur = 0.5;
  for (let i = 0; i < 8; i++) {
    const isKey = i % 4 === 0; // keyframes at 42.5s and 44.5s
    const pkt = new EncodedPacket(
      createAvccPacketData(isKey, 48),
      isKey ? 'key' : 'delta',
      seekStart + i * frameDur,
      frameDur,
    );
    await videoSource.add(pkt, i === 0 ? { decoderConfig: avcConfig } : undefined);
  }

  videoSource.close();
  await output.finalize();

  // Verify exact box callbacks fired
  assert.equal(ftypChunks.length, 1);
  assert.equal(moovChunks.length, 1);
  assert.ok(moofChunks.length >= 2, `Expected >=2 moof fragments, got ${moofChunks.length}`);
  assert.equal(mdatChunks.length, moofChunks.length);

  // Verify ISO BMFF 4CC signatures
  assert.equal(readAscii4(ftypChunks[0], 4), 'ftyp');
  assert.equal(readAscii4(moovChunks[0], 4), 'moov');
  assert.equal(readAscii4(moofChunks[0].data, 4), 'moof');
  assert.equal(readAscii4(mdatChunks[0], 4), 'mdat');

  // Verify `moov` contains `mvex` (fragmented MP4 required by MSE!)
  const mvex = findNestedBox(moovChunks[0], ['moov', 'mvex']);
  assert.ok(mvex, 'Fragmented MP4 moov must contain mvex box for MSE');

  // Verify non-zero `tfdt` preserves exact absolute seek timestamp (42.5s and 44.5s)!
  const timescale = readMoovTimescale(moovChunks[0]);
  assert.ok(timescale > 0);

  const tfdt0Sec = readMoofTfdt(moofChunks[0].data) / timescale;
  const tfdt1Sec = readMoofTfdt(moofChunks[1].data) / timescale;

  assert.ok(
    Math.abs(tfdt0Sec - 42.5) < 0.01,
    `Expected first fragment tfdt ~42.5s, got ${tfdt0Sec}s (timescale=${timescale})`,
  );
  assert.ok(
    Math.abs(tfdt1Sec - 44.5) < 0.01,
    `Expected second fragment tfdt ~44.5s, got ${tfdt1Sec}s`,
  );
});

test('Mediabunny fragmented Opus audio fMP4 writes dOps box and preserves non-zero seek tfdt', async () => {
  let moovBytes = null;
  const moofs = [];

  const format = new Mp4OutputFormat({
    fastStart: 'fragmented',
    minimumFragmentDuration: 1,
    onFtyp: () => {},
    onMoov: (data) => { moovBytes = data.slice(); },
    onMoof: (data) => { moofs.push(data.slice()); },
    onMdat: () => {},
  });

  const audioSource = new EncodedAudioPacketSource('opus');
  const output = new Output({ format, target: new NullTarget() });
  output.addAudioTrack(audioSource);
  await output.start();

  const opusConfig = {
    codec: 'opus',
    numberOfChannels: 2,
    sampleRate: 48000,
    description: createOpusHeadDescription(2, 48000),
  };

  // Feed 60 Opus 20ms packets (1.2s) starting at seek time t = 120.0s
  const startTs = 120.0;
  for (let i = 0; i < 60; i++) {
    const pkt = new EncodedPacket(
      new Uint8Array([0xFC, 0xFF, 0xFE, 0x01, 0x02, 0x03]),
      'key',
      startTs + i * 0.02,
      0.02,
    );
    await audioSource.add(pkt, i === 0 ? { decoderConfig: opusConfig } : undefined);
  }

  audioSource.close();
  await output.finalize();

  assert.ok(moovBytes);
  assert.ok(moofs.length >= 1);

  // Verify `dOps` box is present in moov for MSE `audio/mp4; codecs="opus"`
  const moovStr = new TextDecoder('latin1').decode(moovBytes);
  assert.ok(moovStr.includes('Opus'), 'Expected Opus sample entry in moov');
  assert.ok(moovStr.includes('dOps'), 'Expected dOps config box in moov');

  // Verify non-zero seek tfdt (~120.0s)
  const timescale = readMoovTimescale(moovBytes);
  const tfdtSec = readMoofTfdt(moofs[0]) / timescale;
  assert.ok(Math.abs(tfdtSec - 120.0) < 0.02, `Expected Opus tfdt ~120.0s, got ${tfdtSec}s`);
});

test('Mediabunny end-to-end MKV -> Input/BlobSource -> EncodedPacketSink -> fragmented fMP4 remux round-trip', async () => {
  // Step 1: Mux a synthetic MKV (AVC video + Opus audio) using Mediabunny MkvOutputFormat
  const mkvTarget = new BufferTarget();
  const mkvOut = new Output({ format: new MkvOutputFormat(), target: mkvTarget });
  const vSrc = new EncodedVideoPacketSource('avc');
  const aSrc = new EncodedAudioPacketSource('opus');
  mkvOut.addVideoTrack(vSrc);
  mkvOut.addAudioTrack(aSrc);
  await mkvOut.start();

  const avcConfig = {
    codec: 'avc1.64001F',
    codedWidth: 1280,
    codedHeight: 720,
    description: createMinimalAvcDescription(),
  };
  const opusConfig = {
    codec: 'opus',
    numberOfChannels: 2,
    sampleRate: 48000,
    description: createOpusHeadDescription(2, 48000),
  };

  for (let i = 0; i < 6; i++) {
    const isKey = i % 3 === 0;
    await vSrc.add(
      new EncodedPacket(createAvccPacketData(isKey, 40), isKey ? 'key' : 'delta', i * 0.5, 0.5),
      i === 0 ? { decoderConfig: avcConfig } : undefined,
    );
  }
  for (let i = 0; i < 15; i++) {
    await aSrc.add(
      new EncodedPacket(new Uint8Array([0xFC, 0xFF, 0xFE, 0x05]), 'key', i * 0.2, 0.2),
      i === 0 ? { decoderConfig: opusConfig } : undefined,
    );
  }
  vSrc.close();
  aSrc.close();
  await mkvOut.finalize();

  const mkvBlob = new Blob([mkvTarget.buffer], { type: 'video/x-matroska' });
  assert.ok(mkvBlob.size > 100);

  // Step 2: Open with real Mediabunny `Input` + `BlobSource` (exact same path as media-worker.js!)
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(mkvBlob),
  });

  try {
    const fmt = await input.getFormat();
    assert.match(fmt.name.toLowerCase(), /matroska|mkv/);

    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();
    assert.ok(videoTrack);
    assert.ok(audioTrack);

    assert.equal(videoTrack.codec, 'avc');
    assert.equal(audioTrack.codec, 'opus');
    assert.match(await videoTrack.getCodecParameterString(), /^avc1\./i);
    assert.equal(audioTrack.numberOfChannels, 2);
    assert.equal(audioTrack.sampleRate, 48000);

    // Step 3: Seek video sink to keyframe at t = 1.5s and stream into fragmented Mp4OutputFormat
    const videoSink = new EncodedPacketSink(videoTrack);
    const keyPkt = await videoSink.getKeyPacket(1.5);
    assert.ok(keyPkt);
    assert.ok(Math.abs(keyPkt.timestamp - 1.5) < 0.05);

    const videoDecoderConfig = await videoTrack.getDecoderConfig();
    assert.ok(videoDecoderConfig);

    let remuxMoov = null;
    const remuxMoofs = [];
    const remuxOut = new Output({
      format: new Mp4OutputFormat({
        fastStart: 'fragmented',
        minimumFragmentDuration: 1,
        onFtyp: () => {},
        onMoov: (data) => { remuxMoov = data.slice(); },
        onMoof: (data) => { remuxMoofs.push(data.slice()); },
        onMdat: () => {},
      }),
      target: new NullTarget(),
    });
    const remuxVideoSrc = new EncodedVideoPacketSource('avc');
    remuxOut.addVideoTrack(remuxVideoSrc);
    await remuxOut.start();

    let first = true;
    let remuxedCount = 0;
    for await (const pkt of videoSink.packets(keyPkt)) {
      await remuxVideoSrc.add(pkt, first ? { decoderConfig: videoDecoderConfig } : undefined);
      first = false;
      remuxedCount += 1;
    }
    remuxVideoSrc.close();
    await remuxOut.finalize();

    assert.equal(remuxedCount, 3); // frames at 1.5s, 2.0s, 2.5s
    assert.ok(remuxMoov);
    assert.ok(remuxMoofs.length >= 1);

    // Verify remuxed fMP4 fragment preserves the exact seeked MKV keyframe timestamp (1.5s)!
    const timescale = readMoovTimescale(remuxMoov);
    const tfdtSec = readMoofTfdt(remuxMoofs[0]) / timescale;
    assert.ok(Math.abs(tfdtSec - 1.5) < 0.05, `Expected remuxed tfdt ~1.5s, got ${tfdtSec}s`);
  } finally {
    input.dispose();
  }
});
