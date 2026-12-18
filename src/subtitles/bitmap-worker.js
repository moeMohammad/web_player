/**
 * Dedicated Web Worker for Blu-ray PGS (`.sup` + MKV `S_HDMV/PGS`) and DVD VobSub (`S_VOBSUB`).
 *
 * - Runs `indexSupFile`, `PgsStreamDecoder`, and `VobSubDecoder` completely off the main thread.
 * - Lazily decodes RLE ONLY for the specific display set requested by `RENDER_AT`.
 * - Creates an `ImageBitmap` via `createImageBitmap(new ImageData(rgba, w, h))` and transfers it
 *   zero-copy to the main thread.
 */

import {
  PGS_WORKER_CMD,
  PGS_WORKER_EVENT,
  SUBTITLE_FORMAT,
} from '../contracts.js';
import {
  PgsStreamDecoder,
  composePgsDisplaySet,
  indexSupFile,
  setEndTimes,
} from './pgs-parser.js';
import {
  VobSubDecoder,
  parseVobSubControlTable,
} from './vobsub-parser.js';

// ============================================================================
// Worker State
// ============================================================================

let currentSessionId = 0;
/** @type {'pgs' | 'vobsub'} */
let currentMode = SUBTITLE_FORMAT.PGS;
let nextFrameId = 1;

let pgsDecoder = new PgsStreamDecoder();
let vobSubDecoder = new VobSubDecoder();

/** @type {Array<{ id: number, startTime: number, endTime: number, isClear: boolean, displaySet: import('./pgs-parser.js').PgsDisplaySet }>} */
let pgsTimeline = [];
/** @type {Map<number, import('./pgs-parser.js').PgsDisplaySet>} */
let pgsById = new Map();
/** @type {Set<string>} */
let pgsDedupKeys = new Set();

/** @type {Map<number, { id: number, startTime: number, endTime: number, bytes: Uint8Array }>} */
let vobSubById = new Map();
/** @type {Set<string>} */
let vobSubDedupKeys = new Set();

let videoWidth = 1920;
let videoHeight = 1080;

// ============================================================================
// Helpers
// ============================================================================

function resetState(newSessionId) {
  currentSessionId = typeof newSessionId === 'number' ? newSessionId : (currentSessionId + 1);
  nextFrameId = 1;
  pgsDecoder = new PgsStreamDecoder();
  pgsTimeline = [];
  pgsById = new Map();
  pgsDedupKeys = new Set();
  vobSubById = new Map();
  vobSubDedupKeys = new Set();
  videoWidth = 1920;
  videoHeight = 1080;
}

/**
 * Post full timeline index as compact Transferable typed arrays.
 * @param {number} sessionId
 * @param {number | undefined} requestId
 * @param {Array<{ id: number, startTime: number, endTime: number, isClear: boolean }>} entries
 */
function postFullTimeline(sessionId, requestId, entries) {
  const count = entries.length;
  const ids = new Int32Array(count);
  const startTimes = new Float64Array(count);
  const endTimes = new Float64Array(count);
  const isClears = new Uint8Array(count);

  for (let i = 0; i < count; i++) {
    ids[i] = entries[i].id;
    startTimes[i] = entries[i].startTime;
    endTimes[i] = entries[i].endTime;
    isClears[i] = entries[i].isClear ? 1 : 0;
  }

  self.postMessage(
    {
      event: PGS_WORKER_EVENT.INDEX_UPDATED,
      sessionId,
      requestId,
      incremental: false,
      count,
      videoWidth,
      videoHeight,
      ids,
      startTimes,
      endTimes,
      isClears,
    },
    [ids.buffer, startTimes.buffer, endTimes.buffer, isClears.buffer],
  );
}

/**
 * Insert a newly completed streamed PGS display set into `pgsTimeline`,
 * deduplicating re-streamed packets after backward seeks and keeping endTimes accurate.
 * @param {import('./pgs-parser.js').PgsDisplaySet} displaySet
 * @returns {Array<{ id: number, startTime: number, endTime: number, isClear: boolean }>} Changed entries
 */
