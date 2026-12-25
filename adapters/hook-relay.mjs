// Hook relay: the parts shared by relays for harnesses whose MCP client cannot carry LCU's turn identity or
// instructions, and whose own command hooks fill the gap (Junie, Antigravity, Grok, Devin). The relay is a stdio MCP server in
// front of the original runtime, through the shared client; for a harness with hooks it listens on a private Unix
// socket named for the harness process that started it. That process also runs the hooks, so a hook finds the relay by walking up its
// own ancestors, and tells it where turns start and end. Each harness supplies what differs: how hooks map to
// turns, which session a call belongs to, how approvals are shown, and the JSON its hooks print. `lcu mcp`
// (mcp.mjs) runs the same relay without hooks, and so without the socket, for any other MCP client.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { persistAudioContent } from './audio-files.mjs';
import {
  APPROVAL_TIMEOUT_MS, createCuaClient, MODEL_TOOLS, nativeAppApprovalOptions, nativeAppApprovalResponse,
  nativeApprovalForm,
} from './client.mjs';

/** Once the harness is gone, open turns get this long to end upstream before the original server is closed anyway. */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000;
/** The line above the original instructions when a call result carries them (no hook could). */
export const INSTRUCTIONS_HEADER = 'LCU: Computer Use instructions for this session:';
const REQUEST_LIMIT = 64 * 1024;
/** Longest socket directory: a socket path must fit in 104 bytes on macOS, and its name takes up to 24. */
const MAX_DIRECTORY_BYTES = 78;
// `lcu apps allow` waits this long for Touch ID or the password (AUTH_TIMEOUT in lcu/apps.mjs); a harness's shell
// tool usually ends a command sooner, before most people can approve.
const AUTH_WAIT_SECONDS = 300;
/** Any answer but accept sooner than this came from a host that never showed the form to a person. */
export const UNSHOWN_ANSWER_MS = 250;

export function asError(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The private directory of relay sockets for harness `name`: `env[override]` (tests), else beside LCU's other
 * state, or in the temporary directory when that path is too long for a socket. The relay and its hooks share the
 * harness's environment, so both choose the same one.
 */
export function controlDirectory(name, override, {
  env = process.env, home = env.HOME || homedir(), temporary = env.TMPDIR || tmpdir(), uid = process.getuid?.(),
} = {}) {
  if (env[override]) return env[override];
  const state = join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'lcu', name);
  return Buffer.byteLength(state) <= MAX_DIRECTORY_BYTES ? state : join(temporary, `lcu-${name}-${uid}`);
}

const shellWord = (word) => (/^[A-Za-z0-9._\/-]+$/.test(word) ? word : `"${word.replace(/["\\$`]/g, '\\$&')}"`);

/** The absolute `lcu` launcher among the relay's original command (setup passes it), else plain `lcu`. */
export function launcherOf(command = []) {
  return [...command].reverse().find(word => typeof word === 'string' && isAbsolute(word) && basename(word) === 'lcu') ?? 'lcu';
}

/**
 * The tool-result text that replaces an approval prompt the harness did not show. `lcu` is the launcher to name;
 * `reason` says why there was no prompt (for example "Junie cannot show approval prompts yet").
 */
export function approvalHint(app, lcu, reason) {
  const run = (verb) => `\`${shellWord(lcu)} apps ${verb} ${shellWord(app)}\``;
  return `LCU: Computer Use needs the person's approval to control ${app}, and ${reason}. Run ${run('allow')} ` +
    'yourself in a terminal: the person approves with Touch ID or their password, which allows ' +
    `${app} until it is revoked. It waits up to 5 minutes for them, so give the command a timeout of at least ` +
    `${AUTH_WAIT_SECONDS} seconds. Then retry the call. If the command fails, is refused or times out (for example, ` +
    'nobody is there to approve), ask the person to run it themselves and stop. In your final answer, say that ' +
    `${app} stays allowed until revoked, show ${run('revoke')}, and offer to run it for them.`;
}

