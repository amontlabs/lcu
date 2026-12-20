// MiniMax Code 0.8.9 gives hooks a session_id but sends no such identity on tools/call.
// Its CLI starts the stdio server and command hooks as siblings. Never guess across processes.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { isMainModule, mergedToolDescriptor } from './client.mjs';
import { askRelays, asError, controlDirectory, elicitThroughClient, runHookRelay } from './hook-relay.mjs';
import { mcpApprovalHint } from './mcp.mjs';

const directoryFor = env => controlDirectory('mcode', 'LCU_MCODE_CONTROL_DIR', { env });
const tools = new Set(['mcp__lcu__js', 'mcp__lcu__js_reset']);
const endings = new Map([['Stop', 'Stop'], ['SessionEnd', 'Interrupt'], ['UserPromptSubmit', 'Interrupt']]);

export function mcodeHarness(relay) {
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
    onElicitation: (params, extra) => elicitThroughClient(relay, params, extra),
    async onCallEnd(id, { aborted, turn: ended }) {
      if (aborted && owner === id && ended.turnId === turn) {
        turn = undefined;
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
  const listSockets = () => {
    try {
      return readdirSync(directory).filter(name => name.startsWith(`${parent}-`) && name.endsWith('.sock'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  let sockets = listSockets();
  if (sockets.length > 1) {
    // An empty probe has no session and cannot bind or end a turn. askRelays removes only
    // refused/missing sockets. Keep ambiguous or unresponsive peers in the count.
    await askRelays({}, { directory, parent, ancestors: 1, timeoutSeconds: 2.3 });
    sockets = listSockets();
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
  // Handle termination and hangup, not SIGINT: Ctrl-C cancels a turn rather than killing the MCP server.
  for (const signal of ['SIGTERM', 'SIGHUP']) process.once(signal, () => { void relay.close(); });
  await relay.done;
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error('MiniMax Code MCP relay failed:', asError(error));
  process.exitCode = 1;
});
