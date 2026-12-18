import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

import {
  DEFAULT_AUDIO_DSP,
  EQ_BAND_FREQUENCIES,
  EQ_PRESETS,
} from '../src/contracts.js';
import {
  MessagePortAudioQueue,
  SAB_CTRL,
  SAB_HEADER_BYTES,
  SabAudioRingBuffer,
  createRingBufferTransport,
} from '../src/engine/sab-ring-buffer.js';
import {
  AudioDspChain,
  DSP_BOOST_MAX,
  DSP_BOOST_MIN,
  clampDspSettings,
  computeEqBandGains,
} from '../src/engine/audio-dsp-chain.js';
import {
  AudioMasterClock,
  computeClockMediaTime,
} from '../src/engine/audio-clock.js';
import {
  WORKLET_PROCESSOR_NAME,
  WebPlayerPcmProcessor,
} from '../src/engine/audio-worklet-processor.js';

function assertClose(actual, expected, eps = 1e-4, label = '') {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label ? `${label}: ` : ''}expected ${actual} to be within ${eps} of ${expected}`,
  );
}

// ============================================================================
// Mock Web Audio Graph & AudioWorklet Harness
// ============================================================================

function createMockAudioParam(initial = 0) {
  const ramps = [];
  return {
    value: initial,
    ramps,
    setTargetAtTime(target, startTime, timeConstant) {
      ramps.push({ target, startTime, timeConstant });
      this.value = target;
    },
  };
}

function createMockAudioNode(kind, extra = {}) {
  const node = {
    kind,
    connections: [],
    disconnected: false,
    connect(target) {
      this.connections.push(target);
      return target;
    },
    disconnect() {
      this.disconnected = true;
      this.connections = [];
    },
    ...extra,
  };
  return node;
}

function createMockAudioContextFactory({
  initialState = 'suspended',
  sampleRate = 48000,
  baseLatency = 0.01,
  outputLatency = 0.02,
} = {}) {
  const instances = [];

  class MockAudioContext {
    constructor(opts = {}) {
      this.options = opts;
      this.state = initialState;
      this.sampleRate = sampleRate;
      this.currentTime = 1.0;
      this.baseLatency = baseLatency;
      this.outputLatency = outputLatency;
      this.destination = createMockAudioNode('destination');
      this.createdNodes = [];
      this.mediaSources = [];
      this.addedModules = [];
      this.resumeCount = 0;
      this.closeCount = 0;
      this._outputTimestamp = { contextTime: 0, performanceTime: 0 };

      this.audioWorklet = {
        addModule: async (url) => {
          this.addedModules.push(String(url));
        },
      };

      instances.push(this);
    }

    getOutputTimestamp() {
      return this._outputTimestamp;
    }

    createMediaElementSource(el) {
      const node = createMockAudioNode('mediaElementSource', { mediaElement: el });
      this.mediaSources.push(node);
      this.createdNodes.push(node);
      return node;
    }

    createGain() {
      const node = createMockAudioNode('gain', {
        gain: createMockAudioParam(1),
        channelCount: 2,
        channelCountMode: 'max',
        channelInterpretation: 'speakers',
      });
      this.createdNodes.push(node);
      return node;
    }

    createBiquadFilter() {
      const node = createMockAudioNode('biquad', {
        type: 'lowpass',
        frequency: createMockAudioParam(350),
        Q: createMockAudioParam(1),
        gain: createMockAudioParam(0),
      });
      this.createdNodes.push(node);
      return node;
    }

    createDynamicsCompressor() {
      const node = createMockAudioNode('compressor', {
        threshold: createMockAudioParam(-24),
        knee: createMockAudioParam(30),
        ratio: createMockAudioParam(12),
        attack: createMockAudioParam(0.003),
        release: createMockAudioParam(0.25),
      });
      this.createdNodes.push(node);
      return node;
    }

    createDelay(maxDelayTime = 1) {
      const node = createMockAudioNode('delay', {
        maxDelayTime,
        delayTime: createMockAudioParam(0),
      });
      this.createdNodes.push(node);
      return node;
    }

    async resume() {
      this.resumeCount += 1;
      if (this.state !== 'closed') {
        this.state = 'running';
      }
    }

    async close() {
      this.closeCount += 1;
      this.state = 'closed';
    }
  }

  return { MockAudioContext, instances };
}

function createMockWorkletNodeFactory() {
  const instances = [];

  class MockAudioWorkletNode {
    constructor(ctx, name, options) {
      this.ctx = ctx;
      this.name = name;
      this.options = options;
      this.postedMessages = [];
      this.connections = [];
      this.disconnected = false;
      this.port = {
        onmessage: null,
        postMessage: (msg, transfer) => {
          this.postedMessages.push({ msg, transfer });
        },
        emitFromWorklet: (data) => {
          this.port.onmessage?.({ data });
        },
      };
      instances.push(this);
    }

    connect(dest) {
      this.connections.push(dest);
      return dest;
    }

    disconnect() {
      this.disconnected = true;
      this.connections = [];
    }
  }

  return { MockAudioWorkletNode, instances };
}

// ============================================================================
// 1. SabAudioRingBuffer: Wrap-Around Bit-Exactness, Backpressure, Clear & 64-bit Carry
// ============================================================================

test('SabAudioRingBuffer preserves bit-exact planar PCM across wrap-around, enforces backpressure, and tracks underruns', () => {
  assert.equal(SAB_HEADER_BYTES, 64);
  assert.equal(SAB_CTRL.WRITE_INDEX, 0);
  assert.equal(SAB_CTRL.READ_INDEX, 1);

  const ring = new SabAudioRingBuffer({ channels: 2, sampleRate: 48000, capacityFrames: 256 });
  assert.equal(ring.type, 'sab');
  assert.equal(ring.channels, 2);
  assert.equal(ring.sampleRate, 48000);
  assert.equal(ring.capacityFrames, 256);
  assert.equal(ring.availableRead(), 0);
  assert.equal(ring.availableWrite(), 256);

  // Backpressure: cannot overwrite unread frames beyond capacityFrames
  const bigL = new Float32Array(300);
  const bigR = new Float32Array(300);
  for (let i = 0; i < 300; i++) {
    bigL[i] = i + 0.25;
    bigR[i] = -(i + 0.5);
  }
  assert.equal(ring.writePlanar([bigL, bigR], 300), 256);
  assert.equal(ring.availableRead(), 256);
  assert.equal(ring.availableWrite(), 0);
  assert.equal(ring.writePlanar([bigL, bigR], 64), 0);

  // Reconstruct consumer view via descriptor and verify exact match
  const consumer = SabAudioRingBuffer.fromDescriptor(ring.getDescriptor());
  const outL = new Float32Array(256);
  const outR = new Float32Array(256);
  assert.equal(consumer.readPlanar([outL, outR], 256), 256);
  for (let i = 0; i < 256; i++) {
    assert.equal(outL[i], bigL[i]);
    assert.equal(outR[i], bigR[i]);
  }
  assert.equal(ring.availableRead(), 0);
  assert.equal(ring.availableWrite(), 256);
  assert.equal(ring.getTotalPlayedFrames(), 256);

  // Multi-wrap bit-exactness across non-power-of-two chunk sizes
  let writeSeq = 0;
  let readSeq = 0;
  const writeChunkL = new Float32Array(256);
  const writeChunkR = new Float32Array(256);
  const readChunkL = new Float32Array(256);
  const readChunkR = new Float32Array(256);

  for (let round = 0; round < 32; round++) {
    const desiredWrite = 73 + ((round * 37) % 110); // 73..182 frames
    const nWrite = Math.min(ring.availableWrite(), desiredWrite);
    for (let i = 0; i < nWrite; i++) {
      const s = writeSeq++;
      writeChunkL[i] = Math.fround((s % 997) / 997 - 0.5);
      writeChunkR[i] = Math.fround(-((s % 613) / 613) + 0.25);
    }
    const w1 = ring.writePlanar([writeChunkL, writeChunkR], nWrite);
    assert.equal(w1, nWrite);

    const nRead = round === 31
      ? ring.availableRead()
      : Math.min(ring.availableRead(), 59 + ((round * 29) % 120));
    const r1 = consumer.readPlanar([readChunkL, readChunkR], nRead);
    assert.equal(r1, nRead);
    for (let i = 0; i < nRead; i++) {
      const s = readSeq++;
      assert.equal(readChunkL[i], Math.fround((s % 997) / 997 - 0.5));
      assert.equal(readChunkR[i], Math.fround(-((s % 613) / 613) + 0.25));
    }
  }
  assert.ok(writeSeq > 2000, `Expected multiple ring wraps, wrote ${writeSeq} frames`);
  assert.equal(readSeq, writeSeq);
  assert.equal(ring.availableRead(), 0);

  // Underrun zero-fills tail and increments underrun counter only when unpaused
  const partialL = new Float32Array(16).fill(0.75);
  const partialR = new Float32Array(16).fill(-0.75);
  assert.equal(ring.writePlanar([partialL, partialR], 16), 16);

  const uL = new Float32Array(40).fill(99);
  const uR = new Float32Array(40).fill(99);
  assert.equal(consumer.readPlanar([uL, uR], 40), 16);
  for (let i = 0; i < 16; i++) {
    assert.equal(uL[i], 0.75);
    assert.equal(uR[i], -0.75);
  }
  for (let i = 16; i < 40; i++) {
    assert.equal(uL[i], 0);
    assert.equal(uR[i], 0);
  }
  assert.equal(ring.getUnderrunCount(), 1);

  // While paused, underrun read zero-fills without bumping underrunCount
  ring.setPaused(true);
  assert.equal(ring.isPaused(), true);
  assert.equal(consumer.readPlanar([uL, uR], 32), 0);
  assert.equal(ring.getUnderrunCount(), 1);

  // Too-small SharedArrayBuffer rejected
  assert.throws(
    () => new SabAudioRingBuffer({ channels: 2, capacityFrames: 256, sab: new SharedArrayBuffer(64) }),
    RangeError,
  );
  assert.throws(() => SabAudioRingBuffer.fromDescriptor(null), TypeError);
});

test('SabAudioRingBuffer handles flush-epoch clear(), concurrent FLUSHING guard, and 64-bit totalPlayed/mediaPlayed carry', () => {
  const ring = new SabAudioRingBuffer({ channels: 2, sampleRate: 48000, capacityFrames: 128 });
  const srcL = new Float32Array(64).fill(0.5);
  const srcR = new Float32Array(64).fill(-0.5);
  assert.equal(ring.writePlanar([srcL, srcR], 64), 64);

  // Flush resets cursors and increments flushEpoch monotonically
  assert.equal(ring.getFlushEpoch(), 0);
  assert.equal(ring.clear(), 1);
  assert.equal(ring.getFlushEpoch(), 1);
  assert.equal(ring.availableRead(), 0);
  assert.equal(ring.availableWrite(), 128);
  assert.equal(ring.clear(), 2);

  // Concurrent FLUSHING=1 blocks writes and discards/zero-fills reads safely
  assert.equal(ring.writePlanar([srcL, srcR], 32), 32);
  Atomics.store(ring.ctrl, SAB_CTRL.FLUSHING, 1);
  assert.equal(ring.availableRead(), 0);
  assert.equal(ring.availableWrite(), 0);
  assert.equal(ring.writePlanar([srcL, srcR], 16), 0);
  const outL = new Float32Array(16).fill(1);
  const outR = new Float32Array(16).fill(1);
  assert.equal(ring.readPlanar([outL, outR], 16), 0);
  assert.equal(outL[0], 0);
  assert.equal(outR[15], 0);
  Atomics.store(ring.ctrl, SAB_CTRL.FLUSHING, 0);

  // 64-bit totalPlayed carry across 2^32 (0x100000000) boundary
  ring.clear();
  const UINT32_MOD = 0x100000000;
  const nearOverflow = UINT32_MOD - 16; // 4294967280
  Atomics.store(ring.ctrl, SAB_CTRL.TOTAL_PLAYED_LOW, nearOverflow | 0);
  Atomics.store(ring.ctrl, SAB_CTRL.TOTAL_PLAYED_HIGH, 0);
  assert.equal(ring.getTotalPlayedFrames(), nearOverflow);

  assert.equal(ring.writePlanar([srcL, srcR], 48), 48);
  assert.equal(ring.readPlanar([new Float32Array(48), new Float32Array(48)], 48), 48);
  assert.equal(ring.getTotalPlayedFrames(), nearOverflow + 48);
  assert.equal(Atomics.load(ring.ctrl, SAB_CTRL.TOTAL_PLAYED_HIGH) >>> 0, 1);
  assert.equal(Atomics.load(ring.ctrl, SAB_CTRL.TOTAL_PLAYED_LOW) >>> 0, 32);
  assert.equal(Atomics.load(ring.ctrl, SAB_CTRL.TOTAL_PLAYED_SEQ) & 1, 0);

  // 64-bit + fractional mediaPlayedFrames carry
  const bigFrames = UINT32_MOD * 2 + 12345;
  ring.setMediaPlayedFrames(bigFrames, 0.375);
  assertClose(ring.getMediaPlayedFrames(), bigFrames + 0.375, 1e-5);
});

// ============================================================================
// 2. Multi-Threaded worker_threads SPSC Stress Test
// ============================================================================

test('SabAudioRingBuffer multi-threaded worker_threads SPSC stress test maintains bit-exact integrity and concurrent clear safety', async () => {
  const totalFrames = 32768;
  const ring = new SabAudioRingBuffer({ channels: 2, sampleRate: 48000, capacityFrames: 512 });
  const moduleUrl = new URL('../src/engine/sab-ring-buffer.js', import.meta.url).href;

  const workerCode = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { SabAudioRingBuffer } = await import(workerData.moduleUrl);
    const consumer = SabAudioRingBuffer.fromDescriptor(workerData.desc);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    let readTotal = 0;
    let mismatches = 0;

    while (readTotal < workerData.totalFrames) {
      const want = Math.min(128, workerData.totalFrames - readTotal);
      const n = consumer.readPlanar([outL, outR], want, 0, false);
      if (n === 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        continue;
      }
      for (let i = 0; i < n; i++) {
        const idx = readTotal + i;
        const expL = Math.fround(((idx % 2048) - 1024) / 1024);
        const expR = Math.fround(-((idx % 1024) / 1024));
        if (outL[i] !== expL || outR[i] !== expR) {
          mismatches++;
        }
      }
      readTotal += n;
    }

    // Phase 2: Read concurrently while producer hammers clear() until stop signal
    let postClearReads = 0;
    const stopFlag = new Int32Array(workerData.stopSab);
    while (Atomics.load(stopFlag, 0) === 0) {
      const n = consumer.readPlanar([outL, outR], 64, 0, false);
      postClearReads += n;
      if (n === 0) {
        Atomics.wait(stopFlag, 0, 0, 1);
      }
    }

    parentPort.postMessage({
      readTotal,
      mismatches,
      totalPlayed: consumer.getTotalPlayedFrames(),
      postClearReads,
    });
  `;

  const stopSab = new SharedArrayBuffer(4);
  const stopFlag = new Int32Array(stopSab);

  const worker = new Worker(workerCode, {
    eval: true,
    workerData: {
      moduleUrl,
      desc: ring.getDescriptor(),
      totalFrames,
      stopSab,
    },
  });

  const workerDone = new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`Worker exited with code ${code}`));
    });
  });

  try {
    // Phase 1: Stream all 32,768 frames in prime-sized bursts under backpressure
    let writtenTotal = 0;
    const burstSizes = [97, 173, 251, 131, 61];
    let burstIdx = 0;
    const bufL = new Float32Array(256);
    const bufR = new Float32Array(256);

    while (writtenTotal < totalFrames) {
      const target = Math.min(burstSizes[burstIdx++ % burstSizes.length], totalFrames - writtenTotal);
      for (let i = 0; i < target; i++) {
        const idx = writtenTotal + i;
        bufL[i] = Math.fround(((idx % 2048) - 1024) / 1024);
        bufR[i] = Math.fround(-((idx % 1024) / 1024));
      }
      let offset = 0;
      while (offset < target) {
        const w = ring.writePlanar([bufL, bufR], target - offset, offset);
        if (w > 0) {
          offset += w;
          writtenTotal += w;
        } else {
          await new Promise((r) => setImmediate(r));
        }
      }
    }

    // Wait for Phase 1 drain
    while (ring.getTotalPlayedFrames() < totalFrames) {
      await new Promise((r) => setTimeout(r, 1));
    }

    // Phase 2: Concurrent clear() + writes while worker actively calls readPlanar()
    const onesL = new Float32Array(64).fill(0.25);
    const onesR = new Float32Array(64).fill(-0.25);
    for (let i = 0; i < 40; i++) {
      ring.writePlanar([onesL, onesR], 64);
      if (i % 4 === 0) ring.clear();
      await new Promise((r) => setImmediate(r));
    }

    Atomics.store(stopFlag, 0, 1);
    Atomics.notify(stopFlag, 0, 1);

    const result = await workerDone;
    assert.equal(result.readTotal, totalFrames);
    assert.equal(result.mismatches, 0);
    assert.ok(result.totalPlayed >= totalFrames);
    assert.equal(ring.getFlushEpoch(), 10);
  } finally {
    await worker.terminate();
  }
});

