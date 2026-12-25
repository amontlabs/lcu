// Antigravity relay: a stdio MCP server for Google Antigravity (CLI, App, IDE) in front of the original runtime,
// through the shared client. Antigravity writes MCP initialization instructions to disk instead of injecting them
// into the model context, rejects MCP tools marked eager whose input schema has a top-level `oneOf` (which conflicts
// with Antigravity's injected `toolSummary` field), and Antigravity CLI 1.5.11 cancels `elicitation/create` requests
// immediately even though it advertises elicitation support. The original `js` description also carries
// `@oai/cua-repl`'s task-completion section, whose `::browser-complete` directive only the ChatGPT desktop UI
// acts on, so the shared client lists `js` without that exact section (`stripBrowserComplete`). Antigravity's own
// command hooks (`antigravity.mjs --hook`, installed by `lcu setup --agent antigravity`) reach this relay over a
// private Unix socket named for the Antigravity process that runs both: they deliver the original instructions
// once per conversation through `injectSteps` and end turns on `Stop` (while preserving concurrent conversations
// and subagents using Antigravity's per-call `_meta["antigravity.google/conversation_id"]`). Native-app and
// browser-origin approvals are forwarded when the client supports elicitation; when a client that advertises the
// MCP Apps extension (`io.modelcontextprotocol/ui`) cancels or cannot show the prompt, the relay exposes an inline
// approval card (`request_approval`) and an auxiliary-pane management panel (`approved_apps`). On clients without
// MCP Apps (such as the CLI), native-app fallbacks keep the `lcu apps allow <App>` hint and browser-origin fallbacks
// guide adding the exact origin to `LCU_APPROVED_ORIGINS`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  APPROVAL_TIMEOUT_MS,
  isMainModule,
  mergedToolDescriptor,
  nativeAppApprovalOptions,
  nativeApprovalForm,
  nativeAppApprovalResponse,
} from './client.mjs';
import {
  createAntigravityApprovals,
  ORIGIN_TOKEN_PREFIX,
  parseBrowserOriginApproval,
  supportsMcpApps,
} from './antigravity-ui.mjs';
import {
  approvalHint as hookRelayApprovalHint, askRelays, asError, controlDirectory as hookRelayDirectory,
  INSTRUCTIONS_HEADER, launcherOf, runHookRelay, SHUTDOWN_DRAIN_TIMEOUT_MS, UNSHOWN_ANSWER_MS,
} from './hook-relay.mjs';

export { INSTRUCTIONS_HEADER, launcherOf, SHUTDOWN_DRAIN_TIMEOUT_MS };

/** The Antigravity hook events LCU registers, with the default LCU turn end each one means. */
export const HOOK_EVENTS = {
  SessionStart: null,
  PreInvocation: null,
  Stop: 'Stop',
};
/** Seconds Antigravity gives each hook (`timeout` in hooks.json); the hook gives up on the relay a little earlier. */
export const HOOK_TIMEOUTS = { SessionStart: 10, PreInvocation: 30, Stop: 60 };
/** Per-call metadata key Antigravity attaches to `tools/call` naming the active conversation or subagent. */
export const CONVERSATION_ID_META = 'antigravity.google/conversation_id';
/** Ancestors of the hook checked for a relay: `sh -c`, then Antigravity (plus wrappers). */
const HOOK_ANCESTORS = 4;
const APPROVAL_REASON = 'Antigravity could not show the approval prompt';

/**
 * The private directory of relay sockets: `LCU_ANTIGRAVITY_CONTROL_DIR` (tests), else LCU's state or temporary
 * one.
 */
export function controlDirectory(options) {
  return hookRelayDirectory('antigravity', 'LCU_ANTIGRAVITY_CONTROL_DIR', options);
}

/** The tool-result text that replaces an approval prompt Antigravity did not show. `lcu` is the launcher to name. */
export function approvalHint(app, lcu = 'lcu') {
  return hookRelayApprovalHint(app, lcu, APPROVAL_REASON);
}

/** Map Antigravity's Stop `terminationReason` to LCU's upstream turn-end event. */
export function stopEventOf(terminationReason) {
  return terminationReason === undefined || terminationReason === '' || terminationReason === 'NO_TOOL_CALL'
    ? 'Stop' : 'Interrupt';
}

/**
 * Run the relay on stdio. `hostPid` is the Antigravity process that started it, which also runs the hooks.
 * `createClient` (tests) replaces createCuaClient.
 */
