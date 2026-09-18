import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-scheduled-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';

const { readClaudeLimitFromTranscript, hasClaudeActivityAfter } = await import('../limits.js');
const { buildServer, autoContinuationPlan } = await import('../server.js');

const deliveries = [];
const DEFAULT_CONTINUATION = 'Continue from where you left off. First check for interrupted agents, jobs, and partial edits, then resume incomplete work without duplicating completed work.';
let app;

before(async () => {
  app = await buildServer({
    logger: false,
    inputSender: async (session, target, text) => {
      deliveries.push({ sessionId: session.session_id, target, text });
    },
  });
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function startSession(id, { cliType = 'claude', transcript = null } = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/hooks',
    payload: {
      event: 'SessionStart',
      session_id: id,
      cwd: tmpDir,
      transcript_path: transcript,
      tmux_session: id,
      cli_type: cliType,
    },
  });
  assert.equal(response.statusCode, 204);
  // SessionStart only auto-links targets that are visible in tmux discovery.
  // Link the synthetic target through the public API so this test never needs
  // a real tmux server while still exercising the scheduler's normal gate.
  const linked = await app.inject({
    method: 'PATCH',
    url: `/api/sessions/${id}`,
    payload: { tmux_target: id },
  });
  assert.equal(linked.statusCode, 200);
}

describe('Claude limit reset planning', () => {
  it('reads the newest rejected limit from one session transcript', () => {
    const transcript = join(tmpDir, 'limit-reader.jsonl');
    writeFileSync(transcript, [
      '{malformed',
      JSON.stringify({
        timestamp: '2026-09-15T12:00:00.000Z',
        quotaLimits: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1789488000 },
      }),
      JSON.stringify({
        timestamp: '2026-09-15T12:01:00.000Z',
        quotaLimits: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1789491000 },
      }),
      JSON.stringify({
        timestamp: '2026-09-15T12:02:00.000Z',
        quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1789491600 },
      }),
    ].join('\n') + '\n');

    assert.deepEqual(readClaudeLimitFromTranscript(transcript), {
      status: 'rejected',
      rateLimitType: 'five_hour',
      resetsAt: new Date(1789491600 * 1000).toISOString(),
      detectedAt: '2026-09-15T12:02:00.000Z',
    });
    assert.equal(readClaudeLimitFromTranscript(join(tmpDir, 'missing.jsonl')), null);
  });

  it('schedules once one minute after a future reset and rejects stale or non-rejected limits', () => {
    const resetMs = Date.parse('2026-09-15T15:00:00.000Z');
    assert.deepEqual(autoContinuationPlan({
      limit: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: new Date(resetMs).toISOString() },
      now: resetMs - 60_000,
    }), {
      scheduledFor: '2026-09-15T15:01:00.000Z',
      dedupeKey: `limit-reset:five_hour:${resetMs / 1000}`,
    });

    assert.ok(autoContinuationPlan({
      limit: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: new Date(resetMs).toISOString() },
      now: resetMs + 60_000,
    }));
    assert.equal(autoContinuationPlan({
      limit: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: new Date(resetMs).toISOString() },
      now: resetMs + 60_001,
    }), null);
    assert.equal(autoContinuationPlan({
      limit: { status: 'allowed', resetsAt: new Date(resetMs).toISOString() },
      now: resetMs - 1,
    }), null);
    assert.equal(autoContinuationPlan({
      limit: { status: 'rejected', resetsAt: 'not-a-date' },
      now: resetMs - 1,
    }), null);
  });

  it('does not mistake local commands or task notifications for resumed work', () => {
    const transcript = join(tmpDir, 'local-command-after-limit.jsonl');
    const rejectedAt = '2026-09-17T17:07:03.565Z';
    writeFileSync(transcript, [
      JSON.stringify({
        type: 'assistant', timestamp: rejectedAt,
        message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Limit reached' }] },
        quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1789671600 },
      }),
      JSON.stringify({
        type: 'user', timestamp: '2026-09-17T17:33:18.108Z', isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>Local command output follows.</local-command-caveat>' },
      }),
      JSON.stringify({
        type: 'user', timestamp: '2026-09-17T17:33:18.109Z',
        message: { role: 'user', content: '<command-name>/login</command-name>\n<command-message>login</command-message>' },
      }),
      JSON.stringify({
        type: 'user', timestamp: '2026-09-17T17:33:18.110Z',
        message: { role: 'user', content: '<local-command-stdout>Login successful</local-command-stdout>' },
      }),
      JSON.stringify({
        type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-17T17:34:00.000Z',
        content: '<task-notification><status>failed</status><summary>Background agent hit the same limit</summary></task-notification>',
      }),
      JSON.stringify({
        type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-17T17:34:00.500Z',
        content: '<agent-message agent-id="reviewer">The focused checks pass.</agent-message>',
      }),
      JSON.stringify({
        type: 'user', timestamp: '2026-09-17T17:34:01.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] },
      }),
    ].join('\n') + '\n');

    assert.equal(hasClaudeActivityAfter(transcript, rejectedAt), false);

    appendFileSync(transcript, JSON.stringify({
      type: 'user', timestamp: '2026-09-17T17:35:00.000Z',
      promptSource: 'typed', origin: { kind: 'human' },
      message: { role: 'user', content: 'Resume manually now.' },
    }) + '\n');
    assert.equal(hasClaudeActivityAfter(transcript, rejectedAt), true);
  });
});