// ============================================================================
// 3. MessagePortAudioQueue & createRingBufferTransport
// ============================================================================

test('MessagePortAudioQueue supports local chunk queue, transferable MessagePort mode, and epoch-gated remote stats', () => {
  // Local mode (no MessagePort)
  const localQ = new MessagePortAudioQueue({ channels: 2, sampleRate: 48000, capacityFrames: 128 });
  assert.equal(localQ.type, 'messageport');
  assert.equal(localQ.availableWrite(), 128);

  const aL = new Float32Array(80);
  const aR = new Float32Array(80);
  for (let i = 0; i < 80; i++) {
    aL[i] = i + 1;
    aR[i] = -(i + 1);
  }
  assert.equal(localQ.writePlanar([aL, aR], 80), 80);
  // Backpressure caps second write to remaining 48 frames
  assert.equal(localQ.writePlanar([aL, aR], 80), 48);
  assert.equal(localQ.availableRead(), 128);
  assert.equal(localQ.availableWrite(), 0);

  // Read across chunk boundary (100 frames = 80 from chunk 1 + 20 from chunk 2)
  const rL = new Float32Array(100);
  const rR = new Float32Array(100);
  assert.equal(localQ.readPlanar([rL, rR], 100), 100);
  assert.equal(rL[0], 1);
  assert.equal(rL[79], 80);
  assert.equal(rL[80], 1);
  assert.equal(rL[99], 20);
  assert.equal(rR[99], -20);
  assert.equal(localQ.availableRead(), 28);

  // Underrun read zero-fills tail
  const uL = new Float32Array(40).fill(5);
  const uR = new Float32Array(40).fill(5);
  assert.equal(localQ.readPlanar([uL, uR], 40), 28);
  assert.equal(uL[27], 48);
  assert.equal(uL[28], 0);
  assert.equal(uR[39], 0);
  assert.equal(localQ.getUnderrunCount(), 1);
  assert.equal(localQ.getTotalPlayedFrames(), 128);

  // Clear resets local queue and bumps epoch
  assert.equal(localQ.writePlanar([aL, aR], 32), 32);
  assert.equal(localQ.clear(), 1);
  assert.equal(localQ.availableRead(), 0);
  assert.equal(localQ.getAckFlushEpoch(), 1);

  // Port mode with transferable buffers & remote telemetry sync
  const posted = [];
  const mockPort = {
    postMessage(msg, transferList) {
      posted.push({ msg, transferList });
    },
  };
  const portQ = new MessagePortAudioQueue({ channels: 2, sampleRate: 48000, capacityFrames: 256, port: mockPort });
  assert.equal(portQ.writePlanar([aL, aR], 64), 64);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].msg.type, 'pcm-chunk');
  assert.equal(posted[0].msg.frameCount, 64);
  assert.equal(posted[0].transferList.length, 2);
  assert.notEqual(posted[0].transferList[0], posted[0].transferList[1]); // distinct ArrayBuffers
  assert.equal(portQ.availableRead(), 64);
  assert.equal(portQ.availableWrite(), 192);

  // Bump flushEpoch -> stale stats for old epoch MUST NOT overwrite mediaPlayedFrames
  assert.equal(portQ.clear(), 1);
  portQ.syncRemoteStats({
    ackFlushEpoch: 0,
    totalPlayedFrames: 64,
    mediaPlayedFrames: 64,
    bufferedFrames: 0,
  });
  assert.equal(portQ.getMediaPlayedFrames(), 0);

  // Stats matching current flushEpoch apply cleanly
  portQ.syncRemoteStats({
    ackFlushEpoch: 1,
    totalPlayedFrames: 128,
    mediaPlayedFrames: 64,
    consumedSinceFlushFrames: 64,
    bufferedFrames: 0,
    underrunCount: 2,
  });
  assert.equal(portQ.getAckFlushEpoch(), 1);
  assert.equal(portQ.getMediaPlayedFrames(), 64);
  assert.equal(portQ.getTotalPlayedFrames(), 128);
  assert.equal(portQ.getUnderrunCount(), 2);
});

