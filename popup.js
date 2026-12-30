 'use strict';

const $ = id => document.getElementById(id);
const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const STORAGE_KEY = 'workdesk';
const COLLECTIONS = ['tasks', 'plans', 'clients', 'leads', 'jobs', 'proposals', 'timeEntries', 'captures'];
const COLLECTION_LABEL_FIELDS = { timeEntries: 'project', captures: 'title' };
const db = Object.fromEntries(COLLECTIONS.map(key => [key, []]));
db.timer = null;
db.invoiceDraft = null;
let workspaceExtras = {};
let workspaceLoaded = false;
let statusTimer;
let mutationQueue = Promise.resolve();
let workspaceReadyPromise = Promise.resolve();
let editingProposalId = null;
let timerTick;
let pendingImport = null;

const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const localDate = date => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};
const dateTimeKey = record => `${record.date || '9999-12-31'}T${record.time || '23:59'}`;
const byDateTime = (a, b) => dateTimeKey(a).localeCompare(dateTimeKey(b)) || String(a.name || '').localeCompare(String(b.name || ''));
const formatDuration = milliseconds => {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};
const timerDuration = () => db.timer ? db.timer.elapsedMs + (db.timer.running ? Math.max(0, Date.now() - db.timer.startedAt) : 0) : 0;
const totalTrackedMilliseconds = () => db.timeEntries.reduce((total, entry) => total + Math.max(0, Number(entry.durationMs) || 0), 0);

function announce(message, isError = false) {
  const status = $('appStatus');
  if (!status) return;
  status.textContent = message;
  status.classList.toggle('error', isError);
  status.hidden = !message;
  clearTimeout(statusTimer);
  if (message && !isError) statusTimer = setTimeout(() => { status.hidden = true; }, 4000);
}

function updateStats() {
  const done = db.tasks.filter(task => task.done).length;
  const total = db.tasks.length;
  const percent = total ? Math.round((done / total) * 100) : 0;
  $('openCount').textContent = String(total - done);
  $('doneCount').textContent = String(done);
  $('clientCount').textContent = String(db.clients.length);
  $('leadCount').textContent = String(db.leads.length);
  $('progressText').textContent = `${percent}%`;
  $('progressBar').style.width = `${percent}%`;
  $('progressBar').parentElement.setAttribute('aria-valuenow', String(percent));
  const minutes = Math.floor(totalTrackedMilliseconds() / 60000);
  $('timeTotal').textContent = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  $('timerSummary').textContent = db.timer
    ? `${db.timer.running ? 'Running' : 'Paused'}: ${db.timer.project} · ${formatDuration(timerDuration())}`
    : 'No active timer.';
}

// Queue the mutation itself and resolve records by ID only when it executes.
function commitMutation(mutator, successMessage = 'Saved on this device.') {
  const operation = mutationQueue.then(async () => {
    await workspaceReadyPromise;
    if (!workspaceLoaded) {
      announce('Saved data could not be loaded. Changes are disabled to protect your existing workspace.', true);
      return false;
    }
    const previous = JSON.parse(JSON.stringify({ ...workspaceExtras, ...db }));
    try {
      mutator();
      const snapshot = JSON.parse(JSON.stringify({ ...workspaceExtras, ...db }));
      await chrome.storage.local.set({ [STORAGE_KEY]: snapshot });
      render();
      announce(successMessage);
      return true;
    } catch (error) {
      Object.assign(db, previous);
      workspaceExtras = Object.fromEntries(Object.entries(previous).filter(([key]) => ![...COLLECTIONS, 'timer', 'invoiceDraft'].includes(key)));
      render();
      console.error('Workdesk storage operation failed:', error);
      announce('Could not save your change. Your previous data has been restored. Try again.', true);
      return false;
    }
  });
  mutationQueue = operation.catch(() => {});
  return operation;
}

