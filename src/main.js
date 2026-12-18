/**
 * Application entrypoint: initializes `VideoPlayer`, multi-file & recursive folder
 * pickers, flicker-free global drag-and-drop (including directories), PWA service
 * worker registration, `beforeinstallprompt` install flow, and OS `window.launchQueue`
 * file-handler integration.
 */

import {
  STATUS_LEVEL,
  isSupportedSubtitleFileName,
  isSupportedVideoFileName,
} from './contracts.js';
import {
  extractFilesFromDataTransfer,
  readDirectoryHandle,
} from './player/playlist.js';
import { VideoPlayer } from './player/player.js';

/**
 * Classify an incoming FileList or File array into videos, external subtitles,
 * and unsupported files.
 *
 * @param {FileList | File[] | null | undefined} fileList
 * @returns {{ videos: File[], subtitles: File[], unsupported: File[] }}
 */
export function classifyDroppedFiles(fileList) {
  const videos = [];
  const subtitles = [];
  const unsupported = [];

  if (!fileList) {
    return { videos, subtitles, unsupported };
  }

  for (const file of Array.from(fileList)) {
    if (!file || typeof file.name !== 'string') continue;

    if (isSupportedSubtitleFileName(file.name)) {
      subtitles.push(file);
    } else if (
      isSupportedVideoFileName(file.name)
      || (typeof file.type === 'string' && file.type.startsWith('video/'))
    ) {
      videos.push(file);
    } else {
      unsupported.push(file);
    }
  }

  return { videos, subtitles, unsupported };
}

/**
 * Determine whether a DragEvent's DataTransfer carries external files
 * (prevents internal text/slider drags from triggering the drop overlay).
 *
 * @param {DataTransfer | null | undefined} dataTransfer
 * @returns {boolean}
 */
export function dataTransferHasFiles(dataTransfer) {
  if (!dataTransfer) return false;
  if (dataTransfer.types && Array.from(dataTransfer.types).includes('Files')) {
    return true;
  }
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

/**
 * Register the offline COOP/COEP-preserving PWA Service Worker safely without
 * blocking initial render.
 */
function registerServiceWorker() {
  if (
    typeof navigator === 'undefined'
    || !('serviceWorker' in navigator)
    || typeof window === 'undefined'
  ) {
    return;
  }
  const protocol = window.location?.protocol;
  if (protocol !== 'https:' && protocol !== 'http:') {
    return;
  }

  const doRegister = () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Service worker registration is progressive enhancement; never disrupt playback.
    });
  };

  if (document.readyState === 'complete') {
    doRegister();
  } else {
    window.addEventListener('load', doRegister, { once: true });
  }
}

/**
 * Initialize the player application against the current document.
 * @returns {{ player: VideoPlayer, handleIncomingFiles: (files: FileList | File[], opts?: { append?: boolean }) => Promise<void>, destroy: () => Promise<void> } | null}
 */
