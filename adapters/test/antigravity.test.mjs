import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  approvalHint,
  CONVERSATION_ID_META,
  controlDirectory,
  INSTRUCTIONS_HEADER,
  launcherOf,
  runAntigravityHook,
  stopEventOf,
} from '../antigravity.mjs';
import {
  APPROVAL_DECIDE_TOOL,
  APPROVAL_MANAGE_TOOL,
  APPROVED_APPS_TOOL,
  APPROVALS_URI,
  createAntigravityApprovals,
  detectDefaultLocale,
  LOCALES,
  MCP_APP_MIME,
  MCP_UI_EXTENSION,
  normalizeLocale,
  REQUEST_APPROVAL_TOOL,
  SUPPORTED_LOCALES,
} from '../antigravity-ui.mjs';
import { Script } from 'node:vm';
import { releaseTree } from './release-tree.mjs';

// Antigravity setup refuses Windows for now: the relay and its hooks meet on a Unix socket.
const unix = { skip: process.platform === 'win32' && 'Antigravity is not supported on Windows' };
const relay = fileURLToPath(new URL('../antigravity.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./mcp-fixture.mjs', import.meta.url));

/**
 * The relay as Antigravity runs it: a child of this process, which also runs the hooks. `command` is the original
 * server the relay starts.
 */
async function withRelay(run, { elicitation, extensions, onElicit, extraEnv = {}, command = [process.execPath, fixture] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'lcu-antigravity-'));
  const control = join(directory, 'control');
  const log = join(directory, 'fixture.jsonl');
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, TMPDIR: directory,
    LCU_FIXTURE_LOG: log, LCU_ANTIGRAVITY_CONTROL_DIR: control, LCU_DIAGNOSTIC_LOG: '0',
    LCU_LOCALE: 'en',
    ...extraEnv,
  };
  const transport = new StdioClientTransport({
    command: process.execPath, args: [relay, ...command], env, stderr: 'pipe',
  });
  const capabilities = {
    ...(elicitation ? { elicitation } : {}),
    ...(extensions ? { extensions } : {}),
  };
  const client = new Client({ name: 'antigravity-client', version: '1.0.0' }, { capabilities });
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, onElicit);
  await client.connect(transport);
  const entries = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const hook = (event, conversationId, extra = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [relay, '--hook'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout }));
    child.stdin.end(JSON.stringify({ hookEventName: event, conversationId, cwd: directory, ...extra }));
  });
  const js = async (code, conversationId) => (await client.callTool({
    name: 'js',
    arguments: { code },
    ...(conversationId ? { _meta: { [CONVERSATION_ID_META]: conversationId } } : {}),
  })).content.map(item => item.text);
  const until = async predicate => {
    for (let i = 0; i < 200 && !predicate(entries()); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate(entries()), JSON.stringify(entries()));
  };
  try {
    return await run({ client, transport, hook, js, entries, until, control, directory });
  } finally {
    await client.close().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
}

const turnOf = entry => entry.meta['x-codex-turn-metadata'];
const INSTRUCTIONS_BLOCK = `${INSTRUCTIONS_HEADER}\n\nOriginal CUA initialization guide.`;

test('Antigravity relay lists only the original js and js_reset with original instructions and rejects host tools', unix, async () => {
  await withRelay(async ({ client, control }) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ['js', 'js_reset']);
    assert.equal(tools[0].description, 'Original JS description.');
    assert.equal(client.getInstructions(), 'Original CUA initialization guide.');
    const sockets = readdirSync(control);
    assert.deepEqual(sockets, [`${process.pid}-${client.transport.pid}.sock`]);
    const result = await client.callTool({ name: 'turn_ended', arguments: {} });
    assert.equal(result.isError, true);
  });
});

test('SessionStart and PreInvocation inject original instructions once per conversation as injectSteps', unix, async () => {
  await withRelay(async ({ hook, js }) => {
    const start = await hook('SessionStart', 'conv-1');
    assert.equal(start.status, 0);
    assert.deepEqual(JSON.parse(start.stdout), {
      injectSteps: [{ systemMessage: { systemMessage: 'Original CUA initialization guide.' } }],
    });
    // PreInvocation for the same conversation does not repeat instructions.
    assert.deepEqual(JSON.parse((await hook('PreInvocation', 'conv-1', { invocationNum: 0 })).stdout), {});
    assert.deepEqual(await js('one', 'conv-1'), ['one']);
    assert.deepEqual(JSON.parse((await hook('PreInvocation', 'conv-1', { invocationNum: 1 })).stdout), {});
    // A second conversation whose SessionStart missed the relay gets instructions on PreInvocation once.
    const pre = await hook('PreInvocation', 'conv-2', { invocationNum: 0 });
    assert.deepEqual(JSON.parse(pre.stdout), {
      injectSteps: [{ systemMessage: { systemMessage: 'Original CUA initialization guide.' } }],
    });
    assert.deepEqual(JSON.parse((await hook('PreInvocation', 'conv-2', { invocationNum: 1 })).stdout), {});
  });
});

