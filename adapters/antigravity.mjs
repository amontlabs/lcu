// Antigravity relay: a stdio MCP server for Google Antigravity (CLI, App, IDE) in front of the original runtime,
// through the shared client. Antigravity writes MCP initialization instructions to disk instead of injecting them
// into the model context, rejects eager tools whose input schema has a top-level `oneOf` (which conflicts with
// Antigravity's injected `toolSummary` field), lacks ChatGPT/Codex's assistant commentary channel (so the original
// `js` description's `::browser-complete` completion directive leaks into chat and causes premature `NO_TOOL_CALL`
// turn ends right before `read_file` on offloaded screenshots/output), and Antigravity CLI 1.5.11 cancels
// `elicitation/create` requests immediately even though it advertises elicitation support. Antigravity's own command
// hooks (`antigravity.mjs --hook`, installed by `lcu setup --agent antigravity`) reach this relay over a private
// Unix socket named for the Antigravity process that runs both: they deliver the original instructions once per
// conversation through `injectSteps` and end turns on `Stop` (while preserving concurrent conversations and
// subagents using Antigravity's per-call `_meta["antigravity.google/conversation_id"]`). Native-app approvals are
// forwarded as a form when the client advertises form elicitation; when the client cancels or cannot show the
// prompt, the call result tells the model to run `lcu apps allow <App>` itself (Touch ID or password, lasting until
// revoked) and to offer `lcu apps revoke <App>` when its task is done.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import {
  APPROVAL_TIMEOUT_MS,
  isMainModule,
  launchedRelease,
  mergedToolDescriptor,
  nativeAppApprovalOptions,
  nativeApprovalForm,
  nativeAppApprovalResponse,
} from './client.mjs';
import {
  approvalHint as hookRelayApprovalHint, askRelays, asError, controlDirectory as hookRelayDirectory,
  INSTRUCTIONS_HEADER, launcherOf, runHookRelay, SHUTDOWN_DRAIN_TIMEOUT_MS,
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
const BROWSER_COMPLETE_MARKER = '::browser-complete';
const TASK_COMPLETION_FILES = ['task-completion.md', 'task-completion-dot.md'];
const CUA_REPL_INSTRUCTIONS = ['cua_node', 'lib', 'node_modules', '@oai', 'cua-repl', 'instructions'];
const MAX_TASK_COMPLETION_BYTES = 64 * 1024;
const MARKDOWN_HEADING = /^#{1,6}\s/;
const ACTIVITY_BLOCK_START = /\bbrowser activity\b/i;
const ACTIVITY_COMPLETION_REF = /\bcompletion commentary\b/i;

/**
 * Read the selected app's `@oai/cua-repl` task-completion instruction files when they carry `::browser-complete`.
 * Matching those exact files removes the ChatGPT/Codex UI commentary directive cleanly without copying upstream prose.
 */
export function selectedTaskCompletionSections(argv, { cwd, env = process.env } = {}) {
  const root = launchedRelease(argv, cwd, env?.PATH);
  if (!root) return [];
  try {
    const descriptor = JSON.parse(readFileSync(join(root, 'installation.json'), 'utf8'));
    const platform = descriptor?.platform ?? 'linux';
    if ((platform !== 'darwin' && platform !== 'linux') ||
        typeof descriptor.app !== 'string' || !isAbsolute(descriptor.app)) {
      return [];
    }
    const app = realpathSync(descriptor.app);
    if (app !== realpathSync(join(root, 'app'))) return [];
    const prefix = app.endsWith(sep) ? app : `${app}${sep}`;
    const resources = join(app, ...(platform === 'darwin' ? ['Contents', 'Resources'] : ['resources']));
    const directory = join(resources, ...CUA_REPL_INSTRUCTIONS);
    const sections = [];
    for (const file of TASK_COMPLETION_FILES) {
      try {
        const candidate = realpathSync(join(directory, file));
        if (!candidate.startsWith(prefix)) continue;
        const stat = statSync(candidate);
        if (!stat.isFile() || stat.size > MAX_TASK_COMPLETION_BYTES) continue;
        const text = readFileSync(candidate, 'utf8').trimEnd();
        if (text.includes(BROWSER_COMPLETE_MARKER)) sections.push(text);
      } catch {
        // Absent or unreadable; fall through to any other file or structural stripping.
      }
    }
    return sections.sort((a, b) => b.length - a.length);
  } catch {
    return [];
  }
}

function removeExactSection(description, section) {
  if (!section || !section.includes(BROWSER_COMPLETE_MARKER)) return description;
  if (description === section) return '';
  if (description.endsWith(`\n\n${section}`)) return description.slice(0, -(section.length + 2));
  if (description.startsWith(`${section}\n\n`)) return description.slice(section.length + 2);
  const middle = `\n\n${section}\n\n`;
  const index = description.indexOf(middle);
  return index >= 0 ? `${description.slice(0, index)}\n\n${description.slice(index + middle.length)}` : description;
}

function paragraphHeadingFlags(paragraphs) {
  let fence;
  return paragraphs.map(paragraph => {
    const heading = !fence && MARKDOWN_HEADING.test(paragraph);
    for (const line of paragraph.split(/\r?\n/)) {
      const match = /^(`{3,}|~{3,})/.exec(line);
      if (!match) continue;
      if (!fence) fence = match[1];
      else if (match[1][0] === fence[0] && match[1].length >= fence.length && !line.slice(match[1].length).trim()) {
        fence = undefined;
      }
    }
    return heading;
  });
}

function stripBrowserComplete(description, sections = []) {
  let next = description;
  for (const section of sections) {
    const trimmed = typeof section === 'string' ? section.trimEnd() : '';
    let updated;
    while ((updated = removeExactSection(next, trimmed)) !== next) next = updated;
  }
  while (next.includes(BROWSER_COMPLETE_MARKER)) {
    const paragraphs = next.split('\n\n');
    const markerIndex = paragraphs.findIndex(paragraph => paragraph.includes(BROWSER_COMPLETE_MARKER));
    if (markerIndex < 0) break;
    const isHeading = paragraphHeadingFlags(paragraphs);
    let start = -1;
    for (let i = markerIndex; i >= 0; i--) {
      if (i < markerIndex && isHeading[i]) break;
      if (ACTIVITY_BLOCK_START.test(paragraphs[i]) && ACTIVITY_COMPLETION_REF.test(paragraphs[i])) {
        start = i;
      }
    }
    if (start >= 0) {
      let end = markerIndex + 1;
      while (end < paragraphs.length && !isHeading[end]) end++;
      paragraphs.splice(start, end - start);
    } else {
      paragraphs.splice(markerIndex, 1);
    }
    next = paragraphs.join('\n\n');
  }
  return next.trim() ? next : description;
}

/**
 * The descriptor Antigravity gets for an original public tool: merges top-level `oneOf`/`anyOf` input schemas
 * (`mergedToolDescriptor`) and removes the ChatGPT/Codex UI `::browser-complete` completion-commentary section
 * from `js.description`. Exact `taskCompletionSections` from the selected app are stripped first; if the marker
 * still remains (e.g. a wrapped command or bundled instructions), the enclosing browser-activity commentary block
 * (or only the marker paragraph when unanchored) is dropped. Never returns an empty description.
 */
export function antigravityToolDescriptor(tool, { taskCompletionSections = [] } = {}) {
  const merged = mergedToolDescriptor(tool);
  if (merged.name !== 'js' || typeof merged.description !== 'string' ||
      !merged.description.includes(BROWSER_COMPLETE_MARKER)) {
    return merged;
  }
  const description = stripBrowserComplete(merged.description, taskCompletionSections);
  return description === merged.description ? merged : { ...merged, description };
}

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
export function runAntigravityRelay({ env = process.env, directory = controlDirectory({ env }), ...options } = {}) {
  return runHookRelay({
    ...options, env, directory, name: 'antigravity', host: 'Antigravity', approvalReason: APPROVAL_REASON,
    harness: (relay) => {
      const { client, sessions, fallback, stateOf, finish, noteApproval } = relay;
      // Most recently observed conversation id from hooks (used only when `_meta` omits `conversation_id`).
      let current;

      async function onElicitation(params, { signal }) {
        const approval = nativeAppApprovalOptions(params);
        const server = relay.server;
        const clientCaps = server?.getClientCapabilities?.();
        if (approval) {
          if (clientCaps?.elicitation?.form) {
            try {
              const answer = await server.elicitInput(nativeApprovalForm(params, approval), {
                signal, timeout: APPROVAL_TIMEOUT_MS,
              });
              if (answer?.action === 'accept' && typeof answer.content?.choice === 'string') {
                return nativeAppApprovalResponse(params, answer.content.choice);
              }
              if (answer?.action === 'decline') return { action: 'decline' };
            } catch {
              // Fall through to cancel + approvalHint when the surface cannot answer elicitation.
            }
          }
          noteApproval(approval.resource);
          // Cancel, not decline: nothing is decided, so a retry after `lcu apps allow` is not refused.
          return { action: 'cancel' };
        }
        if (clientCaps?.elicitation) {
          try {
            const answer = await server.elicitInput(params, { signal, timeout: APPROVAL_TIMEOUT_MS });
            if (answer?.action === 'accept' || answer?.action === 'decline' || answer?.action === 'cancel') {
              return answer;
            }
          } catch {
            // Fall through to cancel.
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
        describeTool: tool => {
          if (tool.name !== 'js' || typeof tool.description !== 'string' ||
              !tool.description.includes(BROWSER_COMPLETE_MARKER)) {
            return mergedToolDescriptor(tool);
          }
          return antigravityToolDescriptor(tool, {
            taskCompletionSections: selectedTaskCompletionSections(options.command, { cwd: options.cwd, env }),
          });
        },
        // The conversation or subagent Antigravity names on the call, else the one hooks last reported.
        sessionOf: ({ _meta }) => (typeof _meta?.[CONVERSATION_ID_META] === 'string' && _meta[CONVERSATION_ID_META]
          ? _meta[CONVERSATION_ID_META] : current),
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
