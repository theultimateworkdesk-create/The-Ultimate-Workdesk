(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const COLLECTIONS = {
    tasks: 'name',
    plans: 'name',
    clients: 'name',
    leads: 'name',
    proposals: 'name',
    timeEntries: 'project',
  };
  const KEYS = [...Object.keys(COLLECTIONS), 'timer', 'invoiceDraft'];
  const DATABASE_NAME = 'the-ultimate-workdesk-pwa';
  const STORE_NAME = 'workspace';
  const RECORD_KEY = 'current';
  const REVISION_KEY = 'revision';
  let db = { ...Object.fromEntries(Object.keys(COLLECTIONS).map(key => [key, []])), timer: null, invoiceDraft: null };
  let extras = {};
  let loaded = false;
  let storage;
  let revision = 0;
  let saveQueue = Promise.resolve();
  let pendingImport = null;
  let editingProposalId = null;
  let editDialogTrigger = null;
  let importDialogTrigger = null;
  let timerTick;
  let statusTimer;

  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const localDate = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const clone = value => JSON.parse(JSON.stringify(value));
  const formatDuration = milliseconds => {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  };
  const timerDuration = () => db.timer ? db.timer.elapsedMs + (db.timer.running ? Math.max(0, Date.now() - db.timer.startedAt) : 0) : 0;
  const totalTrackedMilliseconds = () => db.timeEntries.reduce((total, entry) => total + Math.max(0, Number(entry.durationMs) || 0), 0);

  class WorkspaceConflictError extends Error {
    constructor() {
      super('A newer workspace was saved in another window.');
      this.name = 'WorkspaceConflictError';
    }
  }

  function announce(message, isError = false) {
    const status = $('appStatus');
    status.textContent = message;
    status.classList.toggle('error', isError);
    status.hidden = !message;
    clearTimeout(statusTimer);
    if (message && !isError) statusTimer = setTimeout(() => { status.hidden = true; }, 5000);
  }

  function restoreDialogFocus(trigger) {
    if (trigger?.isConnected) trigger.focus();
  }

  class IndexedWorkspaceStore {
    constructor(indexedDB) {
      this.indexedDB = indexedDB;
      this.databasePromise = null;
    }

    open() {
      if (this.databasePromise) return this.databasePromise;
      this.databasePromise = new Promise((resolve, reject) => {
        const request = this.indexedDB.open(DATABASE_NAME, 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains(STORE_NAME)) {
            request.result.createObjectStore(STORE_NAME);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Could not open local workspace storage.'));
        request.onblocked = () => reject(new Error('Workspace storage upgrade is blocked by another tab.'));
      }).catch(error => {
        this.databasePromise = null;
        throw error;
      });
      return this.databasePromise;
    }

    async load() {
      const database = await this.open();
      return new Promise((resolve, reject) => {
        const transaction = database.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        let workspace = null;
        let storedRevision = 0;
        const workspaceRequest = store.get(RECORD_KEY);
        const revisionRequest = store.get(REVISION_KEY);
        workspaceRequest.onsuccess = () => { workspace = workspaceRequest.result ?? null; };
        revisionRequest.onsuccess = () => {
          storedRevision = Number.isSafeInteger(revisionRequest.result) && revisionRequest.result >= 0 ? revisionRequest.result : 0;
        };
        workspaceRequest.onerror = () => reject(workspaceRequest.error || transaction.error || new Error('Could not read workspace storage.'));
        revisionRequest.onerror = () => reject(revisionRequest.error || transaction.error || new Error('Could not read workspace revision.'));
        transaction.oncomplete = () => resolve({ workspace, revision: storedRevision });
        transaction.onabort = () => reject(transaction.error || new Error('Workspace storage read was aborted.'));
      });
    }

    async save(workspace, expectedRevision) {
      const database = await this.open();
      return new Promise((resolve, reject) => {
        const transaction = database.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        let conflict = null;
        let nextRevision;
        const request = store.get(REVISION_KEY);
        request.onsuccess = () => {
          const currentRevision = Number.isSafeInteger(request.result) && request.result >= 0 ? request.result : 0;
          if (currentRevision !== expectedRevision) {
            conflict = new WorkspaceConflictError();
            transaction.abort();
            return;
          }
          nextRevision = currentRevision + 1;
          store.put(workspace, RECORD_KEY);
          store.put(nextRevision, REVISION_KEY);
        };
        request.onerror = () => reject(request.error || transaction.error || new Error('Could not read workspace revision.'));
        transaction.oncomplete = () => resolve(nextRevision);
        transaction.onerror = () => reject(conflict || transaction.error || new Error('Could not save workspace storage.'));
        transaction.onabort = () => reject(conflict || transaction.error || new Error('Workspace storage write was aborted.'));
      });
    }
  }

  function hydrateWorkspace(saved) {
    db = { ...Object.fromEntries(Object.keys(COLLECTIONS).map(key => [key, []])), timer: null, invoiceDraft: null };
    extras = {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const key of Object.keys(COLLECTIONS)) {
      const records = saved[key];
      const label = COLLECTIONS[key];
      db[key] = Array.isArray(records) ? records.filter(record => record && typeof record === 'object' && typeof record.id === 'string' && typeof record[label] === 'string') : [];
    }
    db.timer = saved.timer && typeof saved.timer === 'object' ? saved.timer : null;
    db.invoiceDraft = saved.invoiceDraft && typeof saved.invoiceDraft === 'object' ? saved.invoiceDraft : null;
    extras = Object.fromEntries(Object.entries(saved).filter(([key]) => !KEYS.includes(key)));
  }

  function currentWorkspace() {
    return { ...extras, ...db };
  }

  async function commitMutation(mutator, successMessage = 'Saved on this device.') {
    const operation = saveQueue.then(async () => {
      if (!loaded) {
        announce('Saved data could not be loaded. Changes are disabled to protect your existing workspace.', true);
        return false;
      }
      let previous;
      try {
        previous = clone(currentWorkspace());
        mutator();
        revision = await storage.save(currentWorkspace(), revision);
        render();
        announce(successMessage);
        return true;
      } catch (error) {
        if (error instanceof WorkspaceConflictError) {
          try {
            const latest = await storage.load();
            revision = latest.revision;
            hydrateWorkspace(latest.workspace);
            if (db.timer?.running && !timerTick) timerTick = setInterval(render, 1000);
            else if (!db.timer?.running && timerTick) {
              clearInterval(timerTick);
              timerTick = null;
            }
            render();
            announce('A newer workspace was saved in another window. Your change was not saved; latest data was loaded. Please retry.', true);
            return false;
          } catch (reloadError) {
            console.error('Could not reload the newer workspace:', reloadError);
          }
        }
        if (previous) {
          db = Object.fromEntries(KEYS.map(key => [key, previous[key]]));
          extras = Object.fromEntries(Object.entries(previous).filter(([key]) => !KEYS.includes(key)));
        }
        render();
        console.error('Workdesk IndexedDB operation failed:', error);
        announce('Could not save your change. Your previous data has been restored. Try again.', true);
        return false;
      }
    });
    saveQueue = operation.catch(() => {});
    return operation;
  }

  function item(title, detail, id, type, options = {}) {
    const safeId = esc(id);
    const checked = options.done ? 'checked' : '';
    return `<article class="item ${options.done ? 'done' : ''}">${options.check ? `<input type="checkbox" data-check="${safeId}" aria-label="Mark ${esc(title)} complete" ${checked}>` : ''}<div class="item-copy"><b>${esc(title)}</b><small>${esc(detail || '')}</small></div>${options.edit ? `<button class="edit" data-edit-type="${type}" data-edit-id="${safeId}" type="button">Edit</button>` : ''}<button class="delete" data-delete-type="${type}" data-delete-id="${safeId}" type="button" aria-label="Delete ${esc(title)}">×</button></article>`;
  }

  function render() {
    const filter = $('taskFilter').value;
    const tasks = db.tasks.filter(task => filter === 'all' || (filter === 'open' && !task.done) || (filter === 'done' && task.done));
    $('taskList').innerHTML = tasks.map(task => item(task.name, `${task.priority || 'Medium'} priority${task.date ? ` · Due ${task.date}` : ''}`, task.id, 'tasks', { check: true, done: task.done, edit: true })).join('') || '<p class="empty">No tasks in this view yet.</p>';
    $('planList').innerHTML = [...db.plans].sort((a, b) => `${a.date || '9999-12-31'}T${a.time || '23:59'}`.localeCompare(`${b.date || '9999-12-31'}T${b.time || '23:59'}`)).map(plan => item(plan.name, [plan.date, plan.time].filter(Boolean).join(' · '), plan.id, 'plans', { edit: true })).join('') || '<p class="empty">No planned activities yet.</p>';
    $('clientList').innerHTML = db.clients.map(client => item(client.name, [client.email, client.note, client.followUp ? `Follow up ${client.followUp}` : ''].filter(Boolean).join(' · '), client.id, 'clients', { edit: true })).join('') || '<p class="empty">No clients saved yet.</p>';
    $('leadList').innerHTML = db.leads.map(lead => item(lead.name, [lead.source, lead.contact].filter(Boolean).join(' · '), lead.id, 'leads', { edit: true })).join('') || '<p class="empty">No leads saved yet.</p>';
    $('proposalList').innerHTML = [...db.proposals].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')).map(proposal => `<article class="item"><div class="item-copy"><b>${esc(proposal.name)}</b><small>${esc(proposal.updatedAt ? new Date(proposal.updatedAt).toLocaleDateString() : 'Saved draft')}</small></div><button class="edit" data-proposal-open="${esc(proposal.id)}" type="button">Edit</button><button class="secondary compact" data-proposal-copy="${esc(proposal.id)}" type="button">Copy</button><button class="delete" data-delete-type="proposals" data-delete-id="${esc(proposal.id)}" type="button" aria-label="Delete proposal draft">×</button></article>`).join('') || '<p class="empty">No proposal drafts saved yet.</p>';
    $('timeList').innerHTML = [...db.timeEntries].sort((a, b) => (b.stoppedAt || '').localeCompare(a.stoppedAt || '')).map(entry => item(entry.project, `${formatDuration(entry.durationMs)} · ${entry.stoppedAt ? new Date(entry.stoppedAt).toLocaleString() : ''}`, entry.id, 'timeEntries')).join('') || '<p class="empty">Completed tracked sessions will appear here.</p>';
    $('trackedTotal').textContent = `${Math.floor(totalTrackedMilliseconds() / 60000)} minutes`;
    $('timerDisplay').textContent = formatDuration(timerDuration());
    $('timerStart').disabled = Boolean(db.timer?.running);
    $('timerPause').disabled = !db.timer?.running;
    $('timerStop').disabled = !db.timer;
    if (db.timer && !$('timerProject').value) $('timerProject').value = db.timer.project;
    const done = db.tasks.filter(task => task.done).length;
    const total = db.tasks.length;
    $('openCount').textContent = String(total - done);
    $('doneCount').textContent = String(done);
    $('clientCount').textContent = String(db.clients.length);
    $('leadCount').textContent = String(db.leads.length);
    $('progressText').textContent = `${total ? Math.round(done / total * 100) : 0}%`;
    $('progressBar').style.width = `${total ? Math.round(done / total * 100) : 0}%`;
    $('progressBar').parentElement.setAttribute('aria-valuenow', String(total ? Math.round(done / total * 100) : 0));
    const minutes = Math.floor(totalTrackedMilliseconds() / 60000);
    $('timeTotal').textContent = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    $('timerSummary').textContent = db.timer ? `${db.timer.running ? 'Running' : 'Paused'}: ${db.timer.project} · ${formatDuration(timerDuration())}` : 'No active timer.';
    $('upcomingList').innerHTML = db.tasks.filter(task => !task.done).sort((a, b) => (a.date || '9999-12-31').localeCompare(b.date || '9999-12-31')).slice(0, 4).map(task => `<div class="compact-item"><span>${esc(task.name)}</span><span>${esc(task.date || task.priority || 'Open')}</span></div>`).join('') || '<p class="empty">No open tasks. Enjoy the breathing room.</p>';
  }

  function activate(view) {
    const section = $(view);
    if (!section?.classList.contains('view')) return;
    document.querySelectorAll('.tab, .view').forEach(element => element.classList.remove('active'));
    document.querySelector(`.tab[data-view="${view}"]`)?.classList.add('active');
    section.classList.add('active');
  }

  function bindAdd(formId, collection, makeRecord) {
    $(formId).addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.currentTarget;
      if (!form.reportValidity()) return;
      const record = makeRecord();
      if (!record.name?.trim()) {
        announce('Please enter a name before saving.', true);
        return;
      }
      const saved = await commitMutation(() => db[collection].unshift(record));
      if (saved) form.reset();
    });
  }

  bindAdd('taskForm', 'tasks', () => ({ id: crypto.randomUUID(), name: $('taskName').value.trim(), priority: $('taskPriority').value, date: $('taskDueDate').value, done: false }));
  bindAdd('planForm', 'plans', () => ({ id: crypto.randomUUID(), name: $('planName').value.trim(), date: $('planDate').value, time: $('planTime').value }));
  bindAdd('clientForm', 'clients', () => ({ id: crypto.randomUUID(), name: $('clientName').value.trim(), email: $('clientEmail').value.trim(), note: $('clientNote').value.trim(), followUp: $('clientFollowUp').value }));
  bindAdd('leadForm', 'leads', () => ({ id: crypto.randomUUID(), name: $('leadName').value.trim(), source: $('leadSource').value.trim(), contact: $('leadContact').value.trim() }));

  const editFields = {
    tasks: [{ key: 'name', label: 'Task name', type: 'text', required: true, maxLength: 140 }, { key: 'priority', label: 'Priority', type: 'select', options: ['High', 'Medium', 'Low'] }, { key: 'date', label: 'Due date', type: 'date' }],
    plans: [{ key: 'name', label: 'Activity', type: 'text', required: true, maxLength: 140 }, { key: 'date', label: 'Date', type: 'date' }, { key: 'time', label: 'Time', type: 'time' }],
    clients: [{ key: 'name', label: 'Client / company', type: 'text', required: true, maxLength: 120 }, { key: 'email', label: 'Email', type: 'email', maxLength: 254 }, { key: 'note', label: 'Notes', type: 'text', maxLength: 1000 }, { key: 'followUp', label: 'Follow-up date', type: 'date' }],
    leads: [{ key: 'name', label: 'Business / contact name', type: 'text', required: true, maxLength: 140 }, { key: 'source', label: 'Source', type: 'text', maxLength: 240 }, { key: 'contact', label: 'Contact', type: 'text', maxLength: 254 }],
  };

  function openEditDialog(type, id, trigger) {
    const fields = editFields[type];
    const record = fields && db[type].find(entry => entry.id === id);
    if (!record) return;
    editDialogTrigger = trigger;
    const form = $('editForm');
    form.dataset.type = type;
    form.dataset.id = id;
    form.innerHTML = `<h2 id="editDialogTitle">Edit ${type === 'tasks' ? 'task' : type === 'plans' ? 'planned activity' : type === 'clients' ? 'client' : 'lead'}</h2>${fields.map(field => {
      const value = esc(record[field.key] || '');
      if (field.type === 'select') return `<label>${field.label}<select name="${field.key}">${field.options.map(option => `<option ${record[field.key] === option ? 'selected' : ''}>${option}</option>`).join('')}</select></label>`;
      return `<label>${field.label}<input name="${field.key}" type="${field.type}" value="${value}" ${field.required ? 'required' : ''} ${field.maxLength ? `maxlength="${field.maxLength}"` : ''}></label>`;
    }).join('')}<div class="form-row"><button id="cancelEdit" class="secondary" type="button">Cancel</button><button class="primary">Save changes</button></div>`;
    $('editDialog').showModal();
    form.querySelector('input, select, textarea')?.focus();
    $('cancelEdit').addEventListener('click', () => $('editDialog').close(), { once: true });
  }

  $('editDialog').addEventListener('close', () => {
    restoreDialogFocus(editDialogTrigger);
    editDialogTrigger = null;
  });

  $('editForm').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const type = form.dataset.type;
    const fields = editFields[type];
    if (!fields) return;
    const values = Object.fromEntries(fields.map(field => [field.key, String(new FormData(form).get(field.key) || '').trim()]));
    const id = form.dataset.id;
    const saved = await commitMutation(() => {
      const record = db[type].find(entry => entry.id === id);
      if (record) Object.assign(record, values);
    }, 'Changes saved.');
    if (saved) $('editDialog').close();
  });

  document.querySelectorAll('.tab').forEach(button => button.addEventListener('click', () => activate(button.dataset.view)));
  $('taskFilter').addEventListener('change', render);
  document.addEventListener('change', async event => {
    if (!event.target.matches('[data-check]')) return;
    const { check: id } = event.target.dataset;
    const done = event.target.checked;
    await commitMutation(() => {
      const task = db.tasks.find(entry => entry.id === id);
      if (task) task.done = done;
    });
  });
  document.addEventListener('click', async event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const del = target.closest('[data-delete-type][data-delete-id]');
    if (del) {
      const { deleteType: type, deleteId: id } = del.dataset;
      if (!Object.hasOwn(COLLECTIONS, type)) return;
      await commitMutation(() => { db[type] = db[type].filter(entry => entry.id !== id); }, 'Item deleted.');
      return;
    }
    const edit = target.closest('[data-edit-type][data-edit-id]');
    if (edit) {
      openEditDialog(edit.dataset.editType, edit.dataset.editId, edit);
      return;
    }
    const proposal = target.closest('[data-proposal-open]');
    if (proposal) {
      const record = db.proposals.find(entry => entry.id === proposal.dataset.proposalOpen);
      if (!record) return;
      editingProposalId = record.id;
      $('pClient').value = record.client || '';
      $('pService').value = record.service || '';
      $('pNeed').value = record.need || '';
      $('pProof').value = record.proof || '';
      $('proposalResult').value = record.body || '';
      $('proposalResult').hidden = false;
      $('saveProposal').hidden = false;
      $('saveProposal').textContent = 'Update saved draft';
      $('copyProposal').hidden = false;
      activate('proposals');
      return;
    }
    const copy = target.closest('[data-proposal-copy]');
    if (copy) {
      const record = db.proposals.find(entry => entry.id === copy.dataset.proposalCopy);
      if (record) await copyText(record.body, $('copyStatus'));
      return;
    }
    const go = target.closest('[data-go]');
    if (go) activate(go.dataset.go);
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
    announce('Proposal draft created. Edit and review it before saving or sending.');
  });

  $('saveProposal').addEventListener('click', async () => {
    const body = $('proposalResult').value.trim();
    if (!body) {
      announce('Write or generate a proposal draft before saving.', true);
      $('proposalResult').focus();
      return;
    }
    const id = editingProposalId || crypto.randomUUID();
    const record = {
      id, client: $('pClient').value.trim(), service: $('pService').value.trim(), need: $('pNeed').value.trim(), proof: $('pProof').value.trim(),
      body, name: `${$('pClient').value.trim() || 'Proposal'} · ${$('pService').value.trim() || 'Draft'}`.slice(0, 180), updatedAt: new Date().toISOString(),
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
      console.warn('Clipboard write unavailable; select the draft for manual copy:', error);
      $('proposalResult').value = value;
      $('proposalResult').hidden = false;
      $('proposalResult').focus();
      $('proposalResult').select();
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
      else if (!db.timer.running) Object.assign(db.timer, { project, startedAt: Date.now(), running: true });
    }, 'Timer started.');
    if (saved) {
      clearInterval(timerTick);
      timerTick = setInterval(render, 1000);
    }
  });
  $('timerPause').addEventListener('click', async () => {
    const saved = await commitMutation(() => {
      if (db.timer?.running) Object.assign(db.timer, { elapsedMs: timerDuration(), running: false, startedAt: null });
    }, 'Timer paused.');
    if (saved) clearInterval(timerTick);
  });
  $('timerStop').addEventListener('click', async () => {
    const saved = await commitMutation(() => {
      if (!db.timer) return;
      db.timeEntries.unshift({ id: crypto.randomUUID(), project: db.timer.project, durationMs: timerDuration(), stoppedAt: new Date().toISOString() });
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

  function renderInvoicePrint(invoice) {
    $('invoicePrint').innerHTML = `<h1>Invoice ${esc(invoice.number)}</h1><p><b>Bill to</b><br>${esc(invoice.client)}${invoice.email ? `<br>${esc(invoice.email)}` : ''}${invoice.address ? `<br>${esc(invoice.address).replaceAll('\n', '<br>')}` : ''}</p><p><b>Issue date:</b> ${esc(invoice.date)}<br><b>Due date:</b> ${esc(invoice.dueDate || '—')}</p><p><b>Description</b><br>${esc(invoice.description)}</p><p>${Number(invoice.hours).toFixed(2)} hours × ${Number(invoice.rate).toFixed(2)} ${esc(invoice.currency)}</p><p class="invoice-total">Total: ${(Number(invoice.hours) * Number(invoice.rate)).toFixed(2)} ${esc(invoice.currency)}</p>`;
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
      client: $('invoiceClient').value.trim(), email: $('invoiceEmail').value.trim(), address: $('invoiceAddress').value.trim(),
      number: $('invoiceNumber').value.trim(), rate, date: $('invoiceDate').value, dueDate: $('invoiceDue').value,
      description: $('invoiceDescription').value.trim(), hours, currency: $('invoiceCurrency').value, approvedAt: new Date().toISOString(),
    };
    const saved = await commitMutation(() => { db.invoiceDraft = invoice; }, 'Invoice preview is ready. Check the details before printing.');
    if (saved) {
      $('invoiceSummary').textContent = `${invoice.client} · ${invoice.hours.toFixed(2)} hours · ${(invoice.hours * invoice.rate).toFixed(2)} ${invoice.currency}.`;
      $('invoicePreview').hidden = false;
      renderInvoicePrint(invoice);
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
    renderInvoicePrint(db.invoiceDraft);
    window.print();
  });

  $('chooseImport').addEventListener('click', () => {
    importDialogTrigger = $('chooseImport');
    $('importFile').click();
  });
  $('importFile').addEventListener('cancel', () => {
    restoreDialogFocus(importDialogTrigger);
    importDialogTrigger = null;
  });
  $('exportWorkspace').addEventListener('click', async () => {
    try {
      await ready;
      if (!loaded) throw new Error('Workspace data is unavailable.');
      const blob = new Blob([JSON.stringify(WorkdeskTransfer.createExport(currentWorkspace()), null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `workdesk-export-${localDate(new Date())}.json`;
      link.click();
      URL.revokeObjectURL(url);
      announce('Workspace export downloaded. This file includes workdesk data only.');
    } catch (error) {
      console.error('Could not export the local workspace:', error);
      announce('Could not export your workspace. Check that saved data is available and try again.', true);
    }
  });
  $('importFile').addEventListener('change', async event => {
    const file = event.currentTarget.files?.[0];
    if (!file) {
      restoreDialogFocus(importDialogTrigger);
      importDialogTrigger = null;
      return;
    }
    try {
      await ready;
      if (!loaded) throw new Error('Workspace data is unavailable.');
      pendingImport = WorkdeskTransfer.parseImport(await file.text());
      const counts = WorkdeskTransfer.WORKSPACE_KEYS.map(key => {
        const value = pendingImport.workspace[key];
        if (Array.isArray(value)) return `${value.length} ${key}`;
        if (key === 'jobs') return 'Job Radar data not included';
        return key === 'timer' ? (value ? 'an active timer' : 'no active timer') : (value ? 'an invoice draft' : 'no invoice draft');
      });
      $('importSummary').textContent = `The file contains ${counts.join(', ')}.`;
      $('importDialog').showModal();
      $('cancelImport').focus();
    } catch (error) {
      pendingImport = null;
      console.error('Could not read workspace import:', error);
      announce(error?.name === 'TypeError' ? error.message : 'Could not read the selected export file.', true);
    } finally {
      event.currentTarget.value = '';
      if (!$('importDialog').open) {
        restoreDialogFocus(importDialogTrigger);
        importDialogTrigger = null;
      }
    }
  });
  $('importDialog').addEventListener('cancel', () => { pendingImport = null; });
  $('importDialog').addEventListener('close', () => {
    pendingImport = null;
    restoreDialogFocus(importDialogTrigger);
    importDialogTrigger = null;
  });
  $('cancelImport').addEventListener('click', () => {
    pendingImport = null;
    $('importDialog').close();
  });
  $('confirmImport').addEventListener('click', async () => {
    if (!pendingImport) return;
    const envelope = pendingImport;
    const saved = await commitMutation(() => {
      const imported = WorkdeskTransfer.prepareImport(currentWorkspace(), envelope);
      db = Object.fromEntries(KEYS.map(key => [key, imported[key]]));
      extras = Object.fromEntries(Object.entries(imported).filter(([key]) => !KEYS.includes(key)));
    }, 'Workspace data imported.');
    if (saved) {
      pendingImport = null;
      $('importDialog').close();
    }
  });

  async function init() {
    try {
      storage = new IndexedWorkspaceStore(indexedDB);
      const saved = await storage.load();
      revision = saved.revision;
      hydrateWorkspace(saved.workspace);
      loaded = true;
      $('todayLabel').textContent = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(new Date());
      $('invoiceDate').value = localDate(new Date());
      $('invoiceNumber').value = `INV-${localDate(new Date()).replaceAll('-', '')}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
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
        renderInvoicePrint(db.invoiceDraft);
      }
      render();
      if (db.timer?.running) timerTick = setInterval(render, 1000);
    } catch (error) {
      console.error('Could not load local workspace data:', error);
      announce('Could not load saved data from this browser. Changes are disabled to protect your workspace.', true);
    }
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      try {
        await navigator.serviceWorker.register('./sw.js');
      } catch (error) {
        console.error('Could not register the offline app shell:', error);
        announce('The workspace is open, but offline caching could not be enabled.', true);
      }
    }
  }

  const ready = init();
  window.WorkdeskPwaReady = ready;
})();