test('per-call conversation_id keeps concurrent conversations and subagents isolated across Stop and PreInvocation', unix, async () => {
  await withRelay(async ({ hook, js, entries, until }) => {
    await hook('SessionStart', 'parent-conv');
    await hook('PreInvocation', 'parent-conv', { invocationNum: 0 });
    assert.deepEqual(await js('parent-1', 'parent-conv'), ['parent-1']);

    // Starting a subagent conversation must not interrupt the parent's active turn.
    await hook('SessionStart', 'child-conv');
    await hook('PreInvocation', 'child-conv', { invocationNum: 0 });
    assert.deepEqual(await js('child-1', 'child-conv'), ['child-1']);
    await hook('Stop', 'child-conv', { terminationReason: 'NO_TOOL_CALL' });
    await until(list => list.length === 3);

    // Parent continues in its same open turn after a mid-turn PreInvocation (`invocationNum: 1`).
    await hook('PreInvocation', 'parent-conv', { invocationNum: 1 });
    assert.deepEqual(await js('parent-2', 'parent-conv'), ['parent-2']);
    await hook('Stop', 'parent-conv', { terminationReason: 'NO_TOOL_CALL' });
    await until(list => list.length === 5);

    const [p1, c1, cStop, p2, pStop] = entries();
    assert.equal(turnOf(p1).session_id, 'parent-conv');
    assert.equal(turnOf(p2).session_id, 'parent-conv');
    assert.equal(turnOf(p1).turn_id, turnOf(p2).turn_id);
    assert.notEqual(turnOf(p1).call_id, turnOf(p2).call_id);
    assert.equal(turnOf(c1).session_id, 'child-conv');
    assert.notEqual(turnOf(c1).turn_id, turnOf(p1).turn_id);
    assert.deepEqual([cStop.name, cStop.args.hook_event_name, cStop.args.session_id, cStop.args.turn_id],
      ['turn_ended', 'Stop', 'child-conv', turnOf(c1).turn_id]);
    assert.deepEqual([pStop.name, pStop.args.hook_event_name, pStop.args.session_id, pStop.args.turn_id],
      ['turn_ended', 'Stop', 'parent-conv', turnOf(p1).turn_id]);
  });
});

