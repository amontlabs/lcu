// MiniMax Code 0.8.9 gives hooks a session_id but sends no such identity on tools/call.
// Its CLI starts the stdio server and command hooks as siblings. Never guess across processes.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { isMainModule, mergedToolDescriptor, nativeAppApprovalOptions, nativeAppApprovalResponse } from './client.mjs';
import { askRelays, asError, controlDirectory, elicitThroughClient, runHookRelay } from './hook-relay.mjs';
import { mcpApprovalHint } from './mcp.mjs';

const directoryFor = env => controlDirectory('mcode', 'LCU_MCODE_CONTROL_DIR', { env });
const tools = new Set(['mcp__lcu__js', 'mcp__lcu__js_reset']);
const endings = new Map([['Stop', 'Stop'], ['SessionEnd', 'Interrupt'], ['UserPromptSubmit', 'Interrupt']]);

const helper = fileURLToPath(new URL('../bin/lcu-mcode-approval', import.meta.url));
const run = promisify(execFile);

// No shell, saved approval or terminal fallback. A dismissed or broken dialog never grants access.
async function showDialog(args, signal) {
  const { stdout } = await run(helper, args, { signal, timeout: 115_000, maxBuffer: 4096 });
  return stdout.trim();
}

export function mcodeHarness(relay, { platform = process.platform, dialog = showDialog } = {}) {
  let prompt;
  async function onElicitation(params, extra) {
    const request = platform === 'darwin' && nativeAppApprovalOptions(params);
    if (!request) return elicitThroughClient(relay, params, extra);
    if (prompt || !turn || extra.signal.aborted) return { action: 'cancel' };
    const controller = new AbortController();
    prompt = controller;
    const signal = AbortSignal.any([controller.signal, extra.signal]);
    try {
      // Respect a form-capable client's answer. Only an unavailable form falls back to AppKit.
      let unshown = false;
      const answer = await elicitThroughClient({
        server: relay.server, noteApproval() { unshown = true; },
      }, params, { signal });
      if (!unshown || signal.aborted) return signal.aborted ? { action: 'cancel' } : answer;
      const scope = request.choices.some(choice => choice.value === 'session') ? 'session' : 'once';
      const meta = params._meta;
      const warning = [meta.warningSubtitle, meta.subtitle].find(value => typeof value === 'string' && value.trim());
      const choice = await dialog([request.resource, scope, warning || (meta.riskLevel === 'high' ? params.message : '')], signal);
      if (signal.aborted || !['once', 'session', 'decline'].includes(choice)) return { action: 'cancel' };
      return nativeAppApprovalResponse(params, choice);
    } catch {
      return { action: 'cancel' };
    } finally {
      prompt = undefined;
    }
  }

  let owner;
  let turn;
  // Each matching hook permits one call. An open turn alone must never authorize an unbound tool.
  const pending = new Map();
  return {
    async onHook({ hook_event_name: event, session_id: id, tool_name: tool }) {
      if (typeof id !== 'string' || !id) return {};
      if (event === 'PreToolUse' && tools.has(tool)) {
        // A shared process cannot disambiguate overlapping sessions on the MCP wire.
        if (owner && owner !== id) return { busy: true };
        owner = id;
        turn ??= randomUUID();
        pending.set(tool, (pending.get(tool) ?? 0) + 1);
        return { bound: true };
      }
      if (id !== owner || !endings.has(event)) return {};
      turn = undefined;
      prompt?.abort();
      pending.clear();
      try {
        await relay.finish(id, endings.get(event));
      } finally {
        if (!turn) owner = undefined;
      }
      return {};
    },
    sessionOf({ name }) {
      const tool = `mcp__lcu__${name}`;
      const count = pending.get(tool);
      if (!turn || !count) throw new Error('Missing MiniMax Code PreToolUse hook. Check ~/.minimax/hooks.json and restart mcode.');
      pending.set(tool, count - 1);
      return owner;
    },
    turnIdOf: () => turn,
    describeTool: mergedToolDescriptor,
    onElicitation,
    onClose() { prompt?.abort(); },
    async onCallEnd(id, { aborted, turn: ended }) {
      if (aborted && owner === id && ended.turnId === turn) {
        turn = undefined;
        prompt?.abort();
        pending.clear();
        await relay.finish(id, 'Interrupt').catch(() => {});
        if (!turn) owner = undefined;
      }
    },
  };
}

export async function runMcodeHook(input, { parent = process.ppid, directory = directoryFor(process.env) } = {}) {
  const { hook_event_name: event, session_id: id, tool_name: tool } = input;
  const binding = event === 'PreToolUse' && tools.has(tool);
  if (!binding && !endings.has(event)) return;
  // The registered command uses exec, replacing /bin/sh. Never broadcast to other relays.
  let sockets = [];
  try {
    sockets = readdirSync(directory).filter(name => name.startsWith(`${parent}-`) && name.endsWith('.sock'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (sockets.length > 1) {
    // An empty probe has no session and cannot bind or end a turn. askRelays removes only
    // refused/missing sockets. Keep ambiguous or unresponsive peers in the count.
    await askRelays({}, { directory, parent, ancestors: 1, timeoutSeconds: 2.3 });
    sockets = readdirSync(directory).filter(name => name.startsWith(`${parent}-`) && name.endsWith('.sock'));
  }
  if (sockets.length !== 1) {
    if (binding) throw new Error('Expected one LCU server for this MiniMax Code process. Restart mcode.');
    return;
  }
  // Do not forward the prompt, cwd, tool input or other hook data.
  const replies = await askRelays({ hook_event_name: event, session_id: id, tool_name: tool },
    { directory, parent, ancestors: 1, timeoutSeconds: event === 'SessionEnd' ? 3 : 9 });
  if (binding && (replies.length !== 1 || !replies[0].bound)) {
    throw new Error('LCU could not identify a single active session. Use a separate mcode process.');
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--hook') {
    try {
      await runMcodeHook(JSON.parse(readFileSync(0, 'utf8')));
    } catch (error) {
      console.error(asError(error));
      process.exitCode = 2; // MCode blocks a PreToolUse action on exit 2.
    }
    return;
  }
  if (!args.length) throw new Error('Usage: mcode.mjs ORIGINAL_MCP_COMMAND [ARG ...] | mcode.mjs --hook');
  const relay = await runHookRelay({
    command: args, cwd: process.cwd(), directory: directoryFor(process.env),
    name: 'mcode', host: 'MiniMax Code', hint: mcpApprovalHint, harness: mcodeHarness,
  });
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(signal, () => { void relay.close(); });
  await relay.done;
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error('MiniMax Code MCP relay failed:', asError(error));
  process.exitCode = 1;
});