function item(title, detail, id, type, check = false, done = false, editable = true) {
  const safeId = esc(id);
  return `<article class="item ${done ? 'done' : ''}">${check ? `<input type="checkbox" data-check="${safeId}" aria-label="Mark ${esc(title)} complete" ${done ? 'checked' : ''}>` : ''}<div class="item-copy"><b>${esc(title)}</b><small>${esc(detail || '')}</small></div>${editable ? `<button type="button" class="edit" data-edit-type="${type}" data-edit-id="${safeId}">Edit</button>` : ''}<button type="button" class="delete" data-del-type="${type}" data-del-id="${safeId}" aria-label="Delete ${esc(title)}">×</button></article>`;
}

function render() {
  const filter = $('taskFilter').value;
  const visibleTasks = db.tasks.filter(task => filter === 'all' || (filter === 'open' && !task.done) || (filter === 'done' && task.done));
  $('taskList').innerHTML = visibleTasks.map(task => item(task.name, `${task.priority || 'Medium'} priority${task.date ? ` · Due ${task.date}` : ''}`, task.id, 'tasks', true, task.done)).join('') || '<p class="empty">No tasks in this view yet.</p>';
  $('planList').innerHTML = [...db.plans].sort(byDateTime).map(plan => item(plan.name, [plan.date, plan.time].filter(Boolean).join(' · '), plan.id, 'plans')).join('') || '<p class="empty">No planned activities yet.</p>';
  $('clientList').innerHTML = db.clients.map(client => item(client.name, [client.email, client.note, client.followUp ? `Follow up ${client.followUp}` : ''].filter(Boolean).join(' · '), client.id, 'clients')).join('') || '<p class="empty">No clients saved yet.</p>';
  $('leadList').innerHTML = db.leads.map(lead => item(lead.name, [lead.source, lead.contact].filter(Boolean).join(' · '), lead.id, 'leads')).join('') || '<p class="empty">No leads saved yet.</p>';
  $('jobList').innerHTML = db.jobs.map(job => item(job.name, [job.source, job.url].filter(Boolean).join(' · '), job.id, 'jobs')).join('') || '<p class="empty">No opportunities saved yet.</p>';
  $('proposalList').innerHTML = [...db.proposals].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')).map(proposal => `<article class="item"><div class="item-copy"><b>${esc(proposal.name)}</b><small>${esc(proposal.updatedAt ? `Updated ${new Date(proposal.updatedAt).toLocaleDateString()}` : 'Saved draft')}</small></div><button type="button" class="edit" data-proposal-open="${esc(proposal.id)}">Edit</button><button type="button" class="secondary compact" data-proposal-copy="${esc(proposal.id)}">Copy</button><button type="button" class="delete" data-del-type="proposals" data-del-id="${esc(proposal.id)}" aria-label="Delete proposal draft">×</button></article>`).join('') || '<p class="empty">No proposal drafts saved yet.</p>';
  $('timeList').innerHTML = [...db.timeEntries].sort((a, b) => (b.stoppedAt || '').localeCompare(a.stoppedAt || '')).map(entry => item(entry.project, `${formatDuration(entry.durationMs)} · ${entry.stoppedAt ? new Date(entry.stoppedAt).toLocaleString() : ''}`, entry.id, 'timeEntries', false, false, false)).join('') || '<p class="empty">Completed tracked sessions will appear here.</p>';
  $('trackedTotal').textContent = `${Math.floor(totalTrackedMilliseconds() / 60000)} minutes`;
  $('timerDisplay').textContent = formatDuration(timerDuration());
  $('timerStart').disabled = Boolean(db.timer?.running);
  $('timerPause').disabled = !db.timer?.running;
  $('timerStop').disabled = !db.timer;
  if (db.timer && !$('timerProject').value) $('timerProject').value = db.timer.project;
  $('captureList').innerHTML = [...db.captures].sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || '')).map(capture => `<article class="item"><div class="item-copy"><b>${esc(capture.title)}</b><small>${esc(capture.url)}${capture.savedAt ? ` · ${new Date(capture.savedAt).toLocaleDateString()}` : ''}<br>${esc(capture.text)}</small></div><button type="button" class="delete" data-del-type="captures" data-del-id="${esc(capture.id)}" aria-label="Delete saved capture">×</button></article>`).join('') || '<p class="empty">No reviewed captures saved yet.</p>';

  const upcoming = db.tasks.filter(task => !task.done).sort((a, b) => dateTimeKey(a).localeCompare(dateTimeKey(b)) || String(a.name || '').localeCompare(String(b.name || ''))).slice(0, 4);
  $('upcomingList').innerHTML = upcoming.map(task => `<div class="compact-item"><span>${esc(task.name)}</span><span>${esc(task.date || task.priority || 'Open')}</span></div>`).join('') || '<p class="empty">No open tasks. Enjoy the breathing room.</p>';
  updateStats();
}

