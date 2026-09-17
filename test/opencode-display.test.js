import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { prepareOpenCodeEntries } from '../client/src/opencode-display.js';

describe('OpenCode chat presentation', () => {
  it('collapses restarted drafts without losing their text and joins the final continuation', () => {
    const group_id = 'opencode:root:user';
    const entries = [
      { type: 'user', content: 'Assess this.', timestamp: '2026-01-01T00:00:00Z' },
      { type: 'assistant', content: '## Draft one\n\nOld text.', stop_reason: 'unknown', group_id },
      { type: 'assistant', content: '## Draft two\n\nNewer old text.', stop_reason: 'unknown', group_id },
      { type: 'assistant', content: '# Final answer\n\nThe retained start.', stop_reason: 'unknown', group_id },
      { type: 'assistant', content: '## Answer (continued)\n\nThe retained middle.', stop_reason: 'unknown', group_id },
      { type: 'assistant', content: '5. (continued) The retained end.', stop_reason: 'end_turn', group_id },
    ];

    const prepared = prepareOpenCodeEntries(entries);
    assert.equal(prepared.length, 3);
    assert.equal(prepared[1].type, 'system');
    assert.equal(prepared[1].subtype, 'meta');
    assert.match(prepared[1].content, /2 interrupted OpenCode response chunks hidden/);
    assert.match(prepared[1].detail, /## Draft one/);
    assert.match(prepared[1].detail, /## Draft two/);
    assert.equal(prepared[2].type, 'assistant');
    assert.equal(prepared[2].stop_reason, 'end_turn');
    assert.equal(prepared[2].content, [
      '# Final answer\n\nThe retained start.',
      '## Answer (continued)\n\nThe retained middle.',
      '5. (continued) The retained end.',
    ].join('\n\n'));
  });

  it('keeps an uncertain plain continuation in the disclosure instead of deleting it', () => {
    const group_id = 'opencode:root:user';
    const first = 'The answer has two parts. First, the mechanism is X, and';
    const second = 'the second consequence is Y. That completes the answer.';
    const prepared = prepareOpenCodeEntries([
      { type: 'assistant', content: first, stop_reason: 'unknown', group_id },
      { type: 'assistant', content: second, stop_reason: 'end_turn', group_id },
    ]);

    assert.equal(prepared[0].type, 'system');
    assert.match(prepared[0].detail, new RegExp(first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(prepared[1].content, second);
  });

  it('does not alter non-OpenCode conversations', () => {
    const entries = [
      { type: 'assistant', content: 'First', stop_reason: 'unknown' },
      { type: 'assistant', content: 'Second', stop_reason: 'end_turn' },
    ];
    assert.deepEqual(prepareOpenCodeEntries(entries), entries);
  });
});
