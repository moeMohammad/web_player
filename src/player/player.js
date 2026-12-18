/**
 * Main playback controller (`VideoPlayer`) and pure testable timeline/input helpers.
 *
 * Phase 3 Native-Class Orchestrator:
 * - Unified 4-Tier `StreamingEngine` (Tier 0 Direct, Tier 1 MSE/MMS, Tier 2 WebCodecs GPU, Tier 3 SIMD WASM)
 * - Real-time `GpuVideoRenderer` (WebGPU / WebGL2 HDR tone-mapping, DV P5, CAS sharpen, deband, geometry)
 *   keeping `#gpu-canvas` strictly `.hidden` in Tier 0/1 when filters are neutral for 100% OS MPO overlays
 * - Studio `AudioDspChain` (lazy on `<video>` in Tier 0/1; forwarded to `AudioMasterClock` in Tier 2/3)
 * - Unified Slide-Over Inspector Drawer (Video / Audio / Subtitles / Queue & Chapters)
 * - `PlaylistManager` (natural episode sort, auto sibling subtitle attach, Up-Next countdown)
 * - `MediaStorage` (IndexedDB rich resume with thumbnails, non-blocking Resume Prompt, Recent Library)
 * - A–B Loop, Frame-Accurate Stepping (`,` / `.`), Composited PNG Screenshots (`S`), Tactile Center OSD
 */

import {
  ASPECT_MODE,
  AUDIO_PIPELINE,
  DEFAULT_AUDIO_DSP,
  DEFAULT_VIDEO_FILTERS,
  EQ_BAND_FREQUENCIES,
  EQ_PRESETS,
  ERROR_CODE,
  GPU_BACKEND,
  PLAYBACK_TIER,
  STATUS_LEVEL,
  STORAGE_KEYS,
  TONE_MAP_MODE,
  VIDEO_PIPELINE,
  areVideoFiltersNeutral,
  createDefaultAudioDsp,
  createDefaultVideoFilters,
  formatDuration,
  formatTrackLabel,
  isAudioDspNeutral,
} from '../contracts.js';
import { StreamingEngine } from '../media/streaming-engine.js';
import { SubtitleManager } from '../subtitles/subtitle-manager.js';
import { DEFAULT_PREFERENCES, PlayerPreferences } from './preferences.js';
import { PlaylistManager, REPEAT_MODE } from './playlist.js';
import { MediaStorage, isResumableRecord } from './storage.js';

export const PLAYBACK_SPEEDS = Object.freeze([0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3, 4]);

const CONTROLS_AUTO_HIDE_MS = 2500;
const CONTROLS_LEAVE_HIDE_MS = 600;
const MOUSEMOVE_THROTTLE_MS = 100;
const THUMBNAIL_DEBOUNCE_MS = 50;
const DIRECT_SCRUB_THROTTLE_MS = 75;
const STATS_REFRESH_MS = 1000;
const RESUME_SAVE_INTERVAL_MS = 5000;
const RESUME_PROMPT_TIMEOUT_MS = 15000;
const MEDIA_SESSION_SYNC_MS = 5000;
const SINGLE_CLICK_DELAY_MS = 220;
const DOUBLE_TAP_WINDOW_MS = 300;
const SUBTITLE_DELAY_STEP_MS = 100;
const UP_NEXT_LEAD_SECONDS = 10;
const UP_NEXT_ENDED_DELAY_MS = 3500;

const TEXT_INPUT_NON_EDITABLE_TYPES = new Set([
  'range',
  'button',
  'checkbox',
  'radio',
  'submit',
  'reset',
  'file',
]);

const RANGE_NAVIGATION_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

const CENTER_OSD_SVGS = Object.freeze({
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  'skip-back': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  'skip-forward': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>',
  'frame-back': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="6" y1="5" x2="6" y2="19"/><polygon points="18 5 10 12 18 19 18 5" fill="currentColor" stroke="none"/></svg>',
  'frame-forward': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="6 5 14 12 6 19 6 5" fill="currentColor" stroke="none"/><line x1="18" y1="5" x2="18" y2="19"/></svg>',
  screenshot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
  loop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
  next: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="5 5 15 12 5 19 5 5"/><rect x="17.5" y="5" width="2.5" height="14" rx="1"/></svg>',
  prev: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="5" width="2.5" height="14" rx="1"/><polygon points="19 5 9 12 19 19 19 5"/></svg>',
});

// ============================================================================
// Pure Testable Helpers (Zero DOM Dependencies)
// ============================================================================

/**
 * Clamp `value` into `[min, max]`.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Format seconds as `M:SS` or `H:MM:SS`, safely guarding `NaN`, `Infinity`, and negatives.
 * @param {number} seconds
 * @returns {string}
 */
export function formatTime(seconds) {
  return formatDuration(seconds);
}

/**
 * Find the buffered end timestamp covering `currentTime` from a `TimeRanges`-like object.
 * Unlike `buffered.end(buffered.length - 1)`, this accurately handles disjoint ranges
 * after seeking in MSE or range-requested playback.
 *
 * @param {{ length: number, start: (i: number) => number, end: (i: number) => number } | null | undefined} buffered
 * @param {number} currentTime
 * @returns {number}
 */
export function findBufferedEndForTime(buffered, currentTime) {
  if (!buffered || !Number.isFinite(buffered.length) || buffered.length <= 0) {
    return 0;
  }
  if (!Number.isFinite(currentTime) || currentTime < 0) {
    return 0;
  }

  let nearMatchEnd = null;
  for (let i = 0; i < buffered.length; i += 1) {
    let start;
    let end;
    try {
      start = buffered.start(i);
      end = buffered.end(i);
    } catch {
      continue;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      continue;
    }

    if (currentTime >= start && currentTime <= end) {
      return end;
    }

    if (nearMatchEnd === null && currentTime >= start - 0.5 && currentTime <= end + 0.1) {
      nearMatchEnd = end;
    }
  }

  return nearMatchEnd !== null ? nearMatchEnd : 0;
}

/**
 * Decide whether a keyboard event should be ignored by global playback shortcuts.
 * Prevents hijacking browser shortcuts (`Ctrl+F`, `Ctrl+C`, `Cmd+R`, `Alt+Left`)
 * and avoids colliding with text inputs, open `<select>` dropdowns, or keyboard-focused
 * buttons/range sliders.
 *
 * @param {KeyboardEvent | { key?: string, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean, defaultPrevented?: boolean, isComposing?: boolean, target?: any } | null | undefined} event
 * @returns {boolean}
 */
export function shouldIgnoreKeyboardEvent(event) {
  if (!event || event.defaultPrevented || event.isComposing) {
    return true;
  }

  if (event.ctrlKey || event.metaKey || event.altKey) {
    return true;
  }

  const key = event.key || '';
  const target = event.target;
  if (!target || typeof target !== 'object') {
    return false;
  }

  if (target.isContentEditable) {
    return true;
  }

  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';

  if (tag === 'TEXTAREA') {
    return true;
  }

  if (tag === 'INPUT') {
    const type = typeof target.type === 'string' ? target.type.toLowerCase() : 'text';
    if (!TEXT_INPUT_NON_EDITABLE_TYPES.has(type)) {
      return true;
    }
    if (type === 'range' && RANGE_NAVIGATION_KEYS.has(key)) {
      return true;
    }
  }

  if (tag === 'SELECT' && key !== 'Escape') {
    return true;
  }

  if (tag === 'BUTTON' && (key === ' ' || key === 'Enter')) {
    return true;
  }

  return false;
}

/**
 * Find the chapter active at `timeSeconds` from a sorted chapter list.
 * @param {Array<{ title?: string, startTime: number, endTime?: number | null }> | null | undefined} chapters
 * @param {number} timeSeconds
 * @returns {{ title?: string, startTime: number, endTime?: number | null } | null}
 */
export function findActiveChapter(chapters, timeSeconds) {
  if (!Array.isArray(chapters) || chapters.length === 0 || !Number.isFinite(timeSeconds)) {
    return null;
  }

  for (let i = 0; i < chapters.length; i += 1) {
    const ch = chapters[i];
    if (!ch || !Number.isFinite(ch.startTime)) continue;
    const nextStart = i + 1 < chapters.length && Number.isFinite(chapters[i + 1]?.startTime)
      ? chapters[i + 1].startTime
      : Infinity;
    const end = Number.isFinite(ch.endTime) ? ch.endTime : nextStart;

    if (timeSeconds >= ch.startTime && timeSeconds < end) {
      return ch;
    }
  }

  return null;
}

/**
 * Format subtitle delay in milliseconds (`"0 ms"`, `"+150 ms"`, `"-200 ms"`).
 * @param {number} delayMs
 * @returns {string}
 */
export function formatDelayMs(delayMs) {
  const val = Number.isFinite(delayMs) ? Math.round(delayMs) : 0;
  if (val > 0) return `+${val} ms`;
  return `${val} ms`;
}