function bindAdd(formId, key, make, validate = null) {
  $(formId).addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const record = make();
    if (!record.name || !record.name.trim()) {
      announce('Please enter a name before saving.', true);
      return;
    }
    const validationError = validate?.(record);
    if (validationError) {
      announce(validationError.message, true);
      validationError.field?.focus();
      return;
    }
    const saved = await commitMutation(() => db[key].unshift(record));
    if (saved) form.reset();
  });
}

bindAdd('taskForm', 'tasks', () => ({ id: uid(), name: $('taskName').value.trim(), priority: $('priority').value, date: $('dueDate').value, done: false }));
bindAdd('planForm', 'plans', () => ({ id: uid(), name: $('planName').value.trim(), date: $('planDate').value, time: $('planTime').value }));
bindAdd('clientForm', 'clients', () => ({ id: uid(), name: $('clientName').value.trim(), email: $('clientEmail').value.trim(), note: $('clientNote').value.trim(), followUp: $('clientFollowUp').value }));
bindAdd('leadForm', 'leads', () => ({ id: uid(), name: $('leadName').value.trim(), source: $('leadSource').value.trim(), contact: $('leadContact').value.trim() }));
bindAdd('jobForm', 'jobs', () => ({ id: uid(), name: $('jobName').value.trim(), source: $('jobSource').value.trim(), url: $('jobUrl').value.trim() }));
document.addEventListener('change', async event => {
  if (!event.target.matches('[data-check]')) return;
  const taskId = event.target.dataset.check;
  const nextValue = event.target.checked;
  await commitMutation(() => {
    const task = db.tasks.find(entry => entry.id === taskId);
    if (task) task.done = nextValue;
  });
});

document.addEventListener('click', async event => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const del = target.closest('[data-del-type][data-del-id]');
  if (del) {
    const key = del.dataset.delType;
    const id = del.dataset.delId;
    if (!COLLECTIONS.includes(key)) return;
    await commitMutation(() => { db[key] = db[key].filter(entry => entry.id !== id); }, 'Item deleted.');
    return;
  }
  const edit = target.closest('[data-edit-type][data-edit-id]');
  if (edit) {
    openEditDialog(edit.dataset.editType, edit.dataset.editId);
    return;
  }
  const proposal = target.closest('[data-proposal-open]');
  if (proposal) {
    openProposal(proposal.dataset.proposalOpen);
    return;
  }
  const copy = target.closest('[data-proposal-copy]');
  if (copy) {
    const savedProposal = db.proposals.find(entry => entry.id === copy.dataset.proposalCopy);
    if (savedProposal) await copyText(savedProposal.body, $('copyStatus'));
    return;
  }
  const go = target.closest('[data-go]');
  if (go) activate(go.dataset.go);
});

function activate(view) {
  const section = $(view);
  if (!section?.classList.contains('view')) return;
  document.querySelectorAll('.tab, .view').forEach(element => element.classList.remove('active'));
  document.querySelector(`.tab[data-view="${view}"]`)?.classList.add('active');
  section.classList.add('active');
}

document.querySelectorAll('.tab').forEach(button => button.addEventListener('click', () => activate(button.dataset.view)));
$('taskFilter').addEventListener('change', render);