describe('scheduled message API', () => {
  it('creates, lists, and cancels a manual message', async () => {
    const id = 'schedule-crud';
    await startSession(id);
    const sendAt = new Date(Date.now() + 60_000).toISOString();

    const created = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/scheduled-messages`,
      payload: { text: '  Continue with the validation.  ', sendAt },
    });
    assert.equal(created.statusCode, 201);
    const row = created.json();
    assert.equal(row.session_id, id);
    assert.equal(row.message, 'Continue with the validation.');
    assert.equal(row.scheduled_for, sendAt);
    assert.equal(row.kind, 'manual');
    assert.equal(row.status, 'pending');

    const listed = await app.inject({ method: 'GET', url: `/api/sessions/${id}/scheduled-messages` });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().messages.length, 1);
    assert.equal(listed.json().messages[0].id, row.id);

    const cancelled = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${id}/scheduled-messages/${row.id}`,
    });
    assert.equal(cancelled.statusCode, 200);
    assert.deepEqual(cancelled.json(), { ok: true });

    const after = await app.inject({ method: 'GET', url: `/api/sessions/${id}/scheduled-messages` });
    assert.equal(after.json().messages[0].status, 'cancelled');
    const cancelledTwice = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${id}/scheduled-messages/${row.id}`,
    });
    assert.equal(cancelledTwice.statusCode, 404);
  });

  it('rejects relative delays and accepts only an exact time or a Claude limit reset', async () => {
    const id = 'schedule-modes';
    await startSession(id);
    for (const delaySeconds of [60, 300, 900, 3600]) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/sessions/${id}/scheduled-messages`,
        payload: { text: 'Unsupported relative delay.', delaySeconds },
      });
      assert.equal(response.statusCode, 400);
    }

    const codexId = 'schedule-modes-codex';
    await startSession(codexId, { cliType: 'codex' });
    const codexReset = await app.inject({
      method: 'POST',
      url: `/api/sessions/${codexId}/scheduled-messages`,
      payload: { text: 'Not available here.', afterLimitReset: true },
    });
    assert.equal(codexReset.statusCode, 400);
  });

  it('sends a one-shot user message one minute after Claude reports its reset', async () => {
    const id = 'schedule-manual-reset';
    const transcript = join(tmpDir, 'manual-reset.jsonl');
    const triggeredMs = Date.now();
    const resetAtSeconds = Math.ceil((triggeredMs + 2 * 60_000) / 1000);
    writeFileSync(transcript, JSON.stringify({
      timestamp: new Date(triggeredMs).toISOString(),
      quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
    }) + '\n');
    await startSession(id, { transcript });

    const created = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/scheduled-messages`,
      payload: { text: 'Resume with these additional instructions.', afterLimitReset: true },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().after_limit_reset, 1);
    assert.equal(created.json().triggered_at, null);

    await app.runMessageScheduler(triggeredMs);
    let row = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    const dueMs = resetAtSeconds * 1000 + 60_000;
    assert.equal(row.scheduled_for, new Date(dueMs).toISOString());
    assert.equal(row.triggered_at, new Date(triggeredMs).toISOString());

    await app.runMessageScheduler(dueMs - 1);
    row = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 0);

    await app.runMessageScheduler(dueMs);
    row = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 1);
    assert.deepEqual(deliveries.filter(item => item.sessionId === id), [{
      sessionId: id,
      target: `=${id}:`,
      text: 'Resume with these additional instructions.',
    }]);
  });

  it('gets and updates the default continuation message', async () => {
    const initial = await app.inject({ method: 'GET', url: '/api/settings/continuation' });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().message, DEFAULT_CONTINUATION);

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/settings/continuation',
      payload: { message: '  Resume, then rerun the focused checks.  ' },
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().message, 'Resume, then rerun the focused checks.');

    const loaded = await app.inject({ method: 'GET', url: '/api/settings/continuation' });
    assert.equal(loaded.json().message, 'Resume, then rerun the focused checks.');

    const blank = await app.inject({
      method: 'PUT',
      url: '/api/settings/continuation',
      payload: { message: '   ' },
    });
    assert.equal(blank.statusCode, 400);
  });

  it('toggles automatic continuation per Claude session and cancels its pending reset job when disabled', async () => {
    const id = 'schedule-auto';
    const continuation = 'Resume this session after its limit reset.';
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/settings/continuation',
      payload: { message: continuation },
    });
    assert.equal(saved.statusCode, 200);
    const transcript = join(tmpDir, 'auto-limit.jsonl');
    const resetAtSeconds = Math.floor((Date.now() + 30 * 60_000) / 1000);
    writeFileSync(transcript, JSON.stringify({
      timestamp: new Date().toISOString(),
      quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
    }) + '\n');
    await startSession(id, { transcript });

    const enabled = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${id}`,
      payload: { auto_continue: 1 },
    });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json().auto_continue, 1);

    await app.runMessageScheduler(Date.now());
    const pending = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].kind, 'limit_reset');
    assert.equal(pending[0].status, 'pending');
    assert.equal(pending[0].message, continuation);
    assert.equal(pending[0].scheduled_for, new Date(resetAtSeconds * 1000 + 60_000).toISOString());

    const disabled = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${id}`,
      payload: { auto_continue: 0 },
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().auto_continue, 0);
    const cancelled = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages;
    assert.equal(cancelled[0].status, 'cancelled');

    const reenabled = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${id}`,
      payload: { auto_continue: 1 },
    });
    assert.equal(reenabled.statusCode, 200);
    await app.runMessageScheduler(Date.now());
    const afterReenable = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages;
    assert.equal(afterReenable.filter(message => message.status === 'pending').length, 1);
    assert.equal(afterReenable.filter(message => message.status === 'cancelled').length, 1);

    const codexId = 'schedule-codex';
    await startSession(codexId, { cliType: 'codex' });
    const codexToggle = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${codexId}`,
      payload: { auto_continue: 1 },
    });
    assert.equal(codexToggle.statusCode, 400);
  });

  it('delivers automatic continuation despite Claude local-command bookkeeping after the limit', async () => {
    const id = 'schedule-auto-after-login';
    const transcript = join(tmpDir, `${id}.jsonl`);
    const triggeredMs = Date.now();
    const resetAtSeconds = Math.ceil((triggeredMs + 2 * 60_000) / 1000);
    writeFileSync(transcript, JSON.stringify({
      type: 'assistant',
      timestamp: new Date(triggeredMs).toISOString(),
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Limit reached' }] },
      quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
    }) + '\n');
    await startSession(id, { transcript });
    const enabled = await app.inject({
      method: 'PATCH', url: `/api/sessions/${id}`, payload: { auto_continue: 1 },
    });
    assert.equal(enabled.statusCode, 200);

    await app.runMessageScheduler(triggeredMs);
    appendFileSync(transcript, [
      JSON.stringify({
        type: 'user', timestamp: new Date(triggeredMs + 1_000).toISOString(), isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>Local command output follows.</local-command-caveat>' },
      }),
      JSON.stringify({
        type: 'user', timestamp: new Date(triggeredMs + 1_001).toISOString(),
        message: { role: 'user', content: '<command-name>/login</command-name>\n<command-message>login</command-message>' },
      }),
      JSON.stringify({
        type: 'user', timestamp: new Date(triggeredMs + 1_002).toISOString(),
        message: { role: 'user', content: '<local-command-stdout>Login successful</local-command-stdout>' },
      }),
      JSON.stringify({
        type: 'queue-operation', operation: 'enqueue', timestamp: new Date(triggeredMs + 2_000).toISOString(),
        content: '<task-notification><status>failed</status><summary>Background agent hit the same limit</summary></task-notification>',
      }),
    ].join('\n') + '\n');

    const dueMs = resetAtSeconds * 1000 + 60_000;
    await app.runMessageScheduler(dueMs);
    const row = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 1);
    assert.equal(deliveries.filter(item => item.sessionId === id).length, 1);
  });

  it('does not treat a human retry before reset as a successful manual resume', async () => {
    const id = 'schedule-auto-before-reset-retry';
    const transcript = join(tmpDir, `${id}.jsonl`);
    const triggeredMs = Date.now();
    const resetAtSeconds = Math.ceil((triggeredMs + 2 * 60_000) / 1000);
    writeFileSync(transcript, JSON.stringify({
      timestamp: new Date(triggeredMs).toISOString(),
      quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
    }) + '\n');
    await startSession(id, { transcript });
    assert.equal((await app.inject({
      method: 'PATCH', url: `/api/sessions/${id}`, payload: { auto_continue: 1 },
    })).statusCode, 200);
    await app.runMessageScheduler(triggeredMs);

    appendFileSync(transcript, JSON.stringify({
      type: 'user', timestamp: new Date(triggeredMs + 1_000).toISOString(),
      promptSource: 'user', origin: { kind: 'human' },
      message: { role: 'user', content: 'Try to continue.' },
    }) + '\n');
    const dueMs = resetAtSeconds * 1000 + 60_000;
    await app.runMessageScheduler(dueMs);

    const row = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 1);
    assert.equal(deliveries.filter(item => item.sessionId === id).length, 1);
  });

  it('keeps an explicitly cancelled automatic continuation cancelled', async () => {
    const id = 'schedule-auto-explicit-cancel';
    const transcript = join(tmpDir, `${id}.jsonl`);
    const triggeredMs = Date.now();
    const resetAtSeconds = Math.ceil((triggeredMs + 2 * 60_000) / 1000);
    writeFileSync(transcript, JSON.stringify({
      timestamp: new Date(triggeredMs).toISOString(),
      quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
    }) + '\n');
    await startSession(id, { transcript });
    assert.equal((await app.inject({
      method: 'PATCH', url: `/api/sessions/${id}`, payload: { auto_continue: 1 },
    })).statusCode, 200);
    await app.runMessageScheduler(triggeredMs);
    let row = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];

    assert.equal((await app.inject({
      method: 'DELETE', url: `/api/sessions/${id}/scheduled-messages/${row.id}`,
    })).statusCode, 200);
    await app.runMessageScheduler(triggeredMs + 5_000);
    row = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    assert.equal(row.status, 'cancelled');
    assert.equal(row.attempts, 0);
    assert.equal(deliveries.some(item => item.sessionId === id), false);
  });

  it('refreshes the activity cutoff when the same reset rejects a later turn', async () => {
    const id = 'schedule-auto-repeated-rejection';
    const transcript = join(tmpDir, `${id}.jsonl`);
    const firstRejectedMs = Date.now();
    const resetAtSeconds = Math.ceil((firstRejectedMs + 2 * 60_000) / 1000);
    const firstRejectedAt = new Date(firstRejectedMs).toISOString();
    const secondRejectedAt = new Date(firstRejectedMs + 2_000).toISOString();
    writeFileSync(transcript, JSON.stringify({
      timestamp: firstRejectedAt,
      quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
    }) + '\n');
    await startSession(id, { transcript });
    assert.equal((await app.inject({
      method: 'PATCH', url: `/api/sessions/${id}`, payload: { auto_continue: 1 },
    })).statusCode, 200);
    await app.runMessageScheduler(firstRejectedMs);

    appendFileSync(transcript, [
      JSON.stringify({
        type: 'assistant', timestamp: new Date(firstRejectedMs + 1_000).toISOString(),
        message: { role: 'assistant', model: 'claude-fable-5-1', content: [{ type: 'text', text: 'A brief alternate allowance worked.' }] },
      }),
      JSON.stringify({
        timestamp: secondRejectedAt,
        quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
      }),
    ].join('\n') + '\n');
    // The later rejection is first discovered just after the row became due.
    // Its cutoff still has to supersede the earlier assistant activity.
    await app.runMessageScheduler(resetAtSeconds * 1000 + 60_001);
    const row = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 1);
    assert.equal(row.triggered_at, secondRejectedAt);
    assert.equal(deliveries.filter(item => item.sessionId === id).length, 1);
  });

  it('dispatches a due message exactly once through the injected sender', async () => {
    const id = 'schedule-delivery';
    await startSession(id);
    const created = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/scheduled-messages`,
      payload: { text: 'Deliver this once.', sendAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(created.statusCode, 201);
    const row = created.json();
    const afterDue = Date.parse(row.scheduled_for) + 1_000;

    await app.runMessageScheduler(afterDue);
    await app.runMessageScheduler(afterDue + 60_000);

    assert.deepEqual(deliveries.filter(item => item.sessionId === id), [{
      sessionId: id,
      target: `=${id}:`,
      text: 'Deliver this once.',
    }]);
    const listed = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages;
    assert.equal(listed[0].id, row.id);
    assert.equal(listed[0].status, 'sent');
    assert.equal(listed[0].attempts, 1);
    assert.ok(listed[0].sent_at);
  });

  it('cancels an automatic reset message after genuine human or assistant activity', async () => {
    const activityCases = [
      {
        suffix: 'human',
        afterReset: true,
        record: (timestamp) => ({
          type: 'user',
          timestamp,
          promptSource: 'user',
          isMeta: false,
          origin: { kind: 'human' },
          message: { role: 'user', content: 'I resumed this session myself.' },
        }),
      },
      {
        suffix: 'assistant',
        afterReset: false,
        record: (timestamp) => ({
          type: 'assistant',
          timestamp,
          message: {
            role: 'assistant',
            model: 'claude-fable-5-1',
            content: [{ type: 'text', text: 'Work resumed through another allowance.' }],
          },
        }),
      },
    ];

    for (const activity of activityCases) {
      const id = `schedule-superseded-${activity.suffix}`;
      const transcript = join(tmpDir, `${id}.jsonl`);
      const triggeredMs = Date.now();
      const triggeredAt = new Date(triggeredMs).toISOString();
      const resetAtSeconds = Math.ceil((triggeredMs + 2 * 60_000) / 1000);
      writeFileSync(transcript, JSON.stringify({
        timestamp: triggeredAt,
        quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
      }) + '\n');
      await startSession(id, { transcript });
      const enabled = await app.inject({
        method: 'PATCH', url: `/api/sessions/${id}`, payload: { auto_continue: 1 },
      });
      assert.equal(enabled.statusCode, 200);

      await app.runMessageScheduler(triggeredMs);
      let messages = (await app.inject({
        method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
      })).json().messages;
      assert.equal(messages.length, 1);
      assert.equal(messages[0].status, 'pending');
      assert.equal(messages[0].triggered_at, triggeredAt);

      const activityAt = new Date(activity.afterReset
        ? resetAtSeconds * 1000 + 1_000
        : triggeredMs + 1_000).toISOString();
      appendFileSync(transcript, JSON.stringify(activity.record(activityAt)) + '\n');
      await app.runMessageScheduler(Date.parse(messages[0].scheduled_for) + 1_000);

      messages = (await app.inject({
        method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
      })).json().messages;
      assert.equal(messages[0].status, 'cancelled');
      assert.equal(messages[0].attempts, 0);
      assert.equal(deliveries.some(item => item.sessionId === id), false);

      // Keep later scheduler ticks from re-discovering the old rejection; the
      // delivery gate above is what this test is exercising.
      const disabled = await app.inject({
        method: 'PATCH', url: `/api/sessions/${id}`, payload: { auto_continue: 0 },
      });
      assert.equal(disabled.statusCode, 200);
    }
  });

  it('keeps a due message pending during permission approval and sends it once active', async () => {
    const id = 'schedule-permission-wait';
    await startSession(id);
    const created = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/scheduled-messages`,
      payload: { text: 'Send after the permission dialog clears.', sendAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(created.statusCode, 201);
    const row = created.json();
    const afterDue = Date.parse(row.scheduled_for) + 1_000;

    const manualApproval = await app.inject({
      method: 'PATCH', url: `/api/sessions/${id}`, payload: { auto_approve: 0 },
    });
    assert.equal(manualApproval.statusCode, 200);
    const permission = await app.inject({
      method: 'POST',
      url: '/api/hooks',
      payload: {
        event: 'PermissionRequest',
        session_id: id,
        tool_name: 'Bash',
        tool_input: { command: 'git status --short' },
      },
    });
    assert.equal(permission.statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json().status, 'waiting_permission');

    await app.runMessageScheduler(afterDue);
    let scheduled = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    assert.equal(scheduled.status, 'pending');
    assert.equal(scheduled.attempts, 0);
    assert.equal(deliveries.some(item => item.sessionId === id), false);

    const completedTool = await app.inject({
      method: 'POST',
      url: '/api/hooks',
      payload: { event: 'Heartbeat', session_id: id, tool_name: 'Bash' },
    });
    assert.equal(completedTool.statusCode, 204);
    assert.equal((await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json().status, 'active');

    await app.runMessageScheduler(afterDue + 1_000);
    scheduled = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages[0];
    assert.equal(scheduled.status, 'sent');
    assert.equal(scheduled.attempts, 1);
    assert.deepEqual(deliveries.filter(item => item.sessionId === id), [{
      sessionId: id,
      target: `=${id}:`,
      text: 'Send after the permission dialog clears.',
    }]);
  });

  it('updates already-pending automatic jobs when the global continuation default is saved', async () => {
    const id = 'schedule-default-refresh';
    const original = 'Use the original automatic continuation.';
    const replacement = 'Use this updated continuation after the reset.';
    const originalSaved = await app.inject({
      method: 'PUT', url: '/api/settings/continuation', payload: { message: original },
    });
    assert.equal(originalSaved.statusCode, 200);

    const transcript = join(tmpDir, 'default-refresh-limit.jsonl');
    const triggeredMs = Date.now();
    const resetAtSeconds = Math.ceil((triggeredMs + 30 * 60_000) / 1000);
    writeFileSync(transcript, JSON.stringify({
      timestamp: new Date(triggeredMs).toISOString(),
      quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: resetAtSeconds },
    }) + '\n');
    await startSession(id, { transcript });
    const enabled = await app.inject({
      method: 'PATCH', url: `/api/sessions/${id}`, payload: { auto_continue: 1 },
    });
    assert.equal(enabled.statusCode, 200);
    await app.runMessageScheduler(triggeredMs);

    const manual = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/scheduled-messages`,
      payload: { text: 'Do not rewrite this manual message.', sendAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(manual.statusCode, 201);
    let messages = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages;
    const autoBefore = messages.find(message => message.kind === 'limit_reset');
    assert.ok(autoBefore);
    assert.equal(autoBefore.status, 'pending');
    assert.equal(autoBefore.message, original);

    const updated = await app.inject({
      method: 'PUT', url: '/api/settings/continuation', payload: { message: `  ${replacement}  ` },
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().message, replacement);

    messages = (await app.inject({
      method: 'GET', url: `/api/sessions/${id}/scheduled-messages`,
    })).json().messages;
    const autoAfter = messages.find(message => message.kind === 'limit_reset');
    const manualAfter = messages.find(message => message.kind === 'manual');
    assert.equal(autoAfter.id, autoBefore.id);
    assert.equal(autoAfter.status, 'pending');
    assert.equal(autoAfter.message, replacement);
    assert.equal(manualAfter.message, 'Do not rewrite this manual message.');
  });
});
