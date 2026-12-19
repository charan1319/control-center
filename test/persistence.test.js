import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  UI_STATE_STORAGE_KEY,
  clearSessionDraftIfUnchanged,
  loadPanelSelection,
  loadSessionDraft,
  resetPersistenceMemoryForTests,
  resolvePanelSelection,
  savePanelSelection,
  subscribeSessionDraft,
  updateSessionDraft,
} from '../client/src/persistence.js';

class MemoryStorage {
  values = new Map();

  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }

  setItem(key, value) {
    this.values.set(key, String(value));
  }

  removeItem(key) {
    this.values.delete(key);
  }
}

function textDraft(text, current, voiceBinding = current.voiceBinding) {
  return { text, attachments: current.attachments, voiceBinding };
}

describe('browser UI persistence', () => {
  beforeEach(() => resetPersistenceMemoryForTests());

  it('keeps independent drafts, attachment references, and exact voice provenance', () => {
    const storage = new MemoryStorage();
    updateSessionDraft('session-a', current => ({
      text: 'dictated A',
      attachments: [{ path: '/uploads/a.png', name: 'a.png', size: 42 }],
      voiceBinding: { sessionId: 'session-a', tmuxTarget: 'original-target:0.1' },
    }), storage);
    updateSessionDraft('session-b', current => textDraft('typed B', current, null), storage);

    assert.deepEqual(loadSessionDraft('session-a', storage), {
      text: 'dictated A',
      attachments: [{ path: '/uploads/a.png', name: 'a.png', size: 42 }],
      voiceBinding: { sessionId: 'session-a', tmuxTarget: 'original-target:0.1' },
      changeId: loadSessionDraft('session-a', storage).changeId,
      updatedAt: loadSessionDraft('session-a', storage).updatedAt,
    });
    assert.equal(loadSessionDraft('session-b', storage).text, 'typed B');
    assert.equal(loadSessionDraft('session-b', storage).voiceBinding, null);
  });

  it('clears explicit empty drafts and only clears a successful operation snapshot', () => {
    const storage = new MemoryStorage();
    const first = updateSessionDraft('session-a', current => textDraft('send this', current, null), storage);
    const newer = updateSessionDraft('session-a', current => textDraft('newer edit', current, null), storage);

    assert.equal(clearSessionDraftIfUnchanged('session-a', first.changeId, storage), false);
    assert.equal(loadSessionDraft('session-a', storage).text, 'newer edit');
    assert.equal(clearSessionDraftIfUnchanged('session-a', newer.changeId, storage), true);
    assert.equal(loadSessionDraft('session-a', storage).text, '');

    updateSessionDraft('session-a', current => textDraft('temporary', current, null), storage);
    updateSessionDraft('session-a', current => textDraft('', current, null), storage);
    assert.equal(loadSessionDraft('session-a', storage).changeId, null);
    const raw = JSON.parse(storage.getItem(UI_STATE_STORAGE_KEY));
    assert.equal(Object.hasOwn(raw.drafts, 'session-a'), false);
  });

  it('notifies a newly mounted view when an older send clears its unchanged draft', () => {
    const storage = new MemoryStorage();
    const sent = updateSessionDraft('session-a', current => textDraft('awaiting response', current, null), storage);
    let visible = loadSessionDraft('session-a', storage).text;
    let otherNotifications = 0;
    const unsubscribe = subscribeSessionDraft('session-a', () => { visible = loadSessionDraft('session-a', storage).text; });
    const unsubscribeOther = subscribeSessionDraft('session-b', () => { otherNotifications++; });
    try {
      assert.equal(clearSessionDraftIfUnchanged('session-a', sent.changeId, storage), true);
      assert.equal(visible, '', 'a restored unchanged draft must disappear after the original send succeeds');
      assert.equal(otherNotifications, 0);
      const next = updateSessionDraft('session-a', current => textDraft('new draft', current, null), storage);
      assert.equal(visible, 'new draft');
      assert.equal(clearSessionDraftIfUnchanged('session-a', sent.changeId, storage), false);
      assert.equal(visible, 'new draft');
      assert.notEqual(next.changeId, sent.changeId);
    } finally { unsubscribe(); unsubscribeOther(); }
  });

  it('rejects corrupt or invalid stored data without throwing', () => {
    const storage = new MemoryStorage();
    storage.setItem(UI_STATE_STORAGE_KEY, '{broken');
    assert.equal(loadSessionDraft('session-a', storage).text, '');
    assert.equal(storage.getItem(UI_STATE_STORAGE_KEY), null);

    storage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify({
      version: 1,
      drafts: {
        'session-a': {
          text: 'wrong provenance', attachments: [],
          voiceBinding: { sessionId: 'session-b', tmuxTarget: 'target' },
          changeId: 'change', updatedAt: 1,
        },
      },
      panels: { left: null, right: null, updatedAt: 0 },
    }));
    assert.equal(loadSessionDraft('session-a', storage).text, '');
    assert.equal(storage.getItem(UI_STATE_STORAGE_KEY), null);
  });

  it('falls back to bounded in-memory state when storage is unavailable or over quota', () => {
    const unavailable = {
      getItem() { throw new Error('SecurityError'); },
      setItem() { throw new Error('SecurityError'); },
      removeItem() { throw new Error('SecurityError'); },
    };
    updateSessionDraft('session-a', current => textDraft('memory only', current, null), unavailable);
    assert.equal(loadSessionDraft('session-a', unavailable).text, 'memory only');

    const quota = new MemoryStorage();
    quota.setItem = () => { throw new Error('QuotaExceededError'); };
    updateSessionDraft('session-b', current => textDraft('quota fallback', current, null), quota);
    assert.equal(loadSessionDraft('session-b', quota).text, 'quota fallback');

    assert.doesNotThrow(() => {
      updateSessionDraft('session-c', current => textDraft('no window storage', current, null), undefined);
    });
    assert.equal(loadSessionDraft('session-c', undefined).text, 'no window storage');
  });

  it('bounds the number of retained session drafts', () => {
    const storage = new MemoryStorage();
    for (let index = 0; index < 55; index += 1) {
      updateSessionDraft(`session-${index}`, current => textDraft(`draft ${index}`, current, null), storage);
    }
    const raw = JSON.parse(storage.getItem(UI_STATE_STORAGE_KEY));
    assert.equal(Object.keys(raw.drafts).length, 50);
    assert.equal(loadSessionDraft('session-54', storage).text, 'draft 54');
  });

  it('deduplicates panels and gives a valid deep link priority after initialization', () => {
    const storage = new MemoryStorage();
    assert.deepEqual(savePanelSelection({ left: 'session-a', right: 'session-a' }, storage), {
      left: 'session-a', right: null,
    });
    savePanelSelection({ left: 'session-a', right: 'session-b' }, storage);
    assert.deepEqual(loadPanelSelection(storage), { left: 'session-a', right: 'session-b' });

    assert.deepEqual(
      resolvePanelSelection(loadPanelSelection(storage), ['session-a', 'session-b'], 'session-b'),
      { left: 'session-b', right: null },
    );
    assert.deepEqual(
      resolvePanelSelection(loadPanelSelection(storage), ['session-b']),
      { left: null, right: 'session-b' },
    );
    assert.deepEqual(
      resolvePanelSelection(loadPanelSelection(storage), ['session-a', 'session-b'], 'missing'),
      { left: null, right: 'session-b' },
    );
  });
});