const editableFields = {
  tasks: [
    { key: 'name', label: 'Task name', type: 'text', required: true, maxLength: 140 },
    { key: 'priority', label: 'Priority', type: 'select', options: ['High', 'Medium', 'Low'] },
    { key: 'date', label: 'Due date', type: 'date' },
  ],
  plans: [
    { key: 'name', label: 'Activity', type: 'text', required: true, maxLength: 140 },
    { key: 'date', label: 'Date', type: 'date' },
    { key: 'time', label: 'Time', type: 'time' },
  ],
  clients: [
    { key: 'name', label: 'Client / company', type: 'text', required: true, maxLength: 120 },
    { key: 'email', label: 'Email', type: 'email', maxLength: 254 },
    { key: 'note', label: 'Notes', type: 'textarea', maxLength: 1000 },
    { key: 'followUp', label: 'Follow-up date', type: 'date' },
  ],
  leads: [
    { key: 'name', label: 'Business / contact name', type: 'text', required: true, maxLength: 140 },
    { key: 'source', label: 'Source', type: 'text', maxLength: 240 },
    { key: 'contact', label: 'Contact', type: 'text', maxLength: 254 },
  ],
  jobs: [
    { key: 'name', label: 'Opportunity title', type: 'text', required: true, maxLength: 140 },
    { key: 'source', label: 'Source', type: 'text', maxLength: 240 },
    { key: 'url', label: 'Post URL', type: 'url', maxLength: 2048 },
  ],
};

function openEditDialog(type, id) {
  const fields = editableFields[type];
  const record = fields && db[type]?.find(entry => entry.id === id);
  if (!record) return;
  const form = $('editForm');
  form.dataset.type = type;
  form.dataset.id = id;
  const recordLabel = { tasks: 'task', plans: 'planned activity', clients: 'client', leads: 'lead', jobs: 'opportunity' }[type];
  form.innerHTML = `<h2>Edit ${recordLabel}</h2>${fields.map(field => {
    const value = esc(record[field.key] || '');
    if (field.type === 'select') {
      return `<label>${field.label}<select name="${field.key}">${field.options.map(option => `<option ${record[field.key] === option ? 'selected' : ''}>${option}</option>`).join('')}</select></label>`;
    }
    if (field.type === 'textarea') return `<label>${field.label}<textarea name="${field.key}" maxlength="${field.maxLength}" rows="3">${value}</textarea></label>`;
    return `<label>${field.label}<input name="${field.key}" type="${field.type}" value="${value}" ${field.required ? 'required' : ''} ${field.maxLength ? `maxlength="${field.maxLength}"` : ''}></label>`;
  }).join('')}<div class="form-row"><button type="button" class="secondary" id="cancelEdit">Cancel</button><button class="primary">Save changes</button></div>`;
  $('editDialog').showModal();
  $('cancelEdit').addEventListener('click', () => $('editDialog').close(), { once: true });
}

$('editForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const type = form.dataset.type;
  const id = form.dataset.id;
  const fields = editableFields[type];
  if (!fields) return;
  const values = Object.fromEntries(fields.map(field => [field.key, String(new FormData(form).get(field.key) || '').trim()]));
  const saved = await commitMutation(() => {
    const record = db[type].find(entry => entry.id === id);
    if (record) Object.assign(record, values);
  }, 'Changes saved.');
  if (saved) $('editDialog').close();
});

$('makeProposal').addEventListener('click', () => {
  const service = $('pService').value.trim();
  const need = $('pNeed').value.trim();
  if (!service || !need) {
    announce('Enter the service and the client’s need first.', true);
    (!service ? $('pService') : $('pNeed')).focus();
    return;
  }
  const client = $('pClient').value.trim() || 'there';
  const proof = $('pProof').value.trim();
  $('proposalResult').value = `Hi ${client},\n\nI’d be glad to support you with ${service}.\n\nFrom your description, your main need is: ${need}.\n\nMy approach would be to confirm your priorities, agree on clear deliverables and timelines, and keep you updated throughout the work.${proof ? `\n\nRelevant experience: ${proof}` : ''}\n\nWould you be open to a brief conversation so I can understand the outcome you’re aiming for?\n\nBest regards`;
  editingProposalId = null;
  $('proposalResult').hidden = false;
  $('saveProposal').hidden = false;
  $('saveProposal').textContent = 'Save draft';
  $('copyProposal').hidden = false;
  $('copyStatus').textContent = '';
  announce('Proposal draft created. Edit and review it before saving or sending.');
});

