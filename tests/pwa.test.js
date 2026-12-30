'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const transfer = require('../shared/workspace-transfer.js');

const root = path.join(__dirname, '..');
const appSource = fs.readFileSync(path.join(root, 'pwa', 'app.js'), 'utf8');
const serviceWorkerSource = fs.readFileSync(path.join(root, 'pwa', 'sw.js'), 'utf8');
const transferSource = fs.readFileSync(path.join(root, 'shared', 'workspace-transfer.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'pwa', 'index.html'), 'utf8');

class FakeElement {
  constructor(id = '', dataset = {}) {
    this.id = id;
    this.dataset = dataset;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.open = false;
    this.isConnected = true;
    this.disabled = false;
    this.checked = false;
    this.style = {};
    this.handlers = new Map();
    this.classes = new Set();
    this.classList = {
      add: name => this.classes.add(name),
      remove: name => this.classes.delete(name),
      contains: name => this.classes.has(name),
      toggle: (name, force) => {
        const enabled = force === undefined ? !this.classes.has(name) : force;
        if (enabled) this.classes.add(name);
        else this.classes.delete(name);
        return enabled;
      },
    };
    this.parentElement = { setAttribute: (name, value) => { this.parentAttributes ??= {}; this.parentAttributes[name] = value; } };
  }

  addEventListener(type, handler) {
    const listeners = this.handlers.get(type) || [];
    listeners.push(handler);
    this.handlers.set(type, listeners);
  }

  async trigger(type, extra = {}) {
    const event = {
      currentTarget: this,
      target: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      ...extra,
    };
    for (const handler of this.handlers.get(type) || []) await handler(event);
    if (type === 'cancel' && !event.defaultPrevented) this.close();
  }

  reportValidity() { return true; }
  reset() {}
  focus() { this.focused = true; }
  showModal() { this.open = true; }
  close() {
    if (!this.open) return;
    this.open = false;
    for (const handler of this.handlers.get('close') || []) handler({ currentTarget: this, target: this });
  }
  querySelector(selector) {
    if (selector !== 'input, select, textarea') return null;
    this.firstFocusable ??= new FakeElement('firstDialogField');
    return this.firstFocusable;
  }
  select() { this.selected = true; }
  click() { this.clicked = true; }
  matches(selector) { return selector === '[data-check]' && this.dataset.check !== undefined; }
  closest(selector) {
    const keys = {
      '[data-delete-type][data-delete-id]': ['deleteType', 'deleteId'],
      '[data-edit-type][data-edit-id]': ['editType', 'editId'],
      '[data-proposal-open]': ['proposalOpen'],
      '[data-proposal-copy]': ['proposalCopy'],
      '[data-go]': ['go'],
    }[selector];
    return keys?.every(key => this.dataset[key] !== undefined) ? this : null;
  }
}

function createIndexedDB({ failReads = false, failWrites = false, saved = null } = {}) {
  const records = new Map(saved ? [['current', structuredClone(saved)]] : []);
  const database = {
    objectStoreNames: { contains: name => name === 'workspace' },
    createObjectStore() {},
    transaction() {
      const writes = new Map();
      const transaction = {
        error: null,
        pending: 0,
        aborted: false,
        abort() {
          transaction.aborted = true;
          queueMicrotask(() => transaction.onabort?.());
        },
      };
      const schedule = callback => {
        transaction.pending += 1;
        queueMicrotask(() => {
          callback();
          transaction.pending -= 1;
          if (!transaction.pending && !transaction.aborted) {
            for (const [key, value] of writes) records.set(key, value);
            transaction.oncomplete?.();
          }
        });
      };
      transaction.objectStore = () => ({
        get(key) {
          const request = {};
          schedule(() => {
            if (failReads) {
              request.error = new Error('read failed');
              transaction.error = request.error;
              transaction.aborted = true;
              request.onerror?.();
              return;
            }
            request.result = writes.has(key) ? writes.get(key) : records.get(key);
            request.onsuccess?.();
          });
          return request;
        },
        put(value, key) {
          schedule(() => {
            if (failWrites) {
              transaction.error = new Error('write failed');
              transaction.aborted = true;
              transaction.onerror?.();
              transaction.onabort?.();
              return;
            }
            writes.set(key, structuredClone(value));
          });
        },
      });
      return transaction;
    },
  };
  const indexedDB = {
    open() {
      const request = { result: database };
      queueMicrotask(() => {
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  return { indexedDB, records };
}

function createPwaHarness(options = {}) {
  const db = options.sharedDb || createIndexedDB(options);
  const nodes = new Map();
  const documentListeners = new Map();
  const downloads = [];
  const exportBlobs = [];
  const errors = [];
  const clipboardWrites = [];
  const openedTabs = [];
  const timeouts = new Map();
  const intervals = new Map();
  let nextTimer = 0;
  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, new FakeElement(id));
    return nodes.get(id);
  };
  for (const [, id] of html.matchAll(/\bid=["']([^"']+)["']/g)) getElementById(id);
  getElementById('taskFilter').value = 'all';
  getElementById('taskPriority').value = 'Medium';
  getElementById('invoiceCurrency').value = 'USD';
  getElementById('invoiceHours').value = '0';
  getElementById('invoiceRate').value = '0';
  getElementById('invoiceDescription').value = 'Professional services';

  const views = ['home', 'tasks', 'planner', 'clients', 'leads', 'proposals', 'time', 'invoices'].map(id => {
    const view = getElementById(id);
    view.classList.add('view');
    if (id === 'home') view.classList.add('active');
    return view;
  });
  const tabs = views.map(view => {
    const tab = new FakeElement('', { view: view.id });
    tab.classList.add('tab');
    if (view.id === 'home') tab.classList.add('active');
    return tab;
  });
  const document = {
    getElementById,
    createElement(tag) {
      const element = new FakeElement(tag);
      element.click = () => downloads.push({ href: element.href, download: element.download });
      return element;
    },
    addEventListener(type, handler) {
      const handlers = documentListeners.get(type) || [];
      handlers.push(handler);
      documentListeners.set(type, handlers);
    },
    querySelectorAll(selector) {
      if (selector === '.tab') return tabs;
      if (selector === '.tab, .view') return [...tabs, ...views];
      return [];
    },
    querySelector(selector) {
      const match = selector.match(/^\.tab\[data-view="([^"]+)"\]$/);
      return match ? tabs.find(tab => tab.dataset.view === match[1]) || null : null;
    },
  };
  class TestDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  class TestURL extends URL {
    static createObjectURL(blob) {
      exportBlobs.push(blob);
      return 'blob:workdesk-pwa-export';
    }
    static revokeObjectURL() {}
  }
  let clock = 1_000_000;
  const context = vm.createContext({
    document,
    window: { print() { openedTabs.push('print'); } },
    navigator: { clipboard: { async writeText(value) { clipboardWrites.push(value); } } },
    indexedDB: db.indexedDB,
    WorkdeskTransfer: undefined,
    URL: TestURL,
    Blob,
    TextEncoder,
    Date: TestDate,
    Element: FakeElement,
    crypto: { randomUUID: (() => { let id = 0; return () => `pwa-id-${++id}`; })() },
    FormData: class {
      constructor(form) { this.form = form; }
      get(name) { return this.form.values?.[name] ?? ''; }
    },
    location: { protocol: 'https:' },
    Intl,
    console: {
      error(...args) { errors.push(args); },
      warn(...args) { errors.push(args); },
    },
    setTimeout(handler) { const id = ++nextTimer; timeouts.set(id, handler); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(handler) { const id = ++nextTimer; intervals.set(id, handler); return id; },
    clearInterval(id) { intervals.delete(id); },
  });
  vm.runInContext(transferSource, context);
  vm.runInContext(appSource, context);

  return {
    clipboardWrites,
    downloads,
    errors,
    exportBlobs,
    getElementById,
    openedTabs,
    records: db.records,
    tabs,
    async start() { await context.window.WorkdeskPwaReady; },
    async triggerDocument(type, event) {
      for (const handler of documentListeners.get(type) || []) await handler(event);
    },
    async triggerForm(id, extra = {}) { await getElementById(id).trigger('submit', extra); },
    async triggerNode(id, type = 'click', extra = {}) { await getElementById(id).trigger(type, extra); },
    advance(milliseconds) { clock += milliseconds; },
  };
}

test('PWA stores tasks, plans, clients, and leads in IndexedDB', async () => {
  const app = createPwaHarness();
  await app.start();

  app.getElementById('taskName').value = 'Ship the PWA';
  app.getElementById('taskDueDate').value = '2026-12-23';
  await app.triggerForm('taskForm');
  app.getElementById('planName').value = 'Review roadmap';
  app.getElementById('planDate').value = '2026-12-24';
  app.getElementById('planTime').value = '09:30';
  await app.triggerForm('planForm');
  app.getElementById('clientName').value = 'Acme';
  app.getElementById('clientEmail').value = 'team@acme.test';
  await app.triggerForm('clientForm');
  app.getElementById('leadName').value = 'Northwind';
  app.getElementById('leadSource').value = 'Referral';
  await app.triggerForm('leadForm');

  const workspace = app.records.get('current');
  assert.equal(workspace.tasks[0].name, 'Ship the PWA');
  assert.equal(workspace.plans[0].time, '09:30');
  assert.equal(workspace.clients[0].email, 'team@acme.test');
  assert.equal(workspace.leads[0].source, 'Referral');
  assert.equal(app.getElementById('openCount').textContent, '1');
  assert.equal(app.getElementById('clientCount').textContent, '1');

  const reopened = createPwaHarness({ saved: workspace });
  await reopened.start();
  assert.equal(reopened.getElementById('openCount').textContent, '1');
  assert.match(reopened.getElementById('taskList').innerHTML, /Ship the PWA/);
});

test('PWA reopens with all eight feature data types persisted', async () => {
  const sharedDb = createIndexedDB();
  const app = createPwaHarness({ sharedDb });
  await app.start();

  app.getElementById('taskName').value = 'Persist task';
  await app.triggerForm('taskForm');
  app.getElementById('planName').value = 'Persist plan';
  await app.triggerForm('planForm');
  app.getElementById('clientName').value = 'Persist client';
  await app.triggerForm('clientForm');
  app.getElementById('leadName').value = 'Persist lead';
  await app.triggerForm('leadForm');

  app.getElementById('pClient').value = 'Persist client';
  app.getElementById('pService').value = 'research';
  app.getElementById('pNeed').value = 'persist proposal';
  await app.triggerNode('makeProposal');
  await app.triggerNode('saveProposal');

  app.getElementById('timerProject').value = 'Completed session';
  await app.triggerNode('timerStart');
  app.advance(30_000);
  await app.triggerNode('timerStop');
  app.getElementById('timerProject').value = 'Running session';
  await app.triggerNode('timerStart');

  app.getElementById('invoiceClient').value = 'Persist client';
  app.getElementById('invoiceNumber').value = 'INV-PERSIST';
  app.getElementById('invoiceDate').value = '2026-12-23';
  app.getElementById('invoiceRate').value = '80';
  app.getElementById('invoiceHours').value = '1.5';
  app.getElementById('invoiceDescription').value = 'Persisted work';
  app.getElementById('invoiceApproved').checked = true;
  await app.triggerForm('invoiceForm');

  const reopened = createPwaHarness({ sharedDb });
  await reopened.start();
  const workspace = sharedDb.records.get('current');
  for (const key of ['tasks', 'plans', 'clients', 'leads', 'proposals', 'timeEntries']) {
    assert.equal(workspace[key].length, 1, `${key} persisted`);
    assert.equal(reopened.records.get('current')[key].length, 1, `${key} reloaded`);
  }
  assert.equal(workspace.timer.project, 'Running session');
  assert.equal(reopened.records.get('current').timer.project, 'Running session');
  assert.equal(workspace.invoiceDraft.number, 'INV-PERSIST');
  assert.equal(reopened.records.get('current').invoiceDraft.number, 'INV-PERSIST');
  assert.match(reopened.getElementById('taskList').innerHTML, /Persist task/);
  assert.match(reopened.getElementById('planList').innerHTML, /Persist plan/);
  assert.match(reopened.getElementById('clientList').innerHTML, /Persist client/);
  assert.match(reopened.getElementById('leadList').innerHTML, /Persist lead/);
  assert.match(reopened.getElementById('proposalList').innerHTML, /Persist client · research/);
  assert.match(reopened.records.get('current').proposals[0].body, /persist proposal/);
  assert.match(reopened.getElementById('timeList').innerHTML, /Completed session/);
  assert.equal(reopened.getElementById('invoicePreview').hidden, false);
});

test('concurrent PWA windows detect stale saves and retain both user changes after retry', async () => {
  const sharedDb = createIndexedDB();
  const firstWindow = createPwaHarness({ sharedDb });
  const secondWindow = createPwaHarness({ sharedDb });
  await Promise.all([firstWindow.start(), secondWindow.start()]);

  firstWindow.getElementById('taskName').value = 'Saved by first window';
  await firstWindow.triggerForm('taskForm');
  secondWindow.getElementById('taskName').value = 'Saved by second window';
  await secondWindow.triggerForm('taskForm');

  let savedTasks = sharedDb.records.get('current').tasks;
  assert.deepEqual(savedTasks.map(task => task.name), ['Saved by first window']);
  assert.match(secondWindow.getElementById('appStatus').textContent, /newer workspace was saved in another window/);
  assert.match(secondWindow.getElementById('taskList').innerHTML, /Saved by first window/);

  await secondWindow.triggerForm('taskForm');
  savedTasks = sharedDb.records.get('current').tasks;
  assert.deepEqual(savedTasks.map(task => task.name), ['Saved by second window', 'Saved by first window']);
});

test('PWA edits and deletes client and lead records', async () => {
  const app = createPwaHarness();
  await app.start();
  app.getElementById('clientName').value = 'Acme';
  await app.triggerForm('clientForm');
  app.getElementById('leadName').value = 'Northwind';
  await app.triggerForm('leadForm');

  const clientId = app.records.get('current').clients[0].id;
  const leadId = app.records.get('current').leads[0].id;
  const editTarget = new FakeElement('', { editType: 'clients', editId: clientId });
  await app.triggerDocument('click', { target: editTarget });
  app.getElementById('editForm').values = { name: 'Acme Group', email: '', note: '', followUp: '' };
  await app.triggerForm('editForm');
  assert.equal(app.records.get('current').clients[0].name, 'Acme Group');

  const deleteTarget = new FakeElement('', { deleteType: 'leads', deleteId: leadId });
  await app.triggerDocument('click', { target: deleteTarget });
  assert.equal(app.records.get('current').leads.length, 0);
});

test('PWA edit and import dialogs expose names and manage keyboard focus', async () => {
  assert.match(html, /<dialog id="editDialog"[^>]*aria-labelledby="editDialogTitle"/);
  assert.match(html, /<dialog id="importDialog"[^>]*aria-labelledby="importTitle"[^>]*aria-describedby="importSummary importWarning"/);
  assert.match(appSource, /<h2 id="editDialogTitle">/);
  assert.match(appSource, /\$\('editDialog'\)\.showModal\(\)/);
  assert.match(appSource, /\$\('importDialog'\)\.showModal\(\)/);

  const app = createPwaHarness();
  await app.start();
  app.getElementById('clientName').value = 'Focusable client';
  await app.triggerForm('clientForm');
  const editTrigger = new FakeElement('', { editType: 'clients', editId: app.records.get('current').clients[0].id });
  await app.triggerDocument('click', { target: editTrigger });

  const editDialog = app.getElementById('editDialog');
  assert.equal(editDialog.open, true);
  assert.equal(app.getElementById('editForm').firstFocusable.focused, true);
  await editDialog.trigger('cancel');
  assert.equal(editDialog.open, false);
  assert.equal(editTrigger.focused, true);

  const importTrigger = app.getElementById('chooseImport');
  await app.triggerNode('chooseImport');
  const imported = transfer.createExport({
    tasks: [], plans: [], clients: [], leads: [], proposals: [], timeEntries: [], timer: null, invoiceDraft: null,
  });
  const fileInput = app.getElementById('importFile');
  await fileInput.trigger('change', {
    currentTarget: Object.assign(fileInput, { files: [{ async text() { return JSON.stringify(imported); } }] }),
  });

  const importDialog = app.getElementById('importDialog');
  assert.equal(importDialog.open, true);
  assert.equal(app.getElementById('cancelImport').focused, true);
  await importDialog.trigger('cancel');
  assert.equal(importDialog.open, false);
  assert.equal(importTrigger.focused, true);
});

test('PWA proposal builder, timer, and invoice persist complete records', async () => {
  const app = createPwaHarness();
  await app.start();
  app.getElementById('pClient').value = 'Acme';
  app.getElementById('pService').value = 'research';
  app.getElementById('pNeed').value = 'reduce churn';
  await app.triggerNode('makeProposal');
  await app.triggerNode('saveProposal');
  assert.match(app.records.get('current').proposals[0].body, /reduce churn/);

  app.getElementById('timerProject').value = 'Consulting';
  await app.triggerNode('timerStart');
  app.advance(65_000);
  await app.triggerNode('timerStop');
  assert.equal(app.records.get('current').timer, null);
  assert.equal(app.records.get('current').timeEntries[0].durationMs, 65_000);

  app.getElementById('invoiceClient').value = 'Acme';
  app.getElementById('invoiceEmail').value = 'billing@acme.test';
  app.getElementById('invoiceNumber').value = 'INV-100';
  app.getElementById('invoiceDate').value = '2026-12-22';
  app.getElementById('invoiceRate').value = '75';
  app.getElementById('invoiceHours').value = '2';
  app.getElementById('invoiceDescription').value = 'Consulting';
  app.getElementById('invoiceApproved').checked = true;
  await app.triggerForm('invoiceForm');
  assert.equal(app.records.get('current').invoiceDraft.hours, 2);
  assert.match(app.getElementById('invoiceSummary').textContent, /150\.00 USD/);
  await app.triggerNode('printInvoice');
  assert.deepEqual(app.openedTabs, ['print']);
});

test('PWA import previews before replacement, then exports the imported workspace', async () => {
  const app = createPwaHarness({ saved: {
    tasks: [{ id: 'old-task', name: 'Old task' }],
    plans: [], clients: [], leads: [], proposals: [], timeEntries: [], timer: null, invoiceDraft: null,
  } });
  await app.start();
  const imported = transfer.createExport({
    tasks: [{ id: 'new-task', name: 'New task' }],
    jobs: [{ id: 'new-job', name: 'Imported opportunity', source: 'Referral' }],
    plans: [], clients: [], leads: [], proposals: [], timeEntries: [], timer: null, invoiceDraft: null,
  });
  const fileInput = app.getElementById('importFile');
  await fileInput.trigger('change', {
    currentTarget: Object.assign(fileInput, { files: [{ async text() { return JSON.stringify(imported); } }] }),
  });
  assert.equal(app.getElementById('importDialog').open, true);
  assert.equal(app.records.get('current').tasks[0].name, 'Old task');
  await app.triggerNode('confirmImport');
  assert.equal(app.records.get('current').tasks[0].name, 'New task');
  assert.deepEqual(app.records.get('current').jobs, imported.workspace.jobs);
  assert.equal(app.getElementById('importDialog').open, false);

  await app.triggerNode('exportWorkspace');
  assert.equal(app.downloads.length, 1);
  const exported = JSON.parse(await app.exportBlobs[0].text());
  assert.equal(exported.workspace.tasks[0].name, 'New task');
  assert.deepEqual(exported.workspace.jobs, imported.workspace.jobs);
  assert.equal(exported.schemaVersion, 2);
});

test('PWA disables writes after IndexedDB read failure and restores state after write failure', async () => {
  const failedRead = createPwaHarness({ failReads: true });
  await failedRead.start();
  failedRead.getElementById('taskName').value = 'Must not save';
  await failedRead.triggerForm('taskForm');
  assert.equal(failedRead.records.has('current'), false);
  assert.match(failedRead.getElementById('appStatus').textContent, /Changes are disabled/);

  const failedWrite = createPwaHarness({ failWrites: true });
  await failedWrite.start();
  failedWrite.getElementById('taskName').value = 'Failed write';
  await failedWrite.triggerForm('taskForm');
  assert.equal(failedWrite.records.has('current'), false);
  assert.match(failedWrite.getElementById('appStatus').textContent, /previous data has been restored/);
});

test('PWA install manifest references valid icons and a project-relative app scope', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'pwa', 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.match(html, /rel="manifest" href="manifest\.webmanifest"/);
  for (const icon of manifest.icons) {
    const file = fs.readFileSync(path.join(root, 'pwa', icon.src));
    assert.equal(file.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(file.readUInt32BE(16), Number(icon.sizes.split('x')[0]));
    assert.equal(file.readUInt32BE(20), Number(icon.sizes.split('x')[1]));
  }
});

test('service worker precaches the local app shell and serves cached navigation offline', async () => {
  const handlers = new Map();
  const cached = new Map();
  const cache = {
    async addAll(paths) {
      for (const asset of paths) cached.set(asset, { asset });
    },
    async put(key, response) { cached.set(typeof key === 'string' ? key : key.url, response); },
  };
  const context = vm.createContext({
    self: {
      location: { origin: 'https://example.test' },
      clients: { async claim() {} },
      addEventListener(name, handler) { handlers.set(name, handler); },
      async skipWaiting() {},
    },
    caches: {
      async open() { return cache; },
      async keys() { return ['tuw-pwa-shell-v0', 'other-cache']; },
      async delete(key) { return key === 'tuw-pwa-shell-v0'; },
      async match(key) { return cached.get(key); },
    },
    fetch: async () => { throw new Error('offline'); },
    URL,
    Promise,
  });
  vm.runInContext(serviceWorkerSource, context);
  let install;
  handlers.get('install')({ waitUntil(promise) { install = promise; } });
  await install;
  assert.ok(cached.has('./index.html'));
  assert.ok(cached.has('../shared/workspace-transfer.js'));

  let navigation;
  handlers.get('fetch')({
    request: { method: 'GET', mode: 'navigate', url: 'https://example.test/pwa/' },
    respondWith(promise) { navigation = promise; },
  });
  assert.deepEqual(await navigation, { asset: './index.html' });
});

test('Pages deployment is manual, restricted to main, and stages the hub and PWA', () => {
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'deploy-pages.yml'), 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s+push:/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /ref: main/);
  assert.match(workflow, /cp -R pwa\/\. _site\/pwa\//);
  assert.match(workflow, /cp shared\/workspace-transfer\.js shared\/workdesk-theme\.css _site\/shared\//);
  assert.match(workflow, /cp index\.html hub\.css TUW-v1\.1\.0\.zip _site\//);
  assert.match(workflow, /actions\/deploy-pages@v4/);
});
