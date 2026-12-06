// `lcu mcp`: the stdio MCP server to register with any MCP client LCU has no adapter for (Amp, for one). It is the
// hook relay without hooks, in front of the original server that bare `lcu` starts:
// - It lists the original `js` and `js_reset` with any top-level oneOf/anyOf merged, which many clients reject, and
//   puts the original instructions before the first call result, since many clients ignore server instructions.
// - A native-app approval is shown as a form of the original request's choices when the client supports form
//   elicitation. Otherwise the request is cancelled and the call result tells the model what to do: on macOS, run
//   `lcu apps allow <App>` (Touch ID or password), retry, and offer `lcu apps revoke <App>` afterwards.
// - With no hooks, nothing reports turn ends: by default each connection is one LCU turn, interrupted when the client
//   disconnects or the relay is stopped. Setting `LCU_IDLE_END_MS` to a positive millisecond duration opts in to
//   ending an idle turn with `Stop` once that much time passes with no tool call in flight.
import { mergedToolDescriptor } from './client.mjs';
import { approvalHint, elicitThroughClient, runHookRelay } from './hook-relay.mjs';

const APPROVAL_REASON = 'this MCP client could not show the approval prompt';
/** Maximum delay Node's `setTimeout` accepts without overflowing its signed 32-bit duration. */
export const MAX_IDLE_END_MS = 2 ** 31 - 1;
const IDLE_RETRY_DELAY_MS = 2_000;
const MAX_IDLE_RETRIES = 3;

/**
 * Parse opt-in `LCU_IDLE_END_MS` (milliseconds of inactivity after the last call before ending an idle turn with
 * `Stop`). Unset, empty or `0` return 0 (disabled). Values >= 1 are floored and clamped to `MAX_IDLE_END_MS`;
 * invalid, negative, non-finite or sub-1 ms values return 0 and call `warn` when provided.
 */
export function parseIdleEndMs(env = process.env, { warn } = {}) {
  const raw = env?.LCU_IDLE_END_MS;
  if (raw === undefined || raw === null) return 0;
  const text = (typeof raw === 'string' ? raw : String(raw)).trim();
  if (!text) return 0;
  const parsed = Number(text);
  if (parsed === 0 && !text.startsWith('-')) return 0;
  if (!Number.isFinite(parsed) || parsed < 1) {
    warn?.(`LCU: ignoring invalid LCU_IDLE_END_MS=${JSON.stringify(text)}; expected 0 or a number of milliseconds >= 1.`);
    return 0;
  }
  return Math.min(Math.floor(parsed), MAX_IDLE_END_MS);
}

/** The call-result text that replaces an approval prompt the client did not show, for `platform`. */
export function mcpApprovalHint(app, lcu = 'lcu', platform = process.platform) {
  // Only macOS has `lcu apps`; Windows approvals need a client that can show the prompt.
  if (platform === 'darwin') return approvalHint(app, lcu, APPROVAL_REASON);
  return `LCU: Computer Use needs the person's approval to control ${app}, and ${APPROVAL_REASON}. ` +
    'On this platform LCU can only ask through a client that shows MCP form elicitation, or a harness that ' +
    '`lcu setup --agent` registers. Tell the person, and do not retry.';
}

/**
 * Run the relay on stdio in front of `command` (the bare `lcu` server). `createClient` (tests) replaces
 * createCuaClient; `idleRetryDelayMs` (tests) overrides the base backoff between failed idle-end retries.
 */
export function runMcpRelay({
  platform = process.platform, env = process.env, idleRetryDelayMs = IDLE_RETRY_DELAY_MS, ...options
}) {
  const idleEndMs = parseIdleEndMs(env, { warn: message => console.error(message) });
  const idleTimers = new Map();
  let closed = false;
  const clearIdleTimer = (sessionId) => {
    const existing = idleTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      idleTimers.delete(sessionId);
    }
  };
  const clearAllIdleTimers = () => {
    closed = true;
    for (const timer of idleTimers.values()) clearTimeout(timer);
    idleTimers.clear();
  };
  return runHookRelay({
    ...options, env, name: 'mcp', host: 'MCP client',
    hint: (app, lcu) => mcpApprovalHint(app, lcu, platform),
    harness: relay => {
      const scheduleIdleFinish = (sessionId, delayMs, attempt = 0) => {
        if (closed) return;
        clearIdleTimer(sessionId);
        const timer = setTimeout(async () => {
          if (idleTimers.get(sessionId) === timer) idleTimers.delete(sessionId);
          if (closed) return;
          const current = relay.sessions.get(sessionId);
          if (current?.active?.calls > 0) return;
          if (!current?.active && !current?.pending) return;
          try {
            // Send `Stop` (normal completion of an idle turn); `Interrupt` is reserved for disconnect/shutdown.
            await relay.finish(sessionId, 'Stop');
          } catch {}
          if (closed) return;
          const after = relay.sessions.get(sessionId);
          if (after?.pending && !after.active && attempt < MAX_IDLE_RETRIES) {
            scheduleIdleFinish(sessionId, Math.min(idleRetryDelayMs * (attempt + 1), MAX_IDLE_END_MS), attempt + 1);
          }
        }, delayMs);
        timer.unref?.();
        idleTimers.set(sessionId, timer);
      };
      return {
        sessionOf: () => undefined,
        describeTool: mergedToolDescriptor,
        onCallStart: (sessionId) => clearIdleTimer(sessionId),
        onCallEnd: (sessionId) => {
          if (closed || idleEndMs <= 0) return;
          const state = relay.sessions.get(sessionId);
          if (state?.active && state.active.calls === 0) {
            scheduleIdleFinish(sessionId, idleEndMs, 0);
          }
        },
        onClose: clearAllIdleTimers,
        onElicitation: (params, extra) => elicitThroughClient(relay, params, extra),
      };
    },
  });
}

/** Serve until the client disconnects or a signal stops the relay, then exit. */
export async function serve(command, { cwd = process.cwd(), env = process.env } = {}) {
  const relay = await runMcpRelay({ command, cwd, env });
  // SIGINT too: Ctrl-C in a terminal client reaches its whole process group.
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(signal, () => { void relay.close(); });
  await relay.done;
  process.exit(0);
}

