export const UI_STATE_STORAGE_KEY = 'control-center.ui-state.v1';
export const UI_STATE_VERSION = 1;

const MAX_DRAFTS = 50;
const MAX_SESSION_ID_LENGTH = 512;
export const MAX_DRAFT_TEXT_LENGTH = 200_000;
export const MAX_DRAFT_ATTACHMENTS = 20;
const MAX_PATH_LENGTH = 4_096;
const MAX_NAME_LENGTH = 1_024;
const MAX_TMUX_TARGET_LENGTH = 2_048;
const MAX_SERIALIZED_LENGTH = 1_500_000;

const memoryByStorage = new WeakMap();
const fallbackStorages = new WeakSet();
let unavailableMemory = emptyDocument();
let changeSequence = 0;
const draftListeners = new Map();

function notifyDraft(sessionId) {
  for (const listener of draftListeners.get(sessionId) || []) listener();
}

export function subscribeSessionDraft(sessionId, listener) {
  const listeners = draftListeners.get(sessionId) || new Set();
  listeners.add(listener);
  draftListeners.set(sessionId, listeners);
  const onStorage = event => {
    if (event.key === UI_STATE_STORAGE_KEY || event.key === null) listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) draftListeners.delete(sessionId);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

function emptyDocument() {
  return {
    version: UI_STATE_VERSION,
    drafts: Object.create(null),
    panels: { left: null, right: null, updatedAt: 0 },
  };
}

function emptyDraft() {
  return { text: '', attachments: [], voiceBinding: null, changeId: null, updatedAt: 0 };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedString(value, max, allowEmpty = true) {
  return typeof value === 'string'
    && value.length <= max
    && (allowEmpty || value.length > 0);
}

function validSessionId(value) {
  return boundedString(value, MAX_SESSION_ID_LENGTH, false);
}

function validTimestamp(value) {
  return Number.isFinite(value) && value >= 0;
}

function cloneDraft(draft) {
  return {
    text: draft.text,
    attachments: draft.attachments.map(attachment => ({ ...attachment })),
    voiceBinding: draft.voiceBinding ? { ...draft.voiceBinding } : null,
    changeId: draft.changeId,
    updatedAt: draft.updatedAt,
  };
}

function cloneDocument(document) {
  const drafts = Object.create(null);
  for (const [sessionId, draft] of Object.entries(document.drafts)) {
    drafts[sessionId] = cloneDraft(draft);
  }
  return {
    version: UI_STATE_VERSION,
    drafts,
    panels: { ...document.panels },
  };
}

function validateAttachment(value) {
  if (!isObject(value)) return null;
  if (!boundedString(value.path, MAX_PATH_LENGTH, false)) return null;
  if (!boundedString(value.name, MAX_NAME_LENGTH, false)) return null;
  if (!Number.isSafeInteger(value.size) || value.size < 0) return null;
  return { path: value.path, name: value.name, size: value.size };
}

function validateVoiceBinding(value, sessionId) {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  if (value.sessionId !== sessionId || !validSessionId(value.sessionId)) return undefined;
  if (!boundedString(value.tmuxTarget, MAX_TMUX_TARGET_LENGTH, false)) return undefined;
  return { sessionId: value.sessionId, tmuxTarget: value.tmuxTarget };
}

function validateDraft(value, sessionId) {
  if (!isObject(value) || !boundedString(value.text, MAX_DRAFT_TEXT_LENGTH)) return null;
  if (!Array.isArray(value.attachments) || value.attachments.length > MAX_DRAFT_ATTACHMENTS) return null;
  const attachments = value.attachments.map(validateAttachment);
  if (attachments.some(attachment => attachment === null)) return null;
  const voiceBinding = validateVoiceBinding(value.voiceBinding, sessionId);
  if (voiceBinding === undefined) return null;
  if (!boundedString(value.changeId, 128, false) || !validTimestamp(value.updatedAt)) return null;
  if (value.text.length === 0 && attachments.length === 0 && voiceBinding === null) return null;
  return {
    text: value.text,
    attachments,
    voiceBinding,
    changeId: value.changeId,
    updatedAt: value.updatedAt,
  };
}

function validatePanels(value) {
  if (!isObject(value) || !validTimestamp(value.updatedAt)) return null;
  const left = value.left === null ? null : (validSessionId(value.left) ? value.left : undefined);
  const right = value.right === null ? null : (validSessionId(value.right) ? value.right : undefined);
  if (left === undefined || right === undefined) return null;
  return { left, right: right === left ? null : right, updatedAt: value.updatedAt };
}

function validateDocument(value) {
  if (!isObject(value) || value.version !== UI_STATE_VERSION || !isObject(value.drafts)) return null;
  const entries = Object.entries(value.drafts);
  if (entries.length > MAX_DRAFTS) return null;
  const drafts = Object.create(null);
  for (const [sessionId, valueDraft] of entries) {
    if (!validSessionId(sessionId)) return null;
    const draft = validateDraft(valueDraft, sessionId);
    if (!draft) return null;
    drafts[sessionId] = draft;
  }
  const panels = validatePanels(value.panels);
  if (!panels) return null;
  return { version: UI_STATE_VERSION, drafts, panels };
}

function defaultStorage() {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function storageObject(storage) {
  return storage ?? defaultStorage();
}

function getMemory(storage) {
  if (!storage) return unavailableMemory;
  return memoryByStorage.get(storage) ?? emptyDocument();
}

function setMemory(storage, document) {
  const copy = cloneDocument(document);
  if (!storage) unavailableMemory = copy;
  else memoryByStorage.set(storage, copy);
}

function discardCorruptStorage(storage) {
  try { storage?.removeItem(UI_STATE_STORAGE_KEY); } catch { /* memory fallback remains usable */ }
}

function readDocument(providedStorage) {
  const storage = storageObject(providedStorage);
  if (!storage) return cloneDocument(getMemory(undefined));
  if (fallbackStorages.has(storage)) return cloneDocument(getMemory(storage));

  let raw;
  try {
    raw = storage.getItem(UI_STATE_STORAGE_KEY);
  } catch {
    fallbackStorages.add(storage);
    return cloneDocument(getMemory(storage));
  }
  if (raw === null) {
    const document = emptyDocument();
    setMemory(storage, document);
    return document;
  }
  if (raw.length > MAX_SERIALIZED_LENGTH) {
    discardCorruptStorage(storage);
    const document = emptyDocument();
    setMemory(storage, document);
    return document;
  }
  try {
    const document = validateDocument(JSON.parse(raw));
    if (!document) throw new Error('Invalid persisted UI state');
    setMemory(storage, document);
    return document;
  } catch {
    discardCorruptStorage(storage);
    const document = emptyDocument();
    setMemory(storage, document);
    return document;
  }
}

function serializeWithinLimit(document) {
  const candidates = Object.entries(document.drafts)
    .sort(([, a], [, b]) => a.updatedAt - b.updatedAt);
  while (candidates.length > MAX_DRAFTS) {
    const [sessionId] = candidates.shift();
    delete document.drafts[sessionId];
  }

  let serialized = JSON.stringify(document);
  while (serialized.length > MAX_SERIALIZED_LENGTH && candidates.length > 1) {
    const [sessionId] = candidates.shift();
    delete document.drafts[sessionId];
    serialized = JSON.stringify(document);
  }
  if (serialized.length > MAX_SERIALIZED_LENGTH) return null;
  return serialized;
}

function writeDocument(document, providedStorage) {
  const storage = storageObject(providedStorage);
  const serialized = serializeWithinLimit(document);
  if (serialized === null) return false;
  setMemory(storage, document);
  if (!storage) return false;
  try {
    storage.setItem(UI_STATE_STORAGE_KEY, serialized);
    fallbackStorages.delete(storage);
    return true;
  } catch {
    fallbackStorages.add(storage);
    return false;
  }
}

function newChangeId() {
  changeSequence = (changeSequence + 1) % Number.MAX_SAFE_INTEGER;
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  } catch { /* use the bounded local fallback */ }
  return `${Date.now().toString(36)}-${changeSequence.toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function normalizeDraftInput(value, sessionId) {
  if (!isObject(value) || !boundedString(value.text, MAX_DRAFT_TEXT_LENGTH)) return null;
  if (!Array.isArray(value.attachments) || value.attachments.length > MAX_DRAFT_ATTACHMENTS) return null;
  const attachments = value.attachments.map(validateAttachment);
  if (attachments.some(attachment => attachment === null)) return null;
  const voiceBinding = validateVoiceBinding(value.voiceBinding ?? null, sessionId);
  if (voiceBinding === undefined) return null;
  return { text: value.text, attachments, voiceBinding };
}

export function loadSessionDraft(sessionId, storage) {
  if (!validSessionId(sessionId)) return emptyDraft();
  const draft = readDocument(storage).drafts[sessionId];
  return draft ? cloneDraft(draft) : emptyDraft();
}

export function updateSessionDraft(sessionId, updater, storage) {
  if (!validSessionId(sessionId) || typeof updater !== 'function') return loadSessionDraft(sessionId, storage);
  const document = readDocument(storage);
  const existing = document.drafts[sessionId] ? cloneDraft(document.drafts[sessionId]) : emptyDraft();
  const normalized = normalizeDraftInput(updater(existing), sessionId);
  if (!normalized) return existing;

  if (normalized.text.length === 0 && normalized.attachments.length === 0 && normalized.voiceBinding === null) {
    delete document.drafts[sessionId];
    writeDocument(document, storage);
    notifyDraft(sessionId);
    return emptyDraft();
  }

  const next = {
    ...normalized,
    changeId: newChangeId(),
    updatedAt: Date.now(),
  };
  document.drafts[sessionId] = next;
  writeDocument(document, storage);
  notifyDraft(sessionId);
  return cloneDraft(next);
}

export function clearSessionDraftIfUnchanged(sessionId, changeId, storage) {
  if (!validSessionId(sessionId) || !boundedString(changeId, 128, false)) return false;
  const document = readDocument(storage);
  if (document.drafts[sessionId]?.changeId !== changeId) return false;
  delete document.drafts[sessionId];
  writeDocument(document, storage);
  notifyDraft(sessionId);
  return true;
}

export function clearSessionDraft(sessionId, storage) {
  if (!validSessionId(sessionId)) return;
  const document = readDocument(storage);
  if (!(sessionId in document.drafts)) return;
  delete document.drafts[sessionId];
  writeDocument(document, storage);
  notifyDraft(sessionId);
}

export function loadPanelSelection(storage) {
  const panels = readDocument(storage).panels;
  return { left: panels.left, right: panels.right };
}

export function savePanelSelection(selection, storage) {
  const left = selection?.left === null ? null : (validSessionId(selection?.left) ? selection.left : null);
  const requestedRight = selection?.right === null ? null : (validSessionId(selection?.right) ? selection.right : null);
  const right = requestedRight === left ? null : requestedRight;
  const document = readDocument(storage);
  document.panels = { left, right, updatedAt: Date.now() };
  writeDocument(document, storage);
  return { left, right };
}

export function resolvePanelSelection(stored, sessionIds, priorityLeft) {
  const available = new Set(Array.isArray(sessionIds) ? sessionIds.filter(validSessionId) : []);
  const hasPriority = priorityLeft !== undefined;
  const requestedLeft = hasPriority ? priorityLeft : stored?.left;
  const left = validSessionId(requestedLeft) && available.has(requestedLeft) ? requestedLeft : null;
  const requestedRight = stored?.right;
  const right = validSessionId(requestedRight) && available.has(requestedRight) && requestedRight !== left
    ? requestedRight
    : null;
  return { left, right };
}

// Tests use this only to isolate the in-memory path when Storage is unavailable.
export function resetPersistenceMemoryForTests() {
  unavailableMemory = emptyDocument();
}
