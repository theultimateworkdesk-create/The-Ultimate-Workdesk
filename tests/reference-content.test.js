'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'reference-content.js'), 'utf8');
const noteKey = 'workdesk-reference-note';
const versionedNotePrefix = `${noteKey}:version:`;

function createHarness({ storage = {}, timeOrigin = 1000 } = {}) {
  const timers = new Map();
  const writes = [];
  const panels = [];
  const windowListeners = {};
  const documentListeners = {};
  const errors = [];
  let nextTimer = 1;
  const stored = { ...storage };
  const document = {
    host: null,
    visibilityState: 'visible',
    addEventListener(name, handler) {
      documentListeners[name] = handler;
    },
    getElementById(id) {
      return id === 'uw-reference-workspace' ? this.host : null;
    },
    createElement() {
      const panel = {
        input: { value: '', handlers: {}, addEventListener(name, handler) { this.handlers[name] = handler; } },
        status: { textContent: '', isConnected: false },
        button: { handlers: {}, addEventListener(name, handler) { this.handlers[name] = handler; } },
      };
      const shadow = {
        querySelector(selector) {
          if (selector === 'textarea') return panel.input;
          if (selector === 'button') return panel.button;
          return panel.status;
        },
      };
      const host = {
        id: '',
        style: {},
        attachShadow() { return shadow; },
        remove() {
          if (document.host === this) document.host = null;
          panel.status.isConnected = false;
        },
      };
      panel.host = host;
      panels.push(panel);
      return host;
    },
    documentElement: {
      append(host) {
        document.host = host;
        const panel = panels.find(candidate => candidate.host === host);
        panel.status.isConnected = true;
      },
    },
  };
  const chrome = {
    storage: {
      local: {
        get(keys) {
          if (keys === null) return Promise.resolve({ ...stored });
          const names = Array.isArray(keys) ? keys : [keys];
          return Promise.resolve(Object.fromEntries(names.filter(key => key in stored).map(key => [key, stored[key]])));
        },
        set(values) {
          return new Promise((resolve, reject) => {
            writes.push({
              values,
              resolve() {
                Object.assign(stored, values);
                resolve();
              },
              reject,
            });
          });
        },
        remove(keys) {
          for (const key of keys) delete stored[key];
          return Promise.resolve();
        },
      },
    },
  };
  const context = vm.createContext({
    document,
    window: { addEventListener(name, handler) { windowListeners[name] = handler; } },
    chrome,
    performance: { timeOrigin },
    console: {
      error(...args) { errors.push(args); },
      warn(...args) { errors.push(args); },
    },
    setTimeout(handler) {
      const id = nextTimer++;
      timers.set(id, handler);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });

  return {
    document,
    documentListeners,
    errors,
    panels,
    stored,
    windowListeners,
    writes,
    evaluate() {
      vm.runInContext(source, context);
    },
    fireTimer() {
      const next = timers.entries().next().value;
      if (!next) return false;
      timers.delete(next[0]);
      next[1]();
      return true;
    },
    async settle() {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('pagehide dispatches the newest note while an older write is pending', async () => {
  const harness = createHarness({ storage: { [noteKey]: 'saved note' } });
  harness.evaluate();
  await harness.settle();

  const input = harness.panels[0].input;
  input.value = 'older edit';
  input.handlers.input();
  harness.fireTimer();
  assert.equal(harness.writes.length, 1);

  input.value = 'newest edit';
  input.handlers.input();
  harness.windowListeners.pagehide();
  assert.equal(harness.writes.length, 2, 'pagehide must dispatch without awaiting the older write');

  const [olderKey] = Object.keys(harness.writes[0].values);
  const [newestKey] = Object.keys(harness.writes[1].values);
  assert.ok(newestKey > olderKey, 'newer revisions use a later immutable storage key');

  harness.writes[1].resolve();
  await harness.settle();
  harness.writes[0].resolve();
  await harness.settle();

  const reopened = createHarness({ storage: harness.stored, timeOrigin: 2000 });
  reopened.evaluate();
  await reopened.settle();
  assert.equal(reopened.panels[0].input.value, 'newest edit');
});

test('rapid consecutive edits debounce to the latest value', async () => {
  const harness = createHarness();
  harness.evaluate();
  await harness.settle();
  const input = harness.panels[0].input;

  input.value = 'first';
  input.handlers.input();
  input.value = 'final';
  input.handlers.input();
  assert.equal(harness.fireTimer(), true);
  assert.equal(harness.writes.length, 1);
  assert.equal(Object.values(harness.writes[0].values)[0], 'final');

  harness.writes[0].resolve();
  await harness.settle();
  assert.equal(harness.panels[0].status.textContent, 'Saved locally in this browser.');
});

test('close and reopen preserves the latest pending note', async () => {
  const harness = createHarness({ storage: { [noteKey]: 'existing note' } });
  harness.evaluate();
  await harness.settle();
  const input = harness.panels[0].input;
  input.value = 'latest note';
  input.handlers.input();
  harness.panels[0].button.handlers.click();
  assert.equal(harness.writes.length, 1, 'close flushes before the debounce timer');

  harness.evaluate();
  await harness.settle();
  assert.equal(harness.panels[1].input.value, 'latest note');
  assert.equal(harness.stored[noteKey], 'existing note', 'the legacy note remains preserved');

  harness.writes[0].resolve();
  await harness.settle();
  assert.ok(Object.values(harness.stored).includes('latest note'));
});

test('storage failure shows an error and never reports a successful save', async () => {
  const harness = createHarness({ storage: { [noteKey]: 'saved note' } });
  harness.evaluate();
  await harness.settle();
  const input = harness.panels[0].input;
  input.value = 'unsaved edit';
  input.handlers.input();
  harness.fireTimer();
  harness.writes[0].reject(new Error('storage unavailable'));
  await harness.settle();

  assert.equal(harness.panels[0].status.textContent, 'Could not save notes. Check extension storage.');
  assert.notEqual(harness.panels[0].status.textContent, 'Saved locally in this browser.');
  assert.equal(harness.stored[noteKey], 'saved note');
});
