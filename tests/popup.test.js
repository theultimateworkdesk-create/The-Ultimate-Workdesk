'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const popupSource = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
const invoiceSource = fs.readFileSync(path.join(root, 'invoice.js'), 'utf8');
const transferSource = fs.readFileSync(path.join(root, 'shared', 'workspace-transfer.js'), 'utf8');

class FakeElement {
  constructor(id = '', dataset = {}) {
    this.id = id;
    this.dataset = dataset;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.open = false;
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
    this.parentElement = { setAttribute() {} };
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
      preventDefault() {},
      ...extra,
    };
    for (const handler of this.handlers.get(type) || []) await handler(event);
  }

  reportValidity() { return true; }
  reset() {}
  focus() { this.focused = true; }
  select() { this.selected = true; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  click() { this.clicked = true; }

  matches(selector) {
    return selector === '[data-check]' && this.dataset.check !== undefined;
  }

  closest(selector) {
    const keys = {
      '[data-del-type][data-del-id]': ['delType', 'delId'],
      '[data-edit-type][data-edit-id]': ['editType', 'editId'],
      '[data-proposal-open]': ['proposalOpen'],
      '[data-proposal-copy]': ['proposalCopy'],
      '[data-go]': ['go'],
    }[selector];
    return keys?.every(key => this.dataset[key] !== undefined) ? this : null;
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createPopupHarness({
  workspace = {},
  activeUrl = 'https://example.test/page',
  captureResult = { title: 'Example', url: 'https://example.test/page', selection: 'selected text', text: 'page text' },
  failWrites = false,
  failReads = false,
  now = 1_000_000,
} = {}) {
  const stored = { workdesk: clone(workspace) };
  const nodes = new Map();
  const documentHandlers = new Map();
  const intervals = new Map();
  const timeoutHandlers = new Map();
  const scriptCalls = [];
  const storageWrites = [];
  const openedUrls = [];
  const clipboardWrites = [];
  const errors = [];
  const downloads = [];
  const exportBlobs = [];
  const revokedUrls = [];
  let intervalId = 0;
  let timeoutId = 0;
  let uuid = 0;
  let clock = now;
  let activeTabUrl = activeUrl;

  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, new FakeElement(id));
    return nodes.get(id);
  };
  const popupHtml = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
  for (const [, id] of popupHtml.matchAll(/\bid=["']([^"']+)["']/g)) getElementById(id);

  getElementById('taskFilter').value = 'all';
  getElementById('invoiceCurrency').value = 'USD';
  getElementById('invoiceRate').value = '0';
  getElementById('invoiceHours').value = '0';
  getElementById('invoiceDescription').value = 'Professional services';

  const views = ['home', 'tasks', 'planner', 'clients', 'leads', 'jobs', 'proposals', 'time', 'invoices', 'capture']
    .map(name => {
      const element = getElementById(name);
      element.classList.add('view');
      if (name === 'home') element.classList.add('active');
      return element;
    });
  const tabs = views.map(view => {
    const tab = new FakeElement('', { view: view.id });
    tab.classList.add('tab');
    if (view.id === 'home') tab.classList.add('active');
    return tab;
  });

  const document = {
    getElementById,
    createElement(tagName) {
      const element = new FakeElement(tagName);
      element.click = () => downloads.push({ href: element.href, download: element.download });
      return element;
    },
    addEventListener(type, handler) {
      const listeners = documentHandlers.get(type) || [];
      listeners.push(handler);
      documentHandlers.set(type, listeners);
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
    constructor(...args) {
      super(...(args.length ? args : [clock]));
    }

    static now() { return clock; }
  }

  class TestURL extends URL {
    static createObjectURL(blob) {
      exportBlobs.push(blob);
      return 'blob:workdesk-export';
    }

    static revokeObjectURL(url) { revokedUrls.push(url); }
  }

  const chrome = {
    storage: {
      local: {
        async get(key) {
          if (failReads) throw new Error('storage unavailable');
          if (key === null) return clone(stored);
          return key in stored ? { [key]: clone(stored[key]) } : {};
        },
        async set(values) {
          if (failWrites) throw new Error('storage unavailable');
          const snapshot = clone(values);
          storageWrites.push(snapshot);
          Object.assign(stored, snapshot);
        },
      },
    },
    tabs: {
      async query() {
        return [{ id: 7, url: activeTabUrl }];
      },
    },
    scripting: {
      async executeScript(details) {
        scriptCalls.push(details);
        return details.func ? [{ result: clone(captureResult) }] : [];
      },
    },
    runtime: {
      getURL(file) { return `chrome-extension://test/${file}`; },
    },
  };

  const context = vm.createContext({
    document,
    window: {
      open: (...args) => openedUrls.push(args),
    },
    chrome,
    Blob,
    TextEncoder,
    navigator: { clipboard: { async writeText(value) { clipboardWrites.push(value); } } },
    Element: FakeElement,
    URL: TestURL,
    Date: TestDate,
    FormData: class {
      constructor(form) { this.form = form; }
      get(name) { return this.form.values?.[name] ?? ''; }
    },
    crypto: { randomUUID: () => `test-id-${++uuid}` },
    console: {
      error(...args) { errors.push(args); },
      warn(...args) { errors.push(args); },
    },
    setTimeout(handler) {
      const id = ++timeoutId;
      timeoutHandlers.set(id, handler);
      return id;
    },
    clearTimeout(id) { timeoutHandlers.delete(id); },
    setInterval(handler) {
      const id = ++intervalId;
      intervals.set(id, handler);
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
  });

  return {
    chrome,
    clipboardWrites,
    document,
    downloads,
    errors,
    exportBlobs,
    getElementById,
    intervalHandlers: intervals,
    openedUrls,
    revokedUrls,
    scriptCalls,
    storageWrites,
    stored,
    tabs,
    triggerDocument: async (type, event) => {
      for (const handler of documentHandlers.get(type) || []) await handler(event);
    },
    triggerForm: (id, type = 'submit') => getElementById(id).trigger(type),
    triggerNode: (id, type = 'click', extra) => getElementById(id).trigger(type, extra),
    setActiveUrl(url) { activeTabUrl = url; },
    advance(milliseconds) { clock += milliseconds; },
    async start() {
      vm.runInContext(transferSource, context);
      vm.runInContext(popupSource, context);
      await this.settle();
    },
    async settle() {
      for (let index = 0; index < 12; index += 1) await Promise.resolve();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

function createInvoiceHarness(workspace) {
  const nodes = new Map();
  for (const id of ['invoiceStatus', 'invoiceContent', 'number', 'date', 'dueDate', 'client', 'email', 'address', 'description', 'hours', 'rate', 'amount', 'total', 'printButton']) {
    nodes.set(id, new FakeElement(id));
  }
  let printCalls = 0;
  const context = vm.createContext({
    document: { getElementById: id => nodes.get(id) },
    chrome: { storage: { local: { async get() { return { workdesk: clone(workspace) }; } } } },
    window: { print() { printCalls += 1; } },
    console: { error() {} },
  });
  return {
    nodes,
    get printCalls() { return printCalls; },
    async start() {
      vm.runInContext(invoiceSource, context);
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    },
  };
}

test('dashboard, tasks, planner, CRM, and leads save and render workspace records', async () => {
  const app = createPopupHarness({ workspace: { legacyData: { preserved: true } } });
  await app.start();

  app.getElementById('taskName').value = 'Ship proposal';
  app.getElementById('priority').value = 'High';
  app.getElementById('dueDate').value = '2026-12-11';
  await app.triggerForm('taskForm');
  const task = app.stored.workdesk.tasks[0];
  assert.equal(task.name, 'Ship proposal');
  assert.equal(app.getElementById('openCount').textContent, '1');
  assert.match(app.getElementById('upcomingList').innerHTML, /Ship proposal/);

  const checkbox = new FakeElement('', { check: task.id });
  checkbox.checked = true;
  await app.triggerDocument('change', { target: checkbox });
  assert.equal(app.getElementById('doneCount').textContent, '1');
  assert.equal(app.getElementById('progressText').textContent, '100%');
  app.getElementById('taskFilter').value = 'done';
  await app.triggerNode('taskFilter', 'change');
  assert.match(app.getElementById('taskList').innerHTML, /Ship proposal/);

  app.getElementById('planName').value = 'Review roadmap';
  app.getElementById('planDate').value = '2026-12-12';
  app.getElementById('planTime').value = '09:30';
  await app.triggerForm('planForm');
  assert.equal(app.stored.workdesk.plans[0].time, '09:30');
  assert.match(app.getElementById('planList').innerHTML, /Review roadmap/);

  app.getElementById('clientName').value = 'Acme';
  app.getElementById('clientEmail').value = 'team@acme.test';
  app.getElementById('clientNote').value = 'Renewal';
  await app.triggerForm('clientForm');
  const client = app.stored.workdesk.clients[0];
  assert.equal(client.email, 'team@acme.test');
  assert.equal(app.getElementById('clientCount').textContent, '1');
  const editClient = new FakeElement('', { editType: 'clients', editId: client.id });
  await app.triggerDocument('click', { target: editClient });
  app.getElementById('editForm').values = {
    name: 'Acme Group',
    email: 'billing@acme.test',
    note: 'Renewal',
    followUp: '',
  };
  await app.triggerForm('editForm');
  assert.equal(app.stored.workdesk.clients[0].name, 'Acme Group');

  app.getElementById('leadName').value = 'Northwind';
  app.getElementById('leadSource').value = 'Referral';
  app.getElementById('leadContact').value = 'hello@northwind.test';
  await app.triggerForm('leadForm');
  assert.equal(app.stored.workdesk.leads[0].source, 'Referral');
  assert.equal(app.getElementById('leadCount').textContent, '1');
  assert.deepEqual(app.stored.workdesk.legacyData, { preserved: true });

  const reopened = createPopupHarness({ workspace: app.stored.workdesk });
  await reopened.start();
  assert.equal(reopened.getElementById('clientCount').textContent, '1');
  assert.equal(reopened.getElementById('leadCount').textContent, '1');
  assert.equal(reopened.stored.workdesk.clients[0].name, 'Acme Group');
});

test('proposal builder generates, saves, reopens, updates, and copies drafts', async () => {
  const app = createPopupHarness();
  await app.start();
  app.getElementById('pClient').value = 'Acme';
  app.getElementById('pService').value = 'research';
  app.getElementById('pNeed').value = 'understand customer churn';
  app.getElementById('pProof').value = 'five years of experience';
  await app.triggerNode('makeProposal');
  assert.match(app.getElementById('proposalResult').value, /understand customer churn/);
  assert.match(app.getElementById('proposalResult').value, /five years of experience/);

  await app.triggerNode('saveProposal');
  const [saved] = app.stored.workdesk.proposals;
  assert.equal(saved.client, 'Acme');
  assert.match(saved.body, /research/);
  assert.match(app.getElementById('proposalList').innerHTML, /Acme · research/);

  const openButton = new FakeElement('', { proposalOpen: saved.id });
  await app.triggerDocument('click', { target: openButton });
  assert.equal(app.getElementById('pClient').value, 'Acme');
  app.getElementById('proposalResult').value += '\nReviewed';
  await app.triggerNode('saveProposal');
  assert.equal(app.stored.workdesk.proposals.length, 1);
  assert.match(app.stored.workdesk.proposals[0].body, /Reviewed/);

  await app.triggerNode('copyProposal');
  assert.equal(app.clipboardWrites[0], app.getElementById('proposalResult').value);
});

test('time tracker starts, pauses, resumes, stops, and persists elapsed time', async () => {
  const app = createPopupHarness();
  await app.start();
  app.getElementById('timerProject').value = 'Client work';
  await app.triggerNode('timerStart');
  assert.equal(app.stored.workdesk.timer.running, true);

  app.advance(65_000);
  for (const tick of app.intervalHandlers.values()) tick();
  assert.equal(app.getElementById('timerDisplay').textContent, '00:01:05');
  await app.triggerNode('timerPause');
  assert.equal(app.stored.workdesk.timer.running, false);
  assert.equal(app.stored.workdesk.timer.elapsedMs, 65_000);

  app.getElementById('timerProject').value = 'Client work';
  await app.triggerNode('timerStart');
  app.advance(35_000);
  await app.triggerNode('timerStop');
  assert.equal(app.stored.workdesk.timer, null);
  assert.equal(app.stored.workdesk.timeEntries[0].durationMs, 100_000);
  assert.equal(app.getElementById('trackedTotal').textContent, '1 minutes');
});

test('invoice approval persists the preview and prepares the print view', async () => {
  const app = createPopupHarness({
    workspace: { timeEntries: [{ id: 'time-1', project: 'Consulting', durationMs: 3_600_000 }] },
  });
  await app.start();
  assert.equal(app.getElementById('invoiceHours').value, '1.00');
  app.getElementById('invoiceClient').value = 'Acme';
  app.getElementById('invoiceEmail').value = 'billing@acme.test';
  app.getElementById('invoiceNumber').value = 'INV-100';
  app.getElementById('invoiceRate').value = '75';
  app.getElementById('invoiceDate').value = '2026-12-10';
  app.getElementById('invoiceDue').value = '2026-12-20';
  app.getElementById('invoiceHours').value = '2';
  app.getElementById('invoiceDescription').value = 'Consulting';
  app.getElementById('invoiceApproved').checked = true;
  await app.triggerForm('invoiceForm');

  const invoice = app.stored.workdesk.invoiceDraft;
  assert.equal(invoice.hours, 2);
  assert.equal(invoice.rate, 75);
  assert.match(app.getElementById('invoiceSummary').textContent, /150\.00 USD/);
  await app.triggerNode('printInvoice');
  assert.deepEqual(app.openedUrls[0], ['chrome-extension://test/invoice.html', '_blank', 'noopener']);

  const printPage = createInvoiceHarness(app.stored.workdesk);
  await printPage.start();
  assert.equal(printPage.nodes.get('client').textContent, 'Acme');
  assert.equal(printPage.nodes.get('hours').textContent, '2.00');
  assert.match(printPage.nodes.get('amount').textContent, /150/);
  assert.equal(printPage.nodes.get('invoiceContent').hidden, false);
  await printPage.nodes.get('printButton').trigger('click');
  assert.equal(printPage.printCalls, 1);
});

test('invoice rejects negative amounts before saving an approved draft', async () => {
  const app = createPopupHarness();
  await app.start();
  app.getElementById('invoiceClient').value = 'Acme';
  app.getElementById('invoiceNumber').value = 'INV-101';
  app.getElementById('invoiceRate').value = '50';
  app.getElementById('invoiceHours').value = '-1';
  app.getElementById('invoiceApproved').checked = true;
  await app.triggerForm('invoiceForm');
  assert.equal(app.stored.workdesk.invoiceDraft, undefined);
  assert.match(app.getElementById('appStatus').textContent, /non-negative hours and rate/);
});

test('capture reviews only supported URLs, saves edited data, and requests declared permissions', async () => {
  const app = createPopupHarness();
  await app.start();
  await app.triggerNode('capturePage');
  assert.equal(app.scriptCalls.length, 1);
  assert.equal(app.scriptCalls[0].target.tabId, 7);
  assert.equal(app.getElementById('captureForm').hidden, false);
  assert.equal(app.getElementById('captureText').value, 'selected text');
  app.getElementById('captureTitle').value = 'Edited title';
  await app.triggerForm('captureForm');
  assert.equal(app.stored.workdesk.captures[0].title, 'Edited title');
  assert.equal(app.stored.workdesk.captures[0].url, 'https://example.test/page');

  app.setActiveUrl('chrome://extensions');
  await app.triggerNode('capturePage');
  assert.equal(app.scriptCalls.length, 1, 'restricted pages must not be injected');
  assert.equal(app.getElementById('appStatus').classList.contains('error'), true);

  app.setActiveUrl('https://example.test/page');
  await app.triggerNode('toggleReference');
  assert.equal(app.scriptCalls[1].files.length, 1);
  assert.equal(app.scriptCalls[1].files[0], 'reference-content.js');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.ok(manifest.permissions.includes('activeTab'));
  assert.ok(manifest.permissions.includes('scripting'));
});

test('Job Radar records survive startup, other workspace writes, and reopening', async () => {
  const savedJobs = [{ id: 'job-1', name: 'Research role', source: 'Company site', url: 'https://example.test/jobs/1' }];
  const workspace = {
    jobs: savedJobs,
    tasks: [{ id: 'task-1', name: 'Keep this task' }],
    legacyData: { preserved: true },
  };
  const app = createPopupHarness({ workspace });
  await app.start();
  assert.deepEqual(app.storageWrites, [], 'loading an existing workspace must not rewrite storage');
  assert.deepEqual(app.stored.workdesk.jobs, savedJobs);
  assert.deepEqual(app.stored.workdesk.tasks, workspace.tasks);
  assert.deepEqual(app.stored.workdesk.legacyData, workspace.legacyData);
  assert.match(app.getElementById('jobList').innerHTML, /Research role/);

  app.getElementById('taskName').value = 'Another task';
  await app.triggerForm('taskForm');
  assert.deepEqual(app.stored.workdesk.jobs, savedJobs);

  const reopened = createPopupHarness({ workspace: app.stored.workdesk });
  await reopened.start();
  assert.deepEqual(reopened.stored.workdesk.jobs, savedJobs);
  assert.match(reopened.getElementById('jobList').innerHTML, /Research role/);
});

test('Job Radar can add and edit saved opportunities', async () => {
  const app = createPopupHarness();
  await app.start();

  app.getElementById('jobName').value = 'Product designer';
  app.getElementById('jobSource').value = 'Referral';
  app.getElementById('jobUrl').value = 'https://example.test/jobs/designer';
  await app.triggerForm('jobForm');
  const [job] = app.stored.workdesk.jobs;
  assert.equal(job.name, 'Product designer');
  assert.equal(job.source, 'Referral');
  assert.match(app.getElementById('jobList').innerHTML, /Product designer/);

  await app.triggerDocument('click', { target: new FakeElement('', { editType: 'jobs', editId: job.id }) });
  app.getElementById('editForm').values = {
    name: 'Senior product designer',
    source: 'Company site',
    url: 'https://example.test/jobs/senior-designer',
  };
  await app.triggerForm('editForm');
  assert.equal(app.stored.workdesk.jobs[0].name, 'Senior product designer');
  assert.equal(app.stored.workdesk.jobs[0].source, 'Company site');
  assert.equal(app.stored.workdesk.jobs[0].url, 'https://example.test/jobs/senior-designer');
});

test('workspace write failures roll back records and show an error', async () => {
  const app = createPopupHarness({ workspace: { tasks: [{ id: 'old', name: 'Existing task' }] }, failWrites: true });
  await app.start();
  app.getElementById('taskName').value = 'New task';
  await app.triggerForm('taskForm');
  assert.deepEqual(app.stored.workdesk.tasks, [{ id: 'old', name: 'Existing task' }]);
  assert.match(app.getElementById('appStatus').textContent, /previous data has been restored/);
  assert.ok(app.errors.some(args => String(args[0]).includes('Workdesk storage operation failed')));
});

test('workspace read failures disable mutations to protect existing data', async () => {
  const app = createPopupHarness({ failReads: true });
  await app.start();
  assert.match(app.getElementById('appStatus').textContent, /Could not load saved data/);
  app.getElementById('taskName').value = 'Must not overwrite existing data';
  await app.triggerForm('taskForm');
  assert.deepEqual(app.stored.workdesk, {});
  assert.match(app.getElementById('appStatus').textContent, /Changes are disabled to protect your existing workspace/);
});

test('extension export downloads portable workspace data without page captures', async () => {
  const app = createPopupHarness({
    workspace: {
      tasks: [{ id: 'task-1', name: 'Existing task' }],
      jobs: [{ id: 'job-1', name: 'Existing opportunity', source: 'Referral' }],
      captures: [{ id: 'capture-1', title: 'Extension-only capture' }],
    },
  });
  await app.start();
  await app.triggerNode('exportWorkspace');

  assert.equal(app.downloads.length, 1);
  assert.match(app.downloads[0].download, /^workdesk-export-/);
  assert.deepEqual(app.revokedUrls, ['blob:workdesk-export']);
  const exported = JSON.parse(await app.exportBlobs[0].text());
  assert.equal(exported.workspace.tasks[0].name, 'Existing task');
  assert.equal(exported.workspace.jobs[0].name, 'Existing opportunity');
  assert.equal(Object.hasOwn(exported.workspace, 'captures'), false);
  assert.match(app.getElementById('appStatus').textContent, /Page captures/);
});

test('extension import previews before confirmation and preserves extension-only data', async () => {
  const app = createPopupHarness({
    workspace: {
      tasks: [{ id: 'old-task', name: 'Existing task' }],
      jobs: [{ id: 'old-job', name: 'Existing opportunity' }],
      captures: [{ id: 'capture-1', title: 'Keep this capture' }],
      extensionPreference: { enabled: true },
    },
  });
  await app.start();
  const incoming = require('../shared/workspace-transfer.js').createExport({
    tasks: [{ id: 'new-task', name: 'Imported task' }],
    plans: [],
    clients: [],
    leads: [],
    jobs: [{ id: 'new-job', name: 'Imported opportunity', source: 'Company site' }],
    proposals: [],
    timeEntries: [],
    timer: null,
    invoiceDraft: null,
  });
  const importFile = app.getElementById('importFile');
  await importFile.trigger('change', {
    currentTarget: Object.assign(importFile, { files: [{ async text() { return JSON.stringify(incoming); } }] }),
  });

  assert.equal(app.getElementById('importDialog').open, true);
  assert.deepEqual(app.stored.workdesk.tasks, [{ id: 'old-task', name: 'Existing task' }], 'preview must not write data');
  assert.deepEqual(app.stored.workdesk.jobs, [{ id: 'old-job', name: 'Existing opportunity' }], 'preview must not replace saved jobs');
  assert.match(app.getElementById('importSummary').textContent, /1 tasks/);

  await app.triggerNode('confirmImport');
  assert.deepEqual(app.stored.workdesk.tasks, [{ id: 'new-task', name: 'Imported task' }]);
  assert.deepEqual(app.stored.workdesk.jobs, [{ id: 'new-job', name: 'Imported opportunity', source: 'Company site' }]);
  assert.deepEqual(app.stored.workdesk.captures, [{ id: 'capture-1', title: 'Keep this capture' }]);
  assert.deepEqual(app.stored.workdesk.extensionPreference, { enabled: true });
  assert.equal(app.getElementById('importDialog').open, false);
  assert.match(app.getElementById('appStatus').textContent, /Extension-only data was kept/);
});

test('importing a workspace without Job Radar data keeps existing saved jobs', async () => {
  const savedJobs = [{ id: 'saved-job', name: 'Keep this opportunity', source: 'Referral' }];
  const app = createPopupHarness({ workspace: { jobs: savedJobs } });
  await app.start();
  const incoming = require('../shared/workspace-transfer.js').createExport({
    tasks: [], plans: [], clients: [], leads: [], proposals: [], timeEntries: [], timer: null, invoiceDraft: null,
  });
  const importFile = app.getElementById('importFile');
  await importFile.trigger('change', {
    currentTarget: Object.assign(importFile, { files: [{ async text() { return JSON.stringify(incoming); } }] }),
  });

  assert.match(app.getElementById('importSummary').textContent, /Job Radar data not included/);
  await app.triggerNode('confirmImport');
  assert.deepEqual(app.stored.workdesk.jobs, savedJobs);
});

test('invalid extension import and failed writes do not replace existing data', async () => {
  const workspace = { tasks: [{ id: 'old-task', name: 'Keep existing task' }] };
  const invalidApp = createPopupHarness({ workspace });
  await invalidApp.start();
  const invalidFile = invalidApp.getElementById('importFile');
  await invalidFile.trigger('change', {
    currentTarget: Object.assign(invalidFile, { files: [{ async text() { return '{"schemaVersion":99}'; } }] }),
  });
  assert.equal(invalidApp.getElementById('importDialog').open, false);
  assert.deepEqual(invalidApp.stored.workdesk.tasks, workspace.tasks);
  assert.match(invalidApp.getElementById('appStatus').textContent, /not a supported Workdesk workspace export/);

  const failedApp = createPopupHarness({ workspace, failWrites: true });
  await failedApp.start();
  const transferData = require('../shared/workspace-transfer.js').createExport({
    tasks: [{ id: 'new-task', name: 'Must not save' }],
    plans: [],
    clients: [],
    leads: [],
    proposals: [],
    timeEntries: [],
    timer: null,
    invoiceDraft: null,
  });
  const fileInput = failedApp.getElementById('importFile');
  await fileInput.trigger('change', {
    currentTarget: Object.assign(fileInput, { files: [{ async text() { return JSON.stringify(transferData); } }] }),
  });
  await failedApp.triggerNode('confirmImport');
  assert.deepEqual(failedApp.stored.workdesk.tasks, workspace.tasks);
  assert.match(failedApp.getElementById('appStatus').textContent, /previous data has been restored/);
});
