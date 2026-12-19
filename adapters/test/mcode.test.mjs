import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { mcodeHarness } from '../mcode.mjs';
import { isolatedEnv } from './isolated-env.mjs';

const unix = { skip: process.platform === 'win32' && 'MiniMax Code hooks use Unix sockets' };
const adapter = fileURLToPath(new URL('../mcode.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./mcp-fixture.mjs', import.meta.url));

async function start(t, form = false) {
  const home = mkdtempSync(join(tmpdir(), 'mc-'));
  const log = join(home, 'calls');
  const env = isolatedEnv(home, { LCU_MCODE_CONTROL_DIR: home, LCU_FIXTURE_LOG: log, LCU_DIAGNOSTIC_LOG: '0' });
  const client = new Client({ name: 'mcode-test', version: '1' },
    { capabilities: form ? { elicitation: { form: {} } } : {} });
  t.after(async () => {
    await client.close();
    rmSync(home, { force: true, recursive: true });
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [adapter, process.execPath, fixture], env }));
  const hook = (event, id = 'a') => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [adapter, '--hook'], { env });
    child.on('error', reject);
    child.on('close', resolve);
    child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: id, tool_name: 'mcp__lcu__js' }));
  });
  const js = code => client.callTool({ name: 'js', arguments: { code } });
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { client, hook, js, calls, home };
}

test('MCode binds before use, refuses an overlapping session and ends only the owner once', unix, async t => {
  const { client, hook, js, calls } = await start(t);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['js', 'js_reset']);
  await assert.rejects(js('unbound'), /PreToolUse/);
  assert.equal(await hook('PreToolUse'), 0);
  assert.match((await js('first')).content[0].text, /Original CUA initialization/);
  await assert.rejects(js('without a second hook'), /PreToolUse/);
  assert.equal(await hook('PreToolUse', 'b'), 2);
  await hook('Stop', 'b');
  assert.equal(await hook('PreToolUse'), 0);
  assert.equal((await js('second')).content[0].text, 'second');
  await hook('Stop');
  await hook('Stop');
  const [first, second, end] = calls();
  assert.equal(calls().length, 3);
  const turn = first.meta['x-codex-turn-metadata'].turn_id;
  assert.equal(second.meta['x-codex-turn-metadata'].turn_id, turn);
  assert.deepEqual(end.args, { session_id: 'a', turn_id: turn, hook_event_name: 'Stop' });
  assert.equal(await hook('PreToolUse', 'b'), 0);
  await js('third');
  await hook('SessionEnd', 'b');
  assert.equal(calls().at(-1).args.hook_event_name, 'Interrupt');
  assert.equal(calls().at(-1).args.session_id, 'b');
});

test('MCode next prompt interrupts a missed stop and unavailable approval never authorizes', unix, async t => {
  const { hook, js, calls } = await start(t);
  assert.equal(await hook('PreToolUse'), 0);
  const result = await js('approval-native');
  assert.match(result.content.map(item => item.text).join(' '), /"action":"cancel"/);
  await hook('UserPromptSubmit');
  assert.equal(calls().at(-1).args.hook_event_name, 'Interrupt');
});

test('MCode forwards a declined form without granting access', unix, async t => {
  const { client, hook, js } = await start(t, true);
  client.setRequestHandler(ElicitRequestSchema, async () => {
    await new Promise(resolve => setTimeout(resolve, 300));
    return { action: 'decline' };
  });
  assert.equal(await hook('PreToolUse'), 0);
  assert.match((await js('approval-native')).content.at(-1).text, /"action":"decline"/);
});

test('a delayed cancellation cannot interrupt a newer turn of the same session', async () => {
  const events = [];
  const relay = mcodeHarness({ finish: async (id, event) => events.push([id, event]) });
  const bind = () => relay.onHook({ hook_event_name: 'PreToolUse', session_id: 'a', tool_name: 'mcp__lcu__js' });
  await bind();
  const old = relay.turnIdOf();
  await relay.onHook({ hook_event_name: 'Stop', session_id: 'a' });
  await bind();
  const next = relay.turnIdOf();
  assert.notEqual(next, old);
  await relay.onCallEnd('a', { turn: { turnId: old }, aborted: true });
  assert.equal(relay.turnIdOf(), next);
  assert.deepEqual(events, [['a', 'Stop']]);
});