test('Stop maps terminationReason to Stop vs Interrupt and PreInvocation(0) closes a missed prior turn', unix, async () => {
  assert.equal(stopEventOf('NO_TOOL_CALL'), 'Stop');
  assert.equal(stopEventOf(undefined), 'Stop');
  assert.equal(stopEventOf(''), 'Stop');
  assert.equal(stopEventOf('USER_CANCELED'), 'Interrupt');
  assert.equal(stopEventOf('ERROR'), 'Interrupt');
  assert.equal(stopEventOf('MAX_INVOCATIONS'), 'Interrupt');

  await withRelay(async ({ hook, js, entries, until }) => {
    await hook('SessionStart', 'conv-a');
    await js('turn-1', 'conv-a');
    await hook('Stop', 'conv-a', { terminationReason: 'USER_CANCELED' });
    await until(list => list.length === 2);
    assert.equal(entries()[1].args.hook_event_name, 'Interrupt');

    await js('turn-2', 'conv-a');
    await hook('Stop', 'conv-a', { terminationReason: 'ERROR' });
    await until(list => list.length === 4);
    assert.equal(entries()[3].args.hook_event_name, 'Interrupt');

    // Missed Stop: a fresh turn's PreInvocation(0) ends turn-3, whereas PreInvocation(1) keeps it open.
    await js('turn-3', 'conv-a');
    await hook('PreInvocation', 'conv-a', { invocationNum: 1 });
    assert.equal(entries().length, 5);
    await hook('PreInvocation', 'conv-a', { invocationNum: 0 });
    await until(list => list.length === 6);
    assert.deepEqual([entries()[5].args.hook_event_name, entries()[5].args.turn_id], ['Stop', turnOf(entries()[4]).turn_id]);

    // Stop with no LCU call in the turn or for an unknown conversation sends nothing upstream.
    await hook('Stop', 'conv-a', { terminationReason: 'NO_TOOL_CALL' });
    await hook('Stop', 'other-conv', { terminationReason: 'NO_TOOL_CALL' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(entries().length, 6);
  });
});

test('late-started relay prepends instructions on the first call once and shutdown interrupts open turns', unix, async () => {
  await withRelay(async ({ client, hook, js, entries, until }) => {
    assert.deepEqual(await js('early', 'conv-late'), [INSTRUCTIONS_BLOCK, 'early']);
    assert.deepEqual(await js('again', 'conv-late'), ['again']);
    // Subsequent PreInvocation for the same conversation does not repeat instructions.
    assert.deepEqual(JSON.parse((await hook('PreInvocation', 'conv-late', { invocationNum: 1 })).stdout), {});
    await client.close();
    await until(list => list.length === 3);
    assert.deepEqual([entries()[2].args.hook_event_name, entries()[2].args.session_id, entries()[2].args.turn_id],
      ['Interrupt', 'conv-late', turnOf(entries()[0]).turn_id]);
  });
});

test('calls without conversation_id metadata use the fallback session and Stop adopts it', unix, async () => {
  await withRelay(async ({ hook, js, entries, until }) => {
    assert.deepEqual(await js('early'), [INSTRUCTIONS_BLOCK, 'early']);
    assert.match(turnOf(entries()[0]).session_id, /^antigravity-[0-9a-f-]{36}$/);
    // A mid-turn PreInvocation(1) before Stop leaves the fallback turn open for Stop to adopt and end.
    assert.deepEqual(JSON.parse((await hook('PreInvocation', 'adopted-conv', { invocationNum: 1 })).stdout), {});
    assert.equal(entries().length, 1);
    await hook('Stop', 'adopted-conv', { terminationReason: 'NO_TOOL_CALL' });
    await until(list => list.length === 2);
    assert.deepEqual([entries()[1].args.hook_event_name, entries()[1].args.session_id, entries()[1].args.turn_id],
      ['Stop', turnOf(entries()[0]).session_id, turnOf(entries()[0]).turn_id]);
    assert.deepEqual(JSON.parse((await hook('PreInvocation', 'adopted-conv', { invocationNum: 0 })).stdout), {});
    assert.deepEqual(await js('next'), ['next']);
    assert.equal(turnOf(entries()[2]).session_id, 'adopted-conv');
  });
});

test('a failed turn end is retried before the next call and refuses calls while cleanup still fails', unix, async () => {
  await withRelay(async ({ hook, js, entries }) => {
    await hook('SessionStart', 'fail-once-session');
    await js('one', 'fail-once-session');
    await hook('Stop', 'fail-once-session', { terminationReason: 'NO_TOOL_CALL' });
    await js('two', 'fail-once-session');
    const list = entries();
    assert.deepEqual(list.map(entry => entry.name), ['js', 'turn_ended', 'turn_ended', 'js']);
    assert.equal(list[2].args.turn_id, turnOf(list[0]).turn_id);
    assert.notEqual(turnOf(list[3]).turn_id, turnOf(list[0]).turn_id);

    await hook('SessionStart', 'fail-session');
    await js('three', 'fail-session');
    await hook('Stop', 'fail-session', { terminationReason: 'NO_TOOL_CALL' });
    const refused = await (async () => { try { return await js('four', 'fail-session'); } catch (error) { return error.message; } })();
    assert.match(String(refused), /still finishing the previous turn/);
    assert.equal(entries().some(entry => entry.args?.code === 'four'), false);
  });
});

test('native-app elicitation forwards form when supported and falls back to `lcu apps allow` hint on cancel', unix, async () => {
  // 1. Host advertises form elicitation and answers with a choice -> mapped cleanly, no hint.
  const seenForms = [];
  await withRelay(async ({ hook, js }) => {
    await hook('SessionStart', 'conv-elicit');
    const [sessionReply] = await js('approval-native', 'conv-elicit');
    assert.deepEqual(JSON.parse(sessionReply), { action: 'accept', content: {}, _meta: { persist: 'session' } });
    assert.deepEqual(seenForms[0].requestedSchema.properties.choice.enum, ['once', 'session', 'always', 'decline']);
    // Agent host app is declined by host-guard before elicitation reaches the host.
    assert.deepEqual(await js('approval-native-host', 'conv-elicit'), [JSON.stringify({ action: 'decline' })]);
    assert.equal(seenForms.length, 1);
  }, {
    elicitation: { form: {}, url: {} },
    onElicit: async (request) => {
      await new Promise(resolve => setTimeout(resolve, 300));
      seenForms.push(request.params);
      return { action: 'accept', content: { choice: 'session' } };
    },
  });

  // 2. Host declines -> mapped to decline, no hint.
  await withRelay(async ({ hook, js }) => {
    await hook('SessionStart', 'conv-decline');
    assert.deepEqual(await js('approval-native', 'conv-decline'), [JSON.stringify({ action: 'decline' })]);
  }, {
    elicitation: { form: {} },
    onElicit: async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      return { action: 'decline' };
    },
  });

  // 3. Host advertises elicitation but cancels (Antigravity CLI 1.5.11 behavior) -> cancel + approvalHint.
  await withRelay(async ({ hook, js }) => {
    await hook('SessionStart', 'conv-cancel');
    const [decision, hint] = await js('approval-native', 'conv-cancel');
    assert.deepEqual(JSON.parse(decision), { action: 'cancel' });
    assert.equal(hint, approvalHint('dev.lcu.NativeFixture.generated'));
    // Overlapping calls receive no hint because an elicitation does not name which call triggered it.
    const [slow, asked] = await Promise.all([js('sleep-300', 'conv-cancel'), js('approval-native', 'conv-cancel')]);
    assert.deepEqual(slow, ['sleep-300']);
    assert.deepEqual(asked, [JSON.stringify({ action: 'cancel' })]);
  }, {
    elicitation: { form: {}, url: {} },
    onElicit: async () => ({ action: 'cancel' }),
  });

  // 4. Browser origin approval via LCU_APPROVED_ORIGINS works without prompting.
  await withRelay(async ({ hook, js }) => {
    await hook('SessionStart', 'conv-origin');
    assert.deepEqual(await js('approval', 'conv-origin'), ['accept']);
  }, {
    extraEnv: { LCU_APPROVED_ORIGINS: JSON.stringify(['http://127.0.0.1:8080']) },
  });

  // Helper formatting checks.
  const hint = approvalHint('Visual Studio Code');
  assert.match(hint, /Run `lcu apps allow "Visual Studio Code"` yourself in a terminal/);
  assert.match(hint, /timeout of at least 300 seconds/);
  assert.match(hint, /show `lcu apps revoke "Visual Studio Code"`, and offer to run it for them\.$/);
  const launcher = '/home/u/.local/share/lcu/current/bin/lcu';
  assert.equal(launcherOf(['/x/bin/lcu-session', '--user', 'u', '--', launcher, '--chrome']), launcher);
  assert.match(approvalHint('Notes', launcher), new RegExp(`\`${launcher} apps allow Notes\``));
});

test('the hook always prints valid JSON `{}` and never fails without a relay, with bad input, or with a stale socket', unix, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcu-antigravity-hook-'));
  try {
    const written = [];
    const write = text => written.push(text);
    await runAntigravityHook({ stdin: 'not json', directory, write });
    await runAntigravityHook({ stdin: JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'c' }),
      directory: join(directory, 'missing'), write });
    await runAntigravityHook({ stdin: JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'c' }), directory, write });
    const stale = join(directory, `${process.pid}-1.sock`);
    spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(stale)}, () => process.exit(0))`]);
    assert.equal(existsSync(stale), true);
    await runAntigravityHook({
      stdin: JSON.stringify({ hookEventName: 'Stop', conversationId: 'c', terminationReason: 'NO_TOOL_CALL' }),
      directory, write, parent: process.pid,
    });
    assert.deepEqual(written, ['{}', '{}', '{}', '{}']);
    assert.equal(existsSync(stale), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  assert.equal(controlDirectory({ env: { HOME: '/home/a' } }), '/home/a/.local/state/lcu/antigravity');
  assert.equal(controlDirectory({ env: { HOME: '/home/a', XDG_STATE_HOME: '/s' } }), '/s/lcu/antigravity');
  assert.equal(controlDirectory({ env: { HOME: `/home/${'a'.repeat(60)}` }, temporary: '/tmp', uid: 501 }), '/tmp/lcu-antigravity-501');
});

// Synthetic sections shaped like @oai/cua-repl's task-completion files; no upstream text.
const SECTION = 'Completion rule.\n\nEmit ::browser-complete{title="done"} before replying.';

/** Diagnostic log records the relay wrote under `directory`. */
const diagnosticRecords = directory => existsSync(directory) ? readdirSync(directory).flatMap(name =>
  readFileSync(join(directory, name), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))) : [];
const descriptionEvents = directory => diagnosticRecords(directory)
  .filter(entry => entry.event.startsWith('tool_description'))
  .map(({ event, tool, reason, before, after }) => ({ event, tool, reason, before, after }));

test('Antigravity relay lists js without the selected app\'s exact task-completion section over MCP', unix, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcu-ag-strip-'));
  const logs = join(directory, 'logs');
  try {
    const { launcher, instructions } = releaseTree(directory, { server: fixture, files: {
      'task-completion.md': `${SECTION}\n`, 'task-completion-dot.md': 'Other ::browser-complete{title="dot"}\n',
    } });
    await withRelay(async ({ client }) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(tool => tool.name), ['js', 'js_reset']);
      assert.equal(tools[0].description, 'Original JS description.');
      assert.equal('oneOf' in tools[0].inputSchema, false);
      assert.equal(tools[1].description, 'Original reset description.');
      // Stripped once, when the original server started; listing again reads nothing and logs nothing.
      await client.listTools();
      assert.deepEqual(descriptionEvents(logs), [{ event: 'tool_description_adapted', tool: 'js',
        reason: 'browser_complete', before: Buffer.byteLength(`Original JS description.\n\n${SECTION}`),
        after: Buffer.byteLength('Original JS description.') }]);
      const written = readdirSync(logs).map(name => readFileSync(join(logs, name), 'utf8')).join('');
      assert.equal(written.includes('Completion rule'), false);
      assert.equal(written.includes('Original JS description'), false);
    }, { command: [launcher], extraEnv: {
      LCU_FIXTURE_TASK_COMPLETION: join(instructions, 'task-completion.md'), LCU_FIXTURE_JS_ONE_OF: '1',
      LCU_DIAGNOSTIC_LOG: '1', LCU_LOG_DIR: logs,
    } });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Antigravity relay keeps the original js description when no exact section matches over MCP', unix, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lcu-ag-keep-'));
  try {
    const served = join(directory, 'served.md');
    writeFileSync(served, `${SECTION}\n`);
    const { launcher } = releaseTree(directory, { server: fixture, files: {
      'task-completion.md': `${SECTION.replace('before', 'after')}\n`,
    } });
    for (const [name, command, reason] of [
      ['release', [launcher], 'task_completion_mismatch'],
      ['other', [process.execPath, fixture], 'task_completion_unavailable'],
    ]) {
      const logs = join(directory, `logs-${name}`);
      await withRelay(async ({ client }) => {
        const { tools } = await client.listTools();
        assert.equal(tools[0].description, `Original JS description.\n\n${SECTION}`);
        assert.deepEqual(descriptionEvents(logs), [{ event: 'tool_description_unchanged', tool: 'js', reason,
          before: undefined, after: undefined }]);
      }, { command, extraEnv: { LCU_FIXTURE_TASK_COMPLETION: served, LCU_DIAGNOSTIC_LOG: '1', LCU_LOG_DIR: logs } });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('non-UI client gets LCU_APPROVED_ORIGINS hint on unshown browser-origin approval', unix, async () => {
  await withRelay(async ({ hook, js }) => {
    await hook('SessionStart', 'conv-origin-fallback');
    const [decision, hint] = await js('approval', 'conv-origin-fallback');
    assert.equal(decision, 'cancel');
    assert.match(hint, /LCU_APPROVED_ORIGINS/);
    assert.match(hint, /http:\/\/127\.0\.0\.1:8080/);
  }, {
    elicitation: { form: {} },
    onElicit: async () => ({ action: 'cancel' }),
  });
});

test('MCP Apps client exposes approval card/panel tools, valid HTML resource, and completes native & browser approval loops', unix, async () => {
  const uiExtensions = { [MCP_UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } };
  await withRelay(async ({ client, hook, js }) => {
    // 1. Verify exposed tools and visibility metadata.
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map(t => t.name),
      ['js', 'js_reset', REQUEST_APPROVAL_TOOL, APPROVED_APPS_TOOL, APPROVAL_DECIDE_TOOL, APPROVAL_MANAGE_TOOL],
    );
    const decideTool = tools.find(t => t.name === APPROVAL_DECIDE_TOOL);
    const manageTool = tools.find(t => t.name === APPROVAL_MANAGE_TOOL);
    const requestTool = tools.find(t => t.name === REQUEST_APPROVAL_TOOL);
    const panelTool = tools.find(t => t.name === APPROVED_APPS_TOOL);
    assert.deepEqual(decideTool._meta.ui.visibility, ['app']);
    assert.deepEqual(manageTool._meta.ui.visibility, ['app']);
    assert.equal(requestTool._meta.ui.resourceUri, APPROVALS_URI);
    assert.equal(requestTool._meta['com.google.antigravity/ui'], undefined);
    assert.deepEqual(panelTool._meta['com.google.antigravity/ui'].entrypoints, [{ type: 'aux_pane', title: 'Computer Use' }]);

    // 2. Verify MCP App resource and inline script syntax.
    const { resources } = await client.listResources();
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, APPROVALS_URI);
    assert.equal(resources[0].mimeType, MCP_APP_MIME);
    const read = await client.readResource({ uri: APPROVALS_URI });
    assert.equal(read.contents[0].mimeType, MCP_APP_MIME);
    const html = read.contents[0].text;
    const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
    assert.ok(scriptMatch, 'embedded script missing');
    new Script(scriptMatch[1]);

    // 3. Native-app approval loop: cancel (<250ms) -> request_approval -> approval_decide(session) -> retry succeeds.
    await hook('SessionStart', 'conv-ui-native');
    const [firstDecision, firstHint] = await js('approval-native', 'conv-ui-native');
    assert.deepEqual(JSON.parse(firstDecision), { action: 'cancel' });
    const reqMatch = firstHint.match(/"request_id": "([^"]+)"/);
    assert.ok(reqMatch, `expected request_id hint, got: ${firstHint}`);
    const reqId = reqMatch[1];

    const card = await client.callTool({ name: REQUEST_APPROVAL_TOOL, arguments: { request_id: reqId } });
    assert.equal(card.structuredContent.mode, 'card');
    assert.equal(card.structuredContent.request.kind, 'native_app');
    assert.equal(card.structuredContent.request.resource, 'dev.lcu.NativeFixture.generated');
    assert.deepEqual(
      card.structuredContent.request.choices.map(c => c.value),
      ['once', 'session', 'always', 'decline'],
    );

    // Invalid choice rejected.
    const badChoice = await client.callTool({ name: APPROVAL_DECIDE_TOOL, arguments: { id: reqId, choice: 'bogus' } });
    assert.equal(badChoice.isError, true);

    // Valid session choice recorded.
    const decided = await client.callTool({ name: APPROVAL_DECIDE_TOOL, arguments: { id: reqId, choice: 'session' } });
    assert.equal(decided.structuredContent.ok, true);
    assert.match(decided.structuredContent.followUpMessage, /for this conversation/);

    // Replay rejected.
    const replay = await client.callTool({ name: APPROVAL_DECIDE_TOOL, arguments: { id: reqId, choice: 'decline' } });
    assert.equal(replay.isError, true);

    // Retry js in same conversation consumes the ticket and passes persist: 'session'.
    const [retryDecision] = await js('approval-native', 'conv-ui-native');
    assert.deepEqual(JSON.parse(retryDecision), { action: 'accept', content: {}, _meta: { persist: 'session' } });

    // 4. Native-app ticket with session-only request refuses 'always' and allows 'decline'.
    const [, sessionOnlyHint] = await js('approval-native-session-only', 'conv-ui-native');
    const sessionOnlyId = sessionOnlyHint.match(/"request_id": "([^"]+)"/)[1];
    const refusedAlways = await client.callTool({ name: APPROVAL_DECIDE_TOOL, arguments: { id: sessionOnlyId, choice: 'always' } });
    assert.equal(refusedAlways.isError, true);
    const declined = await client.callTool({ name: APPROVAL_DECIDE_TOOL, arguments: { id: sessionOnlyId, choice: 'decline' } });
    assert.equal(declined.structuredContent.ok, true);
    const [declinedDecision] = await js('approval-native-session-only', 'conv-ui-native');
    assert.deepEqual(JSON.parse(declinedDecision), { action: 'decline' });

    // 5. Native-app host-guard still declines directly without creating a card.
    const [hostDecision] = await js('approval-native-host', 'conv-ui-native');
    assert.deepEqual(JSON.parse(hostDecision), { action: 'decline' });

    // 6. Browser-origin approval loop: session grant persists in same conversation, isolated from another.
    const [originFirst, originHint] = await js('approval', 'conv-ui-native');
    assert.equal(originFirst, 'cancel');
    const originId = originHint.match(/"request_id": "([^"]+)"/)[1];
    await client.callTool({ name: APPROVAL_DECIDE_TOOL, arguments: { id: originId, choice: 'session' } });
    assert.deepEqual(await js('approval', 'conv-ui-native'), ['accept']);
    assert.deepEqual(await js('approval', 'conv-ui-native'), ['accept']);

    // Different conversation still requires its own approval.
    await hook('SessionStart', 'conv-ui-other');
    const [otherFirst, otherHint] = await js('approval', 'conv-ui-other');
    assert.equal(otherFirst, 'cancel');
    assert.match(otherHint, /request_approval/);

    // 7. approved_apps panel includes current conversation grants.
    const panel = await client.callTool({
      name: APPROVED_APPS_TOOL,
      arguments: {},
      _meta: { [CONVERSATION_ID_META]: 'conv-ui-native' },
    });
    assert.equal(panel.structuredContent.mode, 'panel');
    assert.deepEqual(panel.structuredContent.sessionOrigins, ['http://127.0.0.1:8080']);
    assert.equal(panel.structuredContent.sessionApps[0].resource, 'dev.lcu.NativeFixture.generated');
  }, {
    elicitation: { form: {} },
    extensions: uiExtensions,
    onElicit: async () => ({ action: 'cancel' }),
  });
});

test('createAntigravityApprovals handles list/allow/revoke via execLcu, high-risk warning rewrite, and single-use once tickets', async () => {
  const calls = [];
  const server = { getClientCapabilities: () => ({ extensions: { [MCP_UI_EXTENSION]: {} } }) };
  let fakeApps = [{ name: 'Notes', bundleId: 'com.apple.Notes', installed: true, risk: 'normal', blocked: false }];
  const approvals = createAntigravityApprovals({
    lcu: '/bin/lcu-test',
    platform: 'darwin',
    execLcu: async (bin, args) => {
      calls.push([bin, args]);
      if (args[1] === '--json') return { stdout: JSON.stringify({ apps: fakeApps }), stderr: '' };
      if (args[1] === 'allow' && args[2] === 'bad-app') throw new Error('denied by user');
      if (args[1] === 'allow') {
        fakeApps = [...fakeApps, { name: args[2], bundleId: 'com.example.App', installed: true, risk: 'normal', blocked: false }];
        return { stdout: `Allowed ${args[2]}`, stderr: '' };
      }
      if (args[1] === 'revoke') {
        fakeApps = fakeApps.filter(a => a.bundleId !== args[2] && a.name !== args[2]);
        return { stdout: `Revoked ${args[2]}`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });

  // High-risk warning rewrite and once ticket does not replay.
  const onceParams = {
    mode: 'form',
    message: 'Allow Computer Use to use "Keychain"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      connector_id: 'computer-use',
      tool_params: { app: 'com.apple.Keychain' },
      tool_params_display: [{ name: 'app', value: 'Keychain' }],
      riskLevel: 'high',
      warningSubtitle: 'Allowing ChatGPT to use this app lets ChatGPT read secrets.',
      persist: [],
    },
  };
  const token = approvals.openPending('s1', onceParams);
  const id = token.slice('pending:'.length);
  const card = await approvals.callTool(REQUEST_APPROVAL_TOOL, { request_id: id }, 's1', server);
  assert.equal(card.structuredContent.request.label, 'Keychain');
  assert.equal(card.structuredContent.request.riskLevel, 'high');
  assert.equal(card.structuredContent.request.warning, 'Allowing computer use to control this app lets the agent read secrets.');
  await approvals.callTool(APPROVAL_DECIDE_TOOL, { id, choice: 'once' }, 's1', server);
  assert.deepEqual(approvals.consumePreApproved('s1', onceParams), { action: 'accept', content: {} });
  assert.equal(approvals.consumePreApproved('s1', onceParams), undefined);

  // Manage list / allow / revoke / error.
  const listed = await approvals.callTool(APPROVAL_MANAGE_TOOL, { action: 'list' }, 's1', server);
  assert.equal(listed.structuredContent.apps.length, 1);
  const allowed = await approvals.callTool(APPROVAL_MANAGE_TOOL, { action: 'allow', app: 'Zed' }, 's1', server);
  assert.equal(allowed.structuredContent.ok, true);
  assert.equal(allowed.structuredContent.apps.length, 2);
  const failed = await approvals.callTool(APPROVAL_MANAGE_TOOL, { action: 'allow', app: 'bad-app' }, 's1', server);
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.error, 'denied by user');
  const revoked = await approvals.callTool(APPROVAL_MANAGE_TOOL, { action: 'revoke', app: 'com.apple.Notes' }, 's1', server);
  assert.equal(revoked.structuredContent.ok, true);
  assert.equal(revoked.structuredContent.apps.length, 1);
  assert.ok(calls.every(([bin]) => bin === '/bin/lcu-test'));
});

test('createAntigravityApprovals persists pending cards, tickets, and session grants across instances with 0600 mode', unix, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcu-ag-persist-'));
  const stateFile = join(dir, 'approvals.json');
  const server = { getClientCapabilities: () => ({ extensions: { [MCP_UI_EXTENSION]: {} } }) };
  const execLcu = async () => ({ stdout: JSON.stringify({ apps: [] }), stderr: '' });
  const makeInstance = () => createAntigravityApprovals({ lcu: '/bin/lcu-test', platform: 'darwin', execLcu, stateFile });
  const nativeParams = {
    mode: 'form',
    message: 'Allow Computer Use to use "Notes"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      connector_id: 'computer-use',
      tool_params: { app: 'com.apple.Notes' },
      tool_params_display: [{ name: 'app', value: 'Notes' }],
      persist: ['session', 'always'],
    },
  };
  const originParams = {
    mode: 'form',
    message: 'Allow browser access to https://www.iana.org?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      connector_id: 'browser-use',
      tool_name: 'access_browser_origin',
      origin: 'https://www.iana.org',
      persist: ['session', 'always'],
    },
  };

  try {
    // Instance 1 opens pending native-app and browser-origin requests.
    const inst1 = makeInstance();
    const nativeId = inst1.openPending('conv-persist', nativeParams).slice('pending:'.length);
    const originId = inst1.openPending('conv-persist', originParams).slice('pending:'.length);
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);

    // Instance 2 loads the pending cards and approves both for this conversation.
    const inst2 = makeInstance();
    const nativeCard = await inst2.callTool(REQUEST_APPROVAL_TOOL, { request_id: nativeId }, 'conv-persist', server);
    assert.equal(nativeCard.structuredContent.mode, 'card');
    assert.equal(nativeCard.structuredContent.request.resource, 'com.apple.Notes');
    const nativeDecided = await inst2.callTool(APPROVAL_DECIDE_TOOL, { id: nativeId, choice: 'session' }, 'conv-persist', server);
    assert.equal(nativeDecided.structuredContent.ok, true);

    const originCard = await inst2.callTool(REQUEST_APPROVAL_TOOL, { request_id: originId }, 'conv-persist', server);
    assert.equal(originCard.structuredContent.mode, 'card');
    assert.equal(originCard.structuredContent.request.resource, 'https://www.iana.org');
    const originDecided = await inst2.callTool(APPROVAL_DECIDE_TOOL, { id: originId, choice: 'session' }, 'conv-persist', server);
    assert.equal(originDecided.structuredContent.ok, true);

    // Instance 3 redeems the tickets and retains persisted browser-origin session grants.
    const inst3 = makeInstance();
    assert.deepEqual(inst3.consumePreApproved('conv-persist', nativeParams), {
      action: 'accept',
      content: {},
      _meta: { persist: 'session' },
    });
    assert.deepEqual(inst3.consumePreApproved('conv-persist', originParams), {
      action: 'accept',
      content: {},
      _meta: { persist: 'session' },
    });
    // Subsequent browser-origin call still succeeds from persisted sessionGrants.
    assert.deepEqual(inst3.consumePreApproved('conv-persist', originParams), {
      action: 'accept',
      content: {},
      _meta: { persist: 'session' },
    });

    const panel = await inst3.callTool(APPROVED_APPS_TOOL, {}, 'conv-persist', server);
    assert.deepEqual(panel.structuredContent.pending, []);
    assert.deepEqual(panel.structuredContent.sessionOrigins, ['https://www.iana.org']);
    assert.equal(panel.structuredContent.sessionApps[0].resource, 'com.apple.Notes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity UI supports all 30 Antigravity locales with complete strings and follow-up messages', unix, async () => {
  assert.equal(SUPPORTED_LOCALES.length, 30);
  for (const code of SUPPORTED_LOCALES) {
    const entry = LOCALES[code];
    assert.ok(entry, `missing locale entry: ${code}`);
    assert.ok(entry.name, `missing endonym: ${code}`);
    assert.ok(entry.ui.panelTitle, `missing panelTitle: ${code}`);
    assert.ok(entry.ui.askBrowser.includes('{target}'), `missing {target} in askBrowser: ${code}`);
    assert.ok(entry.ui.askApp.includes('{target}'), `missing {target} in askApp: ${code}`);
    assert.ok(entry.ui.pendingHeading.includes('{count}'), `missing {count} in pendingHeading: ${code}`);
    assert.ok(entry.ui.notInstalled.includes('{count}'), `missing {count} in notInstalled: ${code}`);
    assert.ok(entry.ui.decided.other.includes('{choice}'), `missing {choice} in decided.other: ${code}`);
    for (const key of ['once', 'session', 'always', 'decline']) {
      assert.ok(entry.ui.choices[key], `missing choice ${key}: ${code}`);
      assert.ok(entry.ui.decided[key], `missing decided ${key}: ${code}`);
    }
    assert.equal(Object.keys(entry.ui.warnings).length, 5, `warnings count mismatch: ${code}`);
    assert.equal(Object.keys(entry.ui.errors).length, 5, `errors count mismatch: ${code}`);
    assert.ok(entry.followUp.deniedOrigin.includes('{target}'), `missing {target} in deniedOrigin: ${code}`);
    assert.ok(entry.followUp.deniedApp.includes('{target}'), `missing {target} in deniedApp: ${code}`);
    assert.ok(entry.followUp.approvedOrigin.includes('{target}') && entry.followUp.approvedOrigin.includes('{scope}'), `missing placeholders in approvedOrigin: ${code}`);
    assert.ok(entry.followUp.approvedApp.includes('{target}') && entry.followUp.approvedApp.includes('{scope}'), `missing placeholders in approvedApp: ${code}`);
  }

  assert.equal(normalizeLocale('zh-CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh-Hans-CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh-Hans_TW'), 'zh-CN');
  assert.equal(normalizeLocale('zh-TW'), 'zh-TW');
  assert.equal(normalizeLocale('zh-Hant-HK'), 'zh-TW');
  assert.equal(normalizeLocale('es-419'), 'es-419');
  assert.equal(normalizeLocale('es-MX'), 'es-419');
  assert.equal(normalizeLocale('es-ES'), 'es');
  assert.equal(normalizeLocale('pt-PT'), 'pt-BR');
  assert.equal(normalizeLocale('pt-BR'), 'pt-BR');
  assert.equal(normalizeLocale('tl-PH'), 'fil');
  assert.equal(normalizeLocale('fil'), 'fil');
  assert.equal(normalizeLocale('ja_JP.UTF-8'), 'ja');
  assert.equal(normalizeLocale('ko-KR'), 'ko');
  assert.equal(normalizeLocale('fr-FR'), 'fr');
  assert.equal(normalizeLocale('de-DE'), 'de');
  assert.equal(normalizeLocale('ru_RU.UTF-8'), 'ru');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('eo'), 'en');

  assert.equal(detectDefaultLocale({ env: { LCU_LOCALE: 'zh-CN', LANG: 'en_US.UTF-8' }, platform: 'linux' }), 'zh-CN');
  assert.equal(detectDefaultLocale({ env: { LANG: 'zh_TW.UTF-8' }, platform: 'linux' }), 'zh-TW');
  assert.equal(detectDefaultLocale({ env: { LANG: 'ja_JP.UTF-8' }, platform: 'linux' }), 'ja');
  assert.equal(detectDefaultLocale({ env: { LANG: 'en_US.UTF-8' }, platform: 'linux' }), 'en');
  assert.equal(detectDefaultLocale({
    env: { LANG: 'en_US.UTF-8' },
    platform: 'darwin',
    execSyncImpl: () => '(\n    "zh-Hans-CN"\n)\n',
  }), 'zh-CN');

  const server = { getClientCapabilities: () => ({ extensions: { [MCP_UI_EXTENSION]: {} } }) };
  const execLcu = async () => ({ stdout: JSON.stringify({ apps: [] }), stderr: '' });
  const approvals = createAntigravityApprovals({ lcu: '/bin/lcu-test', platform: 'darwin', locale: 'zh-CN', execLcu });
  const originParams = {
    mode: 'form',
    message: 'Allow Browser use to access https://example.com?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      connector_id: 'browser-use',
      tool_name: 'access_browser_origin',
      origin: 'https://example.com',
      persist: ['session', 'always'],
    },
  };
  const idZhCn = approvals.openPending('s-i18n', originParams).slice('pending:'.length);
  const card = await approvals.callTool(REQUEST_APPROVAL_TOOL, { request_id: idZhCn }, 's-i18n', server);
  assert.equal(card.structuredContent.locale, 'zh-CN');
  const panel = await approvals.callTool(APPROVED_APPS_TOOL, {}, 's-i18n', server);
  assert.equal(panel.structuredContent.locale, 'zh-CN');
  const decidedZhCn = await approvals.callTool(APPROVAL_DECIDE_TOOL, { id: idZhCn, choice: 'session' }, 's-i18n', server);
  assert.equal(decidedZhCn.structuredContent.followUpMessage, '已允许访问 https://example.com（当前会话），请继续。');

  const idZhTw = approvals.openPending('s-i18n', originParams).slice('pending:'.length);
  const decidedZhTw = await approvals.callTool(
    APPROVAL_DECIDE_TOOL,
    { id: idZhTw, choice: 'always', locale: 'zh-TW' },
    's-i18n',
    server,
  );
  assert.equal(decidedZhTw.structuredContent.followUpMessage, '已允許存取 https://example.com（永遠允許），請繼續。');

  const idJa = approvals.openPending('s-i18n', originParams).slice('pending:'.length);
  const decidedJa = await approvals.callTool(
    APPROVAL_DECIDE_TOOL,
    { id: idJa, choice: 'session', locale: 'ja' },
    's-i18n',
    server,
  );
  assert.equal(decidedJa.structuredContent.followUpMessage, 'https://example.com へのアクセスを許可しました（この会話）。続行してください。');

  const idFr = approvals.openPending('s-i18n', originParams).slice('pending:'.length);
  const decidedFr = await approvals.callTool(
    APPROVAL_DECIDE_TOOL,
    { id: idFr, choice: 'session', locale: 'fr' },
    's-i18n',
    server,
  );
  assert.equal(decidedFr.structuredContent.followUpMessage, 'Accès à https://example.com autorisé (pour cette conversation). Veuillez continuer.');

  const idEn = approvals.openPending('s-i18n', originParams).slice('pending:'.length);
  const decidedEn = await approvals.callTool(
    APPROVAL_DECIDE_TOOL,
    { id: idEn, choice: 'decline', locale: 'en' },
    's-i18n',
    server,
  );
  assert.equal(decidedEn.structuredContent.followUpMessage, 'Denied browser access to https://example.com.');
});