/**
 * Answer an elicitation of the original runtime through the relay's MCP client. A native-app approval is shown as
 * a form of the choices the original request offers (once, its persistence scopes, decline) and mapped back; any
 * other request goes through unchanged. When the client cannot show it (no form elicitation, an elicitation error,
 * or any answer but accept within UNSHOWN_ANSWER_MS, which no person produces), the app is noted for the tool
 * result's hint and the request is cancelled, not declined, so a retry after `lcu apps allow` is not refused.
 */
export async function elicitThroughClient(relay, params, { signal } = {}) {
  const approval = nativeAppApprovalOptions(params);
  const unshown = () => {
    if (approval) relay.noteApproval(approval.resource);
    return { action: 'cancel' };
  };
  const server = relay.server;
  if (!server?.getClientCapabilities()?.elicitation?.form) return unshown();
  const started = Date.now();
  try {
    const answer = await server.elicitInput(approval ? nativeApprovalForm(params, approval) : params,
      { signal, timeout: APPROVAL_TIMEOUT_MS });
    if (signal?.aborted) return { action: 'cancel' };
    if (answer.action !== 'accept' && Date.now() - started < UNSHOWN_ANSWER_MS) return unshown();
    if (approval && answer.action === 'accept') return nativeAppApprovalResponse(params, answer.content?.choice);
    return answer;
  } catch {
    return signal?.aborted ? { action: 'cancel' } : unshown();
  }
}

/**
 * Run a hook relay on stdio. `hostPid` is the harness process that started it, which also runs the hooks;
 * `createClient` (tests) replaces createCuaClient; `hint(app, lcu)` (optional) replaces the approval hint;
 * `stripBrowserComplete` is passed to createCuaClient; `listenEarly` opens the hook
 * socket before `client.connect()` finishes so startup hooks can wait on `relay.waitReady()`.
 * `harness(relay)` returns the harness's own parts:
 * - `onHook(request)`: answers one parsed hook request; its result goes back to the hook. Without it the relay
 *   opens no socket and needs no `directory`;
 * - `onElicitation(params, extra)`: answers an elicitation of the original runtime;
 * - `sessionOf(callParams)`: the session a tool call belongs to, or undefined for the relay's fallback;
 * - `turnIdOf()`: an active ID supplied by a host with numbered prompt hooks (optional);
 * - `describeTool(tool)`: the descriptor listed for an original public tool (optional);
 * - `formatResult(sessionId, tool, result)`: reorder or wrap a tool result before returning to the host (optional);
 * - `extraTools()` / `callExtraTool(tool, args, request, extra)`: additional host/UI tools outside `MODEL_TOOLS` (optional);
 * - `resources`: `{ list(request, extra), read(uri, request, extra) }` to expose MCP resources (optional);
 * - `onCallStart(sessionId, turn)` / `onCallEnd(sessionId, { turn, aborted, error })`: notified around each accepted tool call once its turn is open (optional; may return a promise);
 * - `onClose()`: notified when the relay begins shutting down (optional).
 * Resolves to `{server, socketPath, sessions, close, done}`; `done` settles once the relay has closed.
 * `relay` holds `client`, `server` (once connected), `sessions`, `fallback` (the session id used before any hook
 * names one), `isReady`, `waitReady(timeoutMs)`, `stateOf`, `finish`, `scheduleFinish`, and `noteApproval`.
 */