function insertStreamedPgsDisplaySet(displaySet) {
  const ptsMs = Math.round(displaySet.startTime * 1000);
  const dedupKey = `${ptsMs}:${displaySet.compositionNumber}:${displaySet.isClear ? 1 : 0}`;
  if (pgsDedupKeys.has(dedupKey)) {
    return [];
  }
  pgsDedupKeys.add(dedupKey);

  if (displaySet.videoWidth > 0 && displaySet.videoHeight > 0) {
    videoWidth = displaySet.videoWidth;
    videoHeight = displaySet.videoHeight;
  }

  const id = nextFrameId++;
  const entry = {
    id,
    startTime: displaySet.startTime,
    endTime: displaySet.isClear ? displaySet.startTime : Infinity,
    isClear: displaySet.isClear,
    displaySet,
  };
  pgsById.set(id, displaySet);

  // Find sorted insertion index (fast-path append when monotonic)
  let insertIdx = pgsTimeline.length;
  while (insertIdx > 0 && pgsTimeline[insertIdx - 1].startTime > entry.startTime) {
    insertIdx--;
  }
  pgsTimeline.splice(insertIdx, 0, entry);

  // Update endTime of inserted entry and its immediate predecessor
  const changed = [];
  if (insertIdx + 1 < pgsTimeline.length) {
    entry.endTime = pgsTimeline[insertIdx + 1].startTime;
  } else {
    entry.endTime = entry.isClear ? entry.startTime : Infinity;
  }

  if (insertIdx > 0) {
    const prev = pgsTimeline[insertIdx - 1];
    const newPrevEnd = entry.startTime;
    if (prev.endTime !== newPrevEnd) {
      prev.endTime = newPrevEnd;
      changed.push({
        id: prev.id,
        startTime: prev.startTime,
        endTime: prev.endTime,
        isClear: prev.isClear,
      });
    }
  }

  changed.push({
    id: entry.id,
    startTime: entry.startTime,
    endTime: entry.endTime,
    isClear: entry.isClear,
  });

  return changed;
}

/**
 * Store a raw streamed VobSub SPU packet without eagerly decoding its RGBA pixels.
 * @param {Uint8Array} bytes
 * @param {number} ptsSec
 * @param {number} containerDurationSec
 * @returns {{ id: number, startTime: number, endTime: number, isClear: boolean } | null}
 */
function insertStreamedVobSubPacket(bytes, ptsSec, containerDurationSec) {
  const ctrl = parseVobSubControlTable(bytes);
  if (!ctrl || ctrl.width <= 0 || ctrl.height <= 0) {
    return null;
  }

  const startTime = Math.max(0, ptsSec + ctrl.startDelaySec);
  const duration = ctrl.duration > 0
    ? ctrl.duration
    : (Number.isFinite(containerDurationSec) && containerDurationSec > 0 ? containerDurationSec : 5);
  const endTime = startTime + duration;

  const dedupKey = `${Math.round(startTime * 1000)}:${ctrl.x1}:${ctrl.y1}:${ctrl.width}:${ctrl.height}`;
  if (vobSubDedupKeys.has(dedupKey)) {
    return null;
  }
  vobSubDedupKeys.add(dedupKey);

  const id = nextFrameId++;
  // Detach from any oversized backing buffer
  const storedBytes = bytes.buffer.byteLength > bytes.byteLength * 2 && bytes.buffer.byteLength > 16384
    ? bytes.slice()
    : bytes;

  vobSubById.set(id, { id, startTime, endTime, bytes: storedBytes });
  return { id, startTime, endTime, isClear: false };
}

/**
 * Lazily decode a single requested frameId and transfer an `ImageBitmap` zero-copy to main thread.
 * @param {number} sessionId
 * @param {number | undefined} requestId
 * @param {number} frameId
 */
async function handleRenderAt(sessionId, requestId, frameId) {
  if (sessionId !== currentSessionId) return;

  /** @type {{ x: number, y: number, width: number, height: number, videoWidth: number, videoHeight: number, rgba: Uint8ClampedArray } | null} */
  let composed = null;
  let timestamp = 0;

  if (currentMode === SUBTITLE_FORMAT.VOBSUB) {
    const entry = vobSubById.get(frameId);
    if (entry) {
      timestamp = entry.startTime;
      composed = vobSubDecoder.decodePacket(entry.bytes);
    }
  } else {
    const displaySet = pgsById.get(frameId);
    if (displaySet) {
      timestamp = displaySet.startTime;
      composed = composePgsDisplaySet(displaySet);
    }
  }

  if (sessionId !== currentSessionId) return;

  if (!composed || composed.width <= 0 || composed.height <= 0 || composed.rgba.byteLength === 0) {
    self.postMessage({
      event: PGS_WORKER_EVENT.FRAME,
      sessionId,
      requestId,
      frameId,
      frame: null,
    });
    return;
  }

  // Zero-copy ImageBitmap transfer to main thread
  if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
    const imageData = new ImageData(composed.rgba, composed.width, composed.height);
    const bitmap = await createImageBitmap(imageData);
    if (sessionId !== currentSessionId) {
      bitmap.close();
      return;
    }

    self.postMessage(
      {
        event: PGS_WORKER_EVENT.FRAME,
        sessionId,
        requestId,
        frameId,
        frame: {
          timestamp,
          bitmap,
          x: composed.x,
          y: composed.y,
          width: composed.width,
          height: composed.height,
          screenWidth: composed.videoWidth,
          screenHeight: composed.videoHeight,
        },
      },
      [bitmap],
    );
    return;
  }

  // Fallback when createImageBitmap is unavailable: transfer RGBA buffer
  const rgbaBuffer = composed.rgba.buffer;
  self.postMessage(
    {
      event: PGS_WORKER_EVENT.FRAME,
      sessionId,
      requestId,
      frameId,
      frame: {
        timestamp,
        bitmap: null,
        rgbaBuffer,
        x: composed.x,
        y: composed.y,
        width: composed.width,
        height: composed.height,
        screenWidth: composed.videoWidth,
        screenHeight: composed.videoHeight,
      },
    },
    [rgbaBuffer],
  );
}

