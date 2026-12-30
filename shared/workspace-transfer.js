(function (root) {
  'use strict';

  const FORMAT = 'the-ultimate-workdesk-workspace';
  const SCHEMA_VERSION = 2;
  const MAX_TRANSFER_BYTES = 10 * 1024 * 1024;
  const COLLECTIONS = {
    tasks: 'name',
    plans: 'name',
    clients: 'name',
    leads: 'name',
    jobs: 'name',
    proposals: 'name',
    timeEntries: 'project',
  };
  const WORKSPACE_KEYS = [...Object.keys(COLLECTIONS), 'timer', 'invoiceDraft'];
  const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

  function fail(message) {
    throw new TypeError(message);
  }

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function assertJsonSafe(value, path = 'value', depth = 0) {
    if (depth > 40) fail(`${path} is nested too deeply.`);
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail(`${path} contains an invalid number.`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => assertJsonSafe(entry, `${path}[${index}]`, depth + 1));
      return;
    }
    const prototype = isRecord(value) ? Object.getPrototypeOf(value) : undefined;
    if (!isRecord(value) || (prototype !== null && Object.getPrototypeOf(prototype) !== null)) {
      fail(`${path} must contain only plain JSON data.`);
    }
    for (const [key, entry] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) fail(`${path} contains a forbidden property.`);
      assertJsonSafe(entry, `${path}.${key}`, depth + 1);
    }
  }

  function assertTimestamp(value, field) {
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
      fail(`${field} must be a valid date and time.`);
    }
  }

  function validateWorkspace(workspace, { allowMissingJobs = false } = {}) {
    if (!isRecord(workspace)) fail('Workspace data must be an object.');

    for (const key of WORKSPACE_KEYS) {
      if (key === 'jobs' && allowMissingJobs && !Object.hasOwn(workspace, key)) continue;
      if (!Object.hasOwn(workspace, key)) fail(`Workspace data is missing ${key}.`);
    }
    for (const key of Object.keys(COLLECTIONS)) {
      if (key === 'jobs' && allowMissingJobs && !Object.hasOwn(workspace, key)) continue;
      const records = workspace[key];
      if (!Array.isArray(records)) fail(`${key} must be a list.`);
      const ids = new Set();
      records.forEach((record, index) => {
        const path = `${key}[${index}]`;
        if (!isRecord(record)) fail(`${path} must be an object.`);
        assertJsonSafe(record, path);
        if (typeof record.id !== 'string' || !record.id.trim()) fail(`${path} must have a record ID.`);
        if (typeof record[COLLECTIONS[key]] !== 'string') fail(`${path} must have a valid label.`);
        if (ids.has(record.id)) fail(`${key} contains duplicate record IDs.`);
        ids.add(record.id);
      });
    }

    if (workspace.timer !== null) {
      const timer = workspace.timer;
      if (!isRecord(timer)) fail('Timer data must be an object or null.');
      assertJsonSafe(timer, 'timer');
      if (typeof timer.project !== 'string' || typeof timer.running !== 'boolean'
        || !Number.isFinite(timer.elapsedMs) || timer.elapsedMs < 0) {
        fail('Timer data is invalid.');
      }
      if (timer.running ? !Number.isFinite(timer.startedAt) : timer.startedAt !== null) {
        fail('Timer start time is invalid.');
      }
    }

    if (workspace.invoiceDraft !== null) {
      const invoice = workspace.invoiceDraft;
      if (!isRecord(invoice)) fail('Invoice data must be an object or null.');
      assertJsonSafe(invoice, 'invoiceDraft');
      for (const key of ['client', 'email', 'address', 'number', 'date', 'dueDate', 'description', 'currency', 'approvedAt']) {
        if (typeof invoice[key] !== 'string') fail(`Invoice ${key} must be text.`);
      }
      if (!Number.isFinite(invoice.hours) || invoice.hours < 0
        || !Number.isFinite(invoice.rate) || invoice.rate < 0) {
        fail('Invoice hours and rate must be non-negative numbers.');
      }
    }

    assertJsonSafe(workspace, 'workspace');
  }

  function portableWorkspace(workspace) {
    const includesJobs = isRecord(workspace) && Object.hasOwn(workspace, 'jobs');
    validateWorkspace(workspace, { allowMissingJobs: !includesJobs });
    const keys = includesJobs ? WORKSPACE_KEYS : WORKSPACE_KEYS.filter(key => key !== 'jobs');
    return JSON.parse(JSON.stringify(
      Object.fromEntries(keys.map(key => [key, workspace[key]])),
    ));
  }

  function validateEnvelope(envelope) {
    if (!isRecord(envelope)
      || envelope.format !== FORMAT
      || ![1, SCHEMA_VERSION].includes(envelope.schemaVersion)) {
      fail('This file is not a supported Workdesk workspace export.');
    }
    if (Object.keys(envelope).some(key => !['format', 'schemaVersion', 'exportedAt', 'workspace'].includes(key))) {
      fail('The export contains unsupported properties.');
    }
    assertTimestamp(envelope.exportedAt, 'Export timestamp');
    assertJsonSafe(envelope.workspace, 'workspace');
    validateWorkspace(envelope.workspace, { allowMissingJobs: !Object.hasOwn(envelope.workspace, 'jobs') });
  }

  function createExport(workspace, exportedAt = new Date().toISOString()) {
    assertTimestamp(exportedAt, 'Export timestamp');
    const portable = portableWorkspace(workspace);
    const envelope = {
      format: FORMAT,
      schemaVersion: SCHEMA_VERSION,
      exportedAt,
      workspace: portable,
    };
    if (new TextEncoder().encode(JSON.stringify(envelope)).byteLength > MAX_TRANSFER_BYTES) {
      fail('The workspace is too large to export as a single JSON file.');
    }
    return envelope;
  }

  function parseImport(text) {
    if (typeof text !== 'string' || text.length > MAX_TRANSFER_BYTES) {
      fail('The export file is too large or is not readable text.');
    }
    if (new TextEncoder().encode(text).byteLength > MAX_TRANSFER_BYTES) {
      fail('The export file is too large.');
    }
    let envelope;
    try {
      envelope = JSON.parse(text);
    } catch {
      fail('The export file is not valid JSON.');
    }
    validateEnvelope(envelope);
    return envelope;
  }

  function prepareImport(currentWorkspace, envelope) {
    validateEnvelope(envelope);
    if (!isRecord(currentWorkspace)) fail('Current workspace data must be an object.');
    const currentCopy = JSON.parse(JSON.stringify(currentWorkspace));
    const incoming = portableWorkspace(envelope.workspace);
    if (!Object.hasOwn(envelope.workspace, 'jobs') && Array.isArray(currentCopy.jobs)) {
      incoming.jobs = currentCopy.jobs;
    }
    return { ...currentCopy, ...incoming };
  }

  const api = Object.freeze({
    FORMAT,
    SCHEMA_VERSION,
    COLLECTIONS: Object.freeze({ ...COLLECTIONS }),
    WORKSPACE_KEYS: Object.freeze([...WORKSPACE_KEYS]),
    createExport,
    parseImport,
    prepareImport,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WorkdeskTransfer = api;
})(globalThis);
