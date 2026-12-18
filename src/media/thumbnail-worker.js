/**
 * Dedicated low-priority Scrub Preview Thumbnail Worker.
 *
 * Uses `mediabunny` `BlobSource` + `CanvasSink` (keyframe-snapped via
 * `EncodedPacketSink` for fast 4K scrubbing) at 320x180, with latest-request-wins
 * cancellation and zero-copy `ImageBitmap` transfer.
 *
 * Gracefully reports `{ supported: false }` if WebCodecs / OffscreenCanvas is
 * unavailable or the video codec cannot be decoded via WebCodecs.
 */

import {
  ALL_FORMATS,
  BlobSource,
  CanvasSink,
  EncodedPacketSink,
  Input,
} from 'mediabunny';

let currentInput = null;
let canvasSink = null;
let packetSink = null;
let supported = false;
let sessionId = 0;

// Latest-request-wins queue state
let busy = false;
let latestRequest = null;

function disposeCurrent() {
  sessionId += 1;
  supported = false;
  canvasSink = null;
  packetSink = null;

  if (latestRequest) {
    self.postMessage({ type: 'cancelled', requestId: latestRequest.requestId });
    latestRequest = null;
  }

  if (currentInput) {
    try { currentInput.dispose(); } catch { /* ignore */ }
    currentInput = null;
  }
}

async function handleAttach(msg) {
  disposeCurrent();
  const mySession = sessionId;
  const { file, videoTrackId = null, width = 320, height = 180 } = msg;

  if (
    !file
    || typeof globalThis.VideoDecoder === 'undefined'
    || typeof globalThis.OffscreenCanvas === 'undefined'
  ) {
    self.postMessage({ type: 'ready', supported: false });
    return;
  }

  try {
    const input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(file, { maxCacheSize: 4 * 1024 * 1024 }),
    });
    currentInput = input;

    const videoTracks = await input.getVideoTracks();
    if (mySession !== sessionId) return;

    const track = videoTrackId != null
      ? (videoTracks.find((t) => t.id === videoTrackId) || videoTracks[0] || null)
      : (videoTracks[0] || null);

    if (!track) {
      self.postMessage({ type: 'ready', supported: false });
      return;
    }

    const canDecode = await track.canDecode().catch(() => false);
    if (mySession !== sessionId) return;

    if (!canDecode) {
      self.postMessage({ type: 'ready', supported: false });
      return;
    }

    packetSink = new EncodedPacketSink(track);
    canvasSink = new CanvasSink(track, {
      width,
      height,
      fit: 'contain',
      poolSize: 2,
      decoderOptions: {
        optimizeForLatency: true,
      },
    });
    supported = true;
    self.postMessage({ type: 'ready', supported: true });
  } catch {
    if (mySession === sessionId) {
      supported = false;
      self.postMessage({ type: 'ready', supported: false });
    }
  }
}

async function processRenderQueue() {
  if (busy) return;
  busy = true;

  try {
    while (latestRequest) {
      const req = latestRequest;
      latestRequest = null;
      const mySession = sessionId;

      if (!supported || !canvasSink || !packetSink) {
        self.postMessage({ type: 'result', requestId: req.requestId, bitmap: null });
        continue;
      }

      try {
        const targetTime = Math.max(0, req.timeSeconds);

        // Snap to keyframe <= targetTime for blazing-fast single-frame 4K decode
        let decodeTime = targetTime;
        try {
          const keyPkt = await packetSink.getKeyPacket(targetTime, { metadataOnly: true });
          if (keyPkt && Number.isFinite(keyPkt.timestamp)) {
            // Only snap if keyframe is reasonably close to target (<= 15s away)
            if (Math.abs(targetTime - keyPkt.timestamp) <= 15) {
              decodeTime = keyPkt.timestamp;
            }
          }
        } catch {
          // Fall back to direct timestamp decode
        }

        // Bail early if superseded while locating keyframe
        if (mySession !== sessionId || latestRequest) {
          self.postMessage({ type: 'cancelled', requestId: req.requestId });
          continue;
        }

        const wrapped = await canvasSink.getCanvas(decodeTime);
        if (mySession !== sessionId || latestRequest) {
          self.postMessage({ type: 'cancelled', requestId: req.requestId });
          continue;
        }

        if (!wrapped || !wrapped.canvas) {
          self.postMessage({ type: 'result', requestId: req.requestId, bitmap: null });
          continue;
        }

        let bitmap = null;
        if (typeof wrapped.canvas.transferToImageBitmap === 'function') {
          bitmap = wrapped.canvas.transferToImageBitmap();
        } else if (typeof createImageBitmap === 'function') {
          bitmap = await createImageBitmap(wrapped.canvas);
        }

        if (!bitmap) {
          self.postMessage({ type: 'result', requestId: req.requestId, bitmap: null });
          continue;
        }

        if (mySession !== sessionId || latestRequest) {
          bitmap.close();
          self.postMessage({ type: 'cancelled', requestId: req.requestId });
          continue;
        }

        self.postMessage(
          {
            type: 'result',
            requestId: req.requestId,
            bitmap,
            timestamp: wrapped.timestamp,
          },
          [bitmap],
        );
      } catch {
        self.postMessage({ type: 'result', requestId: req.requestId, bitmap: null });
      }
    }
  } finally {
    busy = false;
  }
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  switch (msg.type) {
    case 'attach':
      handleAttach(msg);
      break;
    case 'render':
      if (latestRequest) {
        self.postMessage({ type: 'cancelled', requestId: latestRequest.requestId });
      }
      latestRequest = {
        requestId: msg.requestId,
        timeSeconds: msg.timeSeconds,
      };
      processRenderQueue();
      break;
    case 'clear':
      disposeCurrent();
      break;
    default:
      break;
  }
});