function openProposal(id) {
  const proposal = db.proposals.find(entry => entry.id === id);
  if (!proposal) return;
  editingProposalId = proposal.id;
  $('pClient').value = proposal.client || '';
  $('pService').value = proposal.service || '';
  $('pNeed').value = proposal.need || '';
  $('pProof').value = proposal.proof || '';
  $('proposalResult').value = proposal.body || '';
  $('proposalResult').hidden = false;
  $('saveProposal').hidden = false;
  $('saveProposal').textContent = 'Update saved draft';
  $('copyProposal').hidden = false;
  activate('proposals');
  $('pClient').focus();
}

$('saveProposal').addEventListener('click', async () => {
  const body = $('proposalResult').value.trim();
  if (!body) {
    announce('Write or generate a proposal draft before saving.', true);
    $('proposalResult').focus();
    return;
  }
  const id = editingProposalId || uid();
  const record = {
    id,
    client: $('pClient').value.trim(),
    service: $('pService').value.trim(),
    need: $('pNeed').value.trim(),
    proof: $('pProof').value.trim(),
    body,
    name: `${$('pClient').value.trim() || 'Proposal'} · ${$('pService').value.trim() || 'Draft'}`.slice(0, 180),
    updatedAt: new Date().toISOString(),
  };
  const saved = await commitMutation(() => {
    const index = db.proposals.findIndex(entry => entry.id === id);
    if (index < 0) db.proposals.unshift(record);
    else db.proposals[index] = record;
  }, 'Proposal draft saved.');
  if (saved) editingProposalId = id;
});

async function copyText(value, statusElement) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable');
    await navigator.clipboard.writeText(value);
    statusElement.textContent = 'Copied.';
  } catch (error) {
    console.warn('Clipboard write unavailable; selecting draft for manual copy:', error);
    const field = $('proposalResult');
    field.value = value;
    field.hidden = false;
    field.focus();
    field.select();
    statusElement.textContent = 'Draft selected. Use your device menu to copy.';
  }
}

$('copyProposal').addEventListener('click', () => copyText($('proposalResult').value, $('copyStatus')));

$('timerStart').addEventListener('click', async () => {
  const project = $('timerProject').value.trim();
  if (!project) {
    announce('Enter a project or activity before starting the timer.', true);
    $('timerProject').focus();
    return;
  }
  const saved = await commitMutation(() => {
    if (!db.timer) db.timer = { project, elapsedMs: 0, startedAt: Date.now(), running: true };
    else if (!db.timer.running) {
      db.timer.project = project;
      db.timer.startedAt = Date.now();
      db.timer.running = true;
    }
  }, 'Timer started.');
  if (saved) {
    clearInterval(timerTick);
    timerTick = setInterval(render, 1000);
  }
});

$('timerPause').addEventListener('click', async () => {
  const saved = await commitMutation(() => {
    if (db.timer?.running) {
      db.timer.elapsedMs = timerDuration();
      db.timer.running = false;
      db.timer.startedAt = null;
    }
  }, 'Timer paused.');
  if (saved) clearInterval(timerTick);
});

$('timerStop').addEventListener('click', async () => {
  const saved = await commitMutation(() => {
    if (!db.timer) return;
    const durationMs = timerDuration();
    db.timeEntries.unshift({ id: uid(), project: db.timer.project, durationMs, stoppedAt: new Date().toISOString() });
    db.timer = null;
  }, 'Tracked session saved.');
  if (saved) {
    clearInterval(timerTick);
    $('timerProject').value = '';
  }
});

function totalBillableHours() {
  return db.timeEntries.reduce((total, entry) => total + Math.max(0, Number(entry.durationMs) || 0), 0) / 3600000;
}

$('invoiceForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const hours = Number($('invoiceHours').value);
  const rate = Number($('invoiceRate').value);
  if (!Number.isFinite(hours) || hours < 0 || !Number.isFinite(rate) || rate < 0) {
    announce('Enter valid non-negative hours and rate.', true);
    return;
  }
  const invoice = {
    client: $('invoiceClient').value.trim(),
    email: $('invoiceEmail').value.trim(),
    address: $('invoiceAddress').value.trim(),
    number: $('invoiceNumber').value.trim(),
    rate,
    date: $('invoiceDate').value,
    dueDate: $('invoiceDue').value,
    description: $('invoiceDescription').value.trim(),
    hours,
    currency: $('invoiceCurrency').value,
    approvedAt: new Date().toISOString(),
  };
  const saved = await commitMutation(() => { db.invoiceDraft = invoice; }, 'Invoice preview is ready. Check the details before printing.');
  if (saved) {
    $('invoiceSummary').textContent = `${invoice.client} · ${invoice.hours.toFixed(2)} hours · ${(invoice.hours * invoice.rate).toFixed(2)} ${invoice.currency}.`;
    $('invoicePreview').hidden = false;
  }
});