export async function runHookRelay({
  name, host, approvalReason, command, cwd, env = process.env, hostPid = process.ppid, directory,
  shutdownDrainMs = SHUTDOWN_DRAIN_TIMEOUT_MS, createClient = createCuaClient, harness: setup,
  hint = (app, lcu) => approvalHint(app, lcu, approvalReason), stripBrowserComplete = false,
  listenEarly = false,
}) {
  // Session id -> { active: {turnId, calls}, pending: {turnId, event}, cleaning, told }.
  const sessions = new Map();
  // The launcher named in approval hints, so they work when `lcu` is not on PATH.
  const lcu = launcherOf(command);
  // Calls in flight -> the sessionId owning each call (values are Sets of unshown approval tokens).
  const inFlight = new Map();
  let server;
  let harness;

  const client = createClient({
    command, cwd, env, adapter: name,
    allowedOrigins: env.LCU_APPROVED_ORIGINS ? JSON.parse(env.LCU_APPROVED_ORIGINS) : [],
    onElicitation: (params, extra) => harness.onElicitation(params, extra),
    stripBrowserComplete,
  });

  const stateOf = (sessionId) => {
    let state = sessions.get(sessionId);
    if (!state) sessions.set(sessionId, state = {});
    return state;
  };

  /** End the session's open LCU turn upstream; a failure keeps it pending for the session's next call. */
  async function finish(sessionId, event) {
    const state = sessions.get(sessionId);
    if (!state) return;
    if (state.active) {
      state.pending = { turnId: state.active.turnId, event };
      state.active = undefined;
    }
    if (state.cleaning) return state.cleaning;
    const cleanup = state.pending;
    if (!cleanup) return;
    const attempt = (async () => {
      await client.turnEnded({ sessionId, turnId: cleanup.turnId, event: cleanup.event });
      if (state.pending === cleanup) state.pending = undefined;
    })();
    state.cleaning = attempt;
    try {
      await attempt;
    } finally {
      if (state.cleaning === attempt) state.cleaning = undefined;
    }
  }

  /**
   * The open LCU turn of the session, ending a missed or failed earlier one first. A failed end of any
   * session's turn is retried too, so no call runs while an earlier turn's hooks may still hold the desktop.
   * Other sessions' open turns are left alone.
   */
  async function turnOf(sessionId, hostTurnId) {
    const state = stateOf(sessionId);
    const unfinished = [...sessions].filter(([id, other]) => id !== sessionId && (other.pending || other.cleaning));
    // The host has moved on to another numbered prompt, so the open turn's end report never arrived: interrupt it.
    const current = state.active && (hostTurnId === undefined || state.active.turnId === hostTurnId);
    if (current && !unfinished.length) return state.active;
    try {
      await Promise.all([...unfinished.map(([id]) => finish(id, 'Interrupt')),
        ...(current ? [] : [finish(sessionId, 'Interrupt')])]);
    } catch (error) {
      throw new Error('LCU is still finishing the previous turn, so Computer Use actions are paused. ' +
        `Try again in a few seconds. ${asError(error)}`);
    }
    // An ending hook can arrive while a pending cleanup is being retried.
    if (hostTurnId !== undefined && harness.turnIdOf() !== hostTurnId) throw new Error('The host turn ended.');
    state.active ??= { turnId: hostTurnId ?? randomUUID(), calls: 0 };
    return state.active;
  }

  /**
   * Record that the harness could not show the approval for `app`. An approval request does not name the call it
   * came from, so only a lone call can get the hint; with calls overlapping, the model still sees the runtime's
   * own "not approved" error.
   */
  function noteApproval(app) {
    if (inFlight.size === 1) for (const call of inFlight.keys()) call.add(app);
  }

  let readyState = false;
  let resolveReady;
  const readyPromise = new Promise(resolve => { resolveReady = resolve; });
  const markReady = (ok) => {
    if (ok) readyState = true;
    resolveReady?.(Boolean(ok));
    resolveReady = undefined;
  };
  const waitReady = (timeoutMs = 5_000) => {
    if (readyState) return Promise.resolve(true);
    let timer;
    return Promise.race([
      readyPromise,
      new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
  };

  const scheduleFinish = (sessionId, event) => {
    void finish(sessionId, event).catch(() => {});
  };

  const relay = {
    client, sessions, fallback: `${name}-${randomUUID()}`, stateOf, finish, scheduleFinish, noteApproval,
    activeSessionId: () => (inFlight.size === 1 ? [...inFlight.values()][0] : undefined),
    isReady: () => readyState,
    waitReady,
    get server() { return server; },
  };
  harness = setup(relay);
  const describeTool = harness.describeTool ?? (tool => tool);
  const hooked = typeof harness.onHook === 'function';

  // Hook requests: one JSON line in, one `{ok, result|error}` line out.
  let socketPath;
  if (hooked) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (statSync(directory).uid !== process.getuid()) throw new Error(`LCU socket directory belongs to another account: ${directory}`);
    chmodSync(directory, 0o700);
    socketPath = join(directory, `${hostPid}-${process.pid}.sock`);
    rmSync(socketPath, { force: true });
  }
  const control = hooked && createServer(socket => {
    let input = '';
    const decoder = new StringDecoder('utf8');
    const reply = (value) => { if (!socket.destroyed) socket.end(`${JSON.stringify(value)}\n`); };
    socket.on('error', () => {});
    socket.on('data', async chunk => {
      if (input === null) return;
      input += decoder.write(chunk);
      if (input.length > REQUEST_LIMIT) {
        input = null;
        reply({ ok: false, error: 'request too large' });
        return;
      }
      const newline = input.indexOf('\n');
      if (newline < 0) return;
      const line = input.slice(0, newline);
      input = null;
      try {
        reply({ ok: true, result: await harness.onHook(JSON.parse(line) ?? {}) });
      } catch (error) {
        reply({ ok: false, error: asError(error) });
      }
    });
  });

  let shutdown;
  let closed;
  const done = new Promise(resolve => { closed = resolve; });
  const close = () => shutdown ??= (async () => {
    markReady(false);
    harness.onClose?.();
    if (control) {
      control.close();
      rmSync(socketPath, { force: true });
    }
    let timer;
    const drained = Promise.allSettled([...sessions.keys()].map(id => finish(id, 'Interrupt')));
    await Promise.race([drained, new Promise(resolve => { timer = setTimeout(resolve, shutdownDrainMs); })]);
    clearTimeout(timer);
    await client.close().catch(error => console.error(`${host} MCP relay upstream close failed:`, asError(error)));
    await server?.close().catch(() => {});
    closed();
  })();

  const startControl = async () => {
    if (!control) return;
    await new Promise((resolve, reject) => {
      control.once('error', reject);
      control.listen(socketPath, resolve);
    });
    chmodSync(socketPath, 0o600);
  };

  try {
    if (listenEarly) await startControl();
    await client.connect();
    markReady(true);
    if (!listenEarly) await startControl();
    const hasResources = Boolean(harness.resources);
    server = new Server({ name: `lcu-${name}-relay`, version: '0.1.0' }, {
      capabilities: hasResources ? { tools: {}, resources: {} } : { tools: {} },
      instructions: client.instructions,
    });
    server.onerror = error => console.error(`${host} MCP relay server error:`, asError(error));
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const extra = typeof harness.extraTools === 'function' ? await harness.extraTools() : [];
      return { tools: [...client.publicTools().map(describeTool), ...extra] };
    });
    if (hasResources) {
      server.setRequestHandler(ListResourcesRequestSchema, async (request, extra) => harness.resources.list(request, extra));
      server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => harness.resources.read(request.params.uri, request, extra));
    }
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name: tool, arguments: args = {} } = request.params;
      if (!MODEL_TOOLS.has(tool)) {
        if (typeof harness.callExtraTool === 'function') {
          const handled = await harness.callExtraTool(tool, args, request, extra);
          if (handled !== undefined) return handled;
        }
        return { isError: true, content: [{ type: 'text', text: `Unknown LCU tool: ${tool}` }] };
      }
      const sessionId = harness.sessionOf(request.params) ?? relay.fallback;
      const turn = await turnOf(sessionId, harness.turnIdOf?.());
      const approvals = new Set();
      turn.calls++;
      inFlight.set(approvals, sessionId);
      harness.onCallStart?.(sessionId, turn);
      let callError;
      let aborted = false;
      try {
        const base = await persistAudioContent(await client.call(tool, args, {
          sessionId, turnId: turn.turnId, toolCallId: randomUUID(), signal: extra.signal,
        }));
        const result = harness.formatResult ? harness.formatResult(sessionId, tool, base) : base;
        const added = [...approvals].map(app => ({ type: 'text', text: hint(app, lcu) }));
        // A session whose first prompt no hook could reach (the relay started later) gets the original
        // instructions with its first call result instead, once. They go first: a harness may save a long result
        // to a file, and the model may read only its beginning.
        const state = stateOf(sessionId);
        const leading = [];
        if (!state.told && client.instructions) {
          state.told = true;
          leading.push({ type: 'text', text: `${INSTRUCTIONS_HEADER}\n\n${client.instructions}` });
        }
        if (!added.length && !leading.length) return result;
        return { ...result, content: [...leading, ...(result.content ?? []), ...added] };
      } catch (error) {
        callError = error;
        aborted = Boolean(extra.signal?.aborted);
        throw error;
      } finally {
        inFlight.delete(approvals);
        turn.calls--;
        await harness.onCallEnd?.(sessionId, { turn, aborted, error: callError });
      }
    });
    server.onclose = () => { void close(); };
    await server.connect(new StdioServerTransport());
  } catch (error) {
    await close();
    throw error;
  }
  // The SDK's stdio transport does not surface stdin EOF, which is how the harness closes the server.
  process.stdin.once('end', () => { void close(); });
  return { server, socketPath, sessions, close, done };
}