export function runAntigravityRelay({
  env = process.env,
  directory = controlDirectory({ env }),
  approvalsOptions = {},
  ...options
} = {}) {
  const lcu = launcherOf(options.command);
  const approvals = createAntigravityApprovals({
    lcu,
    env,
    stateFile: directory ? join(directory, 'approvals.json') : undefined,
    ...approvalsOptions,
  });
  return runHookRelay({
    ...options, env, directory, name: 'antigravity', host: 'Antigravity', approvalReason: APPROVAL_REASON,
    stripBrowserComplete: true,
    hint: (token, launcher) => approvals.formatHint(token, launcher, approvalHint),
    harness: (relay) => {
      const { client, sessions, fallback, stateOf, finish, noteApproval } = relay;
      // Most recently observed conversation id from hooks (used only when `_meta` omits `conversation_id`).
      let current;

      const sessionOf = ({ _meta } = {}) => (typeof _meta?.[CONVERSATION_ID_META] === 'string' && _meta[CONVERSATION_ID_META]
        ? _meta[CONVERSATION_ID_META] : current);

      async function tryClientElicitation(server, requestParams, signal, requireForm) {
        const clientCaps = server?.getClientCapabilities?.();
        const supported = requireForm ? Boolean(clientCaps?.elicitation?.form) : Boolean(clientCaps?.elicitation);
        if (!supported || typeof server?.elicitInput !== 'function') {
          return { handled: false };
        }
        const started = Date.now();
        try {
          const answer = await server.elicitInput(requestParams, { signal, timeout: APPROVAL_TIMEOUT_MS });
          if (signal?.aborted) return { handled: true, answer: { action: 'cancel' } };
          if (answer?.action !== 'accept' && Date.now() - started < UNSHOWN_ANSWER_MS) {
            return { handled: false };
          }
          return { handled: true, answer };
        } catch {
          return signal?.aborted ? { handled: true, answer: { action: 'cancel' } } : { handled: false };
        }
      }

      async function onElicitation(params, { signal }) {
        const server = relay.server;
        const activeSessionId = relay.activeSessionId?.() ?? current ?? fallback;

        // 1. Fulfill any decision already recorded through the MCP App approval card or session grant.
        const preApproved = approvals.consumePreApproved(activeSessionId, params);
        if (preApproved) return preApproved;

        // 2. Native-app approval: prefer native MCP form elicitation when the client actually displays it.
        const approval = nativeAppApprovalOptions(params);
        if (approval) {
          const attempt = await tryClientElicitation(server, nativeApprovalForm(params, approval), signal, true);
          if (attempt.handled) {
            const answer = attempt.answer;
            if (answer?.action === 'accept' && typeof answer.content?.choice === 'string') {
              return nativeAppApprovalResponse(params, answer.content.choice);
            }
            if (answer?.action === 'decline') return { action: 'decline' };
            if (signal?.aborted) return { action: 'cancel' };
          }
          if (supportsMcpApps(server)) {
            const token = approvals.openPending(activeSessionId, params);
            if (token) noteApproval(token);
          } else {
            noteApproval(approval.resource);
          }
          // Cancel, not decline: nothing is decided, so a retry after approving is not refused.
          return { action: 'cancel' };
        }

        // 3. Browser-origin approval: prefer native elicitation, else fall back to MCP App card or origin hint.
        const originReq = parseBrowserOriginApproval(params);
        if (originReq) {
          const attempt = await tryClientElicitation(server, params, signal, false);
          if (attempt.handled) {
            const answer = attempt.answer;
            if (answer?.action === 'accept' || answer?.action === 'decline') {
              return answer;
            }
            if (signal?.aborted) return { action: 'cancel' };
          }
          if (supportsMcpApps(server)) {
            const token = approvals.openPending(activeSessionId, params);
            if (token) noteApproval(token);
          } else {
            noteApproval(`${ORIGIN_TOKEN_PREFIX}${originReq.resource}`);
          }
          return { action: 'cancel' };
        }

        // 4. Other elicitations: forward if supported, else cancel.
        const other = await tryClientElicitation(server, params, signal, false);
        if (other.handled) {
          const answer = other.answer;
          if (answer?.action === 'accept' || answer?.action === 'decline' || answer?.action === 'cancel') {
            return answer;
          }
        }
        return { action: 'cancel' };
      }

      function instructionsFor(state) {
        if (state.told) return {};
        const instructions = client.instructions;
        if (!instructions) return {};
        state.told = true;
        return { systemMessage: instructions };
      }

      /** Answer one hook `{hookEventName, conversationId, invocationNum?, terminationReason?}`: `{systemMessage?}`. */
      async function onHook({ hookEventName: event, conversationId, invocationNum, terminationReason }) {
        if (!Object.hasOwn(HOOK_EVENTS, event) || typeof conversationId !== 'string' || !conversationId) {
          throw new Error('Expected an Antigravity hook event and conversationId');
        }
        if (event === 'SessionStart') {
          current = conversationId;
          return instructionsFor(stateOf(conversationId));
        }
        if (event === 'PreInvocation') {
          const early = current === undefined ? sessions.get(fallback) : undefined;
          if (early) {
            // Mid-turn continuation of a call that ran under the fallback session: keep `fallback` adoptable by Stop.
            if (invocationNum > 0) return early.told ? {} : instructionsFor(early);
            current = conversationId;
            if (early.told) stateOf(conversationId).told = true;
            if (early.active) await finish(fallback, early.active.calls > 0 ? 'Interrupt' : 'Stop').catch(() => {});
          }
          current = conversationId;
          const state = stateOf(conversationId);
          // `invocationNum === 0` marks the start of a new user turn; if a previous turn ended without firing Stop,
          // close it here. Mid-turn continuations (`invocationNum > 0`) stay inside the same open turn.
          if ((invocationNum === undefined || invocationNum === 0) && state.active) {
            await finish(conversationId, state.active.calls > 0 ? 'Interrupt' : 'Stop').catch(() => {});
          }
          return instructionsFor(state);
        }
        // Stop
        const stopEvent = stopEventOf(terminationReason);
        approvals.clearSession(conversationId);
        if (current === undefined && sessions.has(fallback) && !sessions.has(conversationId)) {
          current = conversationId;
          if (sessions.get(fallback).told) stateOf(conversationId).told = true;
          await finish(fallback, stopEvent);
          return {};
        }
        if (!sessions.has(conversationId)) return {};
        await finish(conversationId, stopEvent);
        return {};
      }

      return {
        onHook,
        onElicitation,
        describeTool: mergedToolDescriptor,
        extraTools: () => approvals.tools(relay.server),
        callExtraTool: (tool, args, request) =>
          approvals.callTool(tool, args, sessionOf(request.params) ?? relay.fallback, relay.server),
        resources: {
          list: () => approvals.listResources(),
          read: (uri) => approvals.readResource(uri),
        },
        // The conversation or subagent Antigravity names on the call, else the one hooks last reported.
        sessionOf,
      };
    },
  });
}