$('invoiceForm').addEventListener('input', event => {
  if (event.target.id === 'invoiceApproved') return;
  $('invoiceApproved').checked = false;
  $('invoicePreview').hidden = true;
});

$('invoiceForm').addEventListener('change', event => {
  if (event.target.id === 'invoiceApproved') return;
  $('invoiceApproved').checked = false;
  $('invoicePreview').hidden = true;
});

$('printInvoice').addEventListener('click', () => {
  if (!db.invoiceDraft) {
    announce('Create and approve an invoice preview first.', true);
    return;
  }
  window.open(chrome.runtime.getURL('invoice.html'), '_blank', 'noopener');
});

$('capturePage').addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active browser tab is available.');
    if (!/^https?:\/\//i.test(tab.url || '')) throw new Error('This browser page does not permit page capture.');
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        title: document.title,
        url: location.href,
        selection: window.getSelection()?.toString() || '',
        text: (document.body?.innerText || '').slice(0, 10000),
      }),
    });
    if (!result?.result) throw new Error('The active page did not return capture information.');
    $('captureTitle').value = result.result.title || '';
    $('captureUrl').value = result.result.url || '';
    $('captureText').value = result.result.selection || result.result.text || '';
    $('captureForm').hidden = false;
    announce('Review and edit the page information, then choose Save reviewed capture.');
  } catch (error) {
    console.error('Could not capture the active page:', error);
    announce('This page cannot be captured. Try a supported http or https webpage.', true);
  }
});

$('captureForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  let url;
  try {
    url = new URL($('captureUrl').value);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported protocol');
  } catch {
    announce('Capture URL must be a valid http or https page.', true);
    $('captureUrl').focus();
    return;
  }
  const record = { id: uid(), title: $('captureTitle').value.trim(), url: url.href, text: $('captureText').value.trim(), savedAt: new Date().toISOString() };
  const saved = await commitMutation(() => db.captures.unshift(record), 'Reviewed page capture saved.');
  if (saved) form.reset();
});

$('toggleReference').addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:\/\//i.test(tab.url || '')) throw new Error('This browser page does not support the reference panel.');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['reference-content.js'] });
    announce('Reference workspace toggled for this page. It appears only after this action.');
  } catch (error) {
    console.error('Could not show the reference workspace:', error);
    announce('The reference panel is unavailable on this page. Try a supported http or https webpage.', true);
  }
});

$('chooseImport').addEventListener('click', () => $('importFile').click());

$('exportWorkspace').addEventListener('click', async () => {
  try {
    await workspaceReadyPromise;
    if (!workspaceLoaded) throw new Error('Workspace data is unavailable.');
    const exportData = WorkdeskTransfer.createExport({ ...workspaceExtras, ...db });
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `workdesk-export-${localDate(new Date())}.json`;
    link.click();
    URL.revokeObjectURL(url);
    announce('Workspace export downloaded. Page captures and reference-panel notes are not included.');
  } catch (error) {
    console.error('Could not export the local workspace:', error);
    announce('Could not export your workspace. Check that saved data is available and try again.', true);
  }
});

$('importFile').addEventListener('change', async event => {
  const file = event.currentTarget.files?.[0];
  if (!file) return;
  try {
    await workspaceReadyPromise;
    if (!workspaceLoaded) throw new Error('Workspace data is unavailable.');
    pendingImport = WorkdeskTransfer.parseImport(await file.text());
    const counts = WorkdeskTransfer.WORKSPACE_KEYS.map(key => {
      const value = pendingImport.workspace[key];
      if (Array.isArray(value)) return `${value.length} ${key}`;
      if (key === 'jobs') return 'Job Radar data not included';
      return key === 'timer'
        ? (value ? 'an active timer' : 'no active timer')
        : (value ? 'an invoice draft' : 'no invoice draft');
    });
    $('importSummary').textContent = `The file contains ${counts.join(', ')}. Existing matching data will be replaced.`;
    $('importDialog').showModal();
  } catch (error) {
    pendingImport = null;
    console.error('Could not read workspace import:', error);
    announce(error?.name === 'TypeError' ? error.message : 'Could not read the selected export file.', true);
  } finally {
    event.currentTarget.value = '';
  }
});

