import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { parseClaudeEntries } = await import('../transcript.js');

describe('Claude transcript role attribution', () => {
  it('renders a queued and then materialized peer hand-back exactly once as an agent message', () => {
    const transportCopy = {
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-09-15T14:00:00.000Z',
      content: '<agent-message agent-id="reviewer">The focused checks pass.</agent-message>',
    };
    const materializedCopy = {
      type: 'user',
      timestamp: '2026-09-15T14:00:01.000Z',
      promptSource: 'system',
      isMeta: true,
      origin: {
        kind: 'peer',
        from: 'reviewer',
        senderTaskId: '/root/reviewer',
        body: 'The focused checks pass.',
      },
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: '<agent-message agent-id="reviewer">The focused checks pass.</agent-message>',
        }],
      },
    };

    const entries = parseClaudeEntries([transportCopy, materializedCopy]);

    assert.equal(entries.length, 1, 'the queue transport copy must not create a duplicate bubble');
    assert.deepEqual(entries[0], {
      type: 'system',
      subtype: 'agent_message',
      content: 'Message from reviewer',
      detail: 'The focused checks pass.',
      timestamp: '2026-09-15T14:00:01.000Z',
    });
    assert.equal(entries.some(entry => entry.type === 'user'), false);
  });

  it('keeps a genuinely human-authored record as a user message', () => {
    const entries = parseClaudeEntries([{
      type: 'user',
      timestamp: '2026-09-15T14:05:00.000Z',
      promptSource: 'user',
      isMeta: false,
      origin: { kind: 'human' },
      message: { role: 'user', content: 'Please compare both implementations.' },
    }]);

    assert.deepEqual(entries, [{
      type: 'user',
      content: 'Please compare both implementations.',
      timestamp: '2026-09-15T14:05:00.000Z',
    }]);
  });
});