/**
 * Format byte count into compact human-readable form for Stats for Nerds.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function stripFileExtension(name) {
  if (!name || typeof name !== 'string') return 'Local Media';
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

function formatFreqLabel(hz) {
  return hz >= 1000 ? `${hz / 1000}K` : String(hz);
}

function formatGpuBackendName(backend) {
  switch (backend) {
    case GPU_BACKEND.WEBGPU: return 'WebGPU';
    case GPU_BACKEND.WEBGL2: return 'WebGL2';
    case GPU_BACKEND.CANVAS2D: return 'Canvas2D';
    default: return 'Native MPO';
  }
}

function formatTimestampForFilename(seconds) {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return `${String(h).padStart(2, '0')}-${String(m).padStart(2, '0')}-${String(s).padStart(2, '0')}`;
}

function sanitizeFilename(name) {
  return stripFileExtension(name)
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'screenshot';
}

function setPreservesPitch(video, preserve) {
  if (!video) return;
  try {
    if ('preservesPitch' in video) video.preservesPitch = preserve;
    if ('webkitPreservesPitch' in video) video.webkitPreservesPitch = preserve;
    if ('mozPreservesPitch' in video) video.mozPreservesPitch = preserve;
  } catch {
    // Ignore unsupported pitch properties.
  }
}

function safeReadJson(key) {
  try {
    if (typeof globalThis === 'undefined' || !globalThis.localStorage) return null;
    const raw = globalThis.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function safeWriteJson(key, value) {
  try {
    if (typeof globalThis === 'undefined' || !globalThis.localStorage) return;
    globalThis.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore private mode / quota errors.
  }
}

// ============================================================================
// VideoPlayer Controller
// ============================================================================

export class VideoPlayer {
  /**
   * @param {{
   *   preferences?: PlayerPreferences,
   *   storage?: MediaStorage,
   *   playlist?: PlaylistManager,
   *   onOpenFileRequest?: (opts?: { append?: boolean }) => void,
   *   onOpenFolderRequest?: (opts?: { append?: boolean }) => void,
   *   createEngine?: (video: HTMLVideoElement, callbacks: object) => StreamingEngine,
   *   createGpuRenderer?: (canvas: HTMLCanvasElement, opts: object) => GpuVideoRenderer,
   *   createAudioDspChain?: () => AudioDspChain,
   *   createThumbnailService?: () => ThumbnailService,
   *   createSubtitleManager?: (opts: object) => SubtitleManager,
   * }} [options]
   */
  constructor(options = {}) {
    this._options = options;
    this._preferences = options.preferences || new PlayerPreferences();
    this._storage = options.storage || new MediaStorage();
    this._playlist = options.playlist || new PlaylistManager();

    this._onOpenFileRequest = typeof options.onOpenFileRequest === 'function'
      ? options.onOpenFileRequest
      : null;
    this._onOpenFolderRequest = typeof options.onOpenFolderRequest === 'function'
      ? options.onOpenFolderRequest
      : null;

    this._abortController = new AbortController();
    this._destroyed = false;

    // Monotonic load identity & serialized cleanup queue
    this._activeLoadId = 0;
    this._cleanupPromise = Promise.resolve();
    this._isCleaningUp = false;
    /** @type {WeakSet<object>} */
    this._destroyedEngines = new WeakSet();

    // Track switching, stepping & thumbnail request tokens
    this._audioSwitchSeq = 0;
    this._subtitleSwitchSeq = 0;
    this._thumbnailRequestSeq = 0;
    this._isSteppingFrame = false;
    this._isSwitchingEngine = false;

    // Active media & track state
    /** @type {File | null} */
    this._currentFile = null;
    /** @type {import('../contracts.js').MediaProbeResult | null} */
    this._currentProbe = null;
    /** @type {import('../contracts.js').PlaybackPlan | null} */
    this._currentPlan = null;
    /** @type {import('../contracts.js').EngineStats | null} */
    this._latestEngineStats = null;
    /** @type {import('../contracts.js').SubtitleTrackInfo[]} */
    this._embeddedSubtitleTracks = [];
    /** @type {import('../contracts.js').SubtitleTrackInfo[]} */
    this._externalSubtitleTracks = [];
    /** @type {import('../contracts.js').ChapterInfo[]} */
    this._chapters = [];
    this._activeChapterStart = null;
    this._activeSubtitleTrackId = '-1';
    /** @type {number | null} */
    this._activeAudioTrackId = null;

    // Phase 3 engine, video shader & audio DSP state
    this._preferredEngine = 'auto';
    this._videoFilters = this._loadSavedVideoFilters();
    this._audioDsp = this._loadSavedAudioDsp();
    this._customClockPlaying = false;
    this._customClockEnded = false;
    this._customClockTime = 0;
    this._volume = 1;
    this._muted = false;
    this._playbackRate = 1;

    // GPU renderer state (lazily imported on demand so default Tier 0/1 main bundle stays lean!)
    /** @type {any | null} */
    this._gpuRendererCtor = null;
    /** @type {any | null} */
    this._gpuRenderer = null;
    /** @type {Promise<string> | null} */
    this._gpuInitPromise = null;
    this._gpuInitialized = false;
    this._gpuOverlayActive = false;
    /** @type {ResizeObserver | null} */
    this._resizeObserver = null;

    // A-B Loop state
    /** @type {number | null} */
    this._loopA = null;
    /** @type {number | null} */
    this._loopB = null;
    this._abLoopPendingUntil = 0;

    // Resume prompt & cached resume thumbnail
    /** @type {any | null} */
    this._pendingResumeRecord = null;
    this._resumePromptTimer = null;
    /** @type {string | null} */
    this._currentThumbDataUrl = null;
    this._thumbCapturedForLoadId = 0;

    // Up-Next countdown state
    this._upNextVisible = false;
    this._upNextCancelled = false;
    this._upNextEndedTimer = null;

    // Audio & UI state
    this._lastVolume = 1;
    this._isScrubbing = false;
    this._scrubTargetTime = 0;
    this._lastScrubSeekAt = 0;
    this._scrubSeekTimer = null;
    this._isHoveringProgress = false;
    this._thumbDebounceTimer = null;

    // Controls / HUD / Inspector state
    this._controlsTimeout = null;
    this._osdTimeout = null;
    this._centerOsdTimeout = null;
    this._statusTimeout = null;
    this._lastMouseMoveAt = 0;
    this._lastPointerType = 'mouse';
    this._singleTapTimer = null;
    this._lastTapTime = 0;
    this._isHoveringControls = false;
    this._isInspectorOpen = false;
    this._activeInspectorTab = 'video';
    this._isStatsVisible = false;
    this._isBuffering = false;
    this._lastRenderedTimeText = '';
    this._lastRenderedDurationText = '';
    this._lastStatsRenderAt = 0;
    this._lastResumeSaveAt = 0;
    this._lastMediaSessionPosAt = 0;

    // Frame loop state
    this._frameLoopActive = false;
    /** @type {'native' | 'custom' | null} */
    this._frameLoopMode = null;
    this._rvfcHandle = null;
    this._rafHandle = null;
    this._lastCustomClockSurface = false;
    this._subtitleSurfaceRestartPromise = null;

    // Wake Lock sentinel
    this._wakeLock = null;

    // Landing-page non-blocking status banner
    this._landingStatusEl = null;

    // Subsystem instances
    /** @type {StreamingEngine | null} */
    this._engine = null;
    /** @type {ThumbnailService | null} */
    this._thumbnailService = null;
    /** @type {SubtitleManager | null} */
    this._subtitleManager = null;
    /** @type {AudioDspChain | null} */
    this._audioDspChain = null;

    /** @type {HTMLInputElement[]} */
    this._eqSliders = [];
    /** @type {HTMLElement[]} */
    this._eqValueLabels = [];

    this.els = this._bindElements();
    this.video = this.els.video;

    this._initSubsystems();
    this._buildEqSliders();
    this._applyInitialPreferences();
    this._initPipAvailability();
    this._bindVideoEvents();
    this._bindControlEvents();
    this._bindInspectorEvents();
    this._bindStageInteractions();
    this._bindFullscreenEvents();
    this._bindKeyboardEvents();
    this._bindLifecycleEvents();
    this._setupMediaSessionHandlers();
    this._setupResizeObserver();

    this._unsubscribePlaylist = this._playlist.onChange(() => {
      this._renderPlaylistUI();
      this._syncTrackNavButtons();
      this._syncFileMetaBadge();
    });

    // Hydrate recent playback cards on landing screen asynchronously.
    this.refreshRecentLibrary().catch(() => {});
  }

  // --------------------------------------------------------------------------
  // Initialization & DOM Binding
  // --------------------------------------------------------------------------

  _loadSavedVideoFilters() {
    const saved = safeReadJson(STORAGE_KEYS.VIDEO_FILTERS);
    return createDefaultVideoFilters(saved && typeof saved === 'object' ? saved : {});
  }

  _loadSavedAudioDsp() {
    const saved = safeReadJson(STORAGE_KEYS.AUDIO_DSP);
    const boostFromPrefs = this._preferences.getAudioBoost();
    const base = createDefaultAudioDsp(saved && typeof saved === 'object' ? saved : {});
    if (!saved && boostFromPrefs > 100) {
      base.boostPercent = boostFromPrefs;
    }
    return base;
  }

  _bindElements() {
    const byId = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);
    const video = byId('video-player');
    return {
      dropZone: byId('drop-zone'),
      recentSection: byId('recent-section'),
      recentList: byId('recent-list'),
      recentClearBtn: byId('recent-clear-btn'),

      playerContainer: byId('player-container'),
      video,
      videoWrapper: video?.parentElement || null,
      gpuCanvas: byId('gpu-canvas'),
      pgsCanvas: byId('pgs-canvas'),
      assCanvas: byId('ass-canvas'),
      subtitleOverlay: byId('subtitle-overlay'),

      centerOsd: byId('center-osd'),
      centerOsdIcon: byId('center-osd-icon'),
      centerOsdLabel: byId('center-osd-label'),

      bufferingIndicator: byId('buffering-indicator'),
      bufferingText: byId('buffering-text'),
      osdToast: byId('osd-toast'),

      statsOverlay: byId('stats-overlay'),
      statsCloseBtn: byId('stats-close-btn'),
      statsBody: byId('stats-body'),
      statsTier: byId('stats-tier'),
      statsGpu: byId('stats-gpu'),
      statsCodec: byId('stats-codec'),
      statsDecode: byId('stats-decode'),
      statsResolution: byId('stats-resolution'),
      statsDropped: byId('stats-dropped'),
      statsBuffer: byId('stats-buffer'),
      statsAudio: byId('stats-audio'),
      statsSync: byId('stats-sync'),
      statsSubtitle: byId('stats-subtitle'),

      resumePrompt: byId('resume-prompt'),
      resumePromptText: byId('resume-prompt-text'),
      resumeAcceptBtn: byId('resume-accept-btn'),
      resumeRestartBtn: byId('resume-restart-btn'),
      resumeDismissBtn: byId('resume-dismiss-btn'),

      upNextCard: byId('up-next-card'),
      upNextLabel: byId('up-next-label'),
      upNextTitle: byId('up-next-title'),
      upNextProgressFill: byId('up-next-progress-fill'),
      upNextPlayBtn: byId('up-next-play-btn'),
      upNextCancelBtn: byId('up-next-cancel-btn'),

      dropOverlay: byId('drop-overlay'),
      dropOverlayText: byId('drop-overlay-text'),

      loadingOverlay: byId('loading-overlay'),
      loadingText: byId('loading-text'),
      loadingProgress: byId('loading-progress'),

      statusPanel: byId('status-panel'),
      statusTitle: byId('status-title'),
      statusMessage: byId('status-message'),
      statusCloseBtn: byId('status-close-btn'),

      fileInfo: byId('file-info'),
      backBtn: byId('back-btn'),
      fileName: byId('file-name'),
      fileMetaBadge: byId('file-meta-badge'),

      // Inspector Drawer
      inspectorDrawer: byId('inspector-drawer'),
      inspectorCloseBtn: byId('inspector-close-btn'),
      inspectorTabBtns: typeof document !== 'undefined'
        ? Array.from(document.querySelectorAll('.inspector-tab-btn'))
        : [],
      inspectorPanels: {
        video: byId('inspector-panel-video'),
        audio: byId('inspector-panel-audio'),
        subtitles: byId('inspector-panel-subtitles'),
        queue: byId('inspector-panel-queue'),
      },

      // Video Inspector Controls
      engineModeSelect: byId('engine-mode-select'),
      gpuBackendBadge: byId('gpu-backend-badge'),
      aspectSelect: byId('aspect-select'),
      zoomSlider: byId('zoom-slider'),
      zoomValue: byId('zoom-value'),
      rotateBtn: byId('rotate-btn'),
      flipHBtn: byId('flip-h-btn'),
      flipVBtn: byId('flip-v-btn'),
      tonemapSelect: byId('tonemap-select'),
      hdrPeakSlider: byId('hdr-peak-slider'),
      hdrPeakValue: byId('hdr-peak-value'),
      brightnessSlider: byId('brightness-slider'),
      brightnessValue: byId('brightness-value'),
      contrastSlider: byId('contrast-slider'),
      contrastValue: byId('contrast-value'),
      saturationSlider: byId('saturation-slider'),
      saturationValue: byId('saturation-value'),
      gammaSlider: byId('gamma-slider'),
      gammaValue: byId('gamma-value'),
      hueSlider: byId('hue-slider'),
      hueValue: byId('hue-value'),
      temperatureSlider: byId('temperature-slider'),
      temperatureValue: byId('temperature-value'),
      sharpenSlider: byId('sharpen-slider'),
      sharpenValue: byId('sharpen-value'),
      debandSlider: byId('deband-slider'),
      debandValue: byId('deband-value'),
      videoFiltersReset: byId('video-filters-reset'),

      // Audio Inspector Controls
      inspectorAudioSelect: byId('inspector-audio-select'),
      audioPipelineBadge: byId('audio-pipeline-badge'),
      audioBoostSlider: byId('audio-boost-slider'),
      audioBoostValue: byId('audio-boost-value'),
      avSyncSlider: byId('av-sync-slider'),
      avSyncValue: byId('av-sync-value'),
      nightModeToggle: byId('night-mode-toggle'),
      dialogueBoostToggle: byId('dialogue-boost-toggle'),
      monoDownmixToggle: byId('mono-downmix-toggle'),
      eqPresetSelect: byId('eq-preset-select'),
      eqBandsContainer: byId('eq-bands-container'),
      audioDspReset: byId('audio-dsp-reset'),

      // Subtitles Inspector Controls
      inspectorSubtitleList: byId('inspector-subtitle-list'),
      inspectorLoadSubtitleBtn: byId('inspector-load-subtitle-btn'),
      subtitleSettingsPopup: byId('subtitle-settings-popup'),
      subtitleSettingsReset: byId('subtitle-settings-reset'),
      subtitleSettingsClose: byId('subtitle-settings-close'),
      subtitleSizeSlider: byId('subtitle-size-slider'),
      subtitleSizeValue: byId('subtitle-size-value'),
      subtitlePosSlider: byId('subtitle-pos-slider'),
      subtitlePosValue: byId('subtitle-pos-value'),
      subtitleDelaySlider: byId('subtitle-delay-slider'),
      subtitleDelayValue: byId('subtitle-delay-value'),

      // Queue & Chapters Inspector Controls
      chaptersList: byId('chapters-list'),
      playlistList: byId('playlist-list'),
      playlistAddFilesBtn: byId('playlist-add-files-btn'),
      playlistAddFolderBtn: byId('playlist-add-folder-btn'),
      playlistShuffleBtn: byId('playlist-shuffle-btn'),
      playlistRepeatBtn: byId('playlist-repeat-btn'),

      // Controls Bar & Timeline
      controls: byId('controls'),
      progressContainer: byId('progress-container'),
      scrubPreview: byId('scrub-preview'),
      scrubThumbnail: byId('scrub-thumbnail'),
      scrubTime: byId('scrub-time'),
      scrubChapter: byId('scrub-chapter'),
      bufferBar: byId('buffer-bar'),
      abLoopRange: byId('ab-loop-range'),
      progressFill: byId('progress-fill'),
      chapterMarkers: byId('chapter-markers'),
      progressBar: byId('progress-bar'),

      prevTrackBtn: byId('prev-track-btn'),
      playPauseBtn: byId('play-pause-btn'),
      playIcon: byId('play-icon'),
      pauseIcon: byId('pause-icon'),
      nextTrackBtn: byId('next-track-btn'),
      skipBackBtn: byId('skip-back-btn'),
      skipForwardBtn: byId('skip-forward-btn'),
      stepBackBtn: byId('step-back-btn'),
      stepForwardBtn: byId('step-forward-btn'),

      muteBtn: byId('mute-btn'),
      volumeIcon: byId('volume-icon'),
      mutedIcon: byId('muted-icon'),
      volumeSlider: byId('volume-slider'),

      currentTime: byId('current-time'),
      duration: byId('duration'),

      speedSelectorContainer: byId('speed-selector-container'),
      speedSelect: byId('speed-select'),

      subtitleSelectorContainer: byId('subtitle-selector-container'),
      subtitleSelect: byId('subtitle-select'),
      loadSubtitleBtn: byId('load-subtitle-btn'),
      subtitleFileInput: byId('subtitle-file-input'),
      subtitleSettingsBtn: byId('subtitle-settings-btn'),

      audioSelectorContainer: byId('audio-selector-container'),
      audioSelect: byId('audio-select'),

      abLoopBtn: byId('ab-loop-btn'),
      screenshotBtn: byId('screenshot-btn'),
      playlistBtn: byId('playlist-btn'),
      inspectorBtn: byId('inspector-btn'),
      statsBtn: byId('stats-btn'),
      pipBtn: byId('pip-btn'),
      fullscreenBtn: byId('fullscreen-btn'),
      fullscreenIcon: byId('fullscreen-icon'),
      exitFullscreenIcon: byId('exit-fullscreen-icon'),
      openNewBtn: byId('open-new-btn'),
    };
  }

  _initSubsystems() {
    this._thumbnailLoadPromise = null;
    if (this._options.createThumbnailService) {
      this._thumbnailService = this._options.createThumbnailService();
    }

    const createSubs = this._options.createSubtitleManager || ((opts) => new SubtitleManager(opts));
    this._subtitleManager = createSubs({
      video: this.video,
      textOverlay: this.els.subtitleOverlay,
      pgsCanvas: this.els.pgsCanvas,
      assHost: this.els.videoWrapper,
    });

    // AudioDspChain is lazily imported on first non-neutral Tier 0/1 DSP setting
    // (0% Web Audio overhead AND 0 bytes downloaded during neutral playback!).
    this._audioDspLoadPromise = null;
    if (this._options.createAudioDspChain) {
      this._audioDspChain = this._options.createAudioDspChain();
      if (this.video && typeof this._audioDspChain?.attachToMediaElement === 'function') {
        try {
          this._audioDspChain.attachToMediaElement(this.video);
        } catch {
          // Ignore in headless/non-WebAudio environments.
        }
      }
    }
  }

  async _ensureAudioDspChain() {
    if (this._destroyed) return null;
    if (this._audioDspChain) return this._audioDspChain;
    if (this._audioDspLoadPromise) return this._audioDspLoadPromise;

    this._audioDspLoadPromise = (async () => {
      const mod = await import('../engine/audio-dsp-chain.js');
      if (this._destroyed || this._audioDspChain) return this._audioDspChain;
      const chain = new mod.AudioDspChain({
        onWarning: (msg) => {
          this.showStatus('Audio DSP Notice', msg, STATUS_LEVEL.WARNING, { autoHideMs: 6000 });
        },
      });
      if (this.video && typeof chain.attachToMediaElement === 'function') {
        try {
          chain.attachToMediaElement(this.video);
        } catch {
          // Ignore in headless/non-WebAudio environments.
        }
      }
      this._audioDspChain = chain;
      return chain;
    })()
      .catch(() => null)
      .finally(() => {
        this._audioDspLoadPromise = null;
      });

    return this._audioDspLoadPromise;
  }

  async _ensureThumbnailService() {
    if (this._destroyed) return null;
    if (this._thumbnailService) return this._thumbnailService;
    if (this._thumbnailLoadPromise) return this._thumbnailLoadPromise;

    this._thumbnailLoadPromise = (async () => {
      const mod = await import('../media/thumbnail-service.js');
      if (this._destroyed || this._thumbnailService) return this._thumbnailService;
      this._thumbnailService = new mod.ThumbnailService();
      return this._thumbnailService;
    })()
      .catch(() => null)
      .finally(() => {
        this._thumbnailLoadPromise = null;
      });

    return this._thumbnailLoadPromise;
  }

  _buildEqSliders() {
    const container = this.els.eqBandsContainer;
    if (!container || typeof document === 'undefined') return;
    container.replaceChildren();
    this._eqSliders = [];
    this._eqValueLabels = [];

    const { signal } = this._abortController;
    const frag = document.createDocumentFragment();

    for (let i = 0; i < EQ_BAND_FREQUENCIES.length; i += 1) {
      const freq = EQ_BAND_FREQUENCIES[i];
      const band = document.createElement('div');
      band.className = 'eq-band';

      const dbLabel = document.createElement('span');
      dbLabel.className = 'eq-band-db';
      dbLabel.textContent = '0';

      const wrap = document.createElement('div');
      wrap.className = 'eq-band-slider-wrap';

      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'eq-band-slider';
      slider.min = '-12';
      slider.max = '12';
      slider.step = '0.5';
      slider.value = '0';
      slider.dataset.bandIndex = String(i);
      slider.setAttribute('aria-label', `${formatFreqLabel(freq)} Hz equalizer band`);

      slider.addEventListener('input', () => {
        const gain = parseFloat(slider.value);
        const bands = [...this._audioDsp.eqBands];
        bands[i] = Number.isFinite(gain) ? gain : 0;
        this._updateAudioDsp({ eqPreset: 'custom', eqBands: bands }, { save: true });
      }, { signal });
      slider.addEventListener('pointerup', () => slider.blur(), { signal });
      slider.addEventListener('change', () => slider.blur(), { signal });

      const freqLabel = document.createElement('span');
      freqLabel.className = 'eq-band-freq';
      freqLabel.textContent = formatFreqLabel(freq);

      wrap.appendChild(slider);
      band.append(dbLabel, wrap, freqLabel);
      frag.appendChild(band);

      this._eqSliders.push(slider);
      this._eqValueLabels.push(dbLabel);
    }

    container.appendChild(frag);
  }

  _applyInitialPreferences() {
    const prefs = this._preferences.loadAll();

    this._volume = prefs.volume;
    this._muted = prefs.muted;
    this._playbackRate = prefs.playbackRate;
    this._lastVolume = prefs.volume > 0 ? prefs.volume : 1;

    if (this.video) {
      this.video.volume = prefs.volume;
      this.video.muted = prefs.muted;
      this.video.playbackRate = prefs.playbackRate;
      setPreservesPitch(this.video, true);
    }

    this._syncVolumeUI();
    this._syncSpeedUI(prefs.playbackRate);

    this._applySubtitleScale(prefs.subtitleScale, { save: false });
    if (prefs.hasCustomSubtitlePosition) {
      this._applySubtitlePosition(prefs.subtitlePosition, { save: false });
    } else {
      this._applySubtitlePosition(null, { save: false });
    }
    this._applySubtitleDelay(prefs.subtitleDelayMs, { save: false, sync: false });

    // Restore playlist modes
    const savedRepeat = safeReadJson(STORAGE_KEYS.PLAYLIST_LOOP);
    if (typeof savedRepeat === 'string' && Object.values(REPEAT_MODE).includes(savedRepeat)) {
      this._playlist.setRepeatMode(savedRepeat);
    }
    const savedShuffle = safeReadJson(STORAGE_KEYS.PLAYLIST_SHUFFLE);
    if (typeof savedShuffle === 'boolean') {
      this._playlist.setShuffle(savedShuffle);
    }

    this._syncVideoFilterUI();
    this._syncAudioDspUI();
    this._renderPlaylistUI();
    this._syncTrackNavButtons();

    // Apply non-neutral Audio DSP lazily (never loads or touches AudioContext if neutral!).
    if (!isAudioDspNeutral(this._audioDsp)) {
      this._applyAudioDspToActiveTier();
    }
  }

  _initPipAvailability() {
    if (!this.els.pipBtn) return;
    const supported = typeof document !== 'undefined'
      && Boolean(document.pictureInPictureEnabled)
      && Boolean(this.video)
      && !this.video.disablePictureInPicture
      && typeof this.video.requestPictureInPicture === 'function';

    this.els.pipBtn.classList.toggle('hidden', !supported);
  }

  _setupResizeObserver() {
    if (!this.els.videoWrapper) return;
    const handleResize = () => {
      if (this._gpuRenderer && this._gpuInitialized && !this.els.gpuCanvas?.classList.contains('hidden')) {
        this._syncGpuCanvasSize();
        this._renderPausedGpuFrame();
      }
    };

    if (typeof ResizeObserver === 'function') {
      this._resizeObserver = new ResizeObserver(handleResize);
      this._resizeObserver.observe(this.els.videoWrapper);
    } else if (typeof window !== 'undefined') {
      window.addEventListener('resize', handleResize, { signal: this._abortController.signal });
    }
  }

  // --------------------------------------------------------------------------
  // GPU Video Renderer & MPO-Safe Overlay Orchestration
  // --------------------------------------------------------------------------

  async _loadGpuRendererCtor() {
    if (this._gpuRendererCtor) return this._gpuRendererCtor;
    const mod = await import('../engine/gpu-renderer.js');
    this._gpuRendererCtor = mod.GpuVideoRenderer;
    return this._gpuRendererCtor;
  }

  async _createGpuRendererIfNeeded() {
    if (this._gpuRenderer || !this.els.gpuCanvas) return this._gpuRenderer;

    let factory = this._options.createGpuRenderer;
    if (!factory) {
      const Ctor = await this._loadGpuRendererCtor();
      if (this._destroyed || this._gpuRenderer || !this.els.gpuCanvas) {
        return this._gpuRenderer;
      }
      factory = (canvas, opts) => new Ctor(canvas, opts);
    }

    this._gpuRenderer = factory(this.els.gpuCanvas, {
      preferWebGPU: true,
      onBackendChange: (backend, canvas) => {
        if (canvas && canvas !== this.els.gpuCanvas) {
          this.els.gpuCanvas = canvas;
        }
        if (backend && backend !== GPU_BACKEND.NONE) {
          this._gpuInitialized = true;
        }
        this._syncGpuBadge(backend);
        if (this._isStatsVisible) this._renderStatsIfDue(true);
      },
      onContextLost: () => {
        this.showStatus(
          'GPU Context Interrupted',
          'Display driver reset detected — recovering video shader pipeline…',
          STATUS_LEVEL.WARNING,
          { autoHideMs: 4000 },
        );
      },
      onContextRestored: (info) => {
        if (info?.canvas && info.canvas !== this.els.gpuCanvas) {
          this.els.gpuCanvas = info.canvas;
        }
        this._syncGpuCanvasSize();
        this._gpuRenderer?.setFilters(this._videoFilters);
        this._renderPausedGpuFrame();
      },
    });
    return this._gpuRenderer;
  }

  async _ensureGpuRendererReady() {
    const gpu = await this._createGpuRendererIfNeeded();
    if (!gpu) return GPU_BACKEND.NONE;
    const currentBackend = gpu.getBackend?.();
    if (this._gpuInitialized || (currentBackend && currentBackend !== GPU_BACKEND.NONE)) {
      this._gpuInitialized = true;
      const liveCanvas = gpu.getCanvas?.();
      if (liveCanvas && liveCanvas !== this.els.gpuCanvas) {
        this.els.gpuCanvas = liveCanvas;
      }
      gpu.setFilters?.(this._videoFilters);
      this._syncGpuCanvasSize();
      return currentBackend || GPU_BACKEND.NONE;
    }
    if (this._gpuInitPromise) return this._gpuInitPromise;

    this._gpuInitPromise = Promise.resolve()
      .then(() => gpu.init())
      .then((backend) => {
        this._gpuInitialized = true;
        const liveCanvas = gpu.getCanvas?.();
        if (liveCanvas && liveCanvas !== this.els.gpuCanvas) {
          this.els.gpuCanvas = liveCanvas;
        }
        gpu.setFilters?.(this._videoFilters);
        this._syncGpuCanvasSize();
        this._syncGpuBadge(backend);
        return backend || GPU_BACKEND.NONE;
      })
      .catch(() => {
        this._gpuInitialized = false;
        return GPU_BACKEND.NONE;
      })
      .finally(() => {
        this._gpuInitPromise = null;
      });

    return this._gpuInitPromise;
  }

  _getActiveVideoDimensions() {
    const vTrack = this._currentProbe?.videoTracks?.find((t) => t.id === this._currentPlan?.videoTrackId)
      || this._currentProbe?.videoTracks?.[0]
      || null;
    const isCustom = this._isCustomClock();
    const width = (!isCustom && this.video?.videoWidth)
      || vTrack?.displayWidth
      || vTrack?.codedWidth
      || this.video?.videoWidth
      || 0;
    const height = (!isCustom && this.video?.videoHeight)
      || vTrack?.displayHeight
      || vTrack?.codedHeight
      || this.video?.videoHeight
      || 0;
    return { width, height };
  }

  _syncSubtitleSurface({ reselectAssIfModeChanged = false } = {}) {
    const isCustomClock = this._isCustomClock();
    const { width: videoWidth, height: videoHeight } = this._getActiveVideoDimensions();
    const flipped = isCustomClock !== this._lastCustomClockSurface;
    this._lastCustomClockSurface = isCustomClock;

    this._subtitleManager?.setPlaybackSurface?.({
      isCustomClock,
      videoWidth,
      videoHeight,
    });

    const needsRestart = flipped || Boolean(this._subtitleManager?.needsSurfaceRestart?.());
    if (
      reselectAssIfModeChanged
      && needsRestart
      && this._activeSubtitleTrackId !== '-1'
      && this._subtitleManager?.getActiveMode?.() === 'jassub'
    ) {
      // Restart active JASSUB session cleanly in canvas-only (Tier 2/3) or `<video>` (Tier 0/1) mode.
      const restartPromise = this.selectSubtitleTrack(this._activeSubtitleTrackId, { silent: true })
        .catch(() => {})
        .finally(() => {
          if (this._subtitleSurfaceRestartPromise === restartPromise) {
            this._subtitleSurfaceRestartPromise = null;
          }
        });
      this._subtitleSurfaceRestartPromise = restartPromise;
      return restartPromise;
    }

    return this._subtitleSurfaceRestartPromise || null;
  }

  _syncGpuCanvasSize() {
    if (!this._gpuRenderer || !this.els.videoWrapper) return;
    const rect = this.els.videoWrapper.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
      ? Math.min(window.devicePixelRatio, 3)
      : 1;
    try {
      this._gpuRenderer.resize(rect.width, rect.height, dpr);
    } catch {
      // Ignore synthetic/headless resize failures.
    }
  }

  _syncGpuBadge(backend) {
    const isCustom = this._isCustomClock();
    const active = isCustom || this._gpuOverlayActive;
    const label = active
      ? formatGpuBackendName(backend || this._gpuRenderer?.getBackend?.())
      : 'Native MPO';

    if (this.els.gpuBackendBadge) {
      this.els.gpuBackendBadge.textContent = label;
    }
    if (this.els.statsGpu) {
      this.els.statsGpu.textContent = label;
    }
  }

  /**
   * Show `#gpu-canvas` ONLY when running Tier 2/3 OR when video filters/tone-map/geometry
   * are non-neutral. When filters return to neutral in Tier 0/1, hide `#gpu-canvas`
   * immediately so OS hardware MPO overlays resume with zero compositor penalty!
   */
  async _syncGpuOverlayState() {
    const customClock = this._isCustomClock();
    const filtersActive = !areVideoFiltersNeutral(this._videoFilters);
    const needCanvas = customClock || filtersActive;

    this._gpuOverlayActive = needCanvas;

    if (customClock) {
      // Tier 2 / Tier 3: GPU canvas drives visuals; `<video>` stays hidden & paused.
      this.video?.classList.add('hidden');
      this.els.gpuCanvas?.classList.remove('hidden');
      await this._ensureGpuRendererReady();
      this._syncGpuCanvasSize();
      this._gpuRenderer?.setFilters?.(this._videoFilters);
      this._renderPausedGpuFrame();
      this._syncGpuBadge();
      return;
    }

    // Tier 0 / Tier 1: `<video>` is active.
    this.video?.classList.remove('hidden');

    if (filtersActive) {
      this.els.gpuCanvas?.classList.remove('hidden');
      await this._ensureGpuRendererReady();
      this._syncGpuCanvasSize();
      this._applyCurrentColorInfoToGpu();
      this._gpuRenderer?.setFilters?.(this._videoFilters);
      this._renderPausedGpuFrame();
      this._syncGpuBadge();
    } else {
      this.els.gpuCanvas?.classList.add('hidden');
      try { this._gpuRenderer?.clear?.(); } catch { /* noop */ }
      this._syncGpuBadge(GPU_BACKEND.NONE);
    }
  }

  _applyCurrentColorInfoToGpu() {
    if (!this._gpuRenderer || !this._currentProbe) return;
    const vTrack = this._currentProbe.videoTracks?.find((t) => t.id === this._currentPlan?.videoTrackId)
      || this._currentProbe.videoTracks?.[0];
    if (!vTrack?.colorSpace) return;
    try {
      this._gpuRenderer.setColorInfo({
        ...vTrack.colorSpace,
        dvProfile: this._currentProbe.dolbyVision?.profile ?? null,
      });
    } catch {
      // Ignore if renderer not yet initialized.
    }
  }

  _renderPausedGpuFrame() {
    if (this._isCustomClock()) {
      try {
        this._engine?.rerenderCurrentFrame?.();
      } catch {
        // Best-effort custom-clock repaint.
      }
      return;
    }
    if (
      !this._gpuOverlayActive
      || !this._gpuInitialized
      || !this._gpuRenderer
      || !this.video
      || this.video.readyState < 2
    ) {
      return;
    }
    try {
      this._gpuRenderer.renderVideoFrame(this.video);
    } catch {
      // Best-effort frame repaint.
    }
  }

  // --------------------------------------------------------------------------
  // Public State & Unified Clock Helpers
  // --------------------------------------------------------------------------

  hasActiveFile() {
    return Boolean(this._currentFile) && !this._destroyed;
  }

  isPlayerVisible() {
    return Boolean(this.els.playerContainer && !this.els.playerContainer.classList.contains('hidden'));
  }

  getPlaylist() {
    return this._playlist;
  }

  getStorage() {
    return this._storage;
  }

  _isCurrentLoad(loadId) {
    return !this._destroyed && loadId === this._activeLoadId;
  }

  _isCustomClock() {
    return Boolean(this._engine?.isCustomClockTier?.());
  }

  _getCurrentTime() {
    if (this._isCustomClock() && typeof this._engine?.getCurrentTime === 'function') {
      const t = this._engine.getCurrentTime();
      return Number.isFinite(t) && t >= 0 ? t : this._customClockTime;
    }
    const vt = this.video?.currentTime;
    return Number.isFinite(vt) && vt >= 0 ? vt : 0;
  }

  _getEffectiveDuration() {
    if (this._isCustomClock() && typeof this._engine?.getDuration === 'function') {
      const engDur = this._engine.getDuration();
      if (Number.isFinite(engDur) && engDur > 0) return engDur;
    }
    const videoDur = this.video?.duration;
    if (Number.isFinite(videoDur) && videoDur > 0) {
      return videoDur;
    }
    const probeDur = this._currentProbe?.duration;
    if (Number.isFinite(probeDur) && probeDur > 0) {
      return probeDur;
    }
    return 0;
  }

  _isPaused() {
    if (this._isCustomClock()) {
      if (typeof this._engine?.isPaused === 'function') {
        return Boolean(this._engine.isPaused());
      }
      return !this._customClockPlaying;
    }
    return Boolean(!this.video || this.video.paused || this.video.ended);
  }

  _isEnded() {
    if (this._isCustomClock()) {
      return this._customClockEnded;
    }
    return Boolean(this.video?.ended);
  }

  // --------------------------------------------------------------------------
  // Playlist Queue & Episode Navigation
  // --------------------------------------------------------------------------

  /**
   * Queue one or more video files (plus optional sibling subtitles) with natural
   * sorting and auto-matching, and start playback cleanly.
   *
   * @param {File[]} videos
   * @param {{ subtitles?: File[], append?: boolean, startIndex?: number, playNow?: boolean }} [options]
   */
  async loadQueue(videos, options = {}) {
    const videoList = Array.isArray(videos) ? videos.filter(Boolean) : [];
    if (videoList.length === 0 || this._destroyed) return null;

    const append = Boolean(options.append);
    const hadActive = this.hasActiveFile();
    const subtitles = Array.isArray(options.subtitles) ? options.subtitles : [];

    const added = this._playlist.addItems(videoList, {
      subtitles,
      sort: videoList.length > 1,
      replace: !append,
    });

    if (append && hadActive) {
      const count = added.length || videoList.length;
      this.showOsd(`Added ${count} ${count === 1 ? 'item' : 'items'} to queue`, 1800);
      return null;
    }

    const targetIdx = Number.isInteger(options.startIndex)
      ? clamp(options.startIndex, 0, Math.max(0, this._playlist.getLength() - 1))
      : 0;

    if (options.playNow === false) {
      this._playlist.setCurrentIndex(targetIdx);
      return null;
    }

    const result = await this.playPlaylistIndex(targetIdx);
    if (this._playlist.getLength() > 1) {
      this.showOsd(`Queued ${this._playlist.getLength()} items`, 1800);
    }
    return result;
  }

  async playPlaylistIndex(index) {
    const item = this._playlist.setCurrentIndex(index);
    if (!item) return null;

    let file = item.file || null;
    if (!file && item.fileHandle && typeof item.fileHandle.getFile === 'function') {
      try {
        file = await item.fileHandle.getFile();
        item.file = file;
      } catch {
        this.showStatus('File Access Denied', `Unable to read "${item.name}".`, STATUS_LEVEL.ERROR);
        return null;
      }
    }
    if (!file) return null;

    return this.loadFile(file, {
      externalSubtitles: item.subtitleFiles || [],
      fromPlaylist: true,
    });
  }

  async playNext({ wrap = false } = {}) {
    const next = this._playlist.advanceNext({ wrap });
    if (!next) {
      this.showOsd('End of queue');
      return null;
    }
    this._showCenterOsd('next', 'Next');
    return this.playPlaylistIndex(this._playlist.getCurrentIndex());
  }

  async playPrevious({ wrap = false } = {}) {
    // Native player polish: if > 4s into track and no prev, restart track cleanly.
    const curTime = this._getCurrentTime();
    const prevPeek = this._playlist.getPrevious({ wrap });
    if (!prevPeek) {
      if (curTime > 4) {
        this.seekTo(0, { exact: true, showOsd: true, osdText: 'Restarted' });
      } else {
        this.showOsd('Start of queue');
      }
      return null;
    }
    this._playlist.advancePrevious({ wrap });
    this._showCenterOsd('prev', 'Previous');
    return this.playPlaylistIndex(this._playlist.getCurrentIndex());
  }

  // --------------------------------------------------------------------------
  // Race-Free File Loading & Cleanup Lifecycle
  // --------------------------------------------------------------------------

  /**
   * Load and play a local video file across all 4 tiers.
   *
   * @param {File} file
   * @param {{
   *   externalSubtitles?: File[],
   *   forceMse?: boolean,
   *   preferredEngine?: 'auto' | 'native' | 'webcodecs' | 'wasm',
   *   startTime?: number,
   *   fromPlaylist?: boolean,
   *   skipResumePrompt?: boolean,
   * }} [options]
   * @returns {Promise<{ probe: any, plan: any, tier: string } | null>}
   */
  async loadFile(file, options = {}) {
    if (!file || this._destroyed) return null;

    const loadId = ++this._activeLoadId;
    const externalSubFiles = Array.isArray(options.externalSubtitles) ? options.externalSubtitles : [];

    // Keep playlist in sync when `loadFile` is invoked directly outside `loadQueue`.
    if (!options.fromPlaylist) {
      this._playlist.addItems([file], {
        subtitles: externalSubFiles,
        sort: false,
        replace: true,
      });
      this._playlist.setCurrentIndex(0);
    }

    // Transition immediately to player stage.
    this._hideLandingStatus();
    this.els.dropZone?.classList.add('hidden');
    this.els.playerContainer?.classList.remove('hidden');
    this.els.playerContainer?.classList.add('controls-visible');
    this.els.playerContainer?.classList.remove('cursor-hidden');

    if (this.els.fileName) {
      this.els.fileName.textContent = file.name;
      this.els.fileName.title = file.name;
    }
    if (typeof document !== 'undefined') {
      document.title = `${file.name} — Local Media Player`;
    }

    this._showLoading(`Opening ${file.name}…`, '');

    await this._enqueueCleanup({ keepOverlay: true });
    if (!this._isCurrentLoad(loadId)) {
      return null;
    }

    this._currentFile = file;
    this._customClockPlaying = false;
    this._customClockEnded = false;
    this._customClockTime = 0;

    // Strictly lazy GPU renderer factory so Tier 0/1 never downloads GPU shaders until needed!
    const gpuRendererFactory = async () => {
      await this._ensureGpuRendererReady();
      return this._gpuRenderer;
    };

    const createEngine = this._options.createEngine
      || ((video, callbacks) => new StreamingEngine(video, callbacks));

    const engine = createEngine(this.video, {
      gpuRendererFactory,
      onStatus: (payload) => {
        if (!this._isCurrentLoad(loadId)) return;
        this._handleEngineStatus(payload);
      },
      onProgress: (payload) => {
        if (!this._isCurrentLoad(loadId)) return;
        this._handleEngineProgress(payload);
      },
      onSubtitlePacket: (packet) => {
        if (!this._isCurrentLoad(loadId)) return;
        this._subtitleManager?.pushPacket(packet);
      },
      onStats: (stats) => {
        if (!this._isCurrentLoad(loadId)) return;
        this._latestEngineStats = stats || null;
        if (this._isStatsVisible) {
          this._renderStatsIfDue(false);
        }
      },
      onTracksUpdated: (update) => {
        if (!this._isCurrentLoad(loadId)) return;
        this._handleTracksUpdated(update);
      },
      onTimeUpdate: (timeSec) => {
        if (!this._isCurrentLoad(loadId)) return;
        if (Number.isFinite(timeSec)) {
          this._customClockTime = timeSec;
          if (!this._frameLoopActive) {
            this._onFrame(timeSec);
          }
        }
      },
      onPlayStateChange: (paused) => {
        if (!this._isCurrentLoad(loadId)) return;
        this._handleCustomClockPlayState(!Boolean(paused));
      },
      onEnded: () => {
        if (!this._isCurrentLoad(loadId)) return;
        this._customClockEnded = true;
        this._customClockPlaying = false;
        this._handlePlaybackEnded();
      },
      onBufferingChange: (active, msg) => {
        if (!this._isCurrentLoad(loadId)) return;
        this._setBuffering(Boolean(active), msg || 'Buffering…');
      },
      onError: (err) => {
        if (!this._isCurrentLoad(loadId)) return;
        this._handleEngineError(err);
      },
    });

    if (typeof engine.setGpuRendererFactory === 'function') {
      engine.setGpuRendererFactory(gpuRendererFactory);
    } else if (this._gpuRenderer && typeof engine.setGpuRenderer === 'function') {
      engine.setGpuRenderer(this._gpuRenderer);
    }

    this._engine = engine;

    // Fetch rich IndexedDB resume record (fallback to localStorage prefs).
    const savedRecord = await this._lookupResumeRecord(file);
    if (!this._isCurrentLoad(loadId)) {
      await this._destroyEngineOnce(engine);
      return null;
    }

    const requestedMode = options.preferredEngine || this._preferredEngine || 'auto';
    if (requestedMode === 'webcodecs' || requestedMode === 'wasm') {
      await this._ensureGpuRendererReady();
      if (this._gpuRenderer && typeof engine.setGpuRenderer === 'function') {
        engine.setGpuRenderer(this._gpuRenderer);
      }
    }

    const explicitStart = Number.isFinite(options.startTime) ? options.startTime : 0;

    let result;
    try {
      result = await engine.loadFile(file, {
        ...options,
        startTime: explicitStart,
        preferredEngine: requestedMode,
        audioDsp: this._audioDsp,
        videoFilters: this._videoFilters,
        volume: this._volume,
        muted: this._muted,
        playbackRate: this._playbackRate,
      });
    } catch (err) {
      if (!this._isCurrentLoad(loadId)) {
        await this._destroyEngineOnce(engine);
        return null;
      }
      this._hideLoading();
      this._setBuffering(false);
      this._handleEngineError(err);
      return null;
    }

    if (!this._isCurrentLoad(loadId)) {
      await this._destroyEngineOnce(engine);
      return null;
    }

    const probe = result?.probe || engine.getProbe?.() || null;
    const plan = result?.plan || engine.getPlan?.() || null;
    const tier = result?.tier || plan?.tier || engine.getCurrentTier?.() || PLAYBACK_TIER.UNSUPPORTED;

    this._currentProbe = probe;
    this._currentPlan = plan;
    this._chapters = Array.isArray(probe?.chapters) ? probe.chapters : [];
    this._embeddedSubtitleTracks = Array.isArray(probe?.subtitleTracks) ? [...probe.subtitleTracks] : [];
    this._externalSubtitleTracks = [];

    // Update playlist item duration metadata.
    const curPl = this._playlist.getCurrent();
    if (curPl && Number.isFinite(probe?.duration) && probe.duration > 0) {
      this._playlist.updateItemMeta(curPl.id, { duration: probe.duration });
    }

    this._hideLoading();

    if (tier === PLAYBACK_TIER.UNSUPPORTED) {
      const hint = plan?.userHint || this._formatPlanErrorHint(plan);
      this.showStatus('Unsupported Media Format', hint, STATUS_LEVEL.ERROR);
      if (this._isStatsVisible) {
        this._renderStatsIfDue(true);
      }
      return { probe, plan, tier };
    }

    // Apply recommended tone-map hint (e.g. Dolby Vision Profile 5) cleanly to GPU info.
    if (plan?.recommendedToneMap && this._videoFilters.toneMapMode === TONE_MAP_MODE.AUTO) {
      this._applyCurrentColorInfoToGpu();
    }

    // Sync GPU canvas vs `<video>` visibility (MPO-safe in Tier 0/1; active in Tier 2/3).
    await this._syncGpuOverlayState();
    if (!this._isCurrentLoad(loadId)) return null;

    // Re-apply volume, mute, rate, and Audio DSP across active tier.
    this._applyVolumeToActiveTier(this._volume, this._muted);
    this._applyRateToActiveTier(this._playbackRate);
    this._applyAudioDspToActiveTier();
    this._syncVolumeUI();
    this._syncSpeedUI(this._playbackRate);
    this._syncAudioPipelineBadge();
    this._syncFileMetaBadge();

    // Configure subtitles context with embedded tracks, MKV fonts & active playback surface!
    const prefs = this._preferences.loadAll();
    const fonts = probe?.fonts || result?.fonts || [];
    const { width: videoWidth, height: videoHeight } = this._getActiveVideoDimensions();
    const isCustomClock = this._isCustomClock();
    this._lastCustomClockSurface = isCustomClock;
    this._subtitleManager?.setVideoContext({
      tracks: this._embeddedSubtitleTracks,
      fonts,
      duration: probe?.duration || 0,
      videoWidth,
      videoHeight,
      isCustomClock,
    });
    this._subtitleManager?.setScale(prefs.subtitleScale);
    this._subtitleManager?.setPosition(prefs.hasCustomSubtitlePosition ? prefs.subtitlePosition : null);
    this._subtitleManager?.setDelay(prefs.subtitleDelayMs);

    this._ensureThumbnailService()
      .then((thumbs) => {
        if (thumbs && this._isCurrentLoad(loadId)) {
          thumbs.attachFile(file, probe);
        }
      })
      .catch(() => {
        // Progressive enhancement only.
      });

    // Populate audio tracks, subtitle tracks, chapters, and timeline.
    this._activeAudioTrackId = plan?.audioTrackId ?? probe?.audioTracks?.[0]?.id ?? null;
    this._populateAudioSelector(probe?.audioTracks || [], this._activeAudioTrackId);
    this._populateSubtitleSelector();
    this._renderChapterMarkers();
    this._renderChaptersList();
    this._syncTimelineUI(this._getCurrentTime(), true);

    this._surfacePlanNotices(probe, plan);
    this._updateMediaSessionMetadata(probe?.title || stripFileExtension(file.name));

    // Load accompanying external subtitles or default/forced embedded subtitle.
    if (externalSubFiles.length > 0) {
      let firstLoaded = null;
      for (const subFile of externalSubFiles) {
        if (!this._isCurrentLoad(loadId)) return null;
        const loadedTrack = await this.loadExternalSubtitle(subFile, {
          activate: !firstLoaded,
          silent: Boolean(firstLoaded),
        });
        if (!firstLoaded && loadedTrack) {
          firstLoaded = loadedTrack;
        }
      }
    } else {
      const autoSub = this._pickInitialEmbeddedSubtitle(this._embeddedSubtitleTracks);
      if (autoSub) {
        this.selectSubtitleTrack(autoSub.id, { silent: true }).catch(() => {});
      }
    }

    if (!this._isCurrentLoad(loadId)) {
      return null;
    }

    // Non-blocking sleek Resume Prompt pill when saved IndexedDB progress exists.
    if (
      !options.skipResumePrompt
      && explicitStart <= 0
      && savedRecord
      && isResumableRecord({
        position: savedRecord.position,
        duration: savedRecord.duration || this._getEffectiveDuration(),
      })
    ) {
      this._showResumePrompt(savedRecord);
    }

    // Start playback cleanly across both `<video>` and custom-clock Tier 2/3 engines.
    await this._startActiveTierPlayback(loadId);

    this.showControls({ autoHide: true });
    if (this._isStatsVisible) {
      this._renderStatsIfDue(true);
    }

    return { probe, plan, tier };
  }

  async _startActiveTierPlayback(loadId) {
    if (this._isCustomClock()) {
      try {
        await this._engine?.play?.();
        if (this._isCurrentLoad(loadId)) {
          this._handleCustomClockPlayState(true);
        }
      } catch {
        if (this._isCurrentLoad(loadId)) {
          this._handleCustomClockPlayState(false);
          this.showControls({ autoHide: false });
        }
      }
      return;
    }

    if (this.video) {
      this._audioDspChain?.resumeIfNeeded?.();
      const playPromise = this.video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          if (this._isCurrentLoad(loadId)) {
            this._syncPlayPauseUI();
            this.showControls({ autoHide: false });
          }
        });
      }
    }
  }

  async _lookupResumeRecord(file) {
    try {
      const idbRec = await this._storage.getResume(file);
      if (idbRec && isResumableRecord(idbRec)) {
        return idbRec;
      }
    } catch {
      // Fall back to legacy localStorage preferences.
    }
    const legacyPos = this._preferences.getResumePosition(file);
    if (legacyPos !== null && legacyPos >= 10) {
      return {
        position: legacyPos,
        duration: 0,
        audioTrackId: null,
        subtitleTrackId: null,
        subtitleDelayMs: 0,
      };
    }
    return null;
  }

  /**
   * Return to the landing drop zone and release all active playback resources.
   */
  async goBack() {
    if (this._destroyed) return;
    ++this._activeLoadId;

    await this._enqueueCleanup({ keepOverlay: false });

    if (this.isFullscreen()) {
      await this.exitFullscreen();
    }

    this._clearMediaSession();

    this.els.playerContainer?.classList.add('hidden');
    this.els.dropZone?.classList.remove('hidden');
    if (this.els.fileName) {
      this.els.fileName.textContent = '';
      this.els.fileName.title = '';
    }
    if (typeof document !== 'undefined') {
      document.title = 'Local Media Player';
    }

    await this.refreshRecentLibrary();
  }

  async _enqueueCleanup(opts = {}) {
    const prev = this._cleanupPromise;
    let release;
    this._cleanupPromise = new Promise((resolve) => {
      release = resolve;
    });

    try {
      await prev;
      await this._cleanupCurrentPlayback(opts);
    } finally {
      release();
    }
  }

  async _cleanupCurrentPlayback({ keepOverlay = false } = {}) {
    this._isCleaningUp = true;

    try {
      this._saveResumeNow();

      this._stopFrameLoop();
      this._clearAllTimers();
      this._releaseWakeLock();
      this._hideResumePrompt();
      this._hideUpNextCard();

      if (typeof document !== 'undefined' && document.pictureInPictureElement === this.video) {
        try {
          await document.exitPictureInPicture();
        } catch {
          // Ignore PiP exit errors.
        }
      }

      const engine = this._engine;
      this._engine = null;
      await this._destroyEngineOnce(engine);

      try { this._subtitleManager?.clear(); } catch { /* noop */ }
      try { this._thumbnailService?.clear(); } catch { /* noop */ }
      try { this._gpuRenderer?.clear?.(); } catch { /* noop */ }

      if (this.video) {
        try {
          this.video.pause();
          this.video.removeAttribute('src');
          this.video.load();
          this.video.classList.remove('hidden');
        } catch {
          // Ignore synthetic/jsdom media reset errors.
        }
      }

      this._currentFile = null;
      this._currentProbe = null;
      this._currentPlan = null;
      this._latestEngineStats = null;
      this._embeddedSubtitleTracks = [];
      this._externalSubtitleTracks = [];
      this._chapters = [];
      this._activeChapterStart = null;
      this._activeSubtitleTrackId = '-1';
      this._activeAudioTrackId = null;
      this._customClockPlaying = false;
      this._customClockEnded = false;
      this._customClockTime = 0;
      this._gpuOverlayActive = false;
      this._loopA = null;
      this._loopB = null;
      this._abLoopPendingUntil = 0;
      this._lastCustomClockSurface = false;
      this._subtitleSurfaceRestartPromise = null;
      this._currentThumbDataUrl = null;
      this._thumbCapturedForLoadId = 0;
      this._upNextCancelled = false;
      this._isScrubbing = false;
      this._isBuffering = false;
      this._isHoveringProgress = false;
      this._lastRenderedTimeText = '';
      this._lastRenderedDurationText = '';

      this._resetPlaybackUI({ keepOverlay });
    } finally {
      this._isCleaningUp = false;
    }
  }

  _resetPlaybackUI({ keepOverlay = false } = {}) {
    if (this.els.progressFill) {
      this.els.progressFill.style.transform = 'scaleX(0)';
    }
    if (this.els.bufferBar) {
      this.els.bufferBar.style.transform = 'scaleX(0)';
    }
    if (this.els.abLoopRange) {
      this.els.abLoopRange.classList.add('hidden');
      this.els.abLoopRange.style.left = '0%';
      this.els.abLoopRange.style.width = '0%';
    }
    this._syncABLoopUI();

    if (this.els.progressBar) {
      this.els.progressBar.value = '0';
      this.els.progressBar.max = '100';
      this.els.progressBar.setAttribute('aria-valuemax', '100');
      this.els.progressBar.setAttribute('aria-valuenow', '0');
    }
    this.els.progressContainer?.classList.remove('scrubbing');

    this._hideScrubPreview();
    this.els.chapterMarkers?.replaceChildren();
    this._renderChaptersList();

    if (this.els.currentTime) this.els.currentTime.textContent = '0:00';
    if (this.els.duration) this.els.duration.textContent = '0:00';

    this._syncPlayPauseUI();
    this._setBuffering(false);
    this.els.osdToast?.classList.add('hidden');
    this.els.centerOsd?.classList.add('hidden');
    this.hideStatus();
    this._setInspectorOpen(false);

    if (!keepOverlay) {
      this._hideLoading();
    }

    if (this.els.subtitleSelectorContainer) {
      this.els.subtitleSelectorContainer.style.display = '';
    }
    if (this.els.audioSelectorContainer) {
      this.els.audioSelectorContainer.style.display = '';
    }
    this._populateAudioSelector([], null);
    this._populateSubtitleSelector();

    // Ensure canvas overlays stay hidden when inactive (MPO safety).
    this.els.gpuCanvas?.classList.add('hidden');
    this.els.pgsCanvas?.classList.add('hidden');
    this.els.assCanvas?.classList.add('hidden');
    this.els.subtitleOverlay?.replaceChildren();

    if (this.els.statsTier) this.els.statsTier.textContent = '—';
    if (this.els.statsGpu) this.els.statsGpu.textContent = 'Native MPO';
    if (this.els.statsCodec) this.els.statsCodec.textContent = '—';
    if (this.els.statsDecode) this.els.statsDecode.textContent = '—';
    if (this.els.statsResolution) this.els.statsResolution.textContent = '—';
    if (this.els.statsDropped) this.els.statsDropped.textContent = '0';
    if (this.els.statsBuffer) this.els.statsBuffer.textContent = '—';
    if (this.els.statsAudio) this.els.statsAudio.textContent = '—';
    if (this.els.statsSync) this.els.statsSync.textContent = '0.0 ms';
    if (this.els.statsSubtitle) this.els.statsSubtitle.textContent = 'Off';

    this.els.fileMetaBadge?.classList.add('hidden');
    this.els.playerContainer?.classList.remove('cursor-hidden');
    this.els.playerContainer?.classList.add('controls-visible');
  }

  async _destroyEngineOnce(engine) {
    if (!engine || this._destroyedEngines.has(engine)) return;
    this._destroyedEngines.add(engine);
    try {
      await engine.destroy();
    } catch {
      // Best-effort engine teardown.
    }
  }

  _clearAllTimers() {
    const clear = (key) => {
      if (this[key] !== null) {
        clearTimeout(this[key]);
        this[key] = null;
      }
    };
    clear('_controlsTimeout');
    clear('_osdTimeout');
    clear('_centerOsdTimeout');
    clear('_statusTimeout');
    clear('_scrubSeekTimer');
    clear('_thumbDebounceTimer');
    clear('_singleTapTimer');
    clear('_resumePromptTimer');
    clear('_upNextEndedTimer');
  }

  async destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    ++this._activeLoadId;

    this._abortController.abort();
    this._unsubscribePlaylist?.();
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;

    await this._enqueueCleanup({ keepOverlay: false });

    try { this._subtitleManager?.destroy(); } catch { /* noop */ }
    try { this._thumbnailService?.destroy(); } catch { /* noop */ }
    try { this._audioDspChain?.destroy(); } catch { /* noop */ }
    try { this._gpuRenderer?.destroy(); } catch { /* noop */ }
    try { this._storage?.close(); } catch { /* noop */ }

    this._subtitleManager = null;
    this._thumbnailService = null;
    this._audioDspChain = null;
    this._gpuRenderer = null;
    this._removeLandingStatus();
    this._clearMediaSession();
  }

  // --------------------------------------------------------------------------
  // Frame-Synchronized rVFC / rAF Playback Loop (All 4 Tiers)
  // --------------------------------------------------------------------------

  _startFrameLoop() {
    if (this._destroyed) return;
    const isCustom = this._isCustomClock();
    const desiredMode = isCustom ? 'custom' : 'native';

    // If a stale loop handle exists for the opposite playback tier (e.g. live Tier 0 -> Tier 2/3 switch),
    // cancel it first so the frame loop never deadlocks!
    if (this._frameLoopActive) {
      if (this._frameLoopMode === desiredMode) return;
      this._stopFrameLoop();
    }

    // Tier 2 / Tier 3 Custom Clock rAF loop
    if (isCustom) {
      if (typeof requestAnimationFrame !== 'function') return;
      this._frameLoopActive = true;
      this._frameLoopMode = 'custom';
      const tick = () => {
        if (!this._frameLoopActive || this._destroyed || !this._isCustomClock()) {
          this._rafHandle = null;
          this._frameLoopActive = false;
          this._frameLoopMode = null;
          return;
        }
        const t = this._getCurrentTime();
        this._customClockTime = t;
        this._onFrame(t);

        if (this._frameLoopActive && !this._isPaused() && !this._isEnded()) {
          this._rafHandle = requestAnimationFrame(tick);
        } else {
          this._rafHandle = null;
          this._frameLoopActive = false;
          this._frameLoopMode = null;
        }
      };
      this._rafHandle = requestAnimationFrame(tick);
      return;
    }

    if (!this.video) return;
    this._frameLoopActive = true;
    this._frameLoopMode = 'native';

    const useRvfc = typeof this.video.requestVideoFrameCallback === 'function'
      && this._currentPlan?.videoPipeline !== VIDEO_PIPELINE.NONE;

    if (useRvfc) {
      const tick = (_now, metadata) => {
        if (!this._frameLoopActive || this._destroyed || this._isCustomClock()) {
          this._rvfcHandle = null;
          this._frameLoopActive = false;
          this._frameLoopMode = null;
          return;
        }
        const mediaTime = Number.isFinite(metadata?.mediaTime)
          ? metadata.mediaTime
          : this.video.currentTime;
        this._onFrame(mediaTime);

        if (this._frameLoopActive && !this.video.paused && !this.video.ended) {
          this._rvfcHandle = this.video.requestVideoFrameCallback(tick);
        } else {
          this._rvfcHandle = null;
          this._frameLoopActive = false;
          this._frameLoopMode = null;
        }
      };
      this._rvfcHandle = this.video.requestVideoFrameCallback(tick);
      return;
    }

    if (typeof requestAnimationFrame === 'function') {
      const tick = () => {
        if (!this._frameLoopActive || this._destroyed || this._isCustomClock()) {
          this._rafHandle = null;
          this._frameLoopActive = false;
          this._frameLoopMode = null;
          return;
        }
        this._onFrame(this.video.currentTime);

        if (this._frameLoopActive && !this.video.paused && !this.video.ended) {
          this._rafHandle = requestAnimationFrame(tick);
        } else {
          this._rafHandle = null;
          this._frameLoopActive = false;
          this._frameLoopMode = null;
        }
      };
      this._rafHandle = requestAnimationFrame(tick);
    } else {
      this._frameLoopActive = false;
      this._frameLoopMode = null;
    }
  }

  _stopFrameLoop() {
    this._frameLoopActive = false;
    this._frameLoopMode = null;
    if (this._rvfcHandle !== null && typeof this.video?.cancelVideoFrameCallback === 'function') {
      try {
        this.video.cancelVideoFrameCallback(this._rvfcHandle);
      } catch {
        // Ignore cancellation errors on detached video elements.
      }
      this._rvfcHandle = null;
    }
    if (this._rafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
    }
  }

  /**
   * Called on every presented video frame across all 4 tiers.
   * @param {number} mediaTime
   */
  _onFrame(mediaTime) {
    const safeTime = Number.isFinite(mediaTime) ? mediaTime : 0;

    // 1. Live GPU shader overlay pass in Tier 0/1 when non-neutral filters are active.
    if (
      this._gpuOverlayActive
      && !this._isCustomClock()
      && this._gpuInitialized
      && this._gpuRenderer
      && this.video
      && this.video.readyState >= 2
    ) {
      try {
        this._gpuRenderer.renderVideoFrame(this.video);
      } catch {
        // Never crash frame loop on transient GPU texture errors.
      }
    }

    // 2. Seamless A–B Loop enforcement with async seek-storm cooldown guard.
    if (this._loopA !== null && this._loopB !== null) {
      if (safeTime < this._loopB - 0.1) {
        this._abLoopPendingUntil = 0;
      } else if (safeTime >= this._loopB) {
        const nowMs = performance.now();
        if (nowMs >= this._abLoopPendingUntil) {
          this._abLoopPendingUntil = nowMs + 250;
          this.seekTo(this._loopA, { exact: true, showOsd: false });
        }
        return;
      }
    }

    // 3. Frame-accurate subtitle sync.
    this._subtitleManager?.sync(safeTime);

    // 4. GPU-composited timeline & deduplicated clock.
    if (!this._isScrubbing) {
      this._syncTimelineUI(safeTime, false);
    }

    // 5. Up-Next episode countdown card during last 10s.
    this._updateUpNextCountdown(safeTime);

    // 6. Active chapter highlight inside Queue & Chapters inspector tab.
    if (this._isInspectorOpen && this._activeInspectorTab === 'queue' && this._chapters.length > 0) {
      const ch = findActiveChapter(this._chapters, safeTime);
      const chStart = ch ? ch.startTime : null;
      if (chStart !== this._activeChapterStart) {
        this._activeChapterStart = chStart;
        this._highlightActiveChapter(chStart);
      }
    }

    const now = performance.now();

    // 7. Capture one lightweight resume thumbnail once frames are playing.
    if (this._thumbCapturedForLoadId !== this._activeLoadId && safeTime >= 1.5) {
      this._thumbCapturedForLoadId = this._activeLoadId;
      this._captureResumeThumbnail();
    }

    // 8. Periodic rich resume persistence (~5s).
    if (now - this._lastResumeSaveAt >= RESUME_SAVE_INTERVAL_MS) {
      this._lastResumeSaveAt = now;
      this._saveResumeNow();
    }

    // 9. Periodic MediaSession position sync (~5s).
    if (now - this._lastMediaSessionPosAt >= MEDIA_SESSION_SYNC_MS) {
      this._lastMediaSessionPosAt = now;
      this._syncMediaSessionPosition();
    }

    // 10. Throttled ~1 Hz Stats HUD refresh ONLY when visible.
    if (this._isStatsVisible) {
      this._renderStatsIfDue(false);
    }
  }

  _handleCustomClockPlayState(playing) {
    this._customClockPlaying = playing;
    if (playing) {
      this._customClockEnded = false;
      this._setBuffering(false);
      this._syncPlayPauseUI();
      this._startFrameLoop();
      this._acquireWakeLock();
      this._updateMediaSessionPlaybackState('playing');
      this._scheduleControlsAutoHide();
    } else {
      this._setBuffering(false);
      this._stopFrameLoop();
      this._releaseWakeLock();
      this._syncPlayPauseUI();
      const t = this._getCurrentTime();
      this._syncTimelineUI(t, true);
      this._subtitleManager?.sync(t);
      this._saveResumeNow();
      this._updateMediaSessionPlaybackState('paused');
      this._syncMediaSessionPosition();
      this.showControls({ autoHide: false });
    }
  }

  _handlePlaybackEnded() {
    this._setBuffering(false);
    this._stopFrameLoop();
    this._releaseWakeLock();
    this._syncPlayPauseUI();

    const duration = this._getEffectiveDuration();
    const t = this._getCurrentTime();
    this._syncTimelineUI(duration > 0 ? duration : t, true);
    this._subtitleManager?.sync(t);

    if (this._currentFile) {
      this._preferences.clearResumePosition(this._currentFile);
      this._storage.saveResume(this._currentFile, {
        position: 0,
        duration,
        audioTrackId: this._activeAudioTrackId,
        subtitleTrackId: this._activeSubtitleTrackId === '-1' ? null : this._activeSubtitleTrackId,
        subtitleDelayMs: this._preferences.getSubtitleDelayMs(),
        thumbnailDataUrl: this._currentThumbDataUrl,
      }).catch(() => {});
    }

    this._updateMediaSessionPlaybackState('paused');

    // Repeat-One seamless loop
    if (this._playlist.getRepeatMode() === REPEAT_MODE.ONE) {
      this.seekTo(0, { exact: true, showOsd: false });
      this.togglePlayPause();
      return;
    }

    // Auto-advance to next playlist item when present and not cancelled.
    const nextItem = this._playlist.getNext();
    if (nextItem && !this._upNextCancelled) {
      if (this._upNextVisible) {
        this._hideUpNextCard();
        this.playNext().catch(() => {});
        return;
      }
      this._showUpNextEndedCountdown(nextItem);
      return;
    }

    this._hideUpNextCard();
    this.showControls({ autoHide: false });
  }

  _syncTimelineUI(currentTime, force) {
    const duration = this._getEffectiveDuration();
    const safeTime = Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;

    const timeText = formatTime(safeTime);
    if (force || timeText !== this._lastRenderedTimeText) {
      this._lastRenderedTimeText = timeText;
      if (this.els.currentTime) {
        this.els.currentTime.textContent = timeText;
      }
    }

    const durText = formatTime(duration);
    if (force || durText !== this._lastRenderedDurationText) {
      this._lastRenderedDurationText = durText;
      if (this.els.duration) {
        this.els.duration.textContent = durText;
      }
      if (this.els.progressBar) {
        const maxStr = duration > 0 ? String(duration) : '100';
        this.els.progressBar.max = maxStr;
        this.els.progressBar.setAttribute('aria-valuemax', maxStr);
      }
      this._renderABLoopBar();
    }

    const controlsVisible = force
      || Boolean(this.els.playerContainer?.classList.contains('controls-visible'));

    if (!controlsVisible) {
      return;
    }

    const ratio = duration > 0 ? clamp(safeTime / duration, 0, 1) : 0;
    if (this.els.progressFill) {
      this.els.progressFill.style.transform = `scaleX(${ratio})`;
    }

    if (this.els.progressBar && !this._isScrubbing) {
      const valStr = duration > 0 ? String(clamp(safeTime, 0, duration)) : '0';
      this.els.progressBar.value = valStr;
      this.els.progressBar.setAttribute('aria-valuenow', String(Math.round(safeTime)));
    }

    this._syncBufferBar(safeTime, duration);
  }

  _syncBufferBar(currentTime, duration) {
    if (!this.els.bufferBar) return;
    if (!Number.isFinite(duration) || duration <= 0) {
      this.els.bufferBar.style.transform = 'scaleX(0)';
      return;
    }
    if (this._isCustomClock()) {
      const stats = this._engine?.getStats?.() || this._latestEngineStats;
      const ahead = Number.isFinite(stats?.bufferAheadSec) ? stats.bufferAheadSec : 0;
      const ratio = clamp((currentTime + ahead) / duration, 0, 1);
      this.els.bufferBar.style.transform = `scaleX(${ratio})`;
      return;
    }
    if (!this.video) return;
    const bufferedEnd = findBufferedEndForTime(this.video.buffered, currentTime);
    const bufferRatio = clamp(bufferedEnd / duration, 0, 1);
    this.els.bufferBar.style.transform = `scaleX(${bufferRatio})`;
  }

  // --------------------------------------------------------------------------
  // Media Element Events (Tier 0 / Tier 1)
  // --------------------------------------------------------------------------

  _bindVideoEvents() {
    if (!this.video) return;
    const { signal } = this._abortController;

    this.video.addEventListener('loadedmetadata', () => {
      if (this._isCleaningUp || !this._currentFile || this._isCustomClock()) return;
      this._syncSubtitleSurface();
      this._renderChapterMarkers();
      this._renderChaptersList();
      this._syncTimelineUI(this.video.currentTime, true);
      this._subtitleManager?.sync(this.video.currentTime);
      this._syncMediaSessionPosition();
    }, { signal });

    this.video.addEventListener('durationchange', () => {
      if (this._isCleaningUp || !this._currentFile || this._isCustomClock()) return;
      this._renderChapterMarkers();
      this._syncTimelineUI(this.video.currentTime, true);
      this._syncMediaSessionPosition();
    }, { signal });

    this.video.addEventListener('play', () => {
      if (this._isCustomClock()) return;
      this._syncPlayPauseUI();
      this._audioDspChain?.resumeIfNeeded?.();
      this._startFrameLoop();
      this._acquireWakeLock();
      this._updateMediaSessionPlaybackState('playing');
      this._scheduleControlsAutoHide();
    }, { signal });

    this.video.addEventListener('playing', () => {
      if (this._isCustomClock()) return;
      this._setBuffering(false);
      this._syncPlayPauseUI();
      this._startFrameLoop();
      this._acquireWakeLock();
      this._updateMediaSessionPlaybackState('playing');
      this._scheduleControlsAutoHide();
    }, { signal });

    this.video.addEventListener('pause', () => {
      if (this._isCustomClock()) return;
      this._setBuffering(false);
      this._stopFrameLoop();
      this._releaseWakeLock();
      this._syncPlayPauseUI();
      this._syncTimelineUI(this.video.currentTime, true);
      this._subtitleManager?.sync(this.video.currentTime);
      this._renderPausedGpuFrame();
      this._saveResumeNow();
      this._updateMediaSessionPlaybackState('paused');
      this._syncMediaSessionPosition();
      this.showControls({ autoHide: false });
    }, { signal });

    this.video.addEventListener('ended', () => {
      if (this._isCustomClock()) return;
      this._handlePlaybackEnded();
    }, { signal });

    this.video.addEventListener('waiting', () => {
      if (this._isCleaningUp || !this._currentFile || this._isCustomClock()) return;
      if (!this.video.paused || this.video.seeking) {
        this._setBuffering(true, 'Buffering…');
      }
    }, { signal });

    this.video.addEventListener('stalled', () => {
      if (this._isCleaningUp || !this._currentFile || this._isCustomClock()) return;
      if (!this.video.paused && this.video.readyState < 3) {
        this._setBuffering(true, 'Buffering…');
      }
    }, { signal });

    this.video.addEventListener('canplay', () => {
      if (this._isCustomClock()) return;
      this._setBuffering(false);
      this._renderPausedGpuFrame();
    }, { signal });

    this.video.addEventListener('canplaythrough', () => {
      if (this._isCustomClock()) return;
      this._setBuffering(false);
    }, { signal });

    this.video.addEventListener('seeking', () => {
      if (this._isCleaningUp || !this._currentFile || this._isCustomClock()) return;
      this._subtitleManager?.notifySeek(this.video.currentTime);
    }, { signal });

    this.video.addEventListener('seeked', () => {
      if (this._isCleaningUp || !this._currentFile || this._isCustomClock()) return;
      if (this.video.readyState >= 3 || this.video.paused) {
        this._setBuffering(false);
      }
      this._subtitleManager?.sync(this.video.currentTime);
      this._renderPausedGpuFrame();
      if (!this._isScrubbing) {
        this._syncTimelineUI(this.video.currentTime, true);
      }
      this._saveResumeNow();
      this._syncMediaSessionPosition();
    }, { signal });

    this.video.addEventListener('progress', () => {
      if (this._isCleaningUp || !this._currentFile || this._isCustomClock()) return;
      this._syncBufferBar(this.video.currentTime, this._getEffectiveDuration());
    }, { signal });

    this.video.addEventListener('timeupdate', () => {
      if (this._isCleaningUp || !this._currentFile || this._frameLoopActive || this._isCustomClock()) return;
      this._subtitleManager?.sync(this.video.currentTime);
      if (!this._isScrubbing) {
        this._syncTimelineUI(this.video.currentTime, false);
      }
    }, { signal });

    this.video.addEventListener('volumechange', () => {
      if (this._isCustomClock()) return;
      this._volume = this.video.volume;
      this._muted = this.video.muted;
      this._syncVolumeUI();
    }, { signal });

    this.video.addEventListener('ratechange', () => {
      if (!this.video || this._isCustomClock()) return;
      this._playbackRate = this.video.playbackRate;
      this._syncSpeedUI(this.video.playbackRate);
      this._syncMediaSessionPosition();
    }, { signal });

    this.video.addEventListener('enterpictureinpicture', () => {
      this.els.pipBtn?.setAttribute('aria-pressed', 'true');
      this.showOsd('Picture-in-Picture');
    }, { signal });

    this.video.addEventListener('leavepictureinpicture', () => {
      this.els.pipBtn?.setAttribute('aria-pressed', 'false');
    }, { signal });

    this.video.addEventListener('webkitbeginfullscreen', () => {
      this._updateFullscreenUI();
    }, { signal });

    this.video.addEventListener('webkitendfullscreen', () => {
      this._updateFullscreenUI();
    }, { signal });

    this.video.addEventListener('error', () => {
      if (this._isCleaningUp || !this._currentFile || this._isCustomClock()) return;
      this._setBuffering(false);
      this._hideLoading();

      const mediaErr = this.video.error;
      if (!mediaErr || mediaErr.code === 1) return;

      const { title, message } = this._describeMediaElementError(mediaErr);
      this.showStatus(title, message, STATUS_LEVEL.ERROR);
    }, { signal });
  }

  // --------------------------------------------------------------------------
  // Primary Control Bar & Overlay Bindings
  // --------------------------------------------------------------------------

  _bindControlEvents() {
    const { signal } = this._abortController;

    const blurOnPointerClick = (el) => {
      if (!el) return;
      el.addEventListener('click', (e) => {
        if (e.detail > 0) el.blur();
      }, { signal });
    };

    if (this.els.prevTrackBtn) {
      this.els.prevTrackBtn.addEventListener('click', () => {
        this.playPrevious().catch(() => {});
      }, { signal });
      blurOnPointerClick(this.els.prevTrackBtn);
    }

    if (this.els.nextTrackBtn) {
      this.els.nextTrackBtn.addEventListener('click', () => {
        this.playNext().catch(() => {});
      }, { signal });
      blurOnPointerClick(this.els.nextTrackBtn);
    }

    if (this.els.playPauseBtn) {
      this.els.playPauseBtn.addEventListener('click', () => {
        this.togglePlayPause({ showCenterOsd: true });
      }, { signal });
      blurOnPointerClick(this.els.playPauseBtn);
    }

    if (this.els.skipBackBtn) {
      this.els.skipBackBtn.addEventListener('click', () => {
        this.seekBy(-10, { showCenterOsd: true });
      }, { signal });
      blurOnPointerClick(this.els.skipBackBtn);
    }

    if (this.els.skipForwardBtn) {
      this.els.skipForwardBtn.addEventListener('click', () => {
        this.seekBy(10, { showCenterOsd: true });
      }, { signal });
      blurOnPointerClick(this.els.skipForwardBtn);
    }

    if (this.els.stepBackBtn) {
      this.els.stepBackBtn.addEventListener('click', () => {
        this.stepFrame(-1).catch(() => {});
      }, { signal });
      blurOnPointerClick(this.els.stepBackBtn);
    }

    if (this.els.stepForwardBtn) {
      this.els.stepForwardBtn.addEventListener('click', () => {
        this.stepFrame(1).catch(() => {});
      }, { signal });
      blurOnPointerClick(this.els.stepForwardBtn);
    }

    if (this.els.muteBtn) {
      this.els.muteBtn.addEventListener('click', () => {
        this.toggleMute();
      }, { signal });
      blurOnPointerClick(this.els.muteBtn);
    }

    if (this.els.volumeSlider) {
      this.els.volumeSlider.addEventListener('input', () => {
        const val = parseFloat(this.els.volumeSlider.value);
        this._audioDspChain?.resumeIfNeeded?.();
        this._setVolume(val, { showOsd: false, save: true });
        if (val === 0) {
          this._muted = true;
          this._applyVolumeToActiveTier(0, true);
          this._preferences.setMuted(true);
          this._syncVolumeUI();
        }
      }, { signal });

      const blurVolume = () => this.els.volumeSlider?.blur();
      this.els.volumeSlider.addEventListener('change', blurVolume, { signal });
      this.els.volumeSlider.addEventListener('pointerup', blurVolume, { signal });
    }

    this._bindProgressEvents(signal);

    if (this.els.speedSelect) {
      this.els.speedSelect.addEventListener('change', () => {
        const rate = parseFloat(this.els.speedSelect.value);
        this.setPlaybackRate(rate, { showOsd: true, save: true });
        this.els.speedSelect?.blur();
      }, { signal });
    }

    if (this.els.subtitleSelect) {
      this.els.subtitleSelect.addEventListener('change', () => {
        const val = this.els.subtitleSelect.value;
        this.els.subtitleSelect?.blur();
        this.selectSubtitleTrack(val === '-1' ? null : val).catch(() => {});
      }, { signal });
    }

    if (this.els.loadSubtitleBtn && this.els.subtitleFileInput) {
      this.els.loadSubtitleBtn.addEventListener('click', () => {
        this.els.subtitleFileInput.click();
      }, { signal });
      blurOnPointerClick(this.els.loadSubtitleBtn);

      this.els.subtitleFileInput.addEventListener('change', async () => {
        const files = Array.from(this.els.subtitleFileInput.files || []);
        this.els.subtitleFileInput.value = '';
        for (let i = 0; i < files.length; i += 1) {
          await this.loadExternalSubtitle(files[i], { activate: i === 0 });
        }
      }, { signal });
    }

    if (this.els.subtitleSettingsBtn) {
      this.els.subtitleSettingsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleInspector('subtitles');
      }, { signal });
      blurOnPointerClick(this.els.subtitleSettingsBtn);
    }

    if (this.els.audioSelect) {
      this.els.audioSelect.addEventListener('change', () => {
        const raw = this.els.audioSelect.value;
        this.els.audioSelect?.blur();
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= 0) {
          this.selectAudioTrack(parsed).catch(() => {});
        }
      }, { signal });
    }

    if (this.els.abLoopBtn) {
      this.els.abLoopBtn.addEventListener('click', () => {
        this.cycleABLoop();
      }, { signal });
      blurOnPointerClick(this.els.abLoopBtn);
    }

    if (this.els.screenshotBtn) {
      this.els.screenshotBtn.addEventListener('click', () => {
        this.captureScreenshot().catch(() => {});
      }, { signal });
      blurOnPointerClick(this.els.screenshotBtn);
    }

    if (this.els.playlistBtn) {
      this.els.playlistBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleInspector('queue');
      }, { signal });
      blurOnPointerClick(this.els.playlistBtn);
    }

    if (this.els.inspectorBtn) {
      this.els.inspectorBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleInspector(this._activeInspectorTab || 'video');
      }, { signal });
      blurOnPointerClick(this.els.inspectorBtn);
    }

    if (this.els.statsBtn) {
      this.els.statsBtn.addEventListener('click', () => {
        this.toggleStatsOverlay();
      }, { signal });
      blurOnPointerClick(this.els.statsBtn);
    }

    if (this.els.statsCloseBtn) {
      this.els.statsCloseBtn.addEventListener('click', () => {
        this.setStatsVisible(false);
      }, { signal });
      blurOnPointerClick(this.els.statsCloseBtn);
    }

    if (this.els.pipBtn) {
      this.els.pipBtn.addEventListener('click', () => {
        this.togglePictureInPicture();
      }, { signal });
      blurOnPointerClick(this.els.pipBtn);
    }

    if (this.els.fullscreenBtn) {
      this.els.fullscreenBtn.addEventListener('click', () => {
        this.toggleFullscreen();
      }, { signal });
      blurOnPointerClick(this.els.fullscreenBtn);
    }

    if (this.els.openNewBtn) {
      this.els.openNewBtn.addEventListener('click', () => {
        this.requestOpenFile();
      }, { signal });
      blurOnPointerClick(this.els.openNewBtn);
    }

    if (this.els.backBtn) {
      this.els.backBtn.addEventListener('click', () => {
        this.goBack();
      }, { signal });
      blurOnPointerClick(this.els.backBtn);
    }

    if (this.els.statusCloseBtn) {
      this.els.statusCloseBtn.addEventListener('click', () => {
        this.hideStatus();
      }, { signal });
      blurOnPointerClick(this.els.statusCloseBtn);
    }

    // Resume Prompt Pill actions
    if (this.els.resumeAcceptBtn) {
      this.els.resumeAcceptBtn.addEventListener('click', () => {
        this._acceptResumePrompt();
      }, { signal });
    }
    if (this.els.resumeRestartBtn) {
      this.els.resumeRestartBtn.addEventListener('click', () => {
        this._restartFromResumePrompt();
      }, { signal });
    }
    if (this.els.resumeDismissBtn) {
      this.els.resumeDismissBtn.addEventListener('click', () => {
        this._hideResumePrompt();
      }, { signal });
    }

    // Up-Next Card actions
    if (this.els.upNextPlayBtn) {
      this.els.upNextPlayBtn.addEventListener('click', () => {
        this._hideUpNextCard();
        this.playNext().catch(() => {});
      }, { signal });
    }
    if (this.els.upNextCancelBtn) {
      this.els.upNextCancelBtn.addEventListener('click', () => {
        this._upNextCancelled = true;
        this._hideUpNextCard();
      }, { signal });
    }

    // Recent History clear button on landing screen
    if (this.els.recentClearBtn) {
      this.els.recentClearBtn.addEventListener('click', async () => {
        await this._storage.clearAll();
        await this.refreshRecentLibrary();
      }, { signal });
    }

    // Keep controls visible while hovering interactive HUD chrome.
    const keepWhileHovering = (el) => {
      if (!el) return;
      el.addEventListener('mouseenter', () => {
        this._isHoveringControls = true;
        this.showControls({ autoHide: false });
      }, { signal });
      el.addEventListener('mouseleave', () => {
        this._isHoveringControls = false;
        this._scheduleControlsAutoHide();
      }, { signal });
    };
    keepWhileHovering(this.els.controls);
    keepWhileHovering(this.els.fileInfo);
    keepWhileHovering(this.els.inspectorDrawer);
    keepWhileHovering(this.els.resumePrompt);
    keepWhileHovering(this.els.upNextCard);
  }

  // --------------------------------------------------------------------------
  // Unified Slide-Over Inspector Drawer Bindings
  // --------------------------------------------------------------------------

  _bindInspectorEvents() {
    const { signal } = this._abortController;

    if (this.els.inspectorCloseBtn) {
      this.els.inspectorCloseBtn.addEventListener('click', () => {
        this._setInspectorOpen(false);
      }, { signal });
    }

    for (const btn of this.els.inspectorTabBtns) {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab;
        if (tab) this.selectInspectorTab(tab);
      }, { signal });
    }

    // Close drawer on outside pointerdown if clicking bare video area (handled smoothly).
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', (e) => {
        if (!this._isInspectorOpen) return;
        const target = e.target;
        if (
          this.els.inspectorDrawer?.contains(target)
          || this.els.inspectorBtn?.contains(target)
          || this.els.playlistBtn?.contains(target)
          || this.els.subtitleSettingsBtn?.contains(target)
        ) {
          return;
        }
        // Only dismiss on mobile or when clicking outside controls
        if (!this.els.controls?.contains(target)) {
          this._setInspectorOpen(false);
        }
      }, { signal });
    }

    // --- Video Tab Controls ---
    if (this.els.engineModeSelect) {
      this.els.engineModeSelect.addEventListener('change', () => {
        const mode = this.els.engineModeSelect.value;
        this.els.engineModeSelect?.blur();
        this.switchEngineMode(mode).catch(() => {});
      }, { signal });
    }

    if (this.els.aspectSelect) {
      this.els.aspectSelect.addEventListener('change', () => {
        const val = this.els.aspectSelect.value;
        this.els.aspectSelect?.blur();
        this._updateVideoFilters({ aspectMode: val });
      }, { signal });
    }

    const bindFilterSlider = (el, key, parseFn = parseFloat) => {
      if (!el) return;
      el.addEventListener('input', () => {
        const val = parseFn(el.value);
        if (Number.isFinite(val)) {
          this._updateVideoFilters({ [key]: val });
        }
      }, { signal });
      const blur = () => el.blur();
      el.addEventListener('change', blur, { signal });
      el.addEventListener('pointerup', blur, { signal });
    };

    bindFilterSlider(this.els.zoomSlider, 'zoom');
    bindFilterSlider(this.els.hdrPeakSlider, 'hdrPeakNits', (v) => parseInt(v, 10));
    bindFilterSlider(this.els.brightnessSlider, 'brightness');
    bindFilterSlider(this.els.contrastSlider, 'contrast');
    bindFilterSlider(this.els.saturationSlider, 'saturation');
    bindFilterSlider(this.els.gammaSlider, 'gamma');
    bindFilterSlider(this.els.hueSlider, 'hue', (v) => parseInt(v, 10));
    bindFilterSlider(this.els.temperatureSlider, 'temperature');
    bindFilterSlider(this.els.sharpenSlider, 'sharpen');

    if (this.els.debandSlider) {
      this.els.debandSlider.addEventListener('input', () => {
        const val = parseFloat(this.els.debandSlider.value);
        this._updateVideoFilters({ deband: val > 0 ? val : false });
      }, { signal });
      this.els.debandSlider.addEventListener('change', () => this.els.debandSlider?.blur(), { signal });
      this.els.debandSlider.addEventListener('pointerup', () => this.els.debandSlider?.blur(), { signal });
    }

    if (this.els.tonemapSelect) {
      this.els.tonemapSelect.addEventListener('change', () => {
        const val = this.els.tonemapSelect.value;
        this.els.tonemapSelect?.blur();
        this._updateVideoFilters({ toneMapMode: val });
      }, { signal });
    }

    if (this.els.rotateBtn) {
      this.els.rotateBtn.addEventListener('click', () => {
        const next = (((this._videoFilters.rotation || 0) + 90) % 360);
        this._updateVideoFilters({ rotation: next });
        this.showOsd(`Rotation ${next}°`);
      }, { signal });
    }

    if (this.els.flipHBtn) {
      this.els.flipHBtn.addEventListener('click', () => {
        this._updateVideoFilters({ flipH: !this._videoFilters.flipH });
      }, { signal });
    }

    if (this.els.flipVBtn) {
      this.els.flipVBtn.addEventListener('click', () => {
        this._updateVideoFilters({ flipV: !this._videoFilters.flipV });
      }, { signal });
    }

    if (this.els.videoFiltersReset) {
      this.els.videoFiltersReset.addEventListener('click', () => {
        this._resetVideoFilters();
      }, { signal });
    }

    // --- Audio Tab Controls ---
    if (this.els.inspectorAudioSelect) {
      this.els.inspectorAudioSelect.addEventListener('change', () => {
        const parsed = Number(this.els.inspectorAudioSelect.value);
        this.els.inspectorAudioSelect?.blur();
        if (Number.isFinite(parsed) && parsed >= 0) {
          this.selectAudioTrack(parsed).catch(() => {});
        }
      }, { signal });
    }

    if (this.els.audioBoostSlider) {
      this.els.audioBoostSlider.addEventListener('input', () => {
        const pct = parseInt(this.els.audioBoostSlider.value, 10);
        this._updateAudioDsp({ boostPercent: clamp(pct, 100, 300) }, { save: true });
      }, { signal });
      this.els.audioBoostSlider.addEventListener('change', () => {
        this.els.audioBoostSlider?.blur();
        this.showOsd(`Audio boost ${this._audioDsp.boostPercent}%`);
      }, { signal });
      this.els.audioBoostSlider.addEventListener('pointerup', () => this.els.audioBoostSlider?.blur(), { signal });
    }

    if (this.els.avSyncSlider) {
      this.els.avSyncSlider.addEventListener('input', () => {
        const ms = parseInt(this.els.avSyncSlider.value, 10);
        this._updateAudioDsp({ avSyncOffsetMs: clamp(ms, -500, 500) }, { save: true });
      }, { signal });
      this.els.avSyncSlider.addEventListener('change', () => {
        this.els.avSyncSlider?.blur();
        this.showOsd(`A/V Sync ${formatDelayMs(this._audioDsp.avSyncOffsetMs)}`);
      }, { signal });
      this.els.avSyncSlider.addEventListener('pointerup', () => this.els.avSyncSlider?.blur(), { signal });
    }

    if (this.els.nightModeToggle) {
      this.els.nightModeToggle.addEventListener('change', () => {
        this._updateAudioDsp({ nightMode: this.els.nightModeToggle.checked }, { save: true });
        this.showOsd(`Night Mode ${this._audioDsp.nightMode ? 'On' : 'Off'}`);
      }, { signal });
    }

    if (this.els.dialogueBoostToggle) {
      this.els.dialogueBoostToggle.addEventListener('change', () => {
        this._updateAudioDsp({ dialogueBoost: this.els.dialogueBoostToggle.checked }, { save: true });
        this.showOsd(`Dialogue Clarity ${this._audioDsp.dialogueBoost ? 'On' : 'Off'}`);
      }, { signal });
    }

    if (this.els.monoDownmixToggle) {
      this.els.monoDownmixToggle.addEventListener('change', () => {
        this._updateAudioDsp({ monoDownmix: this.els.monoDownmixToggle.checked }, { save: true });
        this.showOsd(`Mono Downmix ${this._audioDsp.monoDownmix ? 'On' : 'Off'}`);
      }, { signal });
    }

    if (this.els.eqPresetSelect) {
      this.els.eqPresetSelect.addEventListener('change', () => {
        const preset = this.els.eqPresetSelect.value;
        this.els.eqPresetSelect?.blur();
        const curve = EQ_PRESETS[preset];
        if (curve) {
          this._updateAudioDsp({ eqPreset: preset, eqBands: [...curve] }, { save: true });
          this.showOsd(`EQ: ${preset.charAt(0).toUpperCase() + preset.slice(1)}`);
        }
      }, { signal });
    }

    if (this.els.audioDspReset) {
      this.els.audioDspReset.addEventListener('click', () => {
        this._resetAudioDsp();
      }, { signal });
    }

    // --- Subtitles Tab Controls ---
    if (this.els.inspectorLoadSubtitleBtn && this.els.subtitleFileInput) {
      this.els.inspectorLoadSubtitleBtn.addEventListener('click', () => {
        this.els.subtitleFileInput.click();
      }, { signal });
    }

    if (this.els.subtitleSettingsClose) {
      this.els.subtitleSettingsClose.addEventListener('click', () => {
        this._setInspectorOpen(false);
      }, { signal });
    }

    if (this.els.subtitleSettingsReset) {
      this.els.subtitleSettingsReset.addEventListener('click', () => {
        this._resetSubtitleSettings();
      }, { signal });
    }

    if (this.els.subtitleSizeSlider) {
      this.els.subtitleSizeSlider.addEventListener('input', () => {
        this._applySubtitleScale(parseFloat(this.els.subtitleSizeSlider.value), { save: true });
      }, { signal });
      const blur = () => this.els.subtitleSizeSlider?.blur();
      this.els.subtitleSizeSlider.addEventListener('change', blur, { signal });
      this.els.subtitleSizeSlider.addEventListener('pointerup', blur, { signal });
    }

    if (this.els.subtitlePosSlider) {
      this.els.subtitlePosSlider.addEventListener('input', () => {
        this._applySubtitlePosition(parseFloat(this.els.subtitlePosSlider.value), { save: true });
      }, { signal });
      const blur = () => this.els.subtitlePosSlider?.blur();
      this.els.subtitlePosSlider.addEventListener('change', blur, { signal });
      this.els.subtitlePosSlider.addEventListener('pointerup', blur, { signal });
    }

    if (this.els.subtitleDelaySlider) {
      this.els.subtitleDelaySlider.addEventListener('input', () => {
        this._applySubtitleDelay(parseInt(this.els.subtitleDelaySlider.value, 10), { save: true, sync: true });
      }, { signal });
      this.els.subtitleDelaySlider.addEventListener('change', () => {
        this.els.subtitleDelaySlider?.blur();
        this.showOsd(`Subtitle delay ${formatDelayMs(this._preferences.getSubtitleDelayMs())}`);
      }, { signal });
      this.els.subtitleDelaySlider.addEventListener('pointerup', () => this.els.subtitleDelaySlider?.blur(), { signal });
    }

    // --- Queue & Chapters Tab Controls ---
    if (this.els.playlistAddFilesBtn) {
      this.els.playlistAddFilesBtn.addEventListener('click', () => {
        this.requestOpenFile({ append: true });
      }, { signal });
    }

    if (this.els.playlistAddFolderBtn) {
      this.els.playlistAddFolderBtn.addEventListener('click', () => {
        this.requestOpenFolder({ append: true });
      }, { signal });
    }

    if (this.els.playlistShuffleBtn) {
      this.els.playlistShuffleBtn.addEventListener('click', () => {
        const shuffled = this._playlist.toggleShuffle();
        safeWriteJson(STORAGE_KEYS.PLAYLIST_SHUFFLE, shuffled);
        this.showOsd(`Shuffle ${shuffled ? 'On' : 'Off'}`);
      }, { signal });
    }

    if (this.els.playlistRepeatBtn) {
      this.els.playlistRepeatBtn.addEventListener('click', () => {
        const mode = this._playlist.cycleRepeatMode();
        safeWriteJson(STORAGE_KEYS.PLAYLIST_LOOP, mode);
        const labels = { off: 'Off', all: 'All', one: 'One' };
        this.showOsd(`Repeat: ${labels[mode] || 'Off'}`);
      }, { signal });
    }
  }

  toggleInspector(tab) {
    if (this._isInspectorOpen && (!tab || tab === this._activeInspectorTab)) {
      this._setInspectorOpen(false);
      return;
    }
    if (tab) {
      this.selectInspectorTab(tab);
    }
    this._setInspectorOpen(true);
  }

  selectInspectorTab(tab) {
    if (!this.els.inspectorPanels[tab]) return;
    this._activeInspectorTab = tab;

    for (const btn of this.els.inspectorTabBtns) {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }

    for (const [key, panel] of Object.entries(this.els.inspectorPanels)) {
      if (!panel) continue;
      const active = key === tab;
      panel.classList.toggle('hidden', !active);
      panel.classList.toggle('active', active);
    }

    if (tab === 'queue') {
      this._renderChaptersList();
      this._renderPlaylistUI();
    } else if (tab === 'subtitles') {
      this._renderInspectorSubtitleList();
    }
  }

  _setInspectorOpen(open) {
    this._isInspectorOpen = Boolean(open);
    this.els.inspectorDrawer?.classList.toggle('hidden', !this._isInspectorOpen);
    this.els.inspectorDrawer?.setAttribute('aria-hidden', this._isInspectorOpen ? 'false' : 'true');
    this.els.playerContainer?.classList.toggle('inspector-open', this._isInspectorOpen);

    const expandedStr = this._isInspectorOpen ? 'true' : 'false';
    this.els.inspectorBtn?.setAttribute('aria-expanded', expandedStr);
    this.els.playlistBtn?.setAttribute(
      'aria-expanded',
      this._isInspectorOpen && this._activeInspectorTab === 'queue' ? 'true' : 'false',
    );
    this.els.subtitleSettingsBtn?.setAttribute(
      'aria-expanded',
      this._isInspectorOpen && this._activeInspectorTab === 'subtitles' ? 'true' : 'false',
    );

    if (this._isInspectorOpen) {
      this.showControls({ autoHide: false });
      if (this._activeInspectorTab === 'queue') {
        this._renderChaptersList();
        this._renderPlaylistUI();
      } else if (this._activeInspectorTab === 'subtitles') {
        this._renderInspectorSubtitleList();
      }
    } else {
      this._scheduleControlsAutoHide();
    }
  }

  // --------------------------------------------------------------------------
  // Video Filters, Audio DSP & Engine Mode Switching
  // --------------------------------------------------------------------------

  _updateVideoFilters(patch, { save = true } = {}) {
    this._videoFilters = createDefaultVideoFilters({
      ...this._videoFilters,
      ...patch,
    });

    if (save) {
      safeWriteJson(STORAGE_KEYS.VIDEO_FILTERS, this._videoFilters);
    }

    this._syncVideoFilterUI();
    this._syncGpuOverlayState().catch(() => {});

    if (this._isStatsVisible) {
      this._renderStatsIfDue(true);
    }
  }

  _resetVideoFilters() {
    this._videoFilters = createDefaultVideoFilters();
    safeWriteJson(STORAGE_KEYS.VIDEO_FILTERS, this._videoFilters);
    this._syncVideoFilterUI();
    this._syncGpuOverlayState().catch(() => {});
    this.showOsd('Video shaders reset');
  }

  _syncVideoFilterUI() {
    const f = this._videoFilters;
    if (this.els.aspectSelect) this.els.aspectSelect.value = f.aspectMode || ASPECT_MODE.AUTO;
    if (this.els.zoomSlider) this.els.zoomSlider.value = String(f.zoom);
    if (this.els.zoomValue) this.els.zoomValue.textContent = `${Math.round(f.zoom * 100)}%`;

    if (this.els.flipHBtn) {
      this.els.flipHBtn.setAttribute('aria-pressed', f.flipH ? 'true' : 'false');
    }
    if (this.els.flipVBtn) {
      this.els.flipVBtn.setAttribute('aria-pressed', f.flipV ? 'true' : 'false');
    }
    if (this.els.rotateBtn) {
      this.els.rotateBtn.classList.toggle('active', Boolean(f.rotation));
      this.els.rotateBtn.textContent = f.rotation ? `Rotate ${f.rotation}°` : 'Rotate 90°';
    }

    if (this.els.tonemapSelect) this.els.tonemapSelect.value = f.toneMapMode || TONE_MAP_MODE.AUTO;
    if (this.els.hdrPeakSlider) this.els.hdrPeakSlider.value = String(f.hdrPeakNits);
    if (this.els.hdrPeakValue) this.els.hdrPeakValue.textContent = `${Math.round(f.hdrPeakNits)} nits`;

    if (this.els.brightnessSlider) this.els.brightnessSlider.value = String(f.brightness);
    if (this.els.brightnessValue) {
      const pct = Math.round(f.brightness * 100);
      this.els.brightnessValue.textContent = pct > 0 ? `+${pct}%` : `${pct}%`;
    }
    if (this.els.contrastSlider) this.els.contrastSlider.value = String(f.contrast);
    if (this.els.contrastValue) this.els.contrastValue.textContent = `${Math.round(f.contrast * 100)}%`;
    if (this.els.saturationSlider) this.els.saturationSlider.value = String(f.saturation);
    if (this.els.saturationValue) this.els.saturationValue.textContent = `${Math.round(f.saturation * 100)}%`;
    if (this.els.gammaSlider) this.els.gammaSlider.value = String(f.gamma);
    if (this.els.gammaValue) this.els.gammaValue.textContent = Number(f.gamma).toFixed(2);
    if (this.els.hueSlider) this.els.hueSlider.value = String(f.hue);
    if (this.els.hueValue) this.els.hueValue.textContent = `${Math.round(f.hue)}°`;
    if (this.els.temperatureSlider) this.els.temperatureSlider.value = String(f.temperature);
    if (this.els.temperatureValue) {
      const t = Math.round(f.temperature * 100);
      this.els.temperatureValue.textContent = t > 0 ? `+${t}` : String(t);
    }
    if (this.els.sharpenSlider) this.els.sharpenSlider.value = String(f.sharpen);
    if (this.els.sharpenValue) this.els.sharpenValue.textContent = `${Math.round(f.sharpen * 100)}%`;

    const debandVal = typeof f.deband === 'number' ? f.deband : (f.deband ? 1 : 0);
    if (this.els.debandSlider) this.els.debandSlider.value = String(debandVal);
    if (this.els.debandValue) {
      this.els.debandValue.textContent = debandVal > 0 ? `${Math.round(debandVal * 100)}%` : 'Off';
    }
  }

  _updateAudioDsp(patch, { save = true } = {}) {
    this._audioDsp = createDefaultAudioDsp({
      ...this._audioDsp,
      ...patch,
    });

    if (save) {
      safeWriteJson(STORAGE_KEYS.AUDIO_DSP, this._audioDsp);
      this._preferences.setAudioBoost(this._audioDsp.boostPercent);
    }

    this._syncAudioDspUI();
    this._applyAudioDspToActiveTier();
    this._syncAudioPipelineBadge();

    if (this._isStatsVisible) {
      this._renderStatsIfDue(true);
    }
  }

  _applyAudioDspToActiveTier() {
    if (this._isCustomClock()) {
      try {
        this._engine?.setAudioDsp?.(this._audioDsp);
      } catch {
        // Ignore if engine does not support live DSP.
      }
      return;
    }

    if (this._audioDspChain) {
      try {
        this._audioDspChain.setDsp(this._audioDsp);
        if (!isAudioDspNeutral(this._audioDsp)) {
          this._audioDspChain.resumeIfNeeded?.();
        }
      } catch {
        // Ignore unsupported WebAudio errors gracefully.
      }
      return;
    }

    if (!isAudioDspNeutral(this._audioDsp)) {
      this._ensureAudioDspChain()
        .then((chain) => {
          if (!chain || this._destroyed || this._isCustomClock()) return;
          try {
            chain.setDsp(this._audioDsp);
            if (!isAudioDspNeutral(this._audioDsp)) {
              chain.resumeIfNeeded?.();
            }
            this._syncAudioPipelineBadge();
            if (this._isStatsVisible) this._renderStatsIfDue(true);
          } catch {
            // Ignore unsupported WebAudio errors gracefully.
          }
        })
        .catch(() => {});
    }
  }

  _resetAudioDsp() {
    this._audioDsp = createDefaultAudioDsp();
    safeWriteJson(STORAGE_KEYS.AUDIO_DSP, this._audioDsp);
    this._preferences.setAudioBoost(DEFAULT_AUDIO_DSP.boostPercent);
    this._syncAudioDspUI();
    this._applyAudioDspToActiveTier();
    this._syncAudioPipelineBadge();
    this.showOsd('Audio DSP reset');
  }

  _syncAudioDspUI() {
    const d = this._audioDsp;
    if (this.els.audioBoostSlider) this.els.audioBoostSlider.value = String(d.boostPercent);
    if (this.els.audioBoostValue) this.els.audioBoostValue.textContent = `${Math.round(d.boostPercent)}%`;
    if (this.els.avSyncSlider) this.els.avSyncSlider.value = String(d.avSyncOffsetMs);
    if (this.els.avSyncValue) this.els.avSyncValue.textContent = formatDelayMs(d.avSyncOffsetMs);
    if (this.els.nightModeToggle) this.els.nightModeToggle.checked = Boolean(d.nightMode);
    if (this.els.dialogueBoostToggle) this.els.dialogueBoostToggle.checked = Boolean(d.dialogueBoost);
    if (this.els.monoDownmixToggle) this.els.monoDownmixToggle.checked = Boolean(d.monoDownmix);
    if (this.els.eqPresetSelect) this.els.eqPresetSelect.value = d.eqPreset || 'flat';

    for (let i = 0; i < this._eqSliders.length; i += 1) {
      const val = Number.isFinite(d.eqBands?.[i]) ? d.eqBands[i] : 0;
      this._eqSliders[i].value = String(val);
      if (this._eqValueLabels[i]) {
        this._eqValueLabels[i].textContent = val > 0 ? `+${val}` : String(val);
      }
    }
  }

  _syncAudioPipelineBadge() {
    if (!this.els.audioPipelineBadge) return;
    if (this._isCustomClock()) {
      this.els.audioPipelineBadge.textContent = 'AudioWorklet PCM';
    } else if (this._audioDspChain?.isAttached?.()) {
      this.els.audioPipelineBadge.textContent = 'WebAudio DSP';
    } else {
      this.els.audioPipelineBadge.textContent = 'Native Direct';
    }
  }

  async switchEngineMode(mode) {
    const valid = ['auto', 'native', 'webcodecs', 'wasm'];
    const targetMode = valid.includes(mode) ? mode : 'auto';
    this._preferredEngine = targetMode;

    if (this.els.engineModeSelect) {
      this.els.engineModeSelect.value = targetMode;
    }

    if (!this._currentFile || !this._engine || this._isSwitchingEngine) return;

    const loadId = this._activeLoadId;
    this._isSwitchingEngine = true;
    this._setBuffering(true, 'Switching engine…');

    // Cancel any active rVFC / rAF frame loop BEFORE tearing down/swapping tiers so
    // an abandoned Tier 0/1 rVFC callback can never deadlock `_frameLoopActive`!
    this._stopFrameLoop();

    try {
      if (targetMode === 'webcodecs' || targetMode === 'wasm') {
        await this._ensureGpuRendererReady();
        if (this._gpuRenderer && typeof this._engine.setGpuRenderer === 'function') {
          this._engine.setGpuRenderer(this._gpuRenderer);
        }
      }

      if (typeof this._engine.switchEngineMode === 'function') {
        const res = await this._engine.switchEngineMode(targetMode);
        if (!this._isCurrentLoad(loadId)) return;

        if (res?.plan) this._currentPlan = res.plan;
        if (res?.probe) this._currentProbe = res.probe;

        await this._syncGpuOverlayState();
        await this._syncSubtitleSurface({ reselectAssIfModeChanged: true });
        if (!this._isCurrentLoad(loadId)) return;
        this._applyVolumeToActiveTier(this._volume, this._muted);
        this._applyRateToActiveTier(this._playbackRate);
        this._applyAudioDspToActiveTier();
        this._syncAudioPipelineBadge();
        this._syncFileMetaBadge();
        this._customClockPlaying = this._isCustomClock() ? !this._isPaused() : false;
        this._syncPlayPauseUI();
        this._stopFrameLoop();
        if (!this._isPaused()) {
          this._startFrameLoop();
        }
        const labels = {
          auto: 'Auto',
          native: 'Native / MSE',
          webcodecs: 'WebCodecs GPU',
          wasm: 'WASM Software',
        };
        this.showOsd(`Engine: ${labels[targetMode] || targetMode}`);
      } else {
        // Fallback: reload file at current timestamp with preferredEngine.
        const pos = this._getCurrentTime();
        await this.loadFile(this._currentFile, {
          preferredEngine: targetMode,
          startTime: pos,
          fromPlaylist: true,
          skipResumePrompt: true,
        });
      }
    } catch (err) {
      if (this._isCurrentLoad(loadId)) {
        this.showStatus(
          'Engine Switch Unavailable',
          err?.message || `Unable to switch playback to "${targetMode}" mode.`,
          STATUS_LEVEL.WARNING,
          { autoHideMs: 5000 },
        );
      }
    } finally {
      this._isSwitchingEngine = false;
      if (this._isCurrentLoad(loadId)) {
        this._setBuffering(false);
        if (this._isStatsVisible) this._renderStatsIfDue(true);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Progress Bar Scrubbing, Hover Preview, Chapters & A–B Loop
  // --------------------------------------------------------------------------

  _bindProgressEvents(signal) {
    const { progressContainer, progressBar } = this.els;
    if (!progressContainer || !progressBar) return;

    const startScrub = () => {
      if (!this._currentFile) return;
      this._isScrubbing = true;
      progressContainer.classList.add('scrubbing');
      this.showControls({ autoHide: false });
    };

    const commitScrub = () => {
      if (!this._isScrubbing) return;
      if (this._scrubSeekTimer !== null) {
        clearTimeout(this._scrubSeekTimer);
        this._scrubSeekTimer = null;
      }

      const duration = this._getEffectiveDuration();
      const target = duration > 0 ? clamp(parseFloat(progressBar.value), 0, duration) : 0;
      this._isScrubbing = false;
      progressContainer.classList.remove('scrubbing');

      if (duration > 0) {
        this.seekTo(target, { exact: true, showOsd: false });
      }

      if (!this._isHoveringProgress) {
        this._hideScrubPreview();
      }
      this._scheduleControlsAutoHide();
    };

    progressBar.addEventListener('pointerdown', startScrub, { signal });
    progressBar.addEventListener('touchstart', startScrub, { passive: true, signal });

    progressBar.addEventListener('input', () => {
      const duration = this._getEffectiveDuration();
      if (duration <= 0) return;

      if (!this._isScrubbing) {
        this._isScrubbing = true;
        progressContainer.classList.add('scrubbing');
      }

      const target = clamp(parseFloat(progressBar.value), 0, duration);
      this._scrubTargetTime = target;

      const ratio = clamp(target / duration, 0, 1);
      if (this.els.progressFill) {
        this.els.progressFill.style.transform = `scaleX(${ratio})`;
      }
      const formatted = formatTime(target);
      if (formatted !== this._lastRenderedTimeText) {
        this._lastRenderedTimeText = formatted;
        if (this.els.currentTime) this.els.currentTime.textContent = formatted;
      }
      progressBar.setAttribute('aria-valuenow', String(Math.round(target)));

      const rect = progressContainer.getBoundingClientRect();
      if (rect.width > 0) {
        this._updateScrubPreviewAt(ratio * rect.width, rect.width, target);
      }

      const tier = this._currentPlan?.tier || this._engine?.getCurrentTier?.();
      if (tier === PLAYBACK_TIER.DIRECT && !this._isCustomClock()) {
        const now = performance.now();
        const elapsed = now - this._lastScrubSeekAt;
        if (elapsed >= DIRECT_SCRUB_THROTTLE_MS) {
          this._lastScrubSeekAt = now;
          this._applyVideoTime(target, { fast: true });
        } else if (this._scrubSeekTimer === null) {
          this._scrubSeekTimer = setTimeout(() => {
            this._scrubSeekTimer = null;
            if (!this._isScrubbing) return;
            this._lastScrubSeekAt = performance.now();
            this._applyVideoTime(this._scrubTargetTime, { fast: true });
          }, DIRECT_SCRUB_THROTTLE_MS - elapsed);
        }
      }
    }, { signal });

    progressBar.addEventListener('change', () => {
      commitScrub();
      progressBar.blur();
    }, { signal });

    progressBar.addEventListener('pointerup', () => {
      if (this._isScrubbing) commitScrub();
      progressBar.blur();
    }, { signal });

    progressBar.addEventListener('pointercancel', () => {
      if (this._isScrubbing) commitScrub();
    }, { signal });

    progressContainer.addEventListener('pointerenter', () => {
      this._isHoveringProgress = true;
    }, { signal });

    progressContainer.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch' && !this._isScrubbing) return;
      const duration = this._getEffectiveDuration();
      if (duration <= 0) return;

      const rect = progressContainer.getBoundingClientRect();
      if (rect.width <= 0) return;

      const offsetX = clamp(e.clientX - rect.left, 0, rect.width);
      const hoverTime = (offsetX / rect.width) * duration;
      this._isHoveringProgress = true;
      this._updateScrubPreviewAt(offsetX, rect.width, hoverTime);
    }, { signal });

    progressContainer.addEventListener('pointerleave', () => {
      this._isHoveringProgress = false;
      if (!this._isScrubbing) {
        this._hideScrubPreview();
      }
    }, { signal });
  }

  _updateScrubPreviewAt(offsetX, containerWidth, timeSeconds) {
    const { scrubPreview, scrubTime, scrubChapter, scrubThumbnail } = this.els;
    if (!scrubPreview) return;

    scrubPreview.classList.remove('hidden');

    if (scrubTime) {
      scrubTime.textContent = formatTime(timeSeconds);
    }

    if (scrubChapter) {
      const chapter = findActiveChapter(this._chapters, timeSeconds);
      scrubChapter.textContent = chapter?.title || '';
    }

    const previewWidth = scrubPreview.offsetWidth || 184;
    const half = previewWidth / 2;
    const clampedLeft = containerWidth > previewWidth
      ? clamp(offsetX, half, containerWidth - half)
      : containerWidth / 2;
    scrubPreview.style.left = `${clampedLeft}px`;

    if (scrubThumbnail && this._thumbnailService) {
      if (this._thumbDebounceTimer !== null) {
        clearTimeout(this._thumbDebounceTimer);
      }
      const reqId = ++this._thumbnailRequestSeq;
      const loadId = this._activeLoadId;

      this._thumbDebounceTimer = setTimeout(async () => {
        this._thumbDebounceTimer = null;
        if (!this._isCurrentLoad(loadId) || reqId !== this._thumbnailRequestSeq) return;
        if (!this._isHoveringProgress && !this._isScrubbing) return;

        try {
          const drawn = await this._thumbnailService.renderToCanvas(scrubThumbnail, timeSeconds);
          if (
            !this._isCurrentLoad(loadId)
            || reqId !== this._thumbnailRequestSeq
            || (!this._isHoveringProgress && !this._isScrubbing)
          ) {
            return;
          }
          scrubThumbnail.classList.toggle('hidden', !drawn);

          const updatedWidth = scrubPreview.offsetWidth || 184;
          const updatedHalf = updatedWidth / 2;
          const updatedLeft = containerWidth > updatedWidth
            ? clamp(offsetX, updatedHalf, containerWidth - updatedHalf)
            : containerWidth / 2;
          scrubPreview.style.left = `${updatedLeft}px`;
        } catch {
          scrubThumbnail.classList.add('hidden');
        }
      }, THUMBNAIL_DEBOUNCE_MS);
    }
  }

  _hideScrubPreview() {
    if (this._thumbDebounceTimer !== null) {
      clearTimeout(this._thumbDebounceTimer);
      this._thumbDebounceTimer = null;
    }
    ++this._thumbnailRequestSeq;
    this.els.scrubPreview?.classList.add('hidden');
    this.els.scrubThumbnail?.classList.add('hidden');
    if (this.els.scrubChapter) {
      this.els.scrubChapter.textContent = '';
    }
  }

  _renderChapterMarkers() {
    const host = this.els.chapterMarkers;
    if (!host) return;
    host.replaceChildren();

    const duration = this._getEffectiveDuration();
    if (duration <= 0 || this._chapters.length === 0) return;

    const frag = document.createDocumentFragment();
    for (const chapter of this._chapters) {
      if (!chapter || !Number.isFinite(chapter.startTime)) continue;
      if (chapter.startTime <= 0 || chapter.startTime >= duration) continue;
      const marker = document.createElement('div');
      marker.className = 'chapter-marker';
      marker.style.left = `${(chapter.startTime / duration) * 100}%`;
      if (chapter.title) marker.dataset.title = chapter.title;
      frag.appendChild(marker);
    }
    host.appendChild(frag);
  }

  _renderChaptersList() {
    const host = this.els.chaptersList;
    if (!host || typeof document === 'undefined') return;
    host.replaceChildren();

    if (this._chapters.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'inspector-empty';
      empty.textContent = 'No chapters in this file';
      host.appendChild(empty);
      return;
    }

    const activeCh = findActiveChapter(this._chapters, this._getCurrentTime());
    const frag = document.createDocumentFragment();

    for (let i = 0; i < this._chapters.length; i += 1) {
      const ch = this._chapters[i];
      if (!ch || !Number.isFinite(ch.startTime)) continue;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'inspector-list-item';
      btn.dataset.startTime = String(ch.startTime);
      if (activeCh && activeCh.startTime === ch.startTime) {
        btn.classList.add('active');
      }

      const main = document.createElement('span');
      main.className = 'list-item-main';
      const idxEl = document.createElement('span');
      idxEl.className = 'list-item-index';
      idxEl.textContent = String(i + 1);
      const titleEl = document.createElement('span');
      titleEl.className = 'list-item-title';
      titleEl.textContent = ch.title || `Chapter ${i + 1}`;
      main.append(idxEl, titleEl);

      const timeEl = document.createElement('span');
      timeEl.className = 'list-item-meta';
      timeEl.textContent = formatTime(ch.startTime);

      btn.append(main, timeEl);
      btn.addEventListener('click', () => {
        this.seekTo(ch.startTime, {
          exact: true,
          showOsd: true,
          osdText: ch.title || formatTime(ch.startTime),
        });
      });

      frag.appendChild(btn);
    }

    host.appendChild(frag);
  }

  _highlightActiveChapter(activeStart) {
    const host = this.els.chaptersList;
    if (!host) return;
    for (const child of host.children) {
      const start = Number(child.dataset?.startTime);
      child.classList.toggle('active', activeStart !== null && start === activeStart);
    }
  }

  // --- A–B Loop ---

  cycleABLoop() {
    if (!this._currentFile) return;
    const duration = this._getEffectiveDuration();
    if (duration <= 0) return;

    const now = clamp(this._getCurrentTime(), 0, duration);

    if (this._loopA === null) {
      this._loopA = now;
      this._loopB = null;
      this._abLoopPendingUntil = 0;
      this._syncABLoopUI();
      this._renderABLoopBar();
      this.showOsd(`Loop A set (${formatTime(now)})`);
      this._showCenterOsd('loop', 'Loop A');
      return;
    }

    if (this._loopB === null) {
      if (Math.abs(now - this._loopA) < 0.2) {
        this._loopA = null;
        this._loopB = null;
        this._abLoopPendingUntil = 0;
        this._syncABLoopUI();
        this._renderABLoopBar();
        this.showOsd('A–B Loop cleared');
        return;
      }
      if (now < this._loopA) {
        this._loopB = this._loopA;
        this._loopA = now;
      } else {
        this._loopB = now;
      }
      this._abLoopPendingUntil = performance.now() + 250;
      this._syncABLoopUI();
      this._renderABLoopBar();
      this.showOsd(`Loop A–B (${formatTime(this._loopA)} → ${formatTime(this._loopB)})`, 1800);
      this._showCenterOsd('loop', 'A–B');
      this.seekTo(this._loopA, { exact: true, showOsd: false });
      return;
    }

    this._loopA = null;
    this._loopB = null;
    this._abLoopPendingUntil = 0;
    this._syncABLoopUI();
    this._renderABLoopBar();
    this.showOsd('A–B Loop cleared');
  }

  _syncABLoopUI() {
    const btn = this.els.abLoopBtn;
    if (!btn) return;
    const label = btn.querySelector('.ab-loop-label');
    if (this._loopA !== null && this._loopB !== null) {
      btn.setAttribute('aria-pressed', 'true');
      btn.title = `Clear A-B Loop (${formatTime(this._loopA)}–${formatTime(this._loopB)})`;
      if (label) label.textContent = 'A-B';
    } else if (this._loopA !== null) {
      btn.setAttribute('aria-pressed', 'true');
      btn.title = `Set Loop B (A = ${formatTime(this._loopA)})`;
      if (label) label.textContent = 'A…';
    } else {
      btn.setAttribute('aria-pressed', 'false');
      btn.title = 'A-B Loop (Shift+L)';
      if (label) label.textContent = 'A-B';
    }
  }

  _renderABLoopBar() {
    const el = this.els.abLoopRange;
    if (!el) return;
    const duration = this._getEffectiveDuration();
    if (duration <= 0 || this._loopA === null || this._loopB === null) {
      el.classList.add('hidden');
      return;
    }
    const leftPct = clamp((this._loopA / duration) * 100, 0, 100);
    const widthPct = clamp(((this._loopB - this._loopA) / duration) * 100, 0.4, 100 - leftPct);
    el.style.left = `${leftPct}%`;
    el.style.width = `${widthPct}%`;
    el.classList.remove('hidden');
  }

  // --------------------------------------------------------------------------
  // Frame-Accurate Stepping & Composited PNG Screenshot
  // --------------------------------------------------------------------------

  async stepFrame(direction) {
    if (!this._currentFile || this._isSteppingFrame) return;
    const dir = direction < 0 ? -1 : 1;
    this._isSteppingFrame = true;

    try {
      if (typeof this._engine?.stepFrame === 'function') {
        await this._engine.stepFrame(dir);
      } else if (this.video) {
        if (!this.video.paused) this.video.pause();
        const vTrack = this._currentProbe?.videoTracks?.[0];
        const fps = Number.isFinite(vTrack?.fps) && vTrack.fps > 1 ? vTrack.fps : 24;
        const delta = dir / fps;
        const duration = this._getEffectiveDuration();
        const target = clamp((this.video.currentTime || 0) + delta, 0, duration || Infinity);
        this.video.currentTime = target;
      }

      const t = this._getCurrentTime();
      this._syncPlayPauseUI();
      this._syncTimelineUI(t, true);
      this._subtitleManager?.sync(t);
      this._renderPausedGpuFrame();
      this._showCenterOsd(dir > 0 ? 'frame-forward' : 'frame-back', dir > 0 ? '+1f' : '-1f');
      this.showOsd(`Frame ${dir > 0 ? '+1' : '-1'} (${formatTime(t)})`, 900);
    } catch {
      // Ignore step failures near start/end boundaries.
    } finally {
      this._isSteppingFrame = false;
    }
  }

  async captureScreenshot() {
    if (!this._currentFile || typeof document === 'undefined') return null;

    const subtitlesCanvases = [];
    if (this.els.pgsCanvas && !this.els.pgsCanvas.classList.contains('hidden')) {
      subtitlesCanvases.push(this.els.pgsCanvas);
    }
    if (this.els.assCanvas && !this.els.assCanvas.classList.contains('hidden')) {
      subtitlesCanvases.push(this.els.assCanvas);
    }
    // Also detect any JASSUB-injected canvas inside `.video-wrapper`.
    if (this.els.videoWrapper) {
      for (const c of this.els.videoWrapper.querySelectorAll('canvas')) {
        if (
          c !== this.els.gpuCanvas
          && c !== this.els.pgsCanvas
          && c !== this.els.assCanvas
          && !c.classList.contains('hidden')
          && c.width > 0
          && c.height > 0
        ) {
          subtitlesCanvases.push(c);
        }
      }
    }

    const textOverlay = this.els.subtitleOverlay?.childElementCount
      ? this.els.subtitleOverlay
      : null;

    let result = null;
    try {
      if (
        this._gpuRenderer
        && this._gpuInitialized
        && (this._isCustomClock() || this._gpuOverlayActive)
        && typeof this._gpuRenderer.captureScreenshot === 'function'
      ) {
        result = await this._gpuRenderer.captureScreenshot({
          video: this._isCustomClock() ? null : this.video,
          subtitlesCanvases,
          textOverlay,
        });
      } else {
        result = await this._captureFallback2dScreenshot(subtitlesCanvases, textOverlay);
      }
    } catch {
      result = await this._captureFallback2dScreenshot(subtitlesCanvases, textOverlay);
    }

    if (!result?.blob) {
      this.showOsd('Screenshot unavailable');
      return null;
    }

    const fileName = `${sanitizeFilename(this._currentFile.name)}_${formatTimestampForFilename(this._getCurrentTime())}.png`;
    const url = URL.createObjectURL(result.blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    this._showCenterOsd('screenshot', 'Saved PNG');
    this.showOsd(`Screenshot saved (${result.width}×${result.height})`, 1600);
    return result;
  }

  async _captureFallback2dScreenshot(subtitlesCanvases, textOverlay) {
    const source = this._isCustomClock() ? this.els.gpuCanvas : this.video;
    if (!source) return null;

    const width = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const height = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    if (!width || !height) return null;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(source, 0, 0, width, height);

    for (const subCanvas of subtitlesCanvases) {
      try {
        ctx.drawImage(subCanvas, 0, 0, width, height);
      } catch {
        // Ignore tainted/unready subtitle canvas.
      }
    }

    if (textOverlay) {
      const lines = Array.from(textOverlay.querySelectorAll('.subtitle-text'))
        .map((el) => el.textContent?.trim())
        .filter(Boolean);
      if (lines.length > 0) {
        const fontSize = Math.max(20, Math.round(height * 0.042));
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        let y = Math.round(height * 0.91);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const text = lines[i];
          const metrics = ctx.measureText(text);
          const padX = Math.round(fontSize * 0.45);
          const padY = Math.round(fontSize * 0.22);
          ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
          ctx.fillRect(
            width / 2 - metrics.width / 2 - padX,
            y - fontSize - padY,
            metrics.width + padX * 2,
            fontSize + padY * 2,
          );
          ctx.fillStyle = '#ffffff';
          ctx.fillText(text, width / 2, y);
          y -= Math.round(fontSize * 1.45);
        }
      }
    }

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    return blob ? { blob, width, height } : null;
  }

  _captureResumeThumbnail() {
    if (typeof document === 'undefined') return;
    const source = (this._isCustomClock() || this._gpuOverlayActive) && this.els.gpuCanvas
      ? this.els.gpuCanvas
      : this.video;
    if (!source) return;

    const srcW = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const srcH = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    if (!srcW || !srcH) return;

    try {
      const w = 320;
      const h = Math.max(90, Math.round((srcH / srcW) * w));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(source, 0, 0, w, h);
      const dataUrl = c.toDataURL('image/jpeg', 0.72);
      if (dataUrl && dataUrl.startsWith('data:image/')) {
        this._currentThumbDataUrl = dataUrl;
      }
    } catch {
      // Ignore canvas readback restriction if any.
    }
  }

  // --------------------------------------------------------------------------
  // Resume Prompt Pill, Recent Playback Library & Up-Next Card
  // --------------------------------------------------------------------------

  _showResumePrompt(record) {
    if (!this.els.resumePrompt || !record) return;
    this._pendingResumeRecord = record;

    if (this.els.resumePromptText) {
      this.els.resumePromptText.textContent = `Resume from ${formatTime(record.position)}?`;
    }
    this.els.resumePrompt.classList.remove('hidden');

    if (this._resumePromptTimer !== null) {
      clearTimeout(this._resumePromptTimer);
    }
    this._resumePromptTimer = setTimeout(() => {
      this._resumePromptTimer = null;
      this._hideResumePrompt();
    }, RESUME_PROMPT_TIMEOUT_MS);
  }

  _hideResumePrompt() {
    if (this._resumePromptTimer !== null) {
      clearTimeout(this._resumePromptTimer);
      this._resumePromptTimer = null;
    }
    this._pendingResumeRecord = null;
    this.els.resumePrompt?.classList.add('hidden');
  }

  _acceptResumePrompt() {
    const rec = this._pendingResumeRecord;
    this._hideResumePrompt();
    if (!rec || !this._currentFile) return;

    const duration = this._getEffectiveDuration();
    const target = duration > 0
      ? clamp(rec.position, 0, Math.max(0, duration - 2))
      : rec.position;

    this.seekTo(target, { exact: true, showOsd: true, osdText: `Resumed at ${formatTime(target)}` });

    if (Number.isFinite(rec.subtitleDelayMs) && rec.subtitleDelayMs !== 0) {
      this._applySubtitleDelay(rec.subtitleDelayMs, { save: true, sync: true });
    }
    if (
      rec.audioTrackId !== null
      && rec.audioTrackId !== undefined
      && rec.audioTrackId !== this._activeAudioTrackId
      && (this._currentProbe?.audioTracks || []).some((t) => t.id === rec.audioTrackId)
    ) {
      this.selectAudioTrack(rec.audioTrackId).catch(() => {});
    }
    if (
      rec.subtitleTrackId
      && rec.subtitleTrackId !== '-1'
      && rec.subtitleTrackId !== this._activeSubtitleTrackId
      && this._getAllSubtitleTracks().some((t) => t.id === rec.subtitleTrackId)
    ) {
      this.selectSubtitleTrack(rec.subtitleTrackId, { silent: true }).catch(() => {});
    }
  }

  _restartFromResumePrompt() {
    this._hideResumePrompt();
    if (this._currentFile) {
      this._preferences.clearResumePosition(this._currentFile);
      this._storage.saveResume(this._currentFile, { position: 0 }).catch(() => {});
    }
    this.seekTo(0, { exact: true, showOsd: true, osdText: 'Starting from beginning' });
  }

  async refreshRecentLibrary() {
    const { recentSection, recentList, dropZone } = this.els;
    if (!recentSection || !recentList || typeof document === 'undefined') return;

    let items = [];
    try {
      items = await this._storage.listRecent(12);
    } catch {
      items = [];
    }

    recentList.replaceChildren();
    const hasItems = items.length > 0;
    recentSection.classList.toggle('hidden', !hasItems);
    dropZone?.classList.toggle('has-recent', hasItems);
    if (!hasItems) return;

    const frag = document.createDocumentFragment();
    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'recent-card';
      card.setAttribute('role', 'listitem');
      card.tabIndex = 0;

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'recent-thumb-wrap';

      if (item.thumbnailDataUrl) {
        const img = document.createElement('img');
        img.className = 'recent-thumb';
        img.src = item.thumbnailDataUrl;
        img.alt = '';
        img.loading = 'lazy';
        thumbWrap.appendChild(img);
      } else {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'recent-thumb-placeholder');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'currentColor');
        const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        poly.setAttribute('points', '6 4 20 12 6 20 6 4');
        svg.appendChild(poly);
        thumbWrap.appendChild(svg);
      }

      const ratio = item.duration > 0 ? clamp(item.position / item.duration, 0, 1) : 0;
      const track = document.createElement('div');
      track.className = 'recent-progress-track';
      const fill = document.createElement('div');
      fill.className = 'recent-progress-fill';
      fill.style.transform = `scaleX(${ratio})`;
      track.appendChild(fill);
      thumbWrap.appendChild(track);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'recent-card-remove';
      removeBtn.setAttribute('aria-label', `Remove ${item.name} from history`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await this._storage.deleteResume(item.key);
        await this.refreshRecentLibrary();
      });
      thumbWrap.appendChild(removeBtn);

      const meta = document.createElement('div');
      meta.className = 'recent-meta';
      const nameEl = document.createElement('span');
      nameEl.className = 'recent-name';
      nameEl.textContent = item.name;
      nameEl.title = item.name;

      const timeEl = document.createElement('span');
      timeEl.className = 'recent-time';
      if (item.duration > 0 && item.position >= 10) {
        timeEl.textContent = `${formatTime(item.position)} / ${formatTime(item.duration)}`;
      } else if (item.duration > 0) {
        timeEl.textContent = formatTime(item.duration);
      } else {
        timeEl.textContent = 'Recently played';
      }
      meta.append(nameEl, timeEl);

      card.append(thumbWrap, meta);

      const triggerOpen = () => {
        this.showStatus(
          'Re-open Local File',
          `Select "${item.name}" to pick up right at ${formatTime(item.position)}.`,
          STATUS_LEVEL.INFO,
          { autoHideMs: 5500 },
        );
        this.requestOpenFile();
      };

      card.addEventListener('click', triggerOpen);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          triggerOpen();
        }
      });

      frag.appendChild(card);
    }

    recentList.appendChild(frag);
  }

  _updateUpNextCountdown(currentTime) {
    if (this._upNextCancelled || this._playlist.getRepeatMode() === REPEAT_MODE.ONE) {
      if (this._upNextVisible) this._hideUpNextCard();
      return;
    }

    const duration = this._getEffectiveDuration();
    const nextItem = this._playlist.getNext();
    if (!nextItem || duration <= 20) {
      if (this._upNextVisible) this._hideUpNextCard();
      return;
    }

    const remaining = duration - currentTime;
    if (remaining <= UP_NEXT_LEAD_SECONDS && remaining > 0) {
      this._upNextVisible = true;
      this.els.upNextCard?.classList.remove('hidden');
      if (this.els.upNextLabel) {
        this.els.upNextLabel.textContent = `Up Next in ${Math.max(1, Math.ceil(remaining))}s`;
      }
      if (this.els.upNextTitle) {
        this.els.upNextTitle.textContent = nextItem.name;
        this.els.upNextTitle.title = nextItem.name;
      }
      if (this.els.upNextProgressFill) {
        const pct = clamp(1 - remaining / UP_NEXT_LEAD_SECONDS, 0, 1);
        this.els.upNextProgressFill.style.transform = `scaleX(${pct})`;
      }
    } else if (this._upNextVisible && remaining > UP_NEXT_LEAD_SECONDS + 1) {
      this._hideUpNextCard();
    }
  }

  _showUpNextEndedCountdown(nextItem) {
    this._upNextVisible = true;
    this.els.upNextCard?.classList.remove('hidden');
    if (this.els.upNextLabel) this.els.upNextLabel.textContent = 'Up Next';
    if (this.els.upNextTitle) this.els.upNextTitle.textContent = nextItem.name;
    if (this.els.upNextProgressFill) {
      this.els.upNextProgressFill.style.transform = 'scaleX(1)';
    }

    if (this._upNextEndedTimer !== null) clearTimeout(this._upNextEndedTimer);
    const loadId = this._activeLoadId;
    this._upNextEndedTimer = setTimeout(() => {
      this._upNextEndedTimer = null;
      if (!this._isCurrentLoad(loadId) || this._upNextCancelled) return;
      this._hideUpNextCard();
      this.playNext().catch(() => {});
    }, UP_NEXT_ENDED_DELAY_MS);
  }

  _hideUpNextCard() {
    if (this._upNextEndedTimer !== null) {
      clearTimeout(this._upNextEndedTimer);
      this._upNextEndedTimer = null;
    }
    this._upNextVisible = false;
    this.els.upNextCard?.classList.add('hidden');
  }

  // --------------------------------------------------------------------------
  // Playlist & Subtitle List UI Rendering
  // --------------------------------------------------------------------------

  _renderPlaylistUI() {
    const host = this.els.playlistList;
    if (this.els.playlistShuffleBtn) {
      this.els.playlistShuffleBtn.setAttribute('aria-pressed', this._playlist.isShuffled() ? 'true' : 'false');
    }
    if (this.els.playlistRepeatBtn) {
      const mode = this._playlist.getRepeatMode();
      this.els.playlistRepeatBtn.setAttribute('aria-pressed', mode !== REPEAT_MODE.OFF ? 'true' : 'false');
      const labels = { off: 'Repeat: Off', all: 'Repeat: All', one: 'Repeat: One' };
      this.els.playlistRepeatBtn.title = labels[mode] || 'Repeat: Off';
    }

    if (!host || typeof document === 'undefined') return;
    host.replaceChildren();

    const items = this._playlist.getItems();
    const curIdx = this._playlist.getCurrentIndex();

    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'inspector-empty';
      empty.textContent = 'Queue is empty — drop files or a folder';
      host.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const row = document.createElement('div');
      row.className = 'inspector-list-item';
      row.setAttribute('role', 'listitem');
      if (i === curIdx) row.classList.add('active');

      const main = document.createElement('span');
      main.className = 'list-item-main';
      const idxEl = document.createElement('span');
      idxEl.className = 'list-item-index';
      idxEl.textContent = i === curIdx ? '▶' : String(i + 1);
      const titleEl = document.createElement('span');
      titleEl.className = 'list-item-title';
      titleEl.textContent = item.name;
      titleEl.title = item.name;
      main.append(idxEl, titleEl);

      const meta = document.createElement('span');
      meta.className = 'list-item-meta';

      if (Array.isArray(item.subtitleFiles) && item.subtitleFiles.length > 0) {
        const ccTag = document.createElement('span');
        ccTag.className = 'list-item-tag';
        ccTag.textContent = item.subtitleFiles.length > 1 ? `CC×${item.subtitleFiles.length}` : 'CC';
        ccTag.title = item.subtitleFiles.map((s) => s.name).join(', ');
        meta.appendChild(ccTag);
      }

      if (Number.isFinite(item.duration) && item.duration > 0) {
        const durEl = document.createElement('span');
        durEl.textContent = formatTime(item.duration);
        meta.appendChild(durEl);
      }

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'list-item-remove';
      rmBtn.setAttribute('aria-label', `Remove ${item.name} from queue`);
      rmBtn.textContent = '×';
      rmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._playlist.removeAt(i);
      });
      meta.appendChild(rmBtn);

      row.append(main, meta);
      row.addEventListener('click', () => {
        if (i !== this._playlist.getCurrentIndex()) {
          this.playPlaylistIndex(i).catch(() => {});
        }
      });

      frag.appendChild(row);
    }

    host.appendChild(frag);
  }

  _syncTrackNavButtons() {
    const hasMulti = this._playlist.getLength() > 1;
    if (this.els.prevTrackBtn) {
      this.els.prevTrackBtn.disabled = !hasMulti;
    }
    if (this.els.nextTrackBtn) {
      this.els.nextTrackBtn.disabled = !hasMulti;
    }
  }

  _syncFileMetaBadge() {
    const el = this.els.fileMetaBadge;
    if (!el) return;
    const badges = [];

    const len = this._playlist.getLength();
    const idx = this._playlist.getCurrentIndex();
    if (len > 1 && idx >= 0) {
      badges.push(`${idx + 1}/${len}`);
    }

    const vTrack = this._currentProbe?.videoTracks?.[0];
    if (vTrack?.isHdr && vTrack?.colorSpace?.hdrFormat && vTrack.colorSpace.hdrFormat !== 'sdr') {
      badges.push(vTrack.colorSpace.hdrFormat.toUpperCase());
    }

    const tier = this._currentPlan?.tier;
    if (tier === PLAYBACK_TIER.WEBCODECS_GPU) badges.push('WebCodecs');
    else if (tier === PLAYBACK_TIER.WASM_SW_VIDEO) badges.push('WASM');

    if (badges.length > 0) {
      el.textContent = badges.join(' • ');
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  }

  // --------------------------------------------------------------------------
  // Stage Interactions (Auto-Hide, Touch Tap, Mouse Click / DblClick)
  // --------------------------------------------------------------------------

  _bindStageInteractions() {
    const { playerContainer, videoWrapper } = this.els;
    if (!playerContainer) return;
    const { signal } = this._abortController;

    playerContainer.addEventListener('pointermove', (e) => {
      this._lastPointerType = e.pointerType || 'mouse';
      if (e.pointerType === 'touch') return;

      const now = performance.now();
      const hidden = !playerContainer.classList.contains('controls-visible');
      if (hidden || now - this._lastMouseMoveAt >= MOUSEMOVE_THROTTLE_MS) {
        this._lastMouseMoveAt = now;
        this.showControls({ autoHide: true });
      }
    }, { signal });

    playerContainer.addEventListener('mouseleave', () => {
      if (this._isPaused() || this._isScrubbing || this._isInspectorOpen) return;
      this._scheduleControlsAutoHide(CONTROLS_LEAVE_HIDE_MS);
    }, { signal });

    if (!videoWrapper) return;

    videoWrapper.addEventListener('pointerdown', (e) => {
      this._lastPointerType = e.pointerType || 'mouse';
    }, { signal });

    videoWrapper.addEventListener('click', (e) => {
      if (e.button !== 0) return;
      if (this._isInspectorOpen) {
        this._setInspectorOpen(false);
        return;
      }

      this._audioDspChain?.resumeIfNeeded?.();

      if (this._lastPointerType === 'touch') {
        const now = performance.now();
        if (now - this._lastTapTime <= DOUBLE_TAP_WINDOW_MS) {
          this._lastTapTime = 0;
          if (this._singleTapTimer !== null) {
            clearTimeout(this._singleTapTimer);
            this._singleTapTimer = null;
          }
          const rect = videoWrapper.getBoundingClientRect();
          const relX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
          if (relX < 0.3) {
            this.seekBy(-10, { showCenterOsd: true });
          } else if (relX > 0.7) {
            this.seekBy(10, { showCenterOsd: true });
          } else {
            this.togglePlayPause({ showCenterOsd: true });
          }
          return;
        }

        this._lastTapTime = now;
        if (this._singleTapTimer !== null) {
          clearTimeout(this._singleTapTimer);
        }
        this._singleTapTimer = setTimeout(() => {
          this._singleTapTimer = null;
          if (playerContainer.classList.contains('controls-visible')) {
            if (!this._isPaused()) this.hideControls();
          } else {
            this.showControls({ autoHide: true });
          }
        }, DOUBLE_TAP_WINDOW_MS);
        return;
      }

      if (this._singleTapTimer !== null) {
        clearTimeout(this._singleTapTimer);
        this._singleTapTimer = null;
      }
      this._singleTapTimer = setTimeout(() => {
        this._singleTapTimer = null;
        this.togglePlayPause({ showCenterOsd: true });
      }, SINGLE_CLICK_DELAY_MS);
    }, { signal });

    videoWrapper.addEventListener('dblclick', (e) => {
      if (this._lastPointerType === 'touch') return;
      e.preventDefault();
      if (this._singleTapTimer !== null) {
        clearTimeout(this._singleTapTimer);
        this._singleTapTimer = null;
      }
      this.toggleFullscreen();
    }, { signal });
  }

  showControls({ autoHide = true } = {}) {
    if (this._controlsTimeout !== null) {
      clearTimeout(this._controlsTimeout);
      this._controlsTimeout = null;
    }

    this.els.playerContainer?.classList.add('controls-visible');
    this.els.playerContainer?.classList.remove('cursor-hidden');

    if (this._currentFile && !this._isScrubbing) {
      this._syncTimelineUI(this._getCurrentTime(), true);
    }

    if (autoHide) {
      this._scheduleControlsAutoHide();
    }
  }

  _scheduleControlsAutoHide(delayMs = CONTROLS_AUTO_HIDE_MS) {
    if (this._controlsTimeout !== null) {
      clearTimeout(this._controlsTimeout);
      this._controlsTimeout = null;
    }

    if (
      this._isPaused()
      || this._isEnded()
      || this._isScrubbing
      || this._isHoveringControls
      || this._isInspectorOpen
    ) {
      return;
    }

    this._controlsTimeout = setTimeout(() => {
      this._controlsTimeout = null;
      this.hideControls();
    }, delayMs);
  }

  hideControls() {
    if (this._controlsTimeout !== null) {
      clearTimeout(this._controlsTimeout);
      this._controlsTimeout = null;
    }

    if (
      this._isPaused()
      || this._isEnded()
      || this._isScrubbing
      || this._isHoveringControls
      || this._isInspectorOpen
    ) {
      return;
    }

    this.els.playerContainer?.classList.remove('controls-visible');
    this.els.playerContainer?.classList.add('cursor-hidden');
  }

  // --------------------------------------------------------------------------
  // Playback Actions (All 4 Tiers)
  // --------------------------------------------------------------------------

  togglePlayPause({ showCenterOsd = false } = {}) {
    if (!this._currentFile) return;
    this._audioDspChain?.resumeIfNeeded?.();

    if (this._isCustomClock()) {
      if (this._isPaused() || this._isEnded()) {
        if (this._isEnded()) {
          this.seekTo(0, { exact: true, showOsd: false });
        }
        Promise.resolve(this._engine?.play?.())
          .then(() => this._handleCustomClockPlayState(true))
          .catch(() => {});
        if (showCenterOsd) this._showCenterOsd('play');
      } else {
        Promise.resolve(this._engine?.pause?.())
          .then(() => this._handleCustomClockPlayState(false))
          .catch(() => {});
        if (showCenterOsd) this._showCenterOsd('pause');
      }
      return;
    }

    if (!this.video) return;
    if (this.video.paused || this.video.ended) {
      const p = this.video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      if (showCenterOsd) this._showCenterOsd('play');
    } else {
      this.video.pause();
      if (showCenterOsd) this._showCenterOsd('pause');
    }
  }

  _applyVideoTime(targetTime, { fast = false } = {}) {
    const duration = this._getEffectiveDuration();
    if (duration <= 0) return;
    const clamped = clamp(targetTime, 0, duration);

    if (this._isCustomClock()) {
      this._customClockTime = clamped;
      this._customClockEnded = false;
      Promise.resolve(this._engine?.seek?.(clamped)).catch(() => {});
      return;
    }

    if (!this.video) return;
    try {
      if (fast && typeof this.video.fastSeek === 'function') {
        this.video.fastSeek(clamped);
      } else {
        this.video.currentTime = clamped;
      }
    } catch {
      try {
        this.video.currentTime = clamped;
      } catch {
        // Ignore seek errors before ready.
      }
    }
  }

  seekTo(targetSeconds, { exact = true, showOsd = false, osdText = '' } = {}) {
    if (!this._currentFile) return;
    const duration = this._getEffectiveDuration();
    if (duration <= 0 || !Number.isFinite(targetSeconds)) return;

    const clamped = clamp(targetSeconds, 0, duration);
    const tier = this._currentPlan?.tier || this._engine?.getCurrentTier?.();
    const useFast = !exact && tier === PLAYBACK_TIER.DIRECT && !this._isCustomClock();

    this._applyVideoTime(clamped, { fast: useFast });
    this._subtitleManager?.notifySeek(clamped);
    this._subtitleManager?.sync(clamped);
    this._syncTimelineUI(clamped, true);

    if (showOsd) {
      this.showOsd(osdText || formatTime(clamped));
    }
  }

  seekBy(deltaSeconds, { showCenterOsd = false } = {}) {
    if (!this._currentFile || !Number.isFinite(deltaSeconds)) return;
    const duration = this._getEffectiveDuration();
    if (duration <= 0) return;

    const current = this._getCurrentTime();
    const target = clamp(current + deltaSeconds, 0, duration);
    const sign = deltaSeconds >= 0 ? '+' : '';
    this.seekTo(target, {
      exact: true,
      showOsd: true,
      osdText: `${sign}${deltaSeconds}s (${formatTime(target)})`,
    });
    if (showCenterOsd) {
      this._showCenterOsd(deltaSeconds < 0 ? 'skip-back' : 'skip-forward', `${sign}${deltaSeconds}s`);
    }
  }

  _applyVolumeToActiveTier(volume, muted) {
    if (this._isCustomClock()) {
      try {
        this._engine?.setVolume?.(volume);
        this._engine?.setMuted?.(muted);
      } catch { /* noop */ }
    }
    if (this.video) {
      try {
        this.video.volume = volume;
        this.video.muted = muted;
      } catch { /* noop */ }
    }
  }

  _applyRateToActiveTier(rate) {
    if (this._isCustomClock()) {
      try {
        this._engine?.setPlaybackRate?.(rate);
      } catch { /* noop */ }
    }
    if (this.video) {
      try {
        this.video.playbackRate = rate;
        setPreservesPitch(this.video, true);
      } catch { /* noop */ }
    }
  }

  _setVolume(volume, { showOsd = false, save = true } = {}) {
    const clamped = Math.round(clamp(volume, 0, 1) * 100) / 100;
    this._volume = clamped;

    if (clamped > 0) {
      this._lastVolume = clamped;
      this._muted = false;
    }

    this._applyVolumeToActiveTier(this._volume, this._muted);

    if (save) {
      this._preferences.setVolume(clamped);
      this._preferences.setMuted(this._muted);
    }

    this._syncVolumeUI();

    if (showOsd) {
      const pct = Math.round(clamped * 100);
      this.showOsd(this._muted || pct === 0 ? 'Muted' : `Volume ${pct}%`);
    }
  }

  adjustVolume(deltaPercent) {
    this._audioDspChain?.resumeIfNeeded?.();
    const currentPct = this._muted ? 0 : Math.round(this._volume * 100);
    const nextPct = clamp(currentPct + deltaPercent, 0, 100);

    if (nextPct === 0) {
      if (this._volume > 0) this._lastVolume = Math.round(this._volume * 100) / 100;
      this._volume = 0;
      this._muted = true;
      this._applyVolumeToActiveTier(0, true);
      this._preferences.setVolume(0);
      this._preferences.setMuted(true);
      this._syncVolumeUI();
      this.showOsd('Muted');
      return;
    }

    this._setVolume(nextPct / 100, { showOsd: true, save: true });
  }

  toggleMute() {
    this._audioDspChain?.resumeIfNeeded?.();

    if (this._muted || this._volume === 0) {
      const restore = this._lastVolume > 0 ? this._lastVolume : 0.5;
      this._muted = false;
      this._volume = restore;
      this._applyVolumeToActiveTier(restore, false);
      this._preferences.setVolume(restore);
      this._preferences.setMuted(false);
      this._syncVolumeUI();
      this.showOsd(`Volume ${Math.round(restore * 100)}%`);
    } else {
      if (this._volume > 0) this._lastVolume = Math.round(this._volume * 100) / 100;
      this._muted = true;
      this._applyVolumeToActiveTier(this._volume, true);
      this._preferences.setMuted(true);
      this._syncVolumeUI();
      this.showOsd('Muted');
    }
  }

  setPlaybackRate(rate, { showOsd = true, save = true } = {}) {
    const clamped = clamp(rate, 0.25, 4);
    this._playbackRate = clamped;
    this._applyRateToActiveTier(clamped);

    if (save) {
      this._preferences.setPlaybackRate(clamped);
    }

    this._syncSpeedUI(clamped);
    this._syncMediaSessionPosition();

    if (showOsd) {
      this.showOsd(`Speed ${clamped}×`);
    }
  }

  stepPlaybackRate(direction) {
    const current = this._playbackRate || 1;
    let idx = PLAYBACK_SPEEDS.findIndex((s) => Math.abs(s - current) < 0.01);
    if (idx === -1) {
      idx = PLAYBACK_SPEEDS.findIndex((s) => s > current);
      if (idx === -1) idx = PLAYBACK_SPEEDS.length - 1;
      else if (direction < 0) idx = Math.max(0, idx - 1);
    } else {
      idx = clamp(idx + direction, 0, PLAYBACK_SPEEDS.length - 1);
    }
    this.setPlaybackRate(PLAYBACK_SPEEDS[idx], { showOsd: true, save: true });
  }

  // --------------------------------------------------------------------------
  // Audio & Subtitle Track Switching (Serialized + Load-ID Guarded)
  // --------------------------------------------------------------------------

  async selectAudioTrack(trackId) {
    if (!this._engine || !this._currentFile) return;

    const prevId = this._activeAudioTrackId;
    const loadId = this._activeLoadId;
    const reqSeq = ++this._audioSwitchSeq;

    this._setBuffering(true, 'Switching audio…');

    let switchResult = null;
    try {
      switchResult = await this._engine.switchAudioTrack(trackId);
    } catch (err) {
      if (!this._isCurrentLoad(loadId) || reqSeq !== this._audioSwitchSeq) return;
      this._setBuffering(false);
      this._syncAudioSelectorsValue(prevId);
      this.showStatus(
        'Audio Track Switch Failed',
        err?.message || 'Unable to switch to the selected audio track.',
        STATUS_LEVEL.WARNING,
        { autoHideMs: 6000 },
      );
      return;
    }

    if (!this._isCurrentLoad(loadId) || reqSeq !== this._audioSwitchSeq) return;

    this._setBuffering(false);

    const updatedPlan = switchResult?.plan || this._engine.getPlan?.() || this._currentPlan;
    if (
      updatedPlan?.audioTrackId !== undefined
      && updatedPlan.audioTrackId !== null
      && updatedPlan.audioTrackId !== trackId
    ) {
      this._syncAudioSelectorsValue(prevId);
      return;
    }

    this._activeAudioTrackId = trackId;
    this._currentPlan = updatedPlan;
    this._syncAudioSelectorsValue(trackId);

    const track = (this._currentProbe?.audioTracks || []).find((t) => t.id === trackId);
    const label = track?.label || `Track ${trackId}`;
    this.showOsd(`Audio: ${label}`);

    if (this._isStatsVisible) {
      this._renderStatsIfDue(true);
    }
  }

  _syncAudioSelectorsValue(trackId) {
    if (trackId === null || trackId === undefined) return;
    const str = String(trackId);
    if (this.els.audioSelect) this.els.audioSelect.value = str;
    if (this.els.inspectorAudioSelect) this.els.inspectorAudioSelect.value = str;
  }

  cycleAudioTrack() {
    const tracks = this._currentProbe?.audioTracks || [];
    if (tracks.length <= 1) {
      this.showOsd(tracks.length === 1 ? `Audio: ${tracks[0].label || 'Track 1'}` : 'No audio tracks');
      return;
    }
    const curIdx = tracks.findIndex((t) => t.id === this._activeAudioTrackId);
    const nextTrack = tracks[(curIdx + 1) % tracks.length];
    this.selectAudioTrack(nextTrack.id).catch(() => {});
  }

  _getAllSubtitleTracks() {
    return [...this._embeddedSubtitleTracks, ...this._externalSubtitleTracks];
  }

  async selectSubtitleTrack(trackId, { silent = false } = {}) {
    if (!this._currentFile) return;

    const normalizedId = !trackId || trackId === '-1' ? null : String(trackId);
    const prevId = this._activeSubtitleTrackId;
    const loadId = this._activeLoadId;
    const reqSeq = ++this._subtitleSwitchSeq;

    try {
      if (normalizedId === null) {
        await this._engine?.selectSubtitleTrack(null);
        if (!this._isCurrentLoad(loadId) || reqSeq !== this._subtitleSwitchSeq) return;

        await this._subtitleManager?.selectTrack(null);
        if (!this._isCurrentLoad(loadId) || reqSeq !== this._subtitleSwitchSeq) return;

        this._activeSubtitleTrackId = '-1';
        if (this.els.subtitleSelect) this.els.subtitleSelect.value = '-1';
        this._renderInspectorSubtitleList();
        if (!silent) this.showOsd('Subtitles: Off');
      } else {
        const track = this._getAllSubtitleTracks().find((t) => t.id === normalizedId);
        if (!track) return;

        if (track.source === 'external') {
          await this._engine?.selectSubtitleTrack(null);
          if (!this._isCurrentLoad(loadId) || reqSeq !== this._subtitleSwitchSeq) return;

          await this._subtitleManager?.selectTrack(track);
          if (!this._isCurrentLoad(loadId) || reqSeq !== this._subtitleSwitchSeq) return;
        } else {
          await this._subtitleManager?.selectTrack(track);
          if (!this._isCurrentLoad(loadId) || reqSeq !== this._subtitleSwitchSeq) return;

          await this._engine?.selectSubtitleTrack(track.id);
          if (!this._isCurrentLoad(loadId) || reqSeq !== this._subtitleSwitchSeq) return;
        }

        this._activeSubtitleTrackId = track.id;
        if (this.els.subtitleSelect) this.els.subtitleSelect.value = track.id;
        this._renderInspectorSubtitleList();
        this._subtitleManager?.sync(this._getCurrentTime());

        if (!silent) {
          this.showOsd(`Subtitles: ${track.label || track.name || 'On'}`);
        }
      }
    } catch (err) {
      if (!this._isCurrentLoad(loadId) || reqSeq !== this._subtitleSwitchSeq) return;
      if (this.els.subtitleSelect) this.els.subtitleSelect.value = prevId;
      this._renderInspectorSubtitleList();
      this.showStatus(
        'Subtitle Load Failed',
        err?.message || 'Unable to activate the selected subtitle track.',
        STATUS_LEVEL.WARNING,
        { autoHideMs: 5000 },
      );
      return;
    }

    if (this._isStatsVisible) {
      this._renderStatsIfDue(true);
    }
  }

  cycleSubtitleTrack() {
    const allTracks = this._getAllSubtitleTracks();
    if (allTracks.length === 0) {
      this.showOsd('No subtitle tracks');
      return;
    }

    const cycleOrder = ['-1', ...allTracks.map((t) => t.id)];
    const curIdx = cycleOrder.indexOf(this._activeSubtitleTrackId);
    const nextId = cycleOrder[(curIdx + 1) % cycleOrder.length];
    this.selectSubtitleTrack(nextId === '-1' ? null : nextId).catch(() => {});
  }

  async loadExternalSubtitle(file, { activate = true, silent = false } = {}) {
    if (!file || !this._subtitleManager) return null;

    if (!this._currentFile) {
      this.showStatus(
        'Open a Video First',
        'Load a video file before attaching external subtitles (.srt, .vtt, .ass, .ssa, .sup).',
        STATUS_LEVEL.INFO,
        { autoHideMs: 5000 },
      );
      return null;
    }

    const loadId = this._activeLoadId;
    const prevActiveId = this._activeSubtitleTrackId;
    let track;
    try {
      track = await this._subtitleManager.loadExternalFile(file);
    } catch (err) {
      if (!this._isCurrentLoad(loadId)) return null;
      this.showStatus(
        'Subtitle File Error',
        err?.message || `Could not parse subtitle file "${file.name}".`,
        STATUS_LEVEL.WARNING,
        { autoHideMs: 6000 },
      );
      return null;
    }

    if (!this._isCurrentLoad(loadId) || !track) return null;

    const existingIdx = this._externalSubtitleTracks.findIndex((t) => t.id === track.id);
    if (existingIdx >= 0) {
      this._externalSubtitleTracks[existingIdx] = track;
    } else {
      this._externalSubtitleTracks.push(track);
    }

    this._populateSubtitleSelector();

    if (activate) {
      await this.selectSubtitleTrack(track.id, { silent: true });
      if (!this._isCurrentLoad(loadId)) return null;
      if (!silent) {
        this.showOsd(`Subtitle loaded: ${file.name}`);
      }
    } else if (prevActiveId !== track.id) {
      await this.selectSubtitleTrack(prevActiveId === '-1' ? null : prevActiveId, { silent: true });
    }

    return track;
  }

  _pickInitialEmbeddedSubtitle(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;
    return tracks.find((t) => t?.disposition?.default)
      || tracks.find((t) => t?.disposition?.forced)
      || null;
  }

  _populateAudioSelector(tracks, selectedId) {
    const selects = [this.els.audioSelect, this.els.inspectorAudioSelect].filter(Boolean);
    if (selects.length === 0) return;

    for (const select of selects) {
      select.replaceChildren();

      if (!Array.isArray(tracks) || tracks.length === 0) {
        const opt = document.createElement('option');
        opt.value = '-1';
        opt.textContent = 'No Audio';
        select.appendChild(opt);
        select.disabled = true;
        continue;
      }

      select.disabled = false;
      for (let i = 0; i < tracks.length; i += 1) {
        const track = tracks[i];
        const opt = document.createElement('option');
        opt.value = String(track.id);
        opt.textContent = track.label || formatTrackLabel(track, i);
        select.appendChild(opt);
      }

      const targetId = selectedId !== null && selectedId !== undefined
        ? String(selectedId)
        : String(tracks[0].id);
      select.value = targetId;
    }
  }

  _populateSubtitleSelector() {
    const select = this.els.subtitleSelect;
    const allTracks = this._getAllSubtitleTracks();

    if (select) {
      select.replaceChildren();

      const offOpt = document.createElement('option');
      offOpt.value = '-1';
      offOpt.textContent = 'Off';
      select.appendChild(offOpt);

      for (let i = 0; i < allTracks.length; i += 1) {
        const track = allTracks[i];
        const opt = document.createElement('option');
        opt.value = String(track.id);
        const baseLabel = track.label || formatTrackLabel(track, i);
        opt.textContent = track.source === 'external' && !baseLabel.toLowerCase().includes('ext')
          ? `${baseLabel} [External]`
          : baseLabel;
        select.appendChild(opt);
      }

      const hasActive = allTracks.some((t) => String(t.id) === this._activeSubtitleTrackId);
      select.value = hasActive ? this._activeSubtitleTrackId : '-1';
    }

    this._renderInspectorSubtitleList();
  }

  _renderInspectorSubtitleList() {
    const host = this.els.inspectorSubtitleList;
    if (!host || typeof document === 'undefined') return;
    host.replaceChildren();

    const allTracks = this._getAllSubtitleTracks();
    const frag = document.createDocumentFragment();

    const makeRow = (id, label, badgeText) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'inspector-list-item';
      btn.setAttribute('role', 'option');
      const isActive = this._activeSubtitleTrackId === id;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');

      const main = document.createElement('span');
      main.className = 'list-item-main';
      const titleEl = document.createElement('span');
      titleEl.className = 'list-item-title';
      titleEl.textContent = label;
      main.appendChild(titleEl);
      btn.appendChild(main);

      if (badgeText) {
        const tag = document.createElement('span');
        tag.className = 'list-item-tag';
        tag.textContent = badgeText;
        btn.appendChild(tag);
      }

      btn.addEventListener('click', () => {
        this.selectSubtitleTrack(id === '-1' ? null : id).catch(() => {});
      });

      return btn;
    };

    frag.appendChild(makeRow('-1', 'Off', ''));
    for (let i = 0; i < allTracks.length; i += 1) {
      const t = allTracks[i];
      const label = t.label || formatTrackLabel(t, i);
      const tag = t.source === 'external' ? 'EXT' : (t.format || '').toUpperCase();
      frag.appendChild(makeRow(String(t.id), label, tag));
    }

    host.appendChild(frag);
  }

  // --------------------------------------------------------------------------
  // Subtitle Appearance & Delay Settings
  // --------------------------------------------------------------------------

  _applySubtitleScale(scale, { save = true } = {}) {
    const val = save
      ? this._preferences.setSubtitleScale(scale)
      : Math.round(clamp(scale, 0.5, 2.5) * 100) / 100;

    if (this.els.subtitleSizeSlider) this.els.subtitleSizeSlider.value = String(val);
    if (this.els.subtitleSizeValue) this.els.subtitleSizeValue.textContent = `${Math.round(val * 100)}%`;
    this.els.subtitleOverlay?.style.setProperty('--subtitle-scale', String(val));
    this._subtitleManager?.setScale(val);
  }

  _applySubtitlePosition(percent, { save = true } = {}) {
    if (percent === null || percent === undefined) {
      if (save) this._preferences.setSubtitlePosition(null);
      if (this.els.subtitlePosSlider) {
        this.els.subtitlePosSlider.value = String(DEFAULT_PREFERENCES.subtitlePosition);
      }
      if (this.els.subtitlePosValue) {
        this.els.subtitlePosValue.textContent = `${DEFAULT_PREFERENCES.subtitlePosition}%`;
      }
      this.els.subtitleOverlay?.style.removeProperty('--subtitle-position');
      this._subtitleManager?.setPosition(null);
      return;
    }

    const val = save
      ? this._preferences.setSubtitlePosition(percent)
      : Math.round(clamp(percent, 4, 40));

    if (this.els.subtitlePosSlider) this.els.subtitlePosSlider.value = String(val);
    if (this.els.subtitlePosValue) this.els.subtitlePosValue.textContent = `${val}%`;
    this.els.subtitleOverlay?.style.setProperty('--subtitle-position', `${val}%`);
    this._subtitleManager?.setPosition(val);
  }

  _applySubtitleDelay(delayMs, { save = true, sync = true } = {}) {
    const val = save
      ? this._preferences.setSubtitleDelayMs(delayMs)
      : Math.round(clamp(delayMs, -5000, 5000));

    if (this.els.subtitleDelaySlider) this.els.subtitleDelaySlider.value = String(val);
    if (this.els.subtitleDelayValue) this.els.subtitleDelayValue.textContent = formatDelayMs(val);
    this._subtitleManager?.setDelay(val);
    if (sync) {
      this._subtitleManager?.sync(this._getCurrentTime());
    }
  }

  adjustSubtitleDelay(deltaMs) {
    const current = this._preferences.getSubtitleDelayMs();
    const next = clamp(current + deltaMs, -5000, 5000);
    this._applySubtitleDelay(next, { save: true, sync: true });
    this.showOsd(`Subtitle delay ${formatDelayMs(next)}`);
  }

  _resetSubtitleSettings() {
    this._preferences.setSubtitleScale(DEFAULT_PREFERENCES.subtitleScale);
    this._preferences.setSubtitlePosition(null);
    this._preferences.setSubtitleDelayMs(DEFAULT_PREFERENCES.subtitleDelayMs);
    this._applySubtitleScale(DEFAULT_PREFERENCES.subtitleScale, { save: false });
    this._applySubtitlePosition(null, { save: false });
    this._applySubtitleDelay(DEFAULT_PREFERENCES.subtitleDelayMs, { save: false, sync: true });
    this.showOsd('Subtitle settings reset');
  }

  // --------------------------------------------------------------------------
  // Fullscreen & PiP
  // --------------------------------------------------------------------------

  _getFullscreenElement() {
    if (typeof document === 'undefined') return null;
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  isFullscreen() {
    return Boolean(this._getFullscreenElement() || this.video?.webkitDisplayingFullscreen);
  }

  async toggleFullscreen() {
    this._audioDspChain?.resumeIfNeeded?.();
    if (this.isFullscreen()) {
      await this.exitFullscreen();
    } else {
      await this.enterFullscreen();
    }
  }

  async enterFullscreen() {
    const container = this.els.playerContainer;
    if (!container) return;

    try {
      if (typeof container.requestFullscreen === 'function') {
        await container.requestFullscreen();
        return;
      }
      if (typeof container.webkitRequestFullscreen === 'function') {
        container.webkitRequestFullscreen();
        return;
      }
    } catch {
      // Fall through to iOS Safari `<video>` native fullscreen fallback.
    }

    if (!this._isCustomClock() && typeof this.video?.webkitEnterFullscreen === 'function') {
      try {
        this.video.webkitEnterFullscreen();
      } catch {
        // Ignore iOS fullscreen rejection.
      }
    }
  }

  async exitFullscreen() {
    if (typeof document !== 'undefined') {
      try {
        if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
          await document.exitFullscreen();
          return;
        }
        if (document.webkitFullscreenElement && typeof document.webkitExitFullscreen === 'function') {
          document.webkitExitFullscreen();
          return;
        }
      } catch {
        // Fall through.
      }
    }

    if (this.video?.webkitDisplayingFullscreen && typeof this.video.webkitExitFullscreen === 'function') {
      try {
        this.video.webkitExitFullscreen();
      } catch { /* noop */ }
    }
  }

  _bindFullscreenEvents() {
    if (typeof document === 'undefined') return;
    const { signal } = this._abortController;
    const onFsChange = () => {
      this._updateFullscreenUI();
      this._syncGpuCanvasSize();
      this._renderPausedGpuFrame();
    };
    document.addEventListener('fullscreenchange', onFsChange, { signal });
    document.addEventListener('webkitfullscreenchange', onFsChange, { signal });
  }

  _updateFullscreenUI() {
    const fs = this.isFullscreen();
    this.els.playerContainer?.classList.toggle('is-fullscreen', fs);
    this.els.fullscreenIcon?.classList.toggle('hidden', fs);
    this.els.exitFullscreenIcon?.classList.toggle('hidden', !fs);

    if (this.els.fullscreenBtn) {
      this.els.fullscreenBtn.setAttribute('aria-pressed', fs ? 'true' : 'false');
      this.els.fullscreenBtn.setAttribute('aria-label', fs ? 'Exit fullscreen' : 'Enter fullscreen');
    }
  }

  async togglePictureInPicture() {
    if (typeof document === 'undefined' || !this.video) return;
    if (this._isCustomClock()) {
      this.showOsd('PiP requires Native/MSE tier');
      return;
    }
    if (!document.pictureInPictureEnabled || this.video.disablePictureInPicture) {
      this.showOsd('Picture-in-Picture not supported');
      return;
    }

    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (typeof this.video.requestPictureInPicture === 'function') {
        await this.video.requestPictureInPicture();
      }
    } catch {
      this.showOsd('Unable to toggle Picture-in-Picture');
    }
  }

  // --------------------------------------------------------------------------
  // Keyboard Shortcuts
  // --------------------------------------------------------------------------

  _bindKeyboardEvents() {
    if (typeof document === 'undefined') return;
    const { signal } = this._abortController;

    document.addEventListener('keydown', (e) => {
      if (!this.isPlayerVisible()) return;
      if (shouldIgnoreKeyboardEvent(e)) return;

      const key = e.key;
      const lower = key.toLowerCase();

      if (key === 'Escape') {
        let handled = false;
        if (this._isInspectorOpen) {
          this._setInspectorOpen(false);
          handled = true;
        }
        if (this._isStatsVisible) {
          this.setStatsVisible(false);
          handled = true;
        }
        if (handled) e.preventDefault();
        return;
      }

      // Shift-modified shortcuts checked BEFORE single-letter equivalents!
      if (e.shiftKey && lower === 'l') {
        e.preventDefault();
        this.cycleABLoop();
        this.showControls({ autoHide: true });
        return;
      }

      if (e.shiftKey && lower === 'n') {
        e.preventDefault();
        this.playNext().catch(() => {});
        return;
      }

      if (e.shiftKey && lower === 'p') {
        e.preventDefault();
        this.playPrevious().catch(() => {});
        return;
      }

      // Frame stepping (plain `,` / `.`; Shift+, (`<`) and Shift+. (`>`) remain speed controls!)
      if (key === ',') {
        e.preventDefault();
        this.stepFrame(-1).catch(() => {});
        return;
      }

      if (key === '.') {
        e.preventDefault();
        this.stepFrame(1).catch(() => {});
        return;
      }

      if (lower === 's' && !e.shiftKey) {
        e.preventDefault();
        this.captureScreenshot().catch(() => {});
        return;
      }

      if (key === ' ' || lower === 'k') {
        e.preventDefault();
        this.togglePlayPause({ showCenterOsd: true });
        this.showControls({ autoHide: true });
        return;
      }

      if (key === 'ArrowLeft') {
        e.preventDefault();
        this.seekBy(-5);
        this.showControls({ autoHide: true });
        return;
      }

      if (key === 'ArrowRight') {
        e.preventDefault();
        this.seekBy(5);
        this.showControls({ autoHide: true });
        return;
      }

      if (lower === 'j') {
        e.preventDefault();
        this.seekBy(-10, { showCenterOsd: true });
        this.showControls({ autoHide: true });
        return;
      }

      if (lower === 'l') {
        e.preventDefault();
        this.seekBy(10, { showCenterOsd: true });
        this.showControls({ autoHide: true });
        return;
      }

      if (key >= '0' && key <= '9') {
        const duration = this._getEffectiveDuration();
        if (duration > 0) {
          e.preventDefault();
          const pct = Number(key) * 10;
          const target = (pct / 100) * duration;
          this.seekTo(target, { exact: true, showOsd: true, osdText: `${pct}% (${formatTime(target)})` });
          this.showControls({ autoHide: true });
        }
        return;
      }

      if (key === 'Home') {
        e.preventDefault();
        this.seekTo(0, { exact: true, showOsd: true, osdText: '0:00' });
        this.showControls({ autoHide: true });
        return;
      }

      if (key === 'End') {
        const duration = this._getEffectiveDuration();
        if (duration > 0) {
          e.preventDefault();
          const target = Math.max(0, duration - 1);
          this.seekTo(target, { exact: true, showOsd: true, osdText: formatTime(target) });
          this.showControls({ autoHide: true });
        }
        return;
      }

      if (key === 'ArrowUp') {
        e.preventDefault();
        this.adjustVolume(5);
        this.showControls({ autoHide: true });
        return;
      }

      if (key === 'ArrowDown') {
        e.preventDefault();
        this.adjustVolume(-5);
        this.showControls({ autoHide: true });
        return;
      }

      if (lower === 'm') {
        e.preventDefault();
        this.toggleMute();
        this.showControls({ autoHide: true });
        return;
      }

      if (lower === 'f') {
        e.preventDefault();
        this.toggleFullscreen();
        return;
      }

      if (lower === 'p') {
        e.preventDefault();
        this.togglePictureInPicture();
        return;
      }

      if (lower === 'c') {
        e.preventDefault();
        this.cycleSubtitleTrack();
        this.showControls({ autoHide: true });
        return;
      }

      if (lower === 'a') {
        e.preventDefault();
        this.cycleAudioTrack();
        this.showControls({ autoHide: true });
        return;
      }

      if (lower === 'i') {
        e.preventDefault();
        this.toggleStatsOverlay();
        return;
      }

      if (key === '[' || key === '<') {
        e.preventDefault();
        this.stepPlaybackRate(-1);
        this.showControls({ autoHide: true });
        return;
      }

      if (key === ']' || key === '>') {
        e.preventDefault();
        this.stepPlaybackRate(1);
        this.showControls({ autoHide: true });
        return;
      }

      if (lower === 'g') {
        e.preventDefault();
        this.adjustSubtitleDelay(-SUBTITLE_DELAY_STEP_MS);
        return;
      }

      if (lower === 'h') {
        e.preventDefault();
        this.adjustSubtitleDelay(SUBTITLE_DELAY_STEP_MS);
        return;
      }

      if (lower === 'o') {
        e.preventDefault();
        this.requestOpenFile();
      }
    }, { signal });
  }

  requestOpenFile(opts = {}) {
    if (this._onOpenFileRequest) {
      this._onOpenFileRequest(opts);
      return;
    }
    const fileInput = typeof document !== 'undefined' ? document.getElementById('file-input') : null;
    fileInput?.click();
  }

  requestOpenFolder(opts = {}) {
    if (this._onOpenFolderRequest) {
      this._onOpenFolderRequest(opts);
      return;
    }
    const folderInput = typeof document !== 'undefined' ? document.getElementById('folder-input') : null;
    folderInput?.click();
  }

  // --------------------------------------------------------------------------
  // Tactile Center OSD, Buffering, Loading, Toast, Status & mpv-Class Stats HUD
  // --------------------------------------------------------------------------

  _showCenterOsd(kind, label = '') {
    const host = this.els.centerOsd;
    if (!host) return;

    if (this._centerOsdTimeout !== null) {
      clearTimeout(this._centerOsdTimeout);
      this._centerOsdTimeout = null;
    }

    if (this.els.centerOsdIcon) {
      this.els.centerOsdIcon.innerHTML = CENTER_OSD_SVGS[kind] || '';
    }
    if (this.els.centerOsdLabel) {
      this.els.centerOsdLabel.textContent = label || '';
    }

    // Restart CSS keyframe smoothly.
    host.classList.add('hidden');
    void host.offsetWidth;
    host.classList.remove('hidden');

    this._centerOsdTimeout = setTimeout(() => {
      this._centerOsdTimeout = null;
      host.classList.add('hidden');
    }, 450);
  }

  _showLoading(text, progressText = '') {
    if (this.els.loadingText) this.els.loadingText.textContent = text || 'Loading…';
    if (this.els.loadingProgress) this.els.loadingProgress.textContent = progressText || '';
    this.els.loadingOverlay?.classList.remove('hidden');
  }

  _hideLoading() {
    this.els.loadingOverlay?.classList.add('hidden');
    if (this.els.loadingProgress) this.els.loadingProgress.textContent = '';
  }

  _setBuffering(active, message = 'Buffering…') {
    this._isBuffering = Boolean(active);
    if (this.els.bufferingText && message) {
      this.els.bufferingText.textContent = message;
    }
    this.els.bufferingIndicator?.classList.toggle('hidden', !this._isBuffering);
  }

  showOsd(text, durationMs = 1150) {
    const el = this.els.osdToast;
    if (!el || !text) return;

    if (this._osdTimeout !== null) {
      clearTimeout(this._osdTimeout);
      this._osdTimeout = null;
    }

    el.textContent = text;
    el.classList.remove('hidden');

    this._osdTimeout = setTimeout(() => {
      this._osdTimeout = null;
      el.classList.add('hidden');
    }, durationMs);
  }

  showStatus(title, message, level = STATUS_LEVEL.INFO, { autoHideMs = 0 } = {}) {
    if (this._statusTimeout !== null) {
      clearTimeout(this._statusTimeout);
      this._statusTimeout = null;
    }

    const safeLevel = Object.values(STATUS_LEVEL).includes(level) ? level : STATUS_LEVEL.INFO;
    const panel = this.els.statusPanel;

    if (panel) {
      panel.classList.remove('status-info', 'status-warning', 'status-error', 'status-success');
      panel.classList.add(`status-${safeLevel}`);
      if (this.els.statusTitle) this.els.statusTitle.textContent = title || '';
      if (this.els.statusMessage) this.els.statusMessage.textContent = message || '';
      panel.classList.remove('hidden');
    }

    if (!this.isPlayerVisible() && this.els.dropZone) {
      this._showLandingStatus(title, message, safeLevel);
    } else {
      this._hideLandingStatus();
    }

    if (autoHideMs > 0) {
      this._statusTimeout = setTimeout(() => {
        this._statusTimeout = null;
        this.hideStatus();
      }, autoHideMs);
    }
  }

  hideStatus() {
    if (this._statusTimeout !== null) {
      clearTimeout(this._statusTimeout);
      this._statusTimeout = null;
    }
    this.els.statusPanel?.classList.add('hidden');
    this._hideLandingStatus();
  }

  _showLandingStatus(title, message, level) {
    if (!this.els.dropZone || typeof document === 'undefined') return;
    if (!this._landingStatusEl) {
      const panel = document.createElement('div');
      panel.className = 'status-panel';
      panel.setAttribute('role', 'status');
      panel.setAttribute('aria-live', 'polite');

      const content = document.createElement('div');
      content.className = 'status-content';
      const strong = document.createElement('strong');
      const p = document.createElement('p');
      content.append(strong, p);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'status-close-btn';
      closeBtn.setAttribute('aria-label', 'Dismiss notification');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => this.hideStatus(), {
        signal: this._abortController.signal,
      });

      panel.append(content, closeBtn);
      this.els.dropZone.appendChild(panel);
      this._landingStatusEl = panel;
    }

    this._landingStatusEl.classList.remove(
      'hidden',
      'status-info',
      'status-warning',
      'status-error',
      'status-success',
    );
    this._landingStatusEl.classList.add(`status-${level}`);
    const titleEl = this._landingStatusEl.querySelector('strong');
    const msgEl = this._landingStatusEl.querySelector('p');
    if (titleEl) titleEl.textContent = title || '';
    if (msgEl) msgEl.textContent = message || '';
  }

  _hideLandingStatus() {
    this._landingStatusEl?.classList.add('hidden');
  }

  _removeLandingStatus() {
    this._landingStatusEl?.remove();
    this._landingStatusEl = null;
  }

  toggleStatsOverlay() {
    this.setStatsVisible(!this._isStatsVisible);
  }

  setStatsVisible(visible) {
    this._isStatsVisible = Boolean(visible);
    this.els.statsOverlay?.classList.toggle('hidden', !this._isStatsVisible);
    this.els.statsBtn?.setAttribute('aria-pressed', this._isStatsVisible ? 'true' : 'false');
    if (this._isStatsVisible) {
      this._renderStatsIfDue(true);
    }
  }

  _renderStatsIfDue(force) {
    if (!this._isStatsVisible) return;
    const now = performance.now();
    if (!force && now - this._lastStatsRenderAt < STATS_REFRESH_MS) return;
    this._lastStatsRenderAt = now;

    const engineStats = this._engine?.getStats?.() || this._latestEngineStats || {};
    const probe = this._currentProbe;
    const plan = this._currentPlan;
    const vTrack = probe?.videoTracks?.find((t) => t.id === plan?.videoTrackId) || probe?.videoTracks?.[0];
    const aTrack = probe?.audioTracks?.find((t) => t.id === this._activeAudioTrackId) || probe?.audioTracks?.[0];

    // Engine Tier
    if (this.els.statsTier) {
      const tierLabels = {
        [PLAYBACK_TIER.DIRECT]: 'Tier 0 (Direct Native)',
        [PLAYBACK_TIER.MSE_REMUX]: 'Tier 1 (Streaming MSE)',
        [PLAYBACK_TIER.WEBCODECS_GPU]: 'Tier 2 (WebCodecs GPU)',
        [PLAYBACK_TIER.WASM_SW_VIDEO]: 'Tier 3 (SIMD WASM SW)',
      };
      const tierText = engineStats.tier || tierLabels[plan?.tier] || '—';
      const badges = [];
      if (engineStats.managedMediaSource || plan?.useManagedMediaSource) badges.push('MMS');
      if (Number.isFinite(engineStats.wasmThreads) && engineStats.wasmThreads > 0) {
        badges.push(`${engineStats.wasmThreads}T`);
      }
      if (engineStats.crossOriginIsolated || (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated)) {
        badges.push('COI');
      }
      this.els.statsTier.textContent = badges.length > 0 ? `${tierText} [${badges.join(', ')}]` : tierText;
    }

    // GPU Backend
    if (this.els.statsGpu) {
      const activeGpu = this._isCustomClock() || this._gpuOverlayActive;
      const backend = engineStats.gpuBackend || this._gpuRenderer?.getBackend?.();
      this.els.statsGpu.textContent = activeGpu ? formatGpuBackendName(backend) : 'Native MPO (Zero-Copy)';
    }

    // Codecs
    if (this.els.statsCodec) {
      const container = engineStats.container || probe?.container?.toUpperCase() || '';
      const codec = engineStats.videoCodec || vTrack?.codecString || vTrack?.codec || '—';
      this.els.statsCodec.textContent = container && codec !== '—' ? `${container} • ${codec}` : codec;
    }

    // Decoder / Pipeline
    if (this.els.statsDecode) {
      const decMap = {
        [VIDEO_PIPELINE.NATIVE]: 'Hardware (Native)',
        [VIDEO_PIPELINE.FMP4_COPY]: 'Hardware (fMP4 Copy)',
        [VIDEO_PIPELINE.WEBCODECS_HW]: 'Hardware (WebCodecs)',
        [VIDEO_PIPELINE.WASM_SW_DECODE]: 'Software (SIMD WASM)',
      };
      this.els.statsDecode.textContent = engineStats.decodeMode || decMap[plan?.videoPipeline] || '—';
    }

    // Resolution + FPS + HDR
    if (this.els.statsResolution) {
      if (engineStats.resolution) {
        this.els.statsResolution.textContent = engineStats.resolution;
      } else {
        const w = this.video?.videoWidth || vTrack?.displayWidth || vTrack?.codedWidth || 0;
        const h = this.video?.videoHeight || vTrack?.displayHeight || vTrack?.codedHeight || 0;
        if (w > 0 && h > 0) {
          const fpsPart = Number.isFinite(vTrack?.fps) && vTrack.fps > 0
            ? ` @ ${vTrack.fps.toFixed(vTrack.fps % 1 === 0 ? 0 : 2)} fps`
            : '';
          const hdrPart = vTrack?.isHdr && vTrack?.colorSpace?.hdrFormat && vTrack.colorSpace.hdrFormat !== 'sdr'
            ? ` (${vTrack.colorSpace.hdrFormat.toUpperCase()})`
            : '';
          this.els.statsResolution.textContent = `${w}×${h}${fpsPart}${hdrPart}`;
        } else {
          this.els.statsResolution.textContent = '—';
        }
      }
    }

    // Dropped frames
    if (this.els.statsDropped) {
      let dropped = engineStats.droppedFrames;
      let total = engineStats.totalFrames;
      if (!this._isCustomClock() && typeof this.video?.getVideoPlaybackQuality === 'function') {
        const q = this.video.getVideoPlaybackQuality();
        if (Number.isFinite(q?.droppedVideoFrames)) dropped = q.droppedVideoFrames;
        if (Number.isFinite(q?.totalVideoFrames)) total = q.totalVideoFrames;
      }
      if (Number.isFinite(dropped) && Number.isFinite(total) && total > 0) {
        const pct = ((dropped / total) * 100).toFixed(1);
        this.els.statsDropped.textContent = `${dropped} / ${total} (${pct}%)`;
      } else {
        this.els.statsDropped.textContent = String(Number.isFinite(dropped) ? dropped : 0);
      }
    }

    // Buffer / RAM
    if (this.els.statsBuffer) {
      const curTime = this._getCurrentTime();
      const bufferedEnd = this._isCustomClock() ? curTime : findBufferedEndForTime(this.video?.buffered, curTime);
      const ahead = Number.isFinite(engineStats.bufferAheadSec)
        ? engineStats.bufferAheadSec
        : Math.max(0, bufferedEnd - curTime);
      const bytesPart = Number.isFinite(engineStats.bufferedBytes) && engineStats.bufferedBytes > 0
        ? ` (${formatBytes(engineStats.bufferedBytes)})`
        : '';
      this.els.statsBuffer.textContent = `${ahead.toFixed(1)}s ahead${bytesPart}`;
    }

    // Audio Pipeline + DSP
    if (this.els.statsAudio) {
      const baseAudio = engineStats.audioPipeline
        || (aTrack ? `${(aTrack.codec || 'Audio').toUpperCase()} (${plan?.audioPipeline || 'native'})` : 'None');
      const dspTags = [];
      if (this._audioDsp.boostPercent > 100) dspTags.push(`${this._audioDsp.boostPercent}%`);
      if (this._audioDsp.nightMode) dspTags.push('DRC');
      if (this._audioDsp.dialogueBoost) dspTags.push('Dialogue');
      if (this._audioDsp.monoDownmix) dspTags.push('Mono');
      if (this._audioDsp.eqPreset !== 'flat') dspTags.push(`EQ:${this._audioDsp.eqPreset}`);
      this.els.statsAudio.textContent = dspTags.length > 0 ? `${baseAudio} • ${dspTags.join(' ')}` : baseAudio;
    }

    // A/V Clock Drift & Sync Offset
    if (this.els.statsSync) {
      const drift = Number.isFinite(engineStats.clockDriftMs) ? engineStats.clockDriftMs : 0;
      const offset = this._audioDsp.avSyncOffsetMs || 0;
      const offsetPart = offset !== 0 ? ` (offset ${formatDelayMs(offset)})` : '';
      this.els.statsSync.textContent = `${drift >= 0 ? '+' : ''}${drift.toFixed(1)} ms${offsetPart}`;
    }

    // Subtitles
    if (this.els.statsSubtitle) {
      if (this._activeSubtitleTrackId === '-1') {
        this.els.statsSubtitle.textContent = 'Off';
      } else {
        const activeSub = this._getAllSubtitleTracks().find((t) => t.id === this._activeSubtitleTrackId);
        const mode = this._subtitleManager?.getActiveMode?.() || '';
        const label = activeSub?.label || activeSub?.name || 'On';
        this.els.statsSubtitle.textContent = mode && mode !== 'none' ? `${label} [${mode.toUpperCase()}]` : label;
      }
    }
  }

  // --------------------------------------------------------------------------
  // Engine Callback Handlers & Actionable Diagnostics
  // --------------------------------------------------------------------------

  _handleEngineStatus(payload) {
    if (!payload) return;
    if (typeof payload === 'string') {
      this.showStatus('', payload, STATUS_LEVEL.INFO, { autoHideMs: 5000 });
      return;
    }
    const level = payload.level || STATUS_LEVEL.INFO;
    const title = payload.title || '';
    const message = payload.message || '';
    const autoHideMs = Number.isFinite(payload.autoHideMs)
      ? payload.autoHideMs
      : (level === STATUS_LEVEL.INFO || level === STATUS_LEVEL.SUCCESS ? 6000 : 0);
    if (title || message) {
      this.showStatus(title, message, level, { autoHideMs });
    }
  }

  _handleEngineProgress(payload) {
    if (this.els.loadingOverlay?.classList.contains('hidden')) return;
    if (typeof payload === 'number' && Number.isFinite(payload)) {
      if (this.els.loadingProgress) {
        const pct = payload <= 1 ? payload * 100 : payload;
        this.els.loadingProgress.textContent = `${Math.round(clamp(pct, 0, 100))}%`;
      }
      return;
    }
    if (payload && typeof payload === 'object') {
      if (payload.message && this.els.loadingText) {
        this.els.loadingText.textContent = payload.message;
      } else if (payload.stage && this.els.loadingText) {
        const stageLabels = {
          probing: 'Analyzing media tracks…',
          'opening-mse': 'Preparing streaming playback…',
          'opening-webcodecs': 'Initializing WebCodecs GPU pipeline…',
          'loading-wasm': 'Loading SIMD WASM video decoder…',
          buffering: 'Buffering initial frames…',
          ready: 'Starting playback…',
        };
        if (stageLabels[payload.stage]) {
          this.els.loadingText.textContent = stageLabels[payload.stage];
        }
      }
      if (Number.isFinite(payload.ratio) && this.els.loadingProgress) {
        this.els.loadingProgress.textContent = `${Math.round(clamp(payload.ratio * 100, 0, 100))}%`;
      } else if (Number.isFinite(payload.progress) && this.els.loadingProgress) {
        this.els.loadingProgress.textContent = `${Math.round(clamp(payload.progress, 0, 100))}%`;
      }
    }
  }

  _handleTracksUpdated(update) {
    if (!update || typeof update !== 'object') return;
    const probe = update.probe || null;
    const plan = update.plan || null;
    if (plan) {
      this._currentPlan = plan;
      if (plan.audioTrackId !== undefined && plan.audioTrackId !== null) {
        this._activeAudioTrackId = plan.audioTrackId;
      }
    }
    if (probe) this._currentProbe = probe;

    const audioTracks = update.audioTracks || probe?.audioTracks;
    if (Array.isArray(audioTracks)) {
      this._populateAudioSelector(audioTracks, this._activeAudioTrackId);
    }

    const subtitleTracks = update.subtitleTracks || probe?.subtitleTracks;
    if (Array.isArray(subtitleTracks)) {
      const sameEmbedded = subtitleTracks.length === this._embeddedSubtitleTracks.length
        && subtitleTracks.every((t, i) => t.id === this._embeddedSubtitleTracks[i]?.id);
      if (!sameEmbedded) {
        this._embeddedSubtitleTracks = [...subtitleTracks];
        const { width: videoWidth, height: videoHeight } = this._getActiveVideoDimensions();
        this._subtitleManager?.setVideoContext({
          tracks: this._embeddedSubtitleTracks,
          fonts: update.fonts || probe?.fonts || this._currentProbe?.fonts || [],
          duration: this._getEffectiveDuration(),
          videoWidth,
          videoHeight,
          isCustomClock: this._isCustomClock(),
        });
      }
      this._populateSubtitleSelector();
    }

    const chapters = update.chapters || probe?.chapters;
    if (Array.isArray(chapters)) {
      this._chapters = chapters;
      this._renderChapterMarkers();
      this._renderChaptersList();
    }

    this._syncFileMetaBadge();
    this._syncAudioPipelineBadge();
    this._syncGpuOverlayState().catch(() => {});
    this._syncSubtitleSurface({ reselectAssIfModeChanged: true });

    // Ensure frame loop mode matches active tier after any automatic promotion/fallback
    const desiredMode = this._isCustomClock() ? 'custom' : 'native';
    if (this._frameLoopActive && this._frameLoopMode !== desiredMode) {
      this._stopFrameLoop();
      if (!this._isPaused()) {
        this._startFrameLoop();
      }
    }
  }

  _handleEngineError(err) {
    const code = err?.code || '';
    let title = 'Playback Error';
    let message = err?.message || 'An unexpected playback error occurred.';

    if (code === ERROR_CODE.ABORTED) return;
    if (code === ERROR_CODE.HEVC_UNSUPPORTED) {
      title = 'HEVC (H.265) Decoder Unavailable';
      message = err?.userHint || err?.message || 'Try switching Playback Tier to WASM Software inside Inspector.';
    } else if (code === ERROR_CODE.UNSUPPORTED_VIDEO_CODEC) {
      title = 'Unsupported Video Codec';
    } else if (code === ERROR_CODE.UNSUPPORTED_AUDIO_CODEC) {
      title = 'Unsupported Audio Codec';
    } else if (code === ERROR_CODE.MSE_UNSUPPORTED) {
      title = 'Streaming Remux Unavailable';
    } else if (code === ERROR_CODE.MSE_QUOTA_EXCEEDED) {
      title = 'Browser Media Buffer Full';
    } else if (code === ERROR_CODE.WEBCODECS_DECODE_ERROR) {
      title = 'WebCodecs Decode Error';
    } else if (code === ERROR_CODE.WASM_VIDEO_DECODE_ERROR) {
      title = 'Software Decoder Error';
    }

    this.showStatus(title, message, STATUS_LEVEL.ERROR);
  }

  _surfacePlanNotices(probe, plan) {
    if (!plan || plan.warningMessage) return;

    if (plan.userHint) {
      const isWarning = plan.reason?.includes('dolby')
        || plan.reason?.includes('dv')
        || plan.reason?.includes('hevc')
        || plan.audioPipeline === AUDIO_PIPELINE.UNSUPPORTED;
      this.showStatus(
        isWarning ? 'Compatibility Notice' : 'Playback Info',
        plan.userHint,
        isWarning ? STATUS_LEVEL.WARNING : STATUS_LEVEL.INFO,
        { autoHideMs: isWarning ? 0 : 7000 },
      );
      return;
    }

    if (plan.tier === PLAYBACK_TIER.WASM_SW_VIDEO) {
      const vTrack = probe?.videoTracks?.find((t) => t.id === plan.videoTrackId) || probe?.videoTracks?.[0];
      const codec = (vTrack?.codec || 'Video').toUpperCase();
      this.showStatus(
        'SIMD Software Video Decoder Active',
        `Decoding ${codec} via multi-threaded WASM + GPU YUV shaders for universal compatibility.`,
        STATUS_LEVEL.INFO,
        { autoHideMs: 5500 },
      );
      return;
    }

    if (
      plan.audioPipeline === AUDIO_PIPELINE.HYBRID_AAC
      || plan.audioPipeline === AUDIO_PIPELINE.HYBRID_OPUS
    ) {
      const aTrack = probe?.audioTracks?.find((t) => t.id === plan.audioTrackId);
      const srcCodec = (aTrack?.codec || 'surround audio').toUpperCase();
      const targetCodec = (plan.audioTargetCodec || 'AAC').toUpperCase();
      const downmixNote = (aTrack?.channels || 0) > (plan.audioTargetChannels || 2)
        ? ` downmixed to ${plan.audioTargetChannels === 2 ? '2.0 stereo' : `${plan.audioTargetChannels}ch`}`
        : '';
      this.showStatus(
        'Hybrid Audio Active',
        `Decoding ${srcCodec} locally and streaming as ${targetCodec}${downmixNote}.`,
        STATUS_LEVEL.INFO,
        { autoHideMs: 5500 },
      );
    }
  }

  _formatPlanErrorHint(plan) {
    if (plan?.reason?.includes('hevc')) {
      return 'HEVC hardware decode is unavailable. Switch Playback Tier to WASM Software in the Inspector to play via SIMD software decode.';
    }
    if (plan?.videoPipeline === VIDEO_PIPELINE.UNSUPPORTED) {
      return 'This video codec is not supported by your browser hardware decoder.';
    }
    return 'This container or codec combination is not supported in this browser.';
  }

  _describeMediaElementError(mediaErr) {
    const vTrack = this._currentProbe?.videoTracks?.[0];
    const codec = vTrack?.codec?.toUpperCase() || '';

    switch (mediaErr.code) {
      case 2:
        return {
          title: 'File Read Interrupted',
          message: 'Could not read media data from the local file. Ensure the file was not moved or disconnected.',
        };
      case 3:
        return {
          title: 'Media Decode Error',
          message: codec
            ? `Your browser failed to decode the ${codec} stream. Try switching Playback Tier to WebCodecs GPU or WASM Software in Inspector.`
            : 'Your browser encountered an error decoding this media stream.',
        };
      case 4:
        return {
          title: 'Unsupported Media Source',
          message: 'Your browser cannot play this container natively. Try switching Playback Tier in Inspector.',
        };
      default:
        return {
          title: 'Playback Error',
          message: mediaErr.message || 'An unknown media playback error occurred.',
        };
    }
  }

  // --------------------------------------------------------------------------
  // Resume Saving, UI Sync, MediaSession & Screen Wake Lock
  // --------------------------------------------------------------------------

  _saveResumeNow() {
    if (!this._currentFile) return;
    const duration = this._getEffectiveDuration();
    const cur = this._getCurrentTime();
    if (!Number.isFinite(cur) || duration <= 0) return;

    this._preferences.saveResumePosition(this._currentFile, cur, duration);
    this._storage.saveResume(this._currentFile, {
      position: cur,
      duration,
      audioTrackId: this._activeAudioTrackId,
      subtitleTrackId: this._activeSubtitleTrackId === '-1' ? null : this._activeSubtitleTrackId,
      subtitleDelayMs: this._preferences.getSubtitleDelayMs(),
      thumbnailDataUrl: this._currentThumbDataUrl,
    }).catch(() => {});
  }

  _syncPlayPauseUI() {
    const playing = !this._isPaused() && !this._isEnded();
    this.els.playIcon?.classList.toggle('hidden', playing);
    this.els.pauseIcon?.classList.toggle('hidden', !playing);
    if (this.els.playPauseBtn) {
      this.els.playPauseBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
      this.els.playPauseBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    }
  }

  _syncVolumeUI() {
    const muted = this._muted || this._volume === 0;
    this.els.volumeIcon?.classList.toggle('hidden', muted);
    this.els.mutedIcon?.classList.toggle('hidden', !muted);

    if (this.els.muteBtn) {
      this.els.muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
      this.els.muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    }

    if (this.els.volumeSlider) {
      this.els.volumeSlider.value = String(muted ? 0 : Math.round(this._volume * 100) / 100);
    }
  }

  _syncSpeedUI(rate) {
    if (!this.els.speedSelect || !Number.isFinite(rate)) return;
    const normalized = String(Number(rate.toFixed(2)));
    const hasOption = Array.from(this.els.speedSelect.options).some((opt) => opt.value === normalized);
    if (hasOption) {
      this.els.speedSelect.value = normalized;
    }
  }

  _setupMediaSessionHandlers() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) {
      return;
    }

    const setHandler = (action, fn) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch {
        // Unsupported MediaSession action.
      }
    };

    setHandler('play', () => {
      if (this._isPaused()) this.togglePlayPause();
    });
    setHandler('pause', () => {
      if (!this._isPaused()) this.togglePlayPause();
    });
    setHandler('previoustrack', () => {
      this.playPrevious().catch(() => {});
    });
    setHandler('nexttrack', () => {
      this.playNext().catch(() => {});
    });
    setHandler('seekbackward', (details) => {
      this.seekBy(-(details?.seekOffset || 10));
    });
    setHandler('seekforward', (details) => {
      this.seekBy(details?.seekOffset || 10);
    });
    setHandler('seekto', (details) => {
      if (Number.isFinite(details?.seekTime)) {
        this.seekTo(details.seekTime, { exact: !details.fastSeek, showOsd: false });
      }
    });
    setHandler('stop', () => {
      if (!this._isPaused()) this.togglePlayPause();
      this.seekTo(0, { exact: true, showOsd: false });
    });
  }

  _updateMediaSessionMetadata(title) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) {
      return;
    }
    try {
      if (typeof MediaMetadata === 'function') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: title || 'Local Media',
        });
      }
    } catch { /* noop */ }
    this._syncMediaSessionPosition();
  }

  _updateMediaSessionPlaybackState(state) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) {
      return;
    }
    try {
      navigator.mediaSession.playbackState = state;
    } catch { /* noop */ }
  }

  _syncMediaSessionPosition() {
    if (
      typeof navigator === 'undefined'
      || !('mediaSession' in navigator)
      || typeof navigator.mediaSession?.setPositionState !== 'function'
    ) {
      return;
    }

    const duration = this._getEffectiveDuration();
    const position = this._getCurrentTime();
    const playbackRate = this._playbackRate;

    if (
      !Number.isFinite(duration)
      || duration <= 0
      || !Number.isFinite(position)
      || position < 0
      || position > duration
      || !Number.isFinite(playbackRate)
      || playbackRate <= 0
    ) {
      return;
    }

    try {
      navigator.mediaSession.setPositionState({ duration, playbackRate, position });
    } catch { /* noop */ }
  }

  _clearMediaSession() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) {
      return;
    }
    try {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
    } catch { /* noop */ }
  }

  async _acquireWakeLock() {
    if (
      this._destroyed
      || this._wakeLock
      || typeof navigator === 'undefined'
      || !navigator.wakeLock
      || typeof navigator.wakeLock.request !== 'function'
    ) {
      return;
    }
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      return;
    }

    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (this._destroyed || this._isPaused() || this._isEnded()) {
        sentinel.release().catch(() => {});
        return;
      }
      this._wakeLock = sentinel;
      sentinel.addEventListener('release', () => {
        if (this._wakeLock === sentinel) this._wakeLock = null;
      }, { once: true });
    } catch {
      // Wake Lock rejected due to battery saver / policy.
    }
  }

  _releaseWakeLock() {
    const sentinel = this._wakeLock;
    this._wakeLock = null;
    if (sentinel && typeof sentinel.release === 'function') {
      sentinel.release().catch(() => {});
    }
  }

  _bindLifecycleEvents() {
    const { signal } = this._abortController;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this._saveResumeNow();
          this._releaseWakeLock();
        } else if (!this._isPaused() && !this._isEnded()) {
          this._acquireWakeLock();
        }
      }, { signal });
    }

    if (typeof window !== 'undefined') {
      const persistOnLeave = () => {
        this._saveResumeNow();
      };
      window.addEventListener('pagehide', persistOnLeave, { signal });
      window.addEventListener('beforeunload', persistOnLeave, { signal });
    }
  }
}
