import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-opencode-cloud-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_LOCAL_MODEL_STATE_ROOT = join(tmpDir, 'local-opencode');
process.env.CC_CLOUD_OPENCODE_STATE_ROOT = join(tmpDir, 'cloud-opencode');
process.env.CC_PRICING_REFRESH = 'false';
process.env.CC_PORT = '0';

const { buildServer, resumePlan } = await import('../server.js');
const { buildCliCommand } = await import('../pty-manager.js');

describe('Union Alpha OpenCode command', () => {
  it('uses the cloud runner for a first prompt and isolated-state continuation', () => {
    const first = buildCliCommand({ cli_type: 'opencode-cloud', initialPrompt: "it's connected" });
    assert.match(first, /bash .*opencode-cloud-session\.sh --prompt 'it'\\''s connected'$/);

    const resumed = buildCliCommand({
      cli_type: 'opencode-cloud',
      resumeOpenCode: true,
      initialPrompt: 're-check work',
    });
    assert.match(resumed, /bash .*opencode-cloud-session\.sh --continue --prompt 're-check work'$/);

    assert.deepEqual(resumePlan({
      session: { session_id: 'cloud', cli_type: 'opencode-cloud', status: 'stopped' },
      interrupted: true,
      answered: false,
      localStateExists: true,
    }), { resumable: true, cli_type: 'opencode-cloud', resumeId: null });
  });

  it('pins model/port, isolates XDG state, and removes inherited local-only config', () => {
    const wrapper = readFileSync(join(process.cwd(), 'scripts', 'opencode-cloud-session.sh'), 'utf8');
    assert.match(wrapper, /XDG_CONFIG_HOME="\$CC_OPENCODE_SESSION_DIR\/config"/);
    assert.match(wrapper, /XDG_DATA_HOME="\$CC_OPENCODE_SESSION_DIR\/data"/);
    assert.match(wrapper, /unset OPENCODE_CONFIG OPENCODE_CONFIG_CONTENT OPENCODE_CONFIG_DIR/);
    assert.match(wrapper, /--hostname 127\.0\.0\.1 --port "\$CC_OPENCODE_PORT" --model "\$OPENCODE_MODEL"/);
  });
});

describe('Union Alpha launch and messaging', () => {
  let app;
  let created = 0;
  const launches = [];
  const delivered = [];
  const localCalls = [];
  let firstCloudId;
  const launcher = {
    createTmuxSession(options) {
      launches.push(options);
      created += 1;
      return `cloud-test-${created}`;
    },
    startCapture() {},
    listTmuxSessions() { return []; },
  };
  const localModelManager = {
    async serviceIsActive() { localCalls.push('service-active'); return false; },
    async ensureReady() { localCalls.push('start-gpu'); return { started: true }; },
    async waitForOpenCode() { localCalls.push('local-opencode-ready'); },
    async stop() { localCalls.push('stop-gpu'); },
  };

  before(async () => {
    app = await buildServer({
      logger: false,
      launcher,
      localModelManager,
      reconcileLocal: false,
      unionAlphaEnabled: true,
      cloudPortAllocator: async () => 45123,
      inputSender: async (session, target, text) => delivered.push({ session, target, text }),
      killLocalTerminal: () => {},
    });
    await app.ready();
  });

  after(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('launches keyless cloud OpenCode, preserves its prompt, and accepts later messages', async () => {
    const launched = await app.inject({
      method: 'POST',
      url: '/api/sessions/launch',
      payload: {
        label: 'Union smoke',
        cwd: '/tmp/project',
        initialPrompt: 'Reply INITIAL_OK',
        cli_type: 'opencode-cloud',
      },
    });
    assert.equal(launched.statusCode, 200, launched.body);
    const id = launched.json().session_id;
    firstCloudId = id;
    assert.ok(id.startsWith('opencode-cloud-'));
    assert.equal(localCalls.length, 0, 'cloud launch must not inspect or start the local model service');

    const options = launches[0];
    assert.equal(options.cli_type, 'opencode-cloud');
    assert.equal(options.initialPrompt, 'Reply INITIAL_OK');
    assert.equal(options.environment.CC_OPENCODE_MODEL, 'opencode/union-alpha');
    assert.equal(options.environment.CC_OPENCODE_PORT, '45123');
    assert.ok(options.environment.CC_OPENCODE_SESSION_DIR.startsWith(join(tmpDir, 'cloud-opencode')));
    assert.equal(existsSync(options.environment.CC_OPENCODE_SESSION_DIR), true);

    const session = (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json();
    assert.equal(session.cli_type, 'opencode-cloud');
    assert.equal(session.model, 'opencode/union-alpha');
    assert.equal(session.tmux_target, launched.json().tmux_target);

    const sent = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/input`,
      payload: { text: 'Reply FOLLOWUP_OK' },
    });
    assert.equal(sent.statusCode, 200, sent.body);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].session.session_id, id);
    assert.equal(delivered[0].text, 'Reply FOLLOWUP_OK');
  });

  it('does not claim the one-GPU slot and can coexist with a local OpenCode launch', async () => {
    const secondCloud = await app.inject({
      method: 'POST',
      url: '/api/sessions/launch',
      payload: { label: 'Second cloud', cwd: '/tmp/project', cli_type: 'opencode-cloud' },
    });
    assert.equal(secondCloud.statusCode, 200, secondCloud.body);
    assert.equal(localCalls.length, 0);
    assert.notEqual(
      launches[0].environment.CC_OPENCODE_SESSION_DIR,
      launches[1].environment.CC_OPENCODE_SESSION_DIR,
    );

    const local = await app.inject({
      method: 'POST',
      url: '/api/sessions/launch',
      payload: { label: 'Local alongside cloud', cwd: '/tmp/project', cli_type: 'opencode' },
    });
    assert.equal(local.statusCode, 200, local.body);
    assert.deepEqual(localCalls, ['service-active', 'start-gpu', 'local-opencode-ready']);
    assert.equal(launches.at(-1).cli_type, 'opencode');

    const beforeKill = [...localCalls];
    const killed = await app.inject({ method: 'POST', url: `/api/sessions/${firstCloudId}/kill` });
    assert.equal(killed.statusCode, 204, killed.body);
    assert.deepEqual(localCalls, beforeKill, 'killing cloud OpenCode must not stop the local GPU service');
  });

  it('honors the server-side kill switch', async () => {
    const disabled = await buildServer({
      logger: false,
      launcher,
      localModelManager,
      reconcileLocal: false,
      unionAlphaEnabled: false,
      cloudPortAllocator: async () => 45123,
    });
    await disabled.ready();
    try {
      const response = await disabled.inject({
        method: 'POST',
        url: '/api/sessions/launch',
        payload: { label: 'Disabled', cli_type: 'opencode-cloud' },
      });
      assert.equal(response.statusCode, 503);
      assert.match(response.json().error, /disabled/i);
      const info = await disabled.inject({ method: 'GET', url: '/api/info' });
      assert.equal(info.json().unionAlphaEnabled, false);
      assert.equal(info.json().unionAlphaModel, 'opencode/union-alpha');
    } finally {
      await disabled.close();
    }
  });
});
