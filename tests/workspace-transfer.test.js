'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const transfer = require('../shared/workspace-transfer.js');

function sampleWorkspace() {
  return {
    tasks: [{ id: 'task-1', name: 'Ship work', done: false }],
    plans: [{ id: 'plan-1', name: 'Plan day', date: '2026-12-22', time: '09:00' }],
    clients: [{ id: 'client-1', name: 'Acme', email: 'team@acme.test' }],
    leads: [{ id: 'lead-1', name: 'Northwind', source: 'Referral' }],
    proposals: [{ id: 'proposal-1', name: 'Acme · Research', body: 'Draft' }],
    timeEntries: [{ id: 'time-1', project: 'Consulting', durationMs: 3600000 }],
    timer: { project: 'Research', elapsedMs: 1200, startedAt: 1000, running: true },
    invoiceDraft: {
      client: 'Acme',
      email: 'billing@acme.test',
      address: '',
      number: 'INV-100',
      date: '2026-12-22',
      dueDate: '',
      description: 'Consulting',
      currency: 'USD',
      hours: 1,
      rate: 75,
      approvedAt: '2026-12-22T09:00:00.000Z',
    },
  };
}

function encode(workspace = sampleWorkspace()) {
  return JSON.stringify(transfer.createExport(workspace, '2026-12-22T09:00:00.000Z'));
}

test('exports a versioned portable workspace without extension-only records', () => {
  const workspace = { ...sampleWorkspace(), captures: [{ id: 'capture-1', title: 'Private page' }] };
  const result = transfer.createExport(workspace, '2026-12-22T09:00:00.000Z');

  assert.equal(result.format, 'the-ultimate-workdesk-workspace');
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.exportedAt, '2026-12-22T09:00:00.000Z');
  assert.deepEqual(Object.keys(result.workspace), transfer.WORKSPACE_KEYS);
  assert.equal(Object.hasOwn(result.workspace, 'captures'), false);
  assert.deepEqual(transfer.parseImport(JSON.stringify(result)), result);
});

test('prepares a full portable-data replacement without mutating existing or extension-only data', () => {
  const oldWorkspace = { ...sampleWorkspace(), captures: [{ id: 'capture-1', title: 'Keep capture' }], customData: { keep: true } };
  const snapshot = structuredClone(oldWorkspace);
  const incoming = sampleWorkspace();
  incoming.tasks = [{ id: 'new-task', name: 'Imported task' }];
  const result = transfer.prepareImport(oldWorkspace, transfer.createExport(incoming));

  assert.deepEqual(oldWorkspace, snapshot);
  assert.deepEqual(result.tasks, incoming.tasks);
  assert.deepEqual(result.captures, oldWorkspace.captures);
  assert.deepEqual(result.customData, oldWorkspace.customData);
  assert.deepEqual(result.clients, incoming.clients);
});

test('rejects malformed, unsupported, and unsafe JSON exports', () => {
  const valid = JSON.parse(encode());
  const cases = [
    ['not JSON', '{'],
    ['wrong format', JSON.stringify({ ...valid, format: 'other' })],
    ['unsupported version', JSON.stringify({ ...valid, schemaVersion: 2 })],
    ['missing collection', JSON.stringify({ ...valid, workspace: { ...valid.workspace, tasks: undefined } })],
    ['invalid record', JSON.stringify({ ...valid, workspace: { ...valid.workspace, tasks: [{ name: 'No ID' }] } })],
    ['duplicate IDs', JSON.stringify({ ...valid, workspace: { ...valid.workspace, tasks: [{ id: 'same', name: 'A' }, { id: 'same', name: 'B' }] } })],
    ['prototype key', '{"format":"the-ultimate-workdesk-workspace","schemaVersion":1,"exportedAt":"2026-12-22T09:00:00.000Z","workspace":{"tasks":[],"plans":[],"clients":[],"leads":[],"proposals":[],"timeEntries":[],"timer":null,"invoiceDraft":null,"__proto__":{}}}'],
  ];

  for (const [label, input] of cases) {
    assert.throws(() => transfer.parseImport(input), TypeError, label);
  }
});

test('rejects invalid source workspaces and leaves them unchanged', () => {
  const workspace = sampleWorkspace();
  workspace.invoiceDraft.rate = -1;
  const snapshot = structuredClone(workspace);

  assert.throws(() => transfer.createExport(workspace), /non-negative numbers/);
  assert.deepEqual(workspace, snapshot);
});
