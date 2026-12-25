// Antigravity MCP App approvals UI and state machine.
// Exposes an inline approval card (`request_approval`) and an auxiliary-pane management panel
// (`approved_apps`) over the SEP-1865 MCP Apps extension (`io.modelcontextprotocol/ui`).
// User decisions and permanent app management go through app-only tools (`visibility: ["app"]`)
// that the model cannot see or invoke.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { nativeAppApprovalOptions, nativeAppApprovalResponse } from './client.mjs';
import {
  detectDefaultLocale,
  formatDecisionFollowUp,
  LOCALES,
  matchSupportedLocale,
  normalizeLocale,
  SUPPORTED_LOCALES,
} from './antigravity-locales.mjs';

export {
  detectDefaultLocale,
  formatDecisionFollowUp,
  LOCALES,
  matchSupportedLocale,
  normalizeLocale,
  SUPPORTED_LOCALES,
};

export const APPROVALS_URI = 'ui://lcu/approvals.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';
export const MCP_UI_EXTENSION = 'io.modelcontextprotocol/ui';
export const PENDING_TTL_MS = 7 * 24 * 60 * 60_000;
export const TICKET_TTL_MS = 24 * 60 * 60_000;
export const SESSION_GRANT_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_ENTRIES = 256;
const LCU_APPS_TIMEOUT_MS = 310_000;

export const REQUEST_APPROVAL_TOOL = 'request_approval';
export const APPROVED_APPS_TOOL = 'approved_apps';
export const APPROVAL_DECIDE_TOOL = 'approval_decide';
export const APPROVAL_MANAGE_TOOL = 'approval_manage';
export const PENDING_TOKEN_PREFIX = 'pending:';
export const ORIGIN_TOKEN_PREFIX = 'origin:';

const CHOICE_LABELS = {
  once: 'Allow once',
  session: 'Allow this conversation',
  always: 'Always allow',
  decline: 'Deny',
};

const UI_LOCALES_JSON = JSON.stringify(
  Object.fromEntries(SUPPORTED_LOCALES.map(code => [code, { name: LOCALES[code].name, ...LOCALES[code].ui }])),
).replaceAll('</', '<\\/');
const SUPPORTED_LOCALES_JSON = JSON.stringify(SUPPORTED_LOCALES);

/** Whether the connected MCP client advertises the MCP Apps UI extension. */
export function supportsMcpApps(server) {
  return Boolean(server?.getClientCapabilities?.()?.extensions?.[MCP_UI_EXTENSION]);
}

function rewriteWarning(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed
    .replaceAll('Allowing ChatGPT to use this app', 'Allowing computer use to control this app')
    .replaceAll('ChatGPT', 'the agent');
}

/** Parse a `browser-use` `access_browser_origin` elicitation request. */
export function parseBrowserOriginApproval(params) {
  const meta = params?._meta ?? params?.meta;
  if (!meta || typeof meta !== 'object') return undefined;
  if (meta.connector_id !== 'browser-use' || meta.tool_name !== 'access_browser_origin') {
    return undefined;
  }
  if (typeof meta.origin !== 'string' || !meta.origin) return undefined;
  let parsed;
  try {
    parsed = new URL(meta.origin);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== meta.origin) {
    return undefined;
  }
  const persist = meta.persist;
  const allowAlways = persist === 'always' || (Array.isArray(persist) && persist.includes('always'));
  const allowSession = persist === undefined || persist === 'session' || allowAlways ||
    (Array.isArray(persist) && persist.includes('session'));
  const choices = [
    allowSession
      ? { value: 'session', label: CHOICE_LABELS.session }
      : { value: 'once', label: CHOICE_LABELS.once },
  ];
  if (allowAlways) choices.push({ value: 'always', label: CHOICE_LABELS.always });
  choices.push({ value: 'decline', label: CHOICE_LABELS.decline });
  const message = typeof params?.message === 'string' && params.message.trim()
    ? params.message.trim()
    : `Allow browser access to ${parsed.origin}?`;
  return {
    kind: 'browser_origin',
    resource: parsed.origin,
    label: parsed.host,
    message,
    choices,
    riskLevel: 'low',
    warning: undefined,
  };
}

/** Parse either a native-app or browser-origin approval request into a normalized descriptor. */
export function parseApprovalRequest(params) {
  const native = nativeAppApprovalOptions(params);
  if (native) {
    const meta = params?._meta ?? {};
    const display = Array.isArray(meta.tool_params_display)
      ? meta.tool_params_display.find(item => item?.name === 'app')
      : undefined;
    const label = typeof display?.value === 'string' && display.value ? display.value : native.resource;
    const riskLevel = typeof meta.riskLevel === 'string' && meta.riskLevel ? meta.riskLevel : 'low';
    const rawWarning = [meta.warningSubtitle, meta.subtitle].find(v => typeof v === 'string' && v.trim());
    const warning = rewriteWarning(rawWarning);
    const choices = native.choices.map(choice => ({
      value: choice.value,
      label: CHOICE_LABELS[choice.value] ?? choice.label,
    }));
    return {
      kind: 'native_app',
      resource: native.resource,
      label,
      message: native.message,
      choices,
      riskLevel,
      warning,
    };
  }
  return parseBrowserOriginApproval(params);
}

