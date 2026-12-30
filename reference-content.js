'use strict';

(() => {
  const stateKey = '__uwReferenceWorkspaceState';
  const noteKey = 'workdesk-reference-note';
  const versionedNotePrefix = `${noteKey}:version:`;
  const state = globalThis[stateKey] || (globalThis[stateKey] = {
    epoch: String(Math.floor(performance.timeOrigin * 1000)).padStart(16, '0'),
    revision: 0,
    latestNote: '',
    hasUnsavedNote: false,
    saveTimer: null,
    visibilityChangeHandler: null,
    pageHideHandler: null,
  });

  function versionedNoteKey(revision) {
    return `${versionedNotePrefix}${state.epoch}:${String(revision).padStart(12, '0')}`;
  }

  function readStoredNote(stored) {
    const keys = Object.keys(stored).filter(key => key.startsWith(versionedNotePrefix) && typeof stored[key] === 'string').sort();
    return keys.length ? stored[keys[keys.length - 1]] : typeof stored[noteKey] === 'string' ? stored[noteKey] : '';
  }

  async function pruneOlderNotes(currentKey) {
    try {
      const stored = await chrome.storage.local.get(null);
      const olderKeys = Object.keys(stored).filter(key => key.startsWith(versionedNotePrefix) && key < currentKey);
      if (olderKeys.length) await chrome.storage.local.remove(olderKeys);
    } catch (error) {
      console.warn('Could not clean older reference workspace notes:', error);
    }
  }

  function persistNote(revision = state.revision) {
    if (!state.hasUnsavedNote || revision !== state.revision) return Promise.resolve(false);
    const key = versionedNoteKey(revision);
    let write;
    try {
      write = chrome.storage.local.set({ [key]: state.latestNote });
    } catch (error) {
      return Promise.reject(error);
    }
    return Promise.resolve(write).then(() => {
      if (revision === state.revision) {
        state.hasUnsavedNote = false;
        void pruneOlderNotes(key);
      }
      return true;
    });
  }

  function flushPendingSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    return persistNote();
  }

  function reportSaveError(error, status, revision = state.revision) {
    console.error('Could not save reference workspace notes:', error);
    if (revision === state.revision && state.hasUnsavedNote && status?.isConnected) {
      status.textContent = 'Could not save notes. Check extension storage.';
    }
  }

  if (!state.pageHideHandler) {
    state.pageHideHandler = () => {
      flushPendingSave().catch(error => reportSaveError(error));
    };
    window.addEventListener('pagehide', state.pageHideHandler);
  }
  if (!state.visibilityChangeHandler) {
    state.visibilityChangeHandler = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSave().catch(error => reportSaveError(error));
      }
    };
    document.addEventListener('visibilitychange', state.visibilityChangeHandler);
  }

  const existing = document.getElementById('uw-reference-workspace');
  if (existing) {
    existing.remove();
    flushPendingSave().catch(error => reportSaveError(error));
    return;
  }

  const host = document.createElement('aside');
  host.id = 'uw-reference-workspace';
  host.style.cssText = 'all:initial;position:fixed;right:20px;bottom:20px;z-index:2147483647;width:300px;max-width:calc(100vw - 32px);font:13px Arial,sans-serif;color:#19364e;';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `
    <style>
      *{box-sizing:border-box}
      .panel{background:#fff;border:1px solid #cfe8f5;border-radius:14px;box-shadow:0 10px 35px #19364e33;overflow:hidden}
      header{display:flex;align-items:center;justify-content:space-between;padding:11px 13px;background:linear-gradient(110deg,#fff,#e4f5ff);font-weight:700}
      button{border:1px solid #d7ebf5;border-radius:8px;padding:5px 9px;background:#f4fbff;color:#347fa7;font:inherit;cursor:pointer}
      textarea{display:block;width:calc(100% - 24px);min-height:145px;margin:12px;padding:10px;border:1px solid #dcecf4;border-radius:9px;background:#fbfeff;color:#19364e;font:13px/1.5 Arial,sans-serif;resize:vertical}
      p{margin:0;padding:0 12px 11px;color:#7890a2;font-size:11px}
      textarea:focus,button:focus-visible{outline:2px solid #78c9ed;outline-offset:2px}
    </style>
    <section class="panel" aria-label="Floating reference workspace">
      <header><span>UW Reference Workspace</span><button type="button" aria-label="Close reference workspace">Close</button></header>
      <textarea aria-label="Private reference notes" placeholder="Keep a note while you browse..."></textarea>
      <p role="status" aria-live="polite">Notes save locally in this browser.</p>
    </section>`;
  const input = shadow.querySelector('textarea');
  const status = shadow.querySelector('[role="status"]');

  shadow.querySelector('button').addEventListener('click', () => {
    host.remove();
    flushPendingSave().catch(error => reportSaveError(error));
  });
  input.addEventListener('input', () => {
    state.revision += 1;
    state.latestNote = input.value;
    state.hasUnsavedNote = true;
    const revision = state.revision;
    clearTimeout(state.saveTimer);
    status.textContent = 'Saving locally...';
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      persistNote(revision).then(saved => {
        if (saved && state.revision === revision && !state.hasUnsavedNote) {
          status.textContent = 'Saved locally in this browser.';
        }
      }).catch(error => reportSaveError(error, status, revision));
    }, 250);
  });

  const loadRevision = state.revision;
  chrome.storage.local.get(null).then(result => {
    if (state.revision !== loadRevision || state.hasUnsavedNote) {
      input.value = state.latestNote;
      if (state.hasUnsavedNote) flushPendingSave().catch(error => reportSaveError(error, status));
      return;
    }
    state.latestNote = readStoredNote(result);
    input.value = state.latestNote;
  }).catch(error => {
    console.error('Could not load reference workspace notes:', error);
    if (state.revision === loadRevision) status.textContent = 'Could not load notes. Check extension storage.';
  });

  document.documentElement.append(host);
})();