export function initApp() {
  if (typeof document === 'undefined') return null;

  const fileInput = document.getElementById('file-input');
  const folderInput = document.getElementById('folder-input');
  const fileSelectBtn = document.getElementById('file-select-btn');
  const folderSelectBtn = document.getElementById('folder-select-btn');
  const pwaInstallBtn = document.getElementById('pwa-install-btn');
  const controlsInstallBtn = document.getElementById('controls-install-btn');
  const dropZone = document.getElementById('drop-zone');
  const dropOverlay = document.getElementById('drop-overlay');
  const dropOverlayText = document.getElementById('drop-overlay-text');

  let pendingPickerAppend = false;

  const openFilePicker = ({ append = false } = {}) => {
    pendingPickerAppend = Boolean(append);
    fileInput?.click();
  };

  /**
   * Smart multi-file & folder handler shared by file picker, folder picker,
   * OS `launchQueue`, and global drag-and-drop.
   *
   * @param {FileList | File[]} fileList
   * @param {{ append?: boolean }} [opts]
   */
  const handleIncomingFiles = async (fileList, opts = {}) => {
    const append = Boolean(opts.append);
    const { videos, subtitles, unsupported } = classifyDroppedFiles(fileList);

    // Case 1: One or more video files (+ auto-matched companion subtitles).
    if (videos.length > 0) {
      await player.loadQueue(videos, { subtitles, append });
      return;
    }

    // Case 2: External subtitle file(s) only.
    if (subtitles.length > 0) {
      if (player.hasActiveFile()) {
        for (let i = 0; i < subtitles.length; i += 1) {
          await player.loadExternalSubtitle(subtitles[i], {
            activate: i === 0,
            silent: i > 0,
          });
        }
      } else {
        player.showStatus(
          'Open a Video First',
          'Drop or select a video file or folder first (or drop videos and subtitle files together).',
          STATUS_LEVEL.INFO,
          { autoHideMs: 6000 },
        );
      }
      return;
    }

    // Case 3: Unsupported file(s) — non-blocking status notice (never alert()).
    if (unsupported.length > 0) {
      player.showStatus(
        'No Supported Media Found',
        'Choose video files (MP4, MKV, WebM, MOV, M4V, TS, AVI, FLV, OGV), a folder of videos, or subtitles (.srt, .vtt, .ass, .ssa, .sup).',
        STATUS_LEVEL.WARNING,
        { autoHideMs: 6000 },
      );
    }
  };

  const openFolderPicker = async ({ append = false } = {}) => {
    pendingPickerAppend = Boolean(append);

    if (typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function') {
      try {
        const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
        const files = await readDirectoryHandle(dirHandle);
        if (files.length > 0) {
          await handleIncomingFiles(files, { append });
        } else {
          player.showStatus(
            'Empty Folder',
            'No media or subtitle files were found in the selected folder.',
            STATUS_LEVEL.INFO,
            { autoHideMs: 5000 },
          );
        }
        return;
      } catch (err) {
        // User cancelled directory picker cleanly.
        if (err?.name === 'AbortError') return;
        // Fall through to webkitdirectory input on permission/API fallback.
      }
    }

    folderInput?.click();
  };

  const player = new VideoPlayer({
    onOpenFileRequest: openFilePicker,
    onOpenFolderRequest: (opts) => {
      openFolderPicker(opts).catch(() => {});
    },
  });

  const abortController = new AbortController();
  const { signal } = abortController;

  // File & folder picker button bindings
  if (fileSelectBtn) {
    fileSelectBtn.addEventListener('click', () => {
      openFilePicker({ append: false });
    }, { signal });
  }

  if (folderSelectBtn) {
    folderSelectBtn.addEventListener('click', () => {
      openFolderPicker({ append: false }).catch(() => {});
    }, { signal });
  }

  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const files = fileInput.files ? Array.from(fileInput.files) : [];
      const append = pendingPickerAppend;
      pendingPickerAppend = false;
      fileInput.value = '';
      if (files.length > 0) {
        handleIncomingFiles(files, { append }).catch(() => {});
      }
    }, { signal });
  }

  if (folderInput) {
    folderInput.addEventListener('change', () => {
      const files = folderInput.files ? Array.from(folderInput.files) : [];
      const append = pendingPickerAppend;
      pendingPickerAppend = false;
      folderInput.value = '';
      if (files.length > 0) {
        handleIncomingFiles(files, { append }).catch(() => {});
      }
    }, { signal });
  }

  // PWA Install Prompt (`beforeinstallprompt`)
  let deferredInstallPrompt = null;
  const setInstallButtonsVisible = (visible) => {
    pwaInstallBtn?.classList.toggle('hidden', !visible);
    controlsInstallBtn?.classList.toggle('hidden', !visible);
  };

  const triggerPwaInstall = async () => {
    if (!deferredInstallPrompt) return;
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice?.outcome === 'accepted') {
        setInstallButtonsVisible(false);
        player.showOsd('Installing Local Media Player…', 2000);
      } else {
        setInstallButtonsVisible(false);
      }
    } catch {
      setInstallButtonsVisible(false);
    }
  };

  pwaInstallBtn?.addEventListener('click', () => {
    triggerPwaInstall().catch(() => {});
  }, { signal });

  controlsInstallBtn?.addEventListener('click', () => {
    triggerPwaInstall().catch(() => {});
  }, { signal });

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      setInstallButtonsVisible(true);
    }, { signal });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      setInstallButtonsVisible(false);
      player.showOsd('App installed', 2000);
    }, { signal });

    // OS File-Handler launch support (`window.launchQueue`)
    if ('launchQueue' in window && typeof window.launchQueue?.setConsumer === 'function') {
      try {
        window.launchQueue.setConsumer(async (launchParams) => {
          const handles = Array.isArray(launchParams?.files) ? launchParams.files : [];
          if (handles.length === 0) return;

          const launchedFiles = [];
          for (const handle of handles) {
            if (!handle || typeof handle.getFile !== 'function') continue;
            try {
              const f = await handle.getFile();
              if (f) {
                try {
                  Object.defineProperty(f, '_fileHandle', {
                    value: handle,
                    configurable: true,
                    enumerable: false,
                    writable: true,
                  });
                } catch { /* noop */ }
                launchedFiles.push(f);
              }
            } catch {
              // Skip unreadable launch handle cleanly.
            }
          }

          if (launchedFiles.length > 0) {
            await handleIncomingFiles(launchedFiles, { append: false });
          }
        });
      } catch {
        // Ignore launchQueue registration errors on unsupported hosts.
      }
    }
  }

  // Global flicker-free drag-and-drop (files + recursive folders!)
  let dragDepth = 0;

  const showDragFeedback = () => {
    if (player.isPlayerVisible()) {
      dropZone?.classList.remove('drag-over');
      if (dropOverlayText) {
        dropOverlayText.textContent = player.hasActiveFile()
          ? 'Drop videos, folder, or subtitle (.srt, .vtt, .ass, .sup) to load'
          : 'Drop videos, folder, or subtitles to load';
      }
      dropOverlay?.classList.remove('hidden');
    } else {
      dropOverlay?.classList.add('hidden');
      dropZone?.classList.add('drag-over');
    }
  };

  const hideDragFeedback = () => {
    dragDepth = 0;
    dropZone?.classList.remove('drag-over');
    dropOverlay?.classList.add('hidden');
  };

  window.addEventListener('dragenter', (e) => {
    if (!dataTransferHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth += 1;
    if (dragDepth === 1) {
      showDragFeedback();
    }
  }, { signal });

  window.addEventListener('dragover', (e) => {
    if (!dataTransferHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    if (dragDepth === 0) {
      dragDepth = 1;
      showDragFeedback();
    }
  }, { signal });

  window.addEventListener('dragleave', (e) => {
    if (dragDepth <= 0) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      hideDragFeedback();
    }
  }, { signal });

  window.addEventListener('drop', (e) => {
    const hasFiles = dataTransferHasFiles(e.dataTransfer);
    hideDragFeedback();
    if (!hasFiles) return;

    e.preventDefault();
    // Must invoke `extractFilesFromDataTransfer` synchronously before yielding!
    const extractPromise = extractFilesFromDataTransfer(e.dataTransfer);
    extractPromise
      .then((files) => {
        if (files.length > 0) {
          return handleIncomingFiles(files, { append: false });
        }
        return undefined;
      })
      .catch(() => {});
  }, { signal });

  window.addEventListener('dragend', () => {
    hideDragFeedback();
  }, { signal });

  window.addEventListener('blur', () => {
    if (dragDepth > 0) {
      hideDragFeedback();
    }
  }, { signal });

  registerServiceWorker();

  const destroy = async () => {
    abortController.abort();
    hideDragFeedback();
    await player.destroy();
  };

  return { player, handleIncomingFiles, destroy };
}

// Auto-bootstrap in browser environments (zero side effects in Node unit tests).
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const bootstrap = () => {
    const app = initApp();
    if (app) {
      window.__localMediaPlayer = app.player;
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
}