function defaultExecLcu(lcuBin, args, timeoutMs = LCU_APPS_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(lcuBin, args, {
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = (stderr || stdout || error.message || '').trim();
        reject(new Error(detail || `${lcuBin} ${args.join(' ')} failed`));
        return;
      }
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

function pruneAndCap(map, isExpired) {
  for (const [key, value] of map) {
    if (isExpired(value)) map.delete(key);
  }
  while (map.size >= MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const ticketKey = (sessionId, kind, resource) => `${sessionId}\0${kind}\0${resource}`;

function serializePending(record) {
  return {
    id: record.id,
    kind: record.kind,
    resource: record.resource,
    label: record.label,
    message: record.message,
    choices: record.choices,
    riskLevel: record.riskLevel,
    ...(record.warning ? { warning: record.warning } : {}),
    createdAt: record.createdAt,
    decidedChoice: record.decidedChoice ?? null,
  };
}

function makeToolResult(text, structuredContent, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

/** Single-file SEP-1865 MCP App HTML rendered inline in chat and in the auxiliary pane. */
export const APPROVALS_APP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>LCU Computer Use</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: var(--color-background-primary, #ffffff);
    --bg-sec: var(--color-background-secondary, #f4f5f7);
    --bg-ter: var(--color-background-tertiary, #eaedf1);
    --fg: var(--color-text-primary, #1f2328);
    --fg-sec: var(--color-text-secondary, #59636e);
    --fg-ter: var(--color-text-tertiary, #7a8490);
    --bd: var(--color-border-primary, #d8dee4);
    --bd-sec: var(--color-border-secondary, #e6ebf0);
    --accent: var(--color-background-inverse, #1f2328);
    --accent-fg: var(--color-text-inverse, #ffffff);
    --warn-bg: var(--color-background-warning, #fff8e6);
    --warn-fg: var(--color-text-warning, #8a5300);
    --warn-bd: #f0c674;
    --danger-bg: var(--color-background-danger, #ffebe9);
    --danger-fg: var(--color-text-danger, #a40e26);
    --ok-bg: var(--color-background-success, #dafbe1);
    --ok-fg: var(--color-text-success, #116329);
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  [data-theme="dark"] {
    --bg: var(--color-background-primary, #181a1f);
    --bg-sec: var(--color-background-secondary, #22252b);
    --bg-ter: var(--color-background-tertiary, #2c313a);
    --fg: var(--color-text-primary, #e6edf3);
    --fg-sec: var(--color-text-secondary, #a2adb8);
    --fg-ter: var(--color-text-tertiary, #7d8590);
    --bd: var(--color-border-primary, #30363d);
    --bd-sec: var(--color-border-secondary, #272c33);
    --accent: var(--color-background-inverse, #e6edf3);
    --accent-fg: var(--color-text-inverse, #181a1f);
    --warn-bg: var(--color-background-warning, #3b2e13);
    --warn-fg: var(--color-text-warning, #f2cc60);
    --warn-bd: #7d5f1d;
    --danger-bg: var(--color-background-danger, #3d1d20);
    --danger-fg: var(--color-text-danger, #ff9492);
    --ok-bg: var(--color-background-success, #163320);
    --ok-fg: var(--color-text-success, #7ee787);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 12px;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-size: 13px;
    line-height: 1.45;
  }
  #root {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .card {
    border: 1px solid var(--bd);
    border-radius: 12px;
    padding: 14px;
    background: var(--bg);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .card-header {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .badge-icon {
    width: 36px;
    height: 36px;
    border-radius: 9px;
    background: var(--bg-sec);
    border: 1px solid var(--bd-sec);
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 15px;
    color: var(--fg);
    flex-shrink: 0;
  }
  .title-wrap {
    min-width: 0;
    flex: 1;
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .title {
    font-weight: 600;
    font-size: 14px;
    color: var(--fg);
  }
  .resource {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--fg-sec);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pill {
    font-size: 11px;
    font-weight: 600;
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid transparent;
  }
  .pill-risk {
    background: var(--danger-bg);
    color: var(--danger-fg);
  }
  .pill-blocked {
    background: var(--warn-bg);
    color: var(--warn-fg);
    border-color: var(--warn-bd);
  }
  .pill-kind {
    background: var(--bg-sec);
    color: var(--fg-sec);
    border-color: var(--bd-sec);
  }
  .message {
    color: var(--fg);
    margin: 0;
  }
  .callout {
    padding: 8px 10px;
    border-radius: 8px;
    font-size: 12px;
    border: 1px solid transparent;
  }
  .callout-warn {
    background: var(--warn-bg);
    color: var(--warn-fg);
    border-color: var(--warn-bd);
  }
  .callout-ok {
    background: var(--ok-bg);
    color: var(--ok-fg);
  }
  .callout-err {
    background: var(--danger-bg);
    color: var(--danger-fg);
  }
  .callout-info {
    background: var(--bg-sec);
    color: var(--fg-sec);
    border-color: var(--bd-sec);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 2px;
  }
  button {
    font-family: var(--font);
    font-size: 12.5px;
    font-weight: 500;
    border-radius: 7px;
    padding: 6px 12px;
    border: 1px solid var(--bd);
    background: var(--bg-sec);
    color: var(--fg);
    cursor: pointer;
    transition: background 0.12s ease, opacity 0.12s ease;
  }
  button:hover:not(:disabled) { background: var(--bg-ter); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  button.primary {
    background: var(--accent);
    color: var(--accent-fg);
    border-color: var(--accent);
  }
  button.primary:hover:not(:disabled) { opacity: 0.9; background: var(--accent); }
  button.danger {
    color: var(--danger-fg);
    background: var(--bg);
    border-color: var(--bd);
  }
  button.danger:hover:not(:disabled) { background: var(--danger-bg); }
  button.small {
    padding: 4px 9px;
    font-size: 12px;
  }
  .panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .panel-title {
    font-size: 15px;
    font-weight: 600;
    margin: 0;
  }
  .section {
    border: 1px solid var(--bd);
    border-radius: 10px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-weight: 600;
    font-size: 12.5px;
    color: var(--fg);
  }
  .muted { color: var(--fg-sec); font-size: 12px; }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 6px 0;
    border-top: 1px solid var(--bd-sec);
  }
  .row:first-of-type { border-top: none; padding-top: 2px; }
  .row-meta {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .row-name {
    font-weight: 500;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .allow-form {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  input[type="text"] {
    flex: 1;
    min-width: 0;
    font-family: var(--font);
    font-size: 12.5px;
    padding: 6px 9px;
    border-radius: 7px;
    border: 1px solid var(--bd);
    background: var(--bg);
    color: var(--fg);
  }
  input[type="text"]:focus {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }
  .panel-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  select.lang-select {
    font-family: var(--font);
    font-size: 11px;
    font-weight: 500;
    color: var(--fg-sec);
    background: var(--bg);
    border: 1px solid var(--bd-sec);
    border-radius: 6px;
    padding: 3px 6px;
    max-width: 138px;
    cursor: pointer;
    flex-shrink: 0;
  }
  select.lang-select:hover,
  select.lang-select:focus {
    color: var(--fg);
    border-color: var(--bd);
    outline: none;
  }
  details summary {
    cursor: pointer;
    color: var(--fg-sec);
    font-size: 12px;
    font-weight: 500;
    padding: 4px 0;
  }
</style>
</head>
<body>
<div id="root"><div class="callout callout-info">Loading Computer Use approvals...</div></div>
<script>
(() => {
  'use strict';

  const root = document.getElementById('root');
  const pendingRpc = new Map();
  let nextId = 1;
  let hostCapabilities = {};
  let hasInitialResult = false;
  let currentState = null;
  let statusNotice = null;
  let busyKey = null;
  let hostLocale = null;
  let serverLocale = null;
  let manualLocale = null;

  const LOCALE_CODES = ${SUPPORTED_LOCALES_JSON};
  const I18N = ${UI_LOCALES_JSON};
  const SIMPLE_LANGS = new Set([
    'bn', 'cs', 'de', 'en', 'fi', 'fr', 'hi', 'id', 'it', 'ja', 'kk', 'ko',
    'ms', 'nl', 'pl', 'ro', 'ru', 'si', 'sv', 'th', 'tr', 'uk', 'uz', 'vi',
  ]);
  const ES_LATAM_RE = /^es-(?:419|mx|ar|co|cl|pe|ve|ec|gt|cu|bo|do|hn|py|sv|ni|cr|pa|uy|pr)\\b/i;

  function fmt(template, vars) {
    return String(template).replace(/\\{(\\w+)\\}/g, (_, key) => (
      vars && vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
    ));
  }

  function matchLocaleTag(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw.trim().split(/[.@]/)[0].replace(/_/g, '-');
    if (!cleaned || /^(?:c|posix)$/i.test(cleaned)) return null;
    if (/^zh\\b/i.test(cleaned)) {
      return /^zh-(?:tw|hk|mo|hant)\\b/i.test(cleaned) ? 'zh-TW' : 'zh-CN';
    }
    if (/^es\\b/i.test(cleaned)) {
      return ES_LATAM_RE.test(cleaned) ? 'es-419' : 'es';
    }
    if (/^pt\\b/i.test(cleaned)) return 'pt-BR';
    if (/^(?:fil|tl)\\b/i.test(cleaned)) return 'fil';
    const primary = cleaned.split('-')[0].toLowerCase();
    return SIMPLE_LANGS.has(primary) ? primary : null;
  }

  function detectBrowserLocale() {
    const langs = [];
    if (navigator && Array.isArray(navigator.languages)) langs.push(...navigator.languages);
    if (navigator && navigator.language) langs.push(navigator.language);
    for (const tag of langs) {
      const matched = matchLocaleTag(tag);
      if (matched) return matched;
    }
    return null;
  }

  function resolveLocale() {
    if (manualLocale && I18N[manualLocale]) return manualLocale;
    const browserLocale = detectBrowserLocale();
    if (hostLocale && hostLocale !== 'en') return hostLocale;
    if (serverLocale && serverLocale !== 'en') return serverLocale;
    if (browserLocale && browserLocale !== 'en') return browserLocale;
    return hostLocale || serverLocale || browserLocale || 'en';
  }

  function getStrings() {
    return I18N[resolveLocale()] || I18N.en;
  }

  function localizeError(raw) {
    const s = getStrings();
    if (!raw) return s.opFailed;
    return (s.errors && s.errors[raw]) || raw;
  }

  function localizePromptMessage(record) {
    const loc = resolveLocale();
    const s = getStrings();
    const raw = record && record.message ? String(record.message) : '';
    if (loc === 'en') return raw;
    if (record.kind === 'browser_origin' &&
      /^(?:Allow|Permit)\\s+(?:Browser\\s+use|browser(?:\\s+access)?)\\s+to\\s+access\\s+\\S+\\??$/i.test(raw)) {
      return fmt(s.askBrowser, { target: record.resource });
    }
    if (record.kind === 'native_app' &&
      /^Allow\\s+Computer\\s+Use\\s+to\\s+(?:use|control)\\s+.+\\??$/i.test(raw)) {
      return fmt(s.askApp, { target: record.label || record.resource });
    }
    return raw;
  }

  function localizeWarning(raw) {
    const loc = resolveLocale();
    if (!raw || loc === 'en') return raw;
    const dict = (getStrings() && getStrings().warnings) || null;
    if (!dict) return raw;
    const parts = String(raw).trim().split(/(?<=\\.)\\s+/).filter(Boolean);
    if (!parts.length) return raw;
    const translated = parts.map(part => dict[part] || null);
    return translated.every(Boolean) ? translated.join(' ') : raw;
  }

  function renderLangToggle() {
    const cur = resolveLocale();
    const s = getStrings();
    const select = el('select', {
      className: 'lang-select',
      'aria-label': s.languageLabel || 'Language',
      title: s.languageLabel || 'Language',
      onChange: (event) => {
        const next = matchLocaleTag(event.target.value);
        if (next) {
          manualLocale = next;
          render();
        }
      },
    });
    LOCALE_CODES.forEach((code) => {
      const opt = el('option', { value: code, text: (I18N[code] && I18N[code].name) || code });
      select.appendChild(opt);
    });
    select.value = cur;
    return select;
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'className') node.className = value;
        else if (key === 'text') node.textContent = String(value);
        else if (key === 'disabled') node.disabled = Boolean(value);
        else if (key.startsWith('on') && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else {
          node.setAttribute(key, String(value));
        }
      }
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child) node.appendChild(child);
      }
    }
    return node;
  }

  function clearRoot() {
    while (root.firstChild) root.removeChild(root.firstChild);
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      for (const [key, value] of Object.entries(vars)) {
        if (typeof key === 'string' && typeof value === 'string') {
          document.documentElement.style.setProperty(key, value);
        }
      }
    }
    const nextLocale = matchLocaleTag(ctx.locale);
    if (nextLocale && nextLocale !== hostLocale) {
      hostLocale = nextLocale;
      if (currentState) render();
    }
  }

  function post(message) {
    window.parent.postMessage(message, '*');
  }

  function notify(method, params) {
    post({ jsonrpc: '2.0', method, params: params || {} });
  }

  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pendingRpc.set(id, { resolve, reject });
      post({ jsonrpc: '2.0', id, method, params: params || {} });
    });
  }

  function callServerTool(name, args) {
    return rpc('tools/call', { name, arguments: args || {} });
  }

  function sendFollowUpMessage(text) {
    if (!hostCapabilities || !hostCapabilities.message || !text) return Promise.resolve(false);
    return rpc('ui/message', {
      role: 'user',
      content: [{ type: 'text', text }],
    }).then((res) => !(res && res.isError)).catch(() => false);
  }

  function reportSize() {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height > 0) notify('ui/notifications/size-changed', { height });
  }

  function glyphFor(label, kind) {
    if (kind === 'browser_origin') return '🌐';
    const text = String(label || '?').trim();
    return text ? text[0].toUpperCase() : '?';
  }

  function renderDecisionBanner(record) {
    if (!record || !record.decidedChoice) return null;
    const s = getStrings();
    const denied = record.decidedChoice === 'decline';
    const msg = s.decided[record.decidedChoice] || fmt(s.decided.other, { choice: record.decidedChoice });
    const extra = record.followUpSent
      ? s.followUpSent
      : (!hostCapabilities || !hostCapabilities.message ? s.replyToContinue : '');
    return el('div', {
      className: 'callout ' + (denied ? 'callout-err' : 'callout-ok'),
      text: msg + extra,
    });
  }

  function renderApprovalCard(record, compact) {
    const s = getStrings();
    const pills = [
      el('span', {
        className: 'pill pill-kind',
        text: record.kind === 'browser_origin' ? s.browserSite : s.desktopApp,
      }),
    ];
    if (record.riskLevel === 'high') {
      pills.push(el('span', { className: 'pill pill-risk', text: s.highRisk }));
    }

    const headerChildren = [
      el('div', { className: 'badge-icon', text: glyphFor(record.label, record.kind) }),
      el('div', { className: 'title-wrap' }, [
        el('div', { className: 'title-row' }, [
          el('span', { className: 'title', text: record.label || record.resource }),
          ...pills,
        ]),
        el('div', { className: 'resource', text: record.resource }),
      ]),
    ];
    if (!compact) headerChildren.push(renderLangToggle());
    const header = el('div', { className: 'card-header' }, headerChildren);

    const body = [header, el('p', { className: 'message', text: localizePromptMessage(record) })];
    if (record.warning) {
      body.push(el('div', { className: 'callout callout-warn', text: localizeWarning(record.warning) }));
    }

    if (record.decidedChoice) {
      body.push(renderDecisionBanner(record));
    } else {
      const actions = el('div', { className: 'actions' });
      const choices = Array.isArray(record.choices) ? record.choices : [];
      choices.forEach((choice) => {
        const isPrimary = choice.value === 'session' || (choice.value === 'once' && !choices.some(c => c.value === 'session'));
        const isDanger = choice.value === 'decline';
        const label = s.choices[choice.value] || choice.label;
        const btn = el('button', {
          className: (compact ? 'small ' : '') + (isPrimary ? 'primary' : isDanger ? 'danger' : ''),
          text: busyKey === ('decide:' + record.id + ':' + choice.value) ? s.saving : label,
          disabled: Boolean(busyKey),
          onClick: () => handleDecide(record, choice.value),
        });
        actions.appendChild(btn);
      });
      body.push(actions);
    }

    return el('div', { className: 'card' }, body);
  }

  async function handleDecide(record, choice) {
    const s = getStrings();
    busyKey = 'decide:' + record.id + ':' + choice;
    statusNotice = null;
    render();
    try {
      const res = await callServerTool('approval_decide', { id: record.id, choice, locale: resolveLocale() });
      const data = res && res.structuredContent;
      if (!data || !data.ok) {
        statusNotice = { kind: 'err', text: localizeError(data && data.error) || s.decideFailed };
      } else {
        const sent = await sendFollowUpMessage(data.followUpMessage);
        if (currentState && currentState.mode === 'card' && currentState.request && currentState.request.id === record.id) {
          currentState.request.decidedChoice = choice;
          currentState.request.followUpSent = sent;
        } else if (currentState && currentState.mode === 'panel') {
          currentState.pending = (currentState.pending || []).map(item =>
            item.id === record.id ? { ...item, decidedChoice: choice, followUpSent: sent } : item
          );
          if (choice === 'session') {
            if (record.kind === 'browser_origin') {
              const origins = new Set((currentState.sessionOrigins || []));
              origins.add(record.resource);
              currentState.sessionOrigins = [...origins];
            } else {
              const existing = (currentState.sessionApps || []).some(a => a.resource === record.resource);
              if (!existing) {
                currentState.sessionApps = [...(currentState.sessionApps || []), { resource: record.resource, label: record.label }];
              }
            }
          }
          statusNotice = { kind: 'ok', text: data.followUpMessage || s.decisionRecorded };
        }
      }
    } catch (err) {
      statusNotice = { kind: 'err', text: localizeError(err && err.message) || s.requestFailed };
    } finally {
      busyKey = null;
      render();
    }
  }

  async function handleManage(action, app) {
    const s = getStrings();
    busyKey = 'manage:' + action + ':' + (app || '');
    if (action === 'allow' || action === 'revoke') {
      statusNotice = { kind: 'info', text: s.touchIdPrompt };
    } else {
      statusNotice = null;
    }
    render();
    try {
      const args = app ? { action, app } : { action };
      const res = await callServerTool('approval_manage', args);
      const data = res && res.structuredContent;
      if (data && data.mode === 'panel') {
        const nextServerLoc = matchLocaleTag(data.locale);
        if (nextServerLoc) serverLocale = nextServerLoc;
        currentState = data;
      }
      if (!data || data.ok === false) {
        statusNotice = { kind: 'err', text: localizeError(data && data.error) || s.opFailed };
      } else if (data.message) {
        statusNotice = { kind: 'ok', text: data.message };
      } else {
        statusNotice = null;
      }
    } catch (err) {
      statusNotice = { kind: 'err', text: localizeError(err && err.message) || s.opFailed };
    } finally {
      busyKey = null;
      render();
    }
  }

  function renderNotice() {
    if (!statusNotice) return null;
    const cls = statusNotice.kind === 'ok' ? 'callout-ok'
      : statusNotice.kind === 'err' ? 'callout-err' : 'callout-info';
    return el('div', { className: 'callout ' + cls, text: statusNotice.text });
  }

  function renderPanel(state) {
    const s = getStrings();
    const nodes = [];
    nodes.push(el('div', { className: 'panel-header' }, [
      el('h2', { className: 'panel-title', text: s.panelTitle }),
      el('div', { className: 'panel-actions' }, [
        renderLangToggle(),
        el('button', {
          className: 'small',
          text: busyKey === 'manage:list:' ? s.refreshing : s.refresh,
          disabled: Boolean(busyKey),
          onClick: () => handleManage('list'),
        }),
      ]),
    ]));

    const notice = renderNotice();
    if (notice) nodes.push(notice);

    const pending = Array.isArray(state.pending) ? state.pending : [];
    if (pending.length) {
      const sec = el('div', { className: 'section' }, [
        el('div', { className: 'section-head', text: fmt(s.pendingHeading, { count: pending.length }) }),
      ]);
      pending.forEach(item => sec.appendChild(renderApprovalCard(item, true)));
      nodes.push(sec);
    }

    const sessionApps = Array.isArray(state.sessionApps) ? state.sessionApps : [];
    const sessionOrigins = Array.isArray(state.sessionOrigins) ? state.sessionOrigins : [];
    const convSec = el('div', { className: 'section' }, [
      el('div', { className: 'section-head', text: s.thisConversation }),
    ]);
    if (!sessionApps.length && !sessionOrigins.length) {
      convSec.appendChild(el('div', { className: 'muted', text: s.noSessionGrants }));
    } else {
      sessionApps.forEach(app => {
        convSec.appendChild(el('div', { className: 'row' }, [
          el('div', { className: 'row-meta' }, [
            el('div', { className: 'row-name', text: app.label || app.resource }),
            el('div', { className: 'resource', text: app.resource }),
          ]),
          el('span', { className: 'pill pill-kind', text: s.session }),
        ]));
      });
      sessionOrigins.forEach(origin => {
        convSec.appendChild(el('div', { className: 'row' }, [
          el('div', { className: 'row-meta' }, [
            el('div', { className: 'row-name', text: origin }),
            el('div', { className: 'resource', text: s.chromeSiteAccess }),
          ]),
          el('span', { className: 'pill pill-kind', text: s.session }),
        ]));
      });
    }
    nodes.push(convSec);

    const alwaysSec = el('div', { className: 'section' }, [
      el('div', { className: 'section-head', text: s.alwaysAllowedApps }),
    ]);

    if (state.supported === false) {
      alwaysSec.appendChild(el('div', { className: 'muted', text: state.appsError || s.macOnly }));
    } else {
      const input = el('input', { type: 'text', placeholder: s.appPlaceholder });
      const form = el('form', {
        className: 'allow-form',
        onSubmit: (event) => {
          event.preventDefault();
          const val = input.value.trim();
          if (!val || busyKey) return;
          handleManage('allow', val);
        },
      }, [
        input,
        el('button', {
          type: 'submit',
          className: 'primary small',
          text: s.allow,
          disabled: Boolean(busyKey),
        }),
      ]);
      alwaysSec.appendChild(form);

      if (state.appsError) {
        alwaysSec.appendChild(el('div', { className: 'callout callout-err', text: state.appsError }));
      }

      const apps = Array.isArray(state.apps) ? state.apps : [];
      const installed = apps.filter(a => a.installed !== false);
      const missing = apps.filter(a => a.installed === false);

      if (!installed.length && !missing.length) {
        alwaysSec.appendChild(el('div', { className: 'muted', text: s.noAlwaysAllowed }));
      } else {
        const makeRow = (app) => {
          const nameChildren = [el('span', { text: app.name || app.bundleId })];
          if (app.risk === 'high') nameChildren.push(el('span', { className: 'pill pill-risk', text: s.highRisk }));
          if (app.blocked) nameChildren.push(el('span', { className: 'pill pill-blocked', text: s.blocked }));
          return el('div', { className: 'row' }, [
            el('div', { className: 'row-meta' }, [
              el('div', { className: 'row-name' }, nameChildren),
              el('div', { className: 'resource', text: app.bundleId || '' }),
            ]),
            el('button', {
              className: 'danger small',
              text: s.revoke,
              disabled: Boolean(busyKey),
              onClick: () => handleManage('revoke', app.bundleId || app.name),
            }),
          ]);
        };
        installed.forEach(app => alwaysSec.appendChild(makeRow(app)));
        if (missing.length) {
          const details = el('details', null, [
            el('summary', { text: fmt(s.notInstalled, { count: missing.length }) }),
          ]);
          missing.forEach(app => details.appendChild(makeRow(app)));
          alwaysSec.appendChild(details);
        }
      }
    }
    nodes.push(alwaysSec);
    return nodes;
  }

  function render() {
    const loc = resolveLocale();
    const s = getStrings();
    document.documentElement.lang = loc;
    clearRoot();
    if (!currentState) {
      root.appendChild(el('div', { className: 'callout callout-info', text: s.loading }));
      reportSize();
      return;
    }
    if (currentState.mode === 'card') {
      const notice = renderNotice();
      if (notice) root.appendChild(notice);
      if (currentState.request) {
        root.appendChild(renderApprovalCard(currentState.request, false));
      } else {
        root.appendChild(el('div', {
          className: 'callout callout-warn',
          text: localizeError(currentState.error) || s.expiredCard,
        }));
      }
    } else if (currentState.mode === 'panel') {
      renderPanel(currentState).forEach(node => root.appendChild(node));
    } else {
      root.appendChild(el('div', { className: 'callout callout-info', text: s.noData }));
    }
    reportSize();
  }

  function onStructuredResult(data) {
    if (!data || typeof data !== 'object') return;
    hasInitialResult = true;
    const nextServerLoc = matchLocaleTag(data.locale);
    if (nextServerLoc) serverLocale = nextServerLoc;
    currentState = data;
    render();
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

    // Reply to host pings immediately.
    if (msg.method === 'ping' && msg.id !== undefined) {
      post({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params);
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') {
      onStructuredResult(msg.params && msg.params.structuredContent);
      return;
    }
    if (msg.id !== undefined && pendingRpc.has(msg.id)) {
      const entry = pendingRpc.get(msg.id);
      pendingRpc.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || 'RPC error'));
      else entry.resolve(msg.result);
    }
  });

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => reportSize()) : null;
  if (ro) ro.observe(root);

  rpc('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'LCU Computer Use', version: '0.1.0' },
    appCapabilities: {},
  }).then((result) => {
    if (result && result.hostCapabilities) hostCapabilities = result.hostCapabilities;
    if (result && result.hostContext) applyHostContext(result.hostContext);
    notify('ui/notifications/initialized', {});
    setTimeout(() => {
      if (!hasInitialResult) handleManage('list');
    }, 150);
  }).catch(() => {
    statusNotice = { kind: 'err', text: getStrings().initFailed };
    render();
  });
})();
</script>
</body>
</html>
`;

/** Create the stateful Antigravity MCP Apps approvals controller for one relay process. */
export function createAntigravityApprovals({
  lcu = 'lcu',
  platform = process.platform,
  env = process.env,
  locale,
  now = Date.now,
  execLcu = defaultExecLcu,
  stateFile,
} = {}) {
  const defaultLocale = normalizeLocale(locale) ?? detectDefaultLocale({ env, platform });
  let pending = new Map();
  let tickets = new Map();
  let sessionGrants = new Map();

  const isPendingExpired = (rec) => now() - rec.createdAt > PENDING_TTL_MS;
  const isTicketExpired = (entry) => now() > entry.expiresAt;
  const isSessionGrantExpired = (entry) => now() - entry.updatedAt > SESSION_GRANT_TTL_MS;

  const grantsOf = (sessionId) => {
    let grants = sessionGrants.get(sessionId);
    if (!grants) {
      grants = { updatedAt: now(), apps: new Map(), origins: new Set() };
      sessionGrants.set(sessionId, grants);
    } else {
      grants.updatedAt = now();
    }
    return grants;
  };

  function loadState() {
    if (!stateFile || !existsSync(stateFile)) return;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const nextPending = new Map();
    if (Array.isArray(parsed.pending)) {
      for (const rec of parsed.pending) {
        if (rec && typeof rec === 'object' && typeof rec.id === 'string' && typeof rec.createdAt === 'number') {
          nextPending.set(rec.id, rec);
        }
      }
    }
    const nextTickets = new Map();
    if (Array.isArray(parsed.tickets)) {
      for (const entry of parsed.tickets) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] && typeof entry[1].expiresAt === 'number') {
          nextTickets.set(entry[0], entry[1]);
        }
      }
    }
    const nextGrants = new Map();
    if (Array.isArray(parsed.sessionGrants)) {
      for (const entry of parsed.sessionGrants) {
        if (!entry || typeof entry !== 'object' || typeof entry.sessionId !== 'string') continue;
        const apps = new Map();
        if (Array.isArray(entry.apps)) {
          for (const app of entry.apps) {
            if (app && typeof app === 'object' && typeof app.resource === 'string') {
              apps.set(app.resource, { resource: app.resource, label: app.label ?? app.resource });
            }
          }
        }
        const origins = new Set(Array.isArray(entry.origins) ? entry.origins.filter(o => typeof o === 'string') : []);
        const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : now();
        nextGrants.set(entry.sessionId, { updatedAt, apps, origins });
      }
    }
    pruneAndCap(nextPending, isPendingExpired);
    pruneAndCap(nextTickets, isTicketExpired);
    pruneAndCap(nextGrants, isSessionGrantExpired);
    pending = nextPending;
    tickets = nextTickets;
    sessionGrants = nextGrants;
  }

  function saveState() {
    if (!stateFile) return;
    pruneAndCap(pending, isPendingExpired);
    pruneAndCap(tickets, isTicketExpired);
    pruneAndCap(sessionGrants, isSessionGrantExpired);
    const payload = JSON.stringify({
      version: 1,
      pending: [...pending.values()],
      tickets: [...tickets.entries()],
      sessionGrants: [...sessionGrants.entries()].map(([sessionId, grants]) => ({
        sessionId,
        updatedAt: grants.updatedAt,
        apps: [...grants.apps.values()],
        origins: [...grants.origins],
      })),
    });
    const tmp = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, stateFile);
    } catch {
      rmSync(tmp, { force: true });
    }
  }

  async function readAlwaysAllowedApps() {
    if (platform !== 'darwin') {
      return {
        supported: false,
        apps: [],
        appsError: 'Permanent app approvals are only managed via `lcu apps` on macOS.',
      };
    }
    try {
      const { stdout } = await execLcu(lcu, ['apps', '--json'], 15_000);
      const parsed = JSON.parse(stdout || '{}');
      const apps = Array.isArray(parsed?.apps) ? parsed.apps : [];
      return { supported: true, apps, appsError: null };
    } catch (error) {
      return {
        supported: true,
        apps: [],
        appsError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function buildPanelState(sessionId) {
    loadState();
    pruneAndCap(pending, isPendingExpired);
    const grants = sessionGrants.get(sessionId);
    const activePending = [...pending.values()]
      .filter(rec => rec.sessionId === sessionId && rec.decidedChoice === undefined)
      .map(serializePending);
    const always = await readAlwaysAllowedApps();
    return {
      mode: 'panel',
      locale: defaultLocale,
      pending: activePending,
      sessionApps: grants ? [...grants.apps.values()] : [],
      sessionOrigins: grants ? [...grants.origins] : [],
      ...always,
    };
  }

  return {
    /** Return a pre-approved MCP elicitation response for this session, or undefined to keep asking. */
    consumePreApproved(sessionId, params) {
      const parsed = parseApprovalRequest(params);
      if (!parsed) return undefined;
      loadState();
      pruneAndCap(tickets, isTicketExpired);
      const key = ticketKey(sessionId, parsed.kind, parsed.resource);
      const ticket = tickets.get(key);
      if (ticket) {
        tickets.delete(key);
        const { choice } = ticket;
        if (choice === 'decline') {
          saveState();
          return { action: 'decline' };
        }
        if (parsed.kind === 'native_app') {
          if (choice === 'session') {
            grantsOf(sessionId).apps.set(parsed.resource, { resource: parsed.resource, label: parsed.label });
          }
          saveState();
          return nativeAppApprovalResponse(params, choice);
        }
        if (parsed.kind === 'browser_origin') {
          if (choice === 'session') {
            grantsOf(sessionId).origins.add(parsed.resource);
            saveState();
            return { action: 'accept', content: {}, _meta: { persist: 'session' } };
          }
          saveState();
          if (choice === 'always') {
            return { action: 'accept', content: {}, _meta: { persist: 'always' } };
          }
          return { action: 'accept', content: {} };
        }
        saveState();
      }
      const existingGrants = sessionGrants.get(sessionId);
      if (parsed.kind === 'browser_origin' && existingGrants?.origins.has(parsed.resource)) {
        existingGrants.updatedAt = now();
        saveState();
        return { action: 'accept', content: {}, _meta: { persist: 'session' } };
      }
      return undefined;
    },

    /** Register a pending approval request for the MCP App card and return its internal note token. */
    openPending(sessionId, params) {
      const parsed = parseApprovalRequest(params);
      if (!parsed) return undefined;
      loadState();
      pruneAndCap(pending, isPendingExpired);
      const id = randomUUID();
      pending.set(id, {
        id,
        sessionId,
        ...parsed,
        createdAt: now(),
        decidedChoice: undefined,
      });
      saveState();
      return `${PENDING_TOKEN_PREFIX}${id}`;
    },

    /** Prune expired pending requests for `sessionId` while preserving active conversation grants. */
    clearSession(sessionId) {
      loadState();
      let changed = false;
      for (const [id, rec] of pending) {
        if (rec.sessionId === sessionId && isPendingExpired(rec)) {
          pending.delete(id);
          changed = true;
        }
      }
      if (changed) saveState();
    },

    /** Format the tool-result hint appended when an approval could not be shown inline. */
    formatHint(token, lcuLauncher, fallbackHint) {
      if (typeof token === 'string' && token.startsWith(PENDING_TOKEN_PREFIX)) {
        loadState();
        const id = token.slice(PENDING_TOKEN_PREFIX.length);
        const rec = pending.get(id);
        const target = rec
          ? (rec.kind === 'browser_origin' ? rec.resource : `${rec.label} (${rec.resource})`)
          : 'this resource';
        const verb = rec?.kind === 'browser_origin' ? 'access' : 'control';
        return `LCU: Computer Use needs the person's approval in Antigravity to ${verb} ${target}. ` +
          `Call \`${REQUEST_APPROVAL_TOOL}\` on the \`lcu\` MCP server directly with \`{"request_id": "${id}"}\` ` +
          'to show the approval card in chat, then stop and wait for their answer.';
      }
      if (typeof token === 'string' && token.startsWith(ORIGIN_TOKEN_PREFIX)) {
        const origin = token.slice(ORIGIN_TOKEN_PREFIX.length);
        return `LCU: Browser access to ${origin} requires site approval, and Antigravity could not show ` +
          `the approval prompt. Add the exact origin to LCU_APPROVED_ORIGINS (for example \`["${origin}"]\`) ` +
          'in mcpServers.lcu.env of mcp_config.json if you trust it, or ask the person before continuing.';
      }
      return fallbackHint(token, lcuLauncher);
    },

    /** Return extra MCP tool descriptors exposed only to clients supporting MCP Apps. */
    tools(server) {
      if (!supportsMcpApps(server)) return [];
      return [
        {
          name: REQUEST_APPROVAL_TOOL,
          description: 'Display an interactive approval card in chat for a pending LCU native-app or browser-site permission request, then wait for the user to approve or deny it.',
          inputSchema: {
            type: 'object',
            properties: {
              request_id: {
                type: 'string',
                description: 'Pending approval request ID from the LCU tool message.',
              },
            },
            required: ['request_id'],
            additionalProperties: false,
          },
          _meta: {
            ui: { resourceUri: APPROVALS_URI, visibility: ['model', 'app'] },
          },
        },
        {
          name: APPROVED_APPS_TOOL,
          description: 'Open the Computer Use approvals panel to review or manage allowed desktop apps and conversation site grants.',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
          _meta: {
            ui: { resourceUri: APPROVALS_URI, visibility: ['model', 'app'] },
            'com.google.antigravity/ui': {
              entrypoints: [{ type: 'aux_pane', title: 'Computer Use' }],
            },
          },
        },
        {
          name: APPROVAL_DECIDE_TOOL,
          description: 'Internal UI callback: record the user decision from the LCU approval card.',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              choice: { type: 'string', enum: ['once', 'session', 'always', 'decline'] },
              locale: { type: 'string' },
            },
            required: ['id', 'choice'],
            additionalProperties: false,
          },
          _meta: {
            ui: { visibility: ['app'] },
          },
        },
        {
          name: APPROVAL_MANAGE_TOOL,
          description: 'Internal UI callback: list, allow, or revoke permanently approved apps.',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['list', 'allow', 'revoke'] },
              app: { type: 'string' },
            },
            required: ['action'],
            additionalProperties: false,
          },
          _meta: {
            ui: { visibility: ['app'] },
          },
        },
      ];
    },

    listResources() {
      return {
        resources: [
          {
            uri: APPROVALS_URI,
            name: 'LCU Computer Use Approvals',
            description: 'Interactive approval card and allowed-apps manager for LCU in Antigravity.',
            mimeType: MCP_APP_MIME,
          },
        ],
      };
    },

    readResource(uri) {
      if (uri !== APPROVALS_URI) {
        throw new Error(`Unknown LCU resource: ${uri}`);
      }
      return {
        contents: [
          {
            uri: APPROVALS_URI,
            mimeType: MCP_APP_MIME,
            text: APPROVALS_APP_HTML,
            _meta: {
              ui: { prefersBorder: false },
              'com.google.antigravity/ui': { scrollable: false },
            },
          },
        ],
      };
    },

    /** Handle extra MCP App tools; returns undefined for unknown tools or non-UI clients. */
    async callTool(tool, args = {}, sessionId, server) {
      if (!supportsMcpApps(server)) return undefined;

      if (tool === REQUEST_APPROVAL_TOOL) {
        loadState();
        pruneAndCap(pending, isPendingExpired);
        const id = typeof args?.request_id === 'string' ? args.request_id.trim() : '';
        const rec = id ? pending.get(id) : undefined;
        if (!rec) {
          return makeToolResult(
            'This LCU approval request was not found or has expired.',
            { mode: 'card', locale: defaultLocale, request: null, error: 'This approval request was not found or has expired.' },
            true,
          );
        }
        return makeToolResult(
          `Showing approval card for ${rec.label} (${rec.resource}). Wait for the user to respond before retrying.`,
          { mode: 'card', locale: defaultLocale, request: serializePending(rec) },
        );
      }

      if (tool === APPROVED_APPS_TOOL) {
        const panel = await buildPanelState(sessionId);
        const summary = panel.supported
          ? `Opened Computer Use approvals panel (${panel.apps.length} always-allowed apps, ${panel.pending.length} pending requests).`
          : 'Opened Computer Use approvals panel.';
        return makeToolResult(summary, panel);
      }

      if (tool === APPROVAL_DECIDE_TOOL) {
        loadState();
        pruneAndCap(pending, isPendingExpired);
        const id = typeof args?.id === 'string' ? args.id : '';
        const choice = typeof args?.choice === 'string' ? args.choice : '';
        const rec = id ? pending.get(id) : undefined;
        if (!rec) {
          return makeToolResult('Unknown or expired approval request.', { ok: false, error: 'Unknown or expired approval request.' }, true);
        }
        if (rec.decidedChoice !== undefined) {
          return makeToolResult('This approval request was already answered.', { ok: false, error: 'This approval request was already answered.' }, true);
        }
        if (!rec.choices.some(item => item.value === choice)) {
          return makeToolResult(`Choice "${choice}" is not allowed for this request.`, { ok: false, error: `Choice "${choice}" is not allowed for this request.` }, true);
        }
        rec.decidedChoice = choice;
        pruneAndCap(tickets, isTicketExpired);
        tickets.set(ticketKey(rec.sessionId, rec.kind, rec.resource), {
          choice,
          expiresAt: now() + TICKET_TTL_MS,
        });
        if (choice === 'session' && rec.kind === 'browser_origin') {
          grantsOf(rec.sessionId).origins.add(rec.resource);
        }
        saveState();
        const effectiveLocale = matchSupportedLocale(args?.locale) ?? defaultLocale;
        const followUpMessage = formatDecisionFollowUp(rec, choice, effectiveLocale);
        return makeToolResult('Recorded.', {
          ok: true,
          id: rec.id,
          choice,
          label: rec.label,
          resource: rec.resource,
          followUpMessage,
        });
      }

      if (tool === APPROVAL_MANAGE_TOOL) {
        const action = typeof args?.action === 'string' ? args.action : '';
        if (action === 'list') {
          const panel = await buildPanelState(sessionId);
          return makeToolResult('ok', { ok: true, ...panel });
        }
        if (action === 'allow' || action === 'revoke') {
          const app = typeof args?.app === 'string' ? args.app.trim() : '';
          if (!app) {
            const panel = await buildPanelState(sessionId);
            return makeToolResult('Missing app name or bundle ID.', { ok: false, error: 'Missing app name or bundle ID.', ...panel }, true);
          }
          if (platform !== 'darwin') {
            const panel = await buildPanelState(sessionId);
            return makeToolResult('Managing permanent app approvals is only supported on macOS.', {
              ok: false,
              error: 'Managing permanent app approvals is only supported on macOS.',
              ...panel,
            }, true);
          }
          try {
            const { stdout } = await execLcu(lcu, ['apps', action, app], LCU_APPS_TIMEOUT_MS);
            const panel = await buildPanelState(sessionId);
            const msg = stdout.trim() || (action === 'allow' ? `Allowed ${app}.` : `Revoked ${app}.`);
            return makeToolResult(msg, { ok: true, message: msg, ...panel });
          } catch (error) {
            const panel = await buildPanelState(sessionId);
            const errMsg = error instanceof Error ? error.message : String(error);
            return makeToolResult(errMsg, { ok: false, error: errMsg, ...panel }, true);
          }
        }
        return makeToolResult(`Unknown approval_manage action: ${action}`, { ok: false, error: `Unknown approval_manage action: ${action}` }, true);
      }

      return undefined;
    },
  };
}