// ============================================================================
// Message Dispatch
// ============================================================================

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg.cmd !== 'string') return;

  try {
    switch (msg.cmd) {
      case PGS_WORKER_CMD.PARSE_SUP: {
        resetState(msg.sessionId);
        currentMode = SUBTITLE_FORMAT.PGS;

        const indexed = indexSupFile(msg.buffer);
        videoWidth = indexed.videoWidth;
        videoHeight = indexed.videoHeight;

        pgsTimeline = new Array(indexed.displaySets.length);
        for (let i = 0; i < indexed.displaySets.length; i++) {
          const ds = indexed.displaySets[i];
          const id = nextFrameId++;
          pgsById.set(id, ds);
          pgsTimeline[i] = {
            id,
            startTime: ds.startTime,
            endTime: ds.endTime,
            isClear: ds.isClear,
            displaySet: ds,
          };
        }

        setEndTimes(pgsTimeline);
        postFullTimeline(currentSessionId, msg.requestId, pgsTimeline);
        break;
      }

      case 'init-stream': {
        resetState(msg.sessionId);
        currentMode = msg.format === SUBTITLE_FORMAT.VOBSUB
          ? SUBTITLE_FORMAT.VOBSUB
          : SUBTITLE_FORMAT.PGS;
        if (currentMode === SUBTITLE_FORMAT.VOBSUB) {
          vobSubDecoder = new VobSubDecoder(msg.codecPrivate);
          videoWidth = vobSubDecoder.header.videoWidth;
          videoHeight = vobSubDecoder.header.videoHeight;
        }
        break;
      }

      case PGS_WORKER_CMD.PUSH_PACKET: {
        if (typeof msg.sessionId === 'number' && msg.sessionId !== currentSessionId) {
          return;
        }

        const bytes = msg.data instanceof Uint8Array
          ? msg.data
          : msg.data instanceof ArrayBuffer
            ? new Uint8Array(msg.data)
            : null;
        if (!bytes || bytes.byteLength === 0) return;

        const pts = Number.isFinite(msg.pts) ? msg.pts : 0;
        const duration = Number.isFinite(msg.duration) ? msg.duration : 0;

        if (currentMode === SUBTITLE_FORMAT.VOBSUB || msg.format === SUBTITLE_FORMAT.VOBSUB) {
          const entry = insertStreamedVobSubPacket(bytes, pts, duration);
          if (entry) {
            self.postMessage({
              event: PGS_WORKER_EVENT.INDEX_UPDATED,
              sessionId: currentSessionId,
              incremental: true,
              videoWidth,
              videoHeight,
              entries: [entry],
            });
          }
        } else {
          const completed = pgsDecoder.pushPacket(bytes, pts);
          if (completed.length > 0) {
            const changed = [];
            for (let i = 0; i < completed.length; i++) {
              const updates = insertStreamedPgsDisplaySet(completed[i]);
              for (let j = 0; j < updates.length; j++) {
                changed.push(updates[j]);
              }
            }
            if (changed.length > 0) {
              self.postMessage({
                event: PGS_WORKER_EVENT.INDEX_UPDATED,
                sessionId: currentSessionId,
                incremental: true,
                videoWidth,
                videoHeight,
                entries: changed,
              });
            }
          }
        }
        break;
      }

      case PGS_WORKER_CMD.RENDER_AT: {
        await handleRenderAt(
          typeof msg.sessionId === 'number' ? msg.sessionId : currentSessionId,
          msg.requestId,
          msg.frameId,
        );
        break;
      }

      case PGS_WORKER_CMD.CLEAR: {
        resetState(msg.sessionId);
        break;
      }

      case PGS_WORKER_CMD.DISPOSE: {
        resetState(msg.sessionId);
        self.close();
        break;
      }

      default:
        break;
    }
  } catch (err) {
    self.postMessage({
      event: PGS_WORKER_EVENT.ERROR,
      sessionId: typeof msg.sessionId === 'number' ? msg.sessionId : currentSessionId,
      requestId: msg.requestId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