test('createRingBufferTransport respects forceMode and auto-selects SAB vs MessagePort by crossOriginIsolated', () => {
  const forcedSab = createRingBufferTransport({ forceMode: 'sab', capacityFrames: 128 });
  assert.ok(forcedSab instanceof SabAudioRingBuffer);
  assert.equal(forcedSab.type, 'sab');

  const forcedPort = createRingBufferTransport({ forceMode: 'messageport', capacityFrames: 128 });
  assert.ok(forcedPort instanceof MessagePortAudioQueue);
  assert.equal(forcedPort.type, 'messageport');

  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
  try {
    Object.defineProperty(globalThis, 'crossOriginIsolated', { configurable: true, value: false });
    assert.equal(createRingBufferTransport({ capacityFrames: 128 }).type, 'messageport');

    Object.defineProperty(globalThis, 'crossOriginIsolated', { configurable: true, value: true });
    assert.equal(createRingBufferTransport({ capacityFrames: 128 }).type, 'sab');
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'crossOriginIsolated', prevDesc);
    else delete globalThis.crossOriginIsolated;
  }
});

// ============================================================================
// 4. AudioDspChain: Lazy Tier 0/1 Attach + 10-Band EQ / Night Mode / Dialogue / Mono / Boost
// ============================================================================

test('AudioDspChain stays strictly lazy (0 AudioContext overhead) in Tier 0/1 until non-neutral, and configures all DSP stages accurately', async () => {
  // Pure helpers: clampDspSettings & computeEqBandGains
  const clamped = clampDspSettings({
    boostPercent: 999,
    avSyncOffsetMs: -99999,
    eqPreset: 'cinema',
  });
  assert.equal(clamped.boostPercent, DSP_BOOST_MAX);
  assert.equal(clamped.avSyncOffsetMs, -5000);
  assert.deepEqual(clamped.eqBands, [...EQ_PRESETS.cinema]);

  const customBands = computeEqBandGains({ eqPreset: 'custom', eqBands: [25, -25, 3, NaN] });
  assert.equal(customBands.length, 10);
  assert.equal(customBands[0], 12);
  assert.equal(customBands[1], -12);
  assert.equal(customBands[2], 3);
  assert.equal(customBands[3], 0);

  // Tier 0/1 lazy attach
  const { MockAudioContext, instances } = createMockAudioContextFactory({ initialState: 'interrupted' });
  const mockVideo = { tagName: 'VIDEO' };
  const chain = new AudioDspChain({ AudioContextCtor: MockAudioContext });

  assert.equal(chain.attachToMediaElement(mockVideo), false);
  assert.equal(chain.isAttached(), false);
  assert.equal(instances.length, 0);

  // Neutral setDsp calls MUST keep AudioContext uncreated (0% Web Audio overhead)
  chain.setDsp(DEFAULT_AUDIO_DSP);
  chain.setDsp({ boostPercent: DSP_BOOST_MIN, eqPreset: 'flat', eqBands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
  assert.equal(chain.isAttached(), false);
  assert.equal(instances.length, 0);

  // First non-neutral DSP setting lazily builds full studio graph
  chain.setDsp({
    boostPercent: 200,
    nightMode: false,
    dialogueBoost: true,
    monoDownmix: true,
    avSyncOffsetMs: 250,
    eqPreset: 'cinema',
  });
  assert.equal(chain.isAttached(), true);
  assert.equal(instances.length, 1);

  const ctx = instances[0];
  assert.equal(ctx.mediaSources.length, 1);
  assert.equal(ctx.mediaSources[0].mediaElement, mockVideo);
  // Safari 'interrupted' context automatically resumed
  assert.equal(ctx.resumeCount, 1);
  assert.equal(ctx.state, 'running');

  // Inspect constructed graph nodes
  const gains = ctx.createdNodes.filter((n) => n.kind === 'gain');
  const biquads = ctx.createdNodes.filter((n) => n.kind === 'biquad');
  const compressors = ctx.createdNodes.filter((n) => n.kind === 'compressor');
  const delays = ctx.createdNodes.filter((n) => n.kind === 'delay');

  // 3 GainNodes: downmix, boostGain, makeupGain
  assert.equal(gains.length, 3);
  const [downmixNode, boostGain, makeupGain] = gains;
  assert.equal(downmixNode.channelCount, 1);
  assert.equal(downmixNode.channelCountMode, 'explicit');
  assert.equal(downmixNode.channelInterpretation, 'speakers');
  assertClose(boostGain.gain.value, 2.0);
  assertClose(makeupGain.gain.value, 1.0);

  // 12 Biquads: 10 EQ bands + 2 Dialogue Clarity (HPF + Presence Peak)
  assert.equal(biquads.length, 12);
  assert.equal(biquads[0].type, 'lowshelf');
  assert.equal(biquads[0].frequency.value, EQ_BAND_FREQUENCIES[0]);
  for (let i = 1; i < 9; i++) {
    assert.equal(biquads[i].type, 'peaking');
    assert.equal(biquads[i].frequency.value, EQ_BAND_FREQUENCIES[i]);
    assertClose(biquads[i].Q.value, 1.4);
  }
  assert.equal(biquads[9].type, 'highshelf');
  assert.equal(biquads[9].frequency.value, EQ_BAND_FREQUENCIES[9]);
  for (let i = 0; i < 10; i++) {
    assertClose(biquads[i].gain.value, EQ_PRESETS.cinema[i]);
  }

  const [dialogueHp, dialoguePeak] = biquads.slice(10);
  assert.equal(dialogueHp.type, 'highpass');
  assert.equal(dialogueHp.frequency.value, 85);
  assert.equal(dialoguePeak.type, 'peaking');
  assert.equal(dialoguePeak.frequency.value, 2500);
  assertClose(dialoguePeak.gain.value, 4.5);

  // Boost > 100% with Night Mode OFF engages transparent -4 dB soft-limiter
  assert.equal(compressors.length, 1);
  const comp = compressors[0];
  assert.equal(comp.threshold.value, -4);
  assert.equal(comp.knee.value, 6);
  assert.equal(comp.ratio.value, 12);

  // MediaElement positive A/V sync delay node = 0.25s
  assert.equal(delays.length, 1);
  assertClose(delays[0].delayTime.value, 0.25);

  // Enable Night Mode DRC + disable Dialogue + disable Mono + negative A/V sync
  chain.setDsp({
    boostPercent: 100,
    nightMode: true,
    dialogueBoost: false,
    monoDownmix: false,
    avSyncOffsetMs: -150,
    eqPreset: 'flat',
  });
  assert.equal(downmixNode.channelCount, 2);
  assert.equal(dialogueHp.frequency.value, 10);
  assert.equal(dialoguePeak.gain.value, 0);
  assert.equal(comp.threshold.value, -28);
  assert.equal(comp.knee.value, 24);
  assert.equal(comp.ratio.value, 8);
  assertClose(makeupGain.gain.value, Math.pow(10, 4 / 20), 1e-4);
  assert.equal(delays[0].delayTime.value, 0);

  // Neutral settings put compressor into transparent 1:1 bypass
  chain.setDsp(DEFAULT_AUDIO_DSP);
  assert.equal(comp.threshold.value, 0);
  assert.equal(comp.ratio.value, 1);
  assertClose(makeupGain.gain.value, 1.0);

  // Media-element mode owns AudioContext -> destroy() closes it
  chain.destroy();
  assert.equal(chain.isAttached(), false);
  assert.equal(ctx.closeCount, 1);

  // Worklet mode does NOT own external AudioContext -> destroy() preserves it
  const { MockAudioContext: WorkletCtxCtor, instances: wInstances } = createMockAudioContextFactory({ initialState: 'running' });
  const extCtx = new WorkletCtxCtor();
  const fakeWorklet = createMockAudioNode('worklet');
  const fakeDest = createMockAudioNode('masterGain');
  const workletChain = new AudioDspChain();
  assert.equal(workletChain.connectWorklet(extCtx, fakeWorklet, fakeDest), true);
  assert.equal(workletChain.isAttached(), true);
  workletChain.destroy();
  assert.equal(extCtx.closeCount, 0);
  assert.equal(wInstances.length, 1);
});

// ============================================================================
// 5. computeClockMediaTime & AudioMasterClock Lifecycle
// ============================================================================

test('computeClockMediaTime computes DAC-compensated timestamps, rate scaling, A/V offset, and latency fallback', () => {
  // Exact hardware DAC timestamp compensation
  const t1 = computeClockMediaTime({
    baseMediaTime: 10.0,
    consumedMediaFrames: 48000, // 1.0s rendered
    sampleRate: 48000,
    playbackRate: 1.0,
    avSyncOffsetMs: 0,
    paused: false,
    contextCurrentTime: 5.05,
    outputTimestamp: { contextTime: 5.0, performanceTime: 1000 },
    nowMs: 1020, // dacContextTime = 5.02 -> dacLatency = 0.03s
  });
  assertClose(t1, 10.97, 1e-6);

  // Quantum boundary continuity: advancing consumed frames & contextCurrentTime by 128 samples cancels out!
  const quantumSec = 128 / 48000;
  const t2 = computeClockMediaTime({
    baseMediaTime: 10.0,
    consumedMediaFrames: 48000 + 128,
    sampleRate: 48000,
    playbackRate: 1.0,
    paused: false,
    contextCurrentTime: 5.05 + quantumSec,
    outputTimestamp: { contextTime: 5.0, performanceTime: 1000 },
    nowMs: 1020,
  });
  assertClose(t2, t1, 1e-6);

  // 2x playback rate scales DAC latency compensation
  const t2x = computeClockMediaTime({
    baseMediaTime: 10.0,
    consumedMediaFrames: 96000, // 2.0s media consumed
    sampleRate: 48000,
    playbackRate: 2.0,
    paused: false,
    contextCurrentTime: 5.05,
    outputTimestamp: { contextTime: 5.0, performanceTime: 1000 },
    nowMs: 1000, // dacLatency = 0.05s -> 0.05 * 2 = 0.10s
  });
  assertClose(t2x, 11.9, 1e-6);

  // Positive & negative avSyncOffsetMs (clamped >= 0)
  assertClose(
    computeClockMediaTime({ baseMediaTime: 5.0, consumedMediaFrames: 0, avSyncOffsetMs: 150 }),
    5.15,
    1e-6,
  );
  assert.equal(
    computeClockMediaTime({ baseMediaTime: 0.05, consumedMediaFrames: 0, avSyncOffsetMs: -200 }),
    0,
  );

  // Fallback when outputTimestamp is absent/zero: uses baseLatency + outputLatency + fallbackElapsedSec
  const tFallback = computeClockMediaTime({
    baseMediaTime: 2.0,
    consumedMediaFrames: 48000,
    sampleRate: 48000,
    playbackRate: 1.5,
    paused: false,
    outputTimestamp: { contextTime: 0, performanceTime: 0 },
    baseLatency: 0.01,
    outputLatency: 0.01, // total 0.02s -> * 1.5 = 0.03s
    fallbackElapsedSec: 0.04, // +0.06s rendered
  });
  assertClose(tFallback, 2.0 + 1.0 + 0.06 - 0.03, 1e-6);

  // Paused ignores fallbackElapsedSec & nowMs extrapolation
  const tPaused = computeClockMediaTime({
    baseMediaTime: 4.0,
    consumedMediaFrames: 48000,
    sampleRate: 48000,
    paused: true,
    contextCurrentTime: 2.04,
    outputTimestamp: { contextTime: 2.0, performanceTime: 1000 },
    nowMs: 1200,
    fallbackElapsedSec: 0.1,
  });
  assertClose(tPaused, 4.96, 1e-6);
});

test('AudioMasterClock full lifecycle (SAB & MessagePort): init, push, play/pause, flush ack guard, rate, DSP, underrun, destroy', async () => {
  const { MockAudioContext, instances: ctxInstances } = createMockAudioContextFactory({
    initialState: 'suspended',
    sampleRate: 48000,
    baseLatency: 0.01,
    outputLatency: 0.01,
  });
  const { MockAudioWorkletNode, instances: nodeInstances } = createMockWorkletNodeFactory();

  const underruns = [];
  const clock = new AudioMasterClock({
    sampleRate: 44100, // Deliberate mismatch vs 48000 DAC to verify ratio compensation
    channels: 2,
    capacityMs: 100,
    forceTransportMode: 'sab',
    AudioContextCtor: MockAudioContext,
    AudioWorkletNodeCtor: MockAudioWorkletNode,
    onUnderrun: (info) => underruns.push(info),
  });

  await clock.init();
  assert.equal(ctxInstances.length, 1);
  assert.equal(nodeInstances.length, 1);

  const ctx = ctxInstances[0];
  const node = nodeInstances[0];
  assert.equal(ctx.addedModules.length, 1);
  assert.equal(node.name, 'web-player-pcm-processor');
  assert.ok(node.options.processorOptions.sabDescriptor);

  const sabConsumer = SabAudioRingBuffer.fromDescriptor(node.options.processorOptions.sabDescriptor);
  // Effective rate automatically accounts for 44100 / 48000 media-to-DAC ratio
  assertClose(sabConsumer.getPlaybackRate(), 44100 / 48000, 1e-4);

  // Push first PCM chunk anchors baseMediaTime
  const pcmL = new Float32Array(2205).fill(0.1);
  const pcmR = new Float32Array(2205).fill(-0.1);
  assert.equal(clock.pushPlanarPcm([pcmL, pcmR], 2205, 12.5), 2205);
  assertClose(clock.getBufferedSeconds(), 2205 / 44100, 1e-4);
  assert.ok(clock.getAvailableWriteFrames() > 0);

  // Play wakes suspended context and unpauses SAB
  await clock.play();
  assert.equal(ctx.state, 'running');
  assert.equal(sabConsumer.isPaused(), false);

  // Simulate worklet consuming 2205 media frames (0.05s at 44.1 kHz)
  sabConsumer.setMediaPlayedFrames(2205, 0);
  // With baseLatency+outputLatency = 0.02s -> presented time = 12.5 + 0.05 - 0.02 = 12.53s
  assertClose(clock.getCurrentTime(), 12.53, 1e-3);
  assertClose(clock.getDriftMs(12.63), 100, 1.0);

  // Pause freezes clock cleanly
  clock.pause();
  const frozenTime = clock.getCurrentTime();
  sabConsumer.setMediaPlayedFrames(4410, 0);
  assert.equal(clock.getCurrentTime(), frozenTime);
  assert.equal(sabConsumer.isPaused(), true);

  // Flush clears ring, bumps epoch, and blocks stale pre-flush frames until worklet acks epoch!
  await clock.play();
  clock.flush(30.0);
  assert.equal(sabConsumer.getFlushEpoch(), 1);
  assert.equal(sabConsumer.availableRead(), 0);
  // Pre-ack: even though mediaPlayedFrames still holds stale 4410, getCurrentTime stays at 30.0!
  assertClose(clock.getCurrentTime(), 30.0, 1e-5);

  // Worklet acknowledges flush and resets mediaPlayedFrames
  sabConsumer.setMediaPlayedFrames(4410, 0); // 0.1s after flush
  node.port.emitFromWorklet({ type: 'flushed', flushEpoch: 1 });
  assertClose(clock.getCurrentTime(), 30.08, 1e-3);

  // Volume, mute, playbackRate, DSP, underrun notification
  clock.setVolume(0.6);
  clock.setMuted(true);
  clock.setMuted(false);
  clock.setPlaybackRate(1.5);
  assertClose(sabConsumer.getPlaybackRate(), 1.5 * (44100 / 48000), 1e-4);
  clock.setDsp({ avSyncOffsetMs: 100, nightMode: true });
  assertClose(clock.getCurrentTime(), 30.17, 1e-2);

  node.port.emitFromWorklet({ type: 'underrun', underrunCount: 3 });
  assert.equal(underruns.length, 1);
  assert.equal(underruns[0].underrunCount, 3);

  const stats = clock.getStats();
  assert.equal(stats.initialized, true);
  assert.equal(stats.transportMode, 'sab');
  assert.equal(stats.sampleRate, 44100);
  assert.equal(stats.contextSampleRate, 48000);
  assert.equal(stats.avSyncOffsetMs, 100);

  // Destroy shuts down worklet, closes context, is idempotent, and blocks re-init
  await clock.destroy();
  assert.equal(ctx.closeCount, 1);
  assert.equal(node.disconnected, true);
  assert.ok(node.postedMessages.some((m) => m.msg?.type === 'shutdown'));
  await clock.destroy(); // idempotent
  await assert.rejects(() => clock.init(), /destroyed/);

  // MessagePort fallback mode lifecycle
  const { MockAudioContext: PortCtxCtor } = createMockAudioContextFactory({ initialState: 'running' });
  const { MockAudioWorkletNode: PortNodeCtor, instances: portNodes } = createMockWorkletNodeFactory();
  const portClock = new AudioMasterClock({
    sampleRate: 48000,
    channels: 2,
    forceTransportMode: 'messageport',
    AudioContextCtor: PortCtxCtor,
    AudioWorkletNodeCtor: PortNodeCtor,
  });
  await portClock.init();
  assert.equal(portClock.getStats().transportMode, 'messageport');
  assert.equal(portClock.pushPlanarPcm([new Float32Array(256), new Float32Array(256)], 256, 5.0), 256);
  assert.ok(portNodes[0].postedMessages.some((m) => m.msg?.type === 'pcm-chunk'));
  await portClock.destroy();
});

test('WebPlayerPcmProcessor performs click-free 64-sample fade-in/fade-out, 2x resampled media accounting, and SAB flush acks', () => {
  assert.equal(WORKLET_PROCESSOR_NAME, 'web-player-pcm-processor');

  const ring = new SabAudioRingBuffer({ channels: 2, sampleRate: 48000, capacityFrames: 2048 });
  const proc = new WebPlayerPcmProcessor({
    processorOptions: {
      channels: 2,
      sampleRate: 48000,
      contextSampleRate: 48000,
      sabDescriptor: ring.getDescriptor(),
      playbackRate: 1.0,
      paused: false,
    },
  });

  const emitted = [];
  proc.port.postMessage = (msg) => emitted.push({ ...msg });

  // Write constant DC 1.0 signal to verify smooth 64-sample linear fade-in
  const onesL = new Float32Array(512).fill(1.0);
  const onesR = new Float32Array(512).fill(-1.0);
  assert.equal(ring.writePlanar([onesL, onesR], 512), 512);

  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  assert.equal(proc.process([], [[outL, outR]]), true);
  // Sample 0 starts near 0 (1/64), climbs monotonically to 1.0 by sample 63, stays 1.0 thereafter
  assert.ok(outL[0] > 0 && outL[0] < 0.05);
  assert.ok(outL[31] > outL[0] && outL[31] < 0.6);
  assertClose(outL[63], 1.0, 1e-4);
  assertClose(outL[127], 1.0, 1e-4);
  assertClose(outR[127], -1.0, 1e-4);
  assertClose(ring.getMediaPlayedFrames(), 128, 1e-3);

  // Switch to 2.0x playback rate: 128 output frames must advance ~256 media frames
  ring.writePlanar([onesL, onesR], 512);
  ring.setPlaybackRate(2.0);
  assert.equal(proc.process([], [[outL, outR]]), true);
  assertClose(ring.getMediaPlayedFrames(), 128 + 256, 2.0);

  // Pause triggers click-free fade-out down to 0
  ring.setPaused(true);
  assert.equal(proc.process([], [[outL, outR]]), true);
  assert.ok(outL[0] > 0.9);
  assert.equal(outL[127], 0);

  // Flush bumps epoch -> worklet acknowledges flushEpoch & resets mediaPlayedFrames
  const nextEpoch = ring.clear();
  assert.equal(proc.process([], [[outL, outR]]), true);
  assert.equal(ring.getAckFlushEpoch(), nextEpoch);
  assert.equal(ring.getMediaPlayedFrames(), 0);
  assert.ok(emitted.some((m) => m.type === 'flushed' && m.flushEpoch === nextEpoch));

  // Shutdown returns false to terminate worklet cleanly
  proc.port.onmessage({ data: { type: 'shutdown' } });
  assert.equal(proc.process([], [[outL, outR]]), false);
});