test('MCode retries failed cleanup before serving a different session', unix, async t => {
  const { hook, js, calls } = await start(t);
  assert.equal(await hook('PreToolUse', 'fail-once-session'), 0);
  await js('before');
  await hook('Stop', 'fail-once-session');
  assert.equal(await hook('PreToolUse'), 0);
  await js('after');
  const [before, failed, retry, after] = calls();
  assert.equal(before.args.code, 'before');
  assert.equal(failed.name, 'turn_ended');
  assert.deepEqual(retry.args, failed.args);
  assert.equal(after.args.code, 'after');
});

function approval(persist = ['session', 'always']) {
  return {
    mode: 'form', message: 'Allow access?', requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', persist,
      tool_params: { app: 'dev.lcu.Test' }, warningSubtitle: 'Private information' },
  };
}

async function boundHarness(dialog) {
  const harness = mcodeHarness({ finish: async () => {} }, { platform: 'darwin', dialog });
  await harness.onHook({ hook_event_name: 'PreToolUse', session_id: 'a', tool_name: 'mcp__lcu__js' });
  return harness;
}

test('macOS MCode asks again after once, preserves the warning and never offers permanent access', async () => {
  const seen = [];
  const answers = ['once', 'session', 'session', 'always', 'decline', 'unexpected'];
  const h = await boundHarness(async args => { seen.push(args); return answers.shift(); });
  const ask = scopes => h.onElicitation(approval(scopes), { signal: new AbortController().signal });
  assert.deepEqual(await ask(), { action: 'accept', content: {} });
  assert.deepEqual(await ask(), { action: 'accept', content: {}, _meta: { persist: 'session' } });
  assert.deepEqual(await ask(['always']), { action: 'cancel' });
  assert.deepEqual(await ask(), { action: 'cancel' });
  assert.deepEqual(await ask(), { action: 'decline' });
  assert.deepEqual(await ask(), { action: 'cancel' });
  assert.equal(seen.length, 6);
  assert.deepEqual(seen[0], ['dev.lcu.Test', 'session', 'Private information']);
  assert.equal(seen[2][1], 'once');
});

test('macOS MCode cancels a late answer after stop, disconnect or MCP cancellation', async () => {
  for (const event of ['Stop', 'SessionEnd', 'UserPromptSubmit', 'disconnect', 'abort']) {
    const opened = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const h = await boundHarness((args, signal) => { opened.resolve(signal); return answer.promise; });
    const controller = new AbortController();
    const ask = () => h.onElicitation(approval(), { signal: controller.signal });
    const pending = ask();
    const signal = await opened.promise;
    assert.deepEqual(await ask(), { action: 'cancel' });
    if (event === 'disconnect') h.onClose();
    else if (event === 'abort') controller.abort();
    else await h.onHook({ hook_event_name: event, session_id: 'a' });
    assert.equal(signal.aborted, true);
    answer.resolve('once');
    assert.deepEqual(await pending, { action: 'cancel' });
  }
});

test('macOS MCode cancels helper errors, leaves browser requests to the MCP client', async () => {
  let count = 0;
  const h = await boundHarness(async () => { count++; throw new Error('no GUI'); });
  const extra = { signal: new AbortController().signal };
  assert.deepEqual(await h.onElicitation(approval(), extra), { action: 'cancel' });
  const browser = approval();
  browser._meta.connector_id = 'browser-use';
  assert.deepEqual(await h.onElicitation(browser, extra), { action: 'cancel' });
  assert.equal(count, 1);
});

test('MCode prunes a dead sibling socket but refuses two live relays', unix, async t => {
  const { home, hook, js } = await start(t);
  const path = join(home, `${process.pid}-999.sock`);
  const sibling = createServer(socket => socket.resume().end('{"ok":true,"result":{}}\n'));
  await new Promise(resolve => sibling.listen(path, resolve));
  try {
    assert.equal(await hook('PreToolUse'), 2);
    await assert.rejects(js('blocked'), /PreToolUse/);
  } finally {
    await new Promise(resolve => sibling.close(resolve));
  }
  const stale = spawn(process.execPath, ['-e',
    'require("node:net").createServer().listen(process.argv[1], () => process.exit(0))', path]);
  await new Promise(resolve => stale.once('close', resolve));
  assert.ok(existsSync(path));
  assert.equal(await hook('PreToolUse'), 0);
  assert.equal(existsSync(path), false);
  assert.equal((await js('resumed')).content.at(-1).text, 'resumed');
  await hook('Stop');
});
