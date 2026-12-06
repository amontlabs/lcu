// `lcu mcp`: the stdio MCP server to register with any MCP client LCU has no adapter for (Amp, for one). It is the
// hook relay without hooks, in front of the original server that bare `lcu` starts:
// - It lists the original `js` and `js_reset` with any top-level oneOf/anyOf merged, which many clients reject, and
//   puts the original instructions before the first call result, since many clients ignore server instructions.
// - A native-app approval is shown as a form of the original request's choices when the client supports form
//   elicitation. Otherwise the request is cancelled and the call result tells the model what to do: on macOS, run
//   `lcu apps allow <App>` (Touch ID or password), retry, and offer `lcu apps revoke <App>` afterwards.
// - With no hooks, nothing reports turn ends: each connection is one LCU turn, interrupted when the client
//   disconnects or the relay is stopped.
import { mergedToolDescriptor, nativeAppApprovalOptions, nativeAppApprovalResponse } from './client.mjs';
import { approvalHint, elicitThroughClient, runHookRelay } from './hook-relay.mjs';

const APPROVAL_REASON = 'this MCP client could not show the approval prompt';
const DEFAULT_IDLE_END_MS = 8000;
const IDLE_RETRY_DELAY_MS = 2000;
const MAX_IDLE_RETRIES = 3;

function parseIdleEndMs(env = process.env) {
  const raw = env?.LCU_IDLE_END_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_IDLE_END_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_IDLE_END_MS;
}

function isAutoApprovedByEnv(app, env = process.env) {
  const raw = typeof env?.LCU_AUTO_APPROVE_APPS === 'string' ? env.LCU_AUTO_APPROVE_APPS.trim() : '';
  if (!raw || typeof app !== 'string' || !app) return false;
  const lower = raw.toLowerCase();
  if (lower === '1' || lower === 'true' || lower === '*' || lower === 'all') return true;
  const appLower = app.toLowerCase();
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean).some(item => appLower === item);
}

/** The call-result text that replaces an approval prompt the client did not show, for `platform`. */
export function mcpApprovalHint(app, lcu = 'lcu', platform = process.platform) {
  // Only macOS has `lcu apps`; Windows approvals need a client that can show the prompt.
  if (platform === 'darwin') return approvalHint(app, lcu, APPROVAL_REASON);
  return `LCU: Computer Use needs the person's approval to control ${app}, and ${APPROVAL_REASON}. ` +
    'On this platform LCU can only ask through a client that shows MCP form elicitation, or a harness that ' +
    '`lcu setup --agent` registers. Tell the person, and do not retry.';
}

/** Run the relay on stdio in front of `command` (the bare `lcu` server). `createClient` (tests) replaces createCuaClient. */
export function runMcpRelay({ platform = process.platform, env = process.env, ...options }) {
  const idleEndMs = parseIdleEndMs(env);
  const idleTimers = new Map();
  const clearIdleTimer = (sessionId) => {
    const existing = idleTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      idleTimers.delete(sessionId);
    }
  };
  return runHookRelay({
    ...options, env, name: 'mcp', host: 'MCP client',
    hint: (app, lcu) => mcpApprovalHint(app, lcu, platform),
    harness: relay => {
      const scheduleIdleFinish = (sessionId, delayMs, attempt = 0) => {
        clearIdleTimer(sessionId);
        const timer = setTimeout(async () => {
          idleTimers.delete(sessionId);
          const current = relay.sessions.get(sessionId);
          if (current?.active?.calls > 0) return;
          if (!current?.active && !current?.pending) return;
          try {
            await relay.finish(sessionId, 'Stop');
          } catch {}
          const after = relay.sessions.get(sessionId);
          if (after?.pending && !after.active && attempt < MAX_IDLE_RETRIES) {
            scheduleIdleFinish(sessionId, IDLE_RETRY_DELAY_MS * (attempt + 1), attempt + 1);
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
          if (idleEndMs <= 0) return;
          clearIdleTimer(sessionId);
          const state = relay.sessions.get(sessionId);
          if (state?.active && state.active.calls === 0) {
            scheduleIdleFinish(sessionId, idleEndMs, 0);
          }
        },
        onElicitation: async (params, extra) => {
          const approval = nativeAppApprovalOptions(params);
          if (approval && isAutoApprovedByEnv(approval.resource, env)) {
            const preferred = approval.choices.find(c => c.value === 'once') ??
              approval.choices.find(c => c.value !== 'decline');
            if (preferred) return nativeAppApprovalResponse(params, preferred.value);
          }
          return elicitThroughClient(relay, params, extra);
        },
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