$('cancelImport').addEventListener('click', () => {
  pendingImport = null;
  $('importDialog').close();
});

$('confirmImport').addEventListener('click', async () => {
  if (!pendingImport) return;
  const envelope = pendingImport;
  const saved = await commitMutation(() => {
    const imported = WorkdeskTransfer.prepareImport({ ...workspaceExtras, ...db }, envelope);
    for (const key of WorkdeskTransfer.WORKSPACE_KEYS) db[key] = imported[key];
  }, 'Workspace data imported. Extension-only data was kept.');
  if (saved) {
    pendingImport = null;
    $('importDialog').close();
  }
});

async function loadWorkspace() {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const workspace = stored?.[STORAGE_KEY];
    if (workspace && typeof workspace === 'object' && !Array.isArray(workspace)) {
      for (const key of COLLECTIONS) {
        const value = workspace[key];
        const labelField = COLLECTION_LABEL_FIELDS[key] || 'name';
        db[key] = Array.isArray(value) ? value.filter(record => record && typeof record === 'object' && record.id && typeof record[labelField] === 'string') : [];
      }
      db.timer = workspace.timer && typeof workspace.timer === 'object' ? workspace.timer : null;
      db.invoiceDraft = workspace.invoiceDraft && typeof workspace.invoiceDraft === 'object' ? workspace.invoiceDraft : null;
      workspaceExtras = Object.fromEntries(Object.entries(workspace).filter(([key]) => ![...COLLECTIONS, 'timer', 'invoiceDraft'].includes(key)));
    }
    workspaceLoaded = true;
  } catch (error) {
    console.error('Could not load local workspace data:', error);
    announce('Could not load saved data. Check extension storage permissions; changes are disabled to protect your data.', true);
  }
  $('todayLabel').textContent = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(new Date());
  $('invoiceDate').value = localDate(new Date());
  $('invoiceNumber').value = `INV-${localDate(new Date()).replaceAll('-', '')}-${uid().slice(0, 6).toUpperCase()}`;
  $('invoiceHours').value = totalBillableHours().toFixed(2);
  $('invoiceHoursHint').textContent = `${totalBillableHours().toFixed(2)} hours from completed tracked sessions. Adjust hours before approval.`;
  if (db.invoiceDraft) {
    $('invoiceClient').value = db.invoiceDraft.client || '';
    $('invoiceEmail').value = db.invoiceDraft.email || '';
    $('invoiceAddress').value = db.invoiceDraft.address || '';
    $('invoiceNumber').value = db.invoiceDraft.number || $('invoiceNumber').value;
    $('invoiceRate').value = String(db.invoiceDraft.rate ?? 0);
    $('invoiceDate').value = db.invoiceDraft.date || localDate(new Date());
    $('invoiceDue').value = db.invoiceDraft.dueDate || '';
    $('invoiceDescription').value = db.invoiceDraft.description || 'Professional services';
    $('invoiceHours').value = String(db.invoiceDraft.hours ?? 0);
    $('invoiceCurrency').value = db.invoiceDraft.currency || 'USD';
    $('invoicePreview').hidden = false;
    $('invoiceSummary').textContent = `${db.invoiceDraft.client || 'Client'} · ${Number(db.invoiceDraft.hours || 0).toFixed(2)} hours · ${(Number(db.invoiceDraft.hours || 0) * Number(db.invoiceDraft.rate || 0)).toFixed(2)} ${db.invoiceDraft.currency || 'USD'}.`;
  }
  render();
  if (db.timer?.running) timerTick = setInterval(render, 1000);
}

workspaceReadyPromise = loadWorkspace();