/**
 * Antigravity command hook: tell the relays of the Antigravity process that runs this hook about `hookEventName`,
 * and print `injectSteps` for `SessionStart`/`PreInvocation` when the relay returns original instructions.
 * Always writes valid JSON (`{}` when there is nothing to inject) and exits 0 so Antigravity is never blocked.
 */
export async function runAntigravityHook({
  stdin = readFileSync(0, 'utf8'), env = process.env, directory = controlDirectory({ env }),
  parent = process.ppid, write = text => process.stdout.write(text),
} = {}) {
  let input;
  try {
    input = JSON.parse(stdin);
  } catch {
    write('{}');
    return;
  }
  const event = input?.hookEventName;
  const conversationId = input?.conversationId;
  if (!Object.hasOwn(HOOK_EVENTS, event) || typeof conversationId !== 'string' || !conversationId) {
    write('{}');
    return;
  }
  const payload = {
    hookEventName: event,
    conversationId,
    ...(typeof input.invocationNum === 'number' ? { invocationNum: input.invocationNum } : {}),
    ...(typeof input.terminationReason === 'string' ? { terminationReason: input.terminationReason } : {}),
  };
  const results = await askRelays(payload,
    { directory, parent, ancestors: HOOK_ANCESTORS, timeoutSeconds: HOOK_TIMEOUTS[event] });
  const unique = [...new Set(results.map(result => result.systemMessage)
    .filter(message => typeof message === 'string' && message))];
  if ((event === 'SessionStart' || event === 'PreInvocation') && unique.length) {
    write(JSON.stringify({
      injectSteps: unique.map(text => ({ systemMessage: { systemMessage: text } })),
    }));
    return;
  }
  write('{}');
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--hook') {
    await runAntigravityHook().catch(() => process.stdout.write('{}'));
    return;
  }
  if (!argv.length) throw new Error('Usage: antigravity.mjs ORIGINAL_MCP_COMMAND [ARG ...] | antigravity.mjs --hook');
  await runAntigravityRelay({ command: argv });
}

if (isMainModule(import.meta.url)) {
  main().catch(error => {
    console.error('Antigravity MCP relay failed:', asError(error));
    process.exit(1);
  });
}