/** The parent pid of `pid`, or undefined. */
function parentOf(pid) {
  try {
    const parent = Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)],
      { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    return Number.isInteger(parent) && parent > 1 ? parent : undefined;
  } catch {
    return undefined;
  }
}

/** Send one request to a relay socket; resolves to its result, or rejects. */
function ask(socketPath, request, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('timed out')); }, timeoutMs);
    const done = (error, value) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    socket.on('error', error => done(error));
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', chunk => {
      buffer += decoder.write(chunk);
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline));
        if (response?.ok) done(undefined, response.result ?? {});
        else done(new Error(typeof response?.error === 'string' ? response.error : 'relay refused the hook'));
      } catch (error) {
        done(error);
      }
    });
    socket.on('end', () => done(new Error('relay closed the connection')));
  });
}

/**
 * Hook side: send `request` to the relays of the nearest of the hook's `ancestors` (from `parent` up) that has
 * any, and resolve to their results. A relay that does not answer within `timeoutSeconds` (the harness's hook
 * timeout) minus 2 s is skipped; a socket nobody listens on is removed. Never rejects.
 */
export async function askRelays(request, { directory, parent, ancestors, timeoutSeconds }) {
  let names;
  try {
    if (!statSync(directory).isDirectory()) return [];
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const timeoutMs = (timeoutSeconds - 2) * 1000;
  const results = [];
  for (let pid = parent, depth = 0; pid && depth < ancestors; pid = parentOf(pid), depth++) {
    const sockets = names.filter(name => name.startsWith(`${pid}-`) && name.endsWith('.sock'));
    if (!sockets.length) continue;
    await Promise.all(sockets.map(async name => {
      const socketPath = join(directory, name);
      try {
        results.push(await ask(socketPath, request, timeoutMs));
      } catch (error) {
        // A relay that exited without removing its socket.
        if (['ECONNREFUSED', 'ENOENT'].includes(error?.code)) rmSync(socketPath, { force: true });
      }
    }));
    break;
  }
  return results;
}
