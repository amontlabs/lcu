// Local harness packages for Oh My Pi, Hermes, DeepSeek Harness and Grok, whose host configuration remains with
// their native installers, and the Junie, Antigravity and Devin registrations, which write their JSON/JSONC config files directly.
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { real, shellQuote } from './fsutil.mjs';
import { parseJsonc, updateJsoncText } from './jsonc.mjs';
import { applyChanges, change, checked, json, member, parseJson, readFile, regularPath, seams, spacedJson } from './setup.mjs';

const MARKER = '.lcu-generated.json';

/** Replace only our own generated package at `destination` with `files`, run `register`, and restore it if that fails. */
function withPackage(destination, harness, files, register) {
  destination = regularPath(destination);
  const identity = { harness };
  if (existsSync(destination)) {
    const manifest = regularPath(join(destination, MARKER));
    let ours = false;
    try {
      ours = statSync(manifest).isFile() && JSON.stringify(JSON.parse(readFileSync(manifest, 'utf8'))) === JSON.stringify(identity);
    } catch {
      // not ours
    }
    if (!ours) throw new Error(`Refusing to replace an unowned plugin directory: ${destination}`);
    for (const name of readdirSync(destination, { recursive: true })) regularPath(join(destination, name));
  }
  mkdirSync(dirname(destination), { recursive: true });
  const temporary = mkdtempSync(join(dirname(destination), '.lcu-plugin-'));
  try {
    const stage = join(temporary, 'next');
    mkdirSync(stage);
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(stage, name)), { recursive: true });
      writeFileSync(join(stage, name), content);
    }
    writeFileSync(join(stage, MARKER), json(identity));
    const previous = join(temporary, 'previous');
    if (existsSync(destination)) renameSync(destination, previous);
    try {
      renameSync(stage, destination);
      return register(destination);
    } catch (error) {
      rmSync(destination, { recursive: true, force: true });
      if (existsSync(previous)) renameSync(previous, destination);
      throw error;
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function configureOmp(home, command, release, { scope, project, env }) {
  if (scope !== 'user') {
    throw new Error('Oh My Pi native plugin links are profile-scoped. Use --scope user with the intended OMP profile; project scope is not supported.');
  }
  const executable = seams.which('omp', env.PATH);
  if (!executable) throw new Error('Oh My Pi is not on the target account PATH. Install OMP, then rerun `lcu setup --agent omp`.');
  const adapter = join(release, 'adapters/pi/index.ts');
  if (!existsSync(adapter)) throw new Error(`LCU Pi/OMP adapter missing: ${adapter}`);
  // Separate package trees prevent profile setup from changing another registration's selected runtime command
  // or Chrome opt-in. The name derives from the identity as earlier releases wrote it, so it stays the same.
  const identity = [scope, project ? real(project) : '', ...['OMP_PROFILE', 'PI_PROFILE', 'PI_CODING_AGENT_DIR'].map((key) => env[key] ?? '')];
  const suffix = createHash('sha256').update(spacedJson(identity)).digest('hex').slice(0, 16);
  const data = join(home, process.platform === 'win32' ? 'AppData/Local/LCU' : '.local/share/lcu');
  const destination = join(data, 'omp', `${scope}-${suffix}`);
  const manifest = { name: 'lcu-computer-use', version: '0.1.0', private: true, type: 'module', omp: { extensions: ['./index.ts'] } };
  // OMP's compiled loader walks relative imports to resolve transitive npm dependencies. A file:// import
  // bypasses that graph in OMP 18.1.6.
  let specifier = relative(destination, adapter).replaceAll('\\', '/');
  if (isAbsolute(specifier)) throw new Error('OMP requires its generated plugin and the LCU release on the same filesystem drive.');
  if (!specifier.startsWith('.')) specifier = `./${specifier}`;
  const wrapper = `import lcu from ${JSON.stringify(specifier)};\n` +
    `export default pi => lcu(pi, {command: ${JSON.stringify(command)}, connectOnLoad: true, ompEssentialTools: true});\n`;
  withPackage(destination, 'omp', { 'package.json': json(manifest), 'index.ts': wrapper },
    (pkg) => checked('installer', executable, ['plugin', 'link', pkg], { cwd: home, env, timeout: 120_000 }));
}

export function configureHermes(home, command, node, release, { scope, env }) {
  if (scope !== 'user') {
    throw new Error('Hermes native plugins are profile-scoped. Use --scope user with the intended HERMES_HOME; project scope is not supported.');
  }
  const executable = seams.which('hermes', env.PATH);
  if (!executable) throw new Error('Hermes is not on the target account PATH. Install Hermes, then rerun `lcu setup --agent hermes`.');
  const root = env.HERMES_HOME || join(home, '.hermes');
  if (!isAbsolute(root)) throw new Error('HERMES_HOME must be absolute.');
  const source = join(release, 'adapters/hermes');
  const files = {};
  for (const name of ['plugin.yaml', '__init__.py']) {
    if (!existsSync(join(source, name))) throw new Error(`LCU Hermes plugin missing: ${join(source, name)}`);
    files[name] = readFileSync(join(source, name));
  }
  const bridge = join(source, 'bridge.mjs');
  if (!existsSync(bridge)) throw new Error(`LCU Hermes bridge missing: ${bridge}`);
  files['lcu-config.json'] = json({ command, node: String(node), bridge });
  withPackage(join(root, 'plugins/lcu-cua'), 'hermes', files,
    () => checked('installer', executable, ['plugins', 'enable', 'lcu-cua'], { cwd: home, env: { ...env, HERMES_HOME: root }, timeout: 120_000 }));
}


// DeepSeek Harness ------------------------------------------------------------------------------------------

export const DSH_PACKAGE = 'lcu-computer-use';
export const DSH_DEFAULT_PROFILE = 'desktop';
// The DSH runtimes LCU's plugin was written against; DSH refuses the bundle elsewhere unless the user exempts it.
const DSH_ENGINES = '>=0.2.1-rc.2 <0.3';
const DSH_CLI = 'Contents/Resources/runtime/cli/bin/dsh';
// DSH Desktop's main executable. Its `dsh` CLI runs the same binary on `dsh-desktop-host/lib/cli.js`.
const DSH_DESKTOP = /\/DeepSeek Harness\.app\/Contents\/MacOS\/DeepSeek Harness(?: |$)/;

/** DSH's own profile names: one path segment. */
export const validDshProfile = (name) => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);

/** The `dsh` CLI: `dsh` on `path`, else the launcher inside an installed DeepSeek Harness app (macOS). */
export function dshExecutable(home, path) {
  const found = seams.which('dsh', path);
  if (found) return found;
  for (const app of seams.dshApps(home)) {
    const candidate = join(app, DSH_CLI);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/** Whether a `ps -axww -o command=` listing shows DSH Desktop (not only the `dsh` CLI on the same binary). */
export const dshDesktopListed = (listing) => listing.split('\n')
  .some((line) => DSH_DESKTOP.test(line) && !line.includes('/dsh-desktop-host/lib/cli.js'));

function dshDesktopRunning() {
  if (process.platform !== 'darwin') return false;
  const result = seams.run('/bin/ps', ['-axww', '-o', 'command='], { timeout: 20_000 });
  if (result.error || result.status !== 0) throw new Error('Could not check whether DeepSeek Harness Desktop is running.');
  return dshDesktopListed(result.stdout ?? '');
}

// An original mark: a pointer over a window.
const DSH_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
  '<rect x="6" y="10" width="52" height="40" rx="6" fill="#1f2937"/><rect x="6" y="10" width="52" height="8" rx="4" fill="#4b5563"/>' +
  '<path d="M26 24 L26 50 L32 44 L37 55 L42 53 L37 42 L45 42 Z" fill="#f9fafb" stroke="#111827" stroke-width="2" stroke-linejoin="round"/>' +
  '</svg>\n';

/**
 * Generate LCU's DSH bundle for one profile and install it with DSH's own `dsh plugin --profile P add DIR`, which
 * links the directory into the profile. Its `index.js` imports DSH's MCP tool helper: DSH resolves its own packages
 * for a linked bundle's files that declare them as peers, not for LCU's release files.
 */
export function configureDsh(home, command, release, { scope, env, profile = DSH_DEFAULT_PROFILE }) {
  if (scope !== 'user') {
    throw new Error('DeepSeek Harness plugins are profile-scoped. Use --scope user with --dsh-profile; project scope is not supported.');
  }
  if (!validDshProfile(profile)) throw new Error(`Invalid DeepSeek Harness profile name: ${profile}`);
  const executable = dshExecutable(home, env.PATH);
  if (!executable) {
    throw new Error('DeepSeek Harness was not found: no `dsh` on the target account PATH and no DeepSeek Harness app. ' +
      'Install it, then rerun `lcu setup --agent dsh`.');
  }
  const root = env.DSH_HOME || join(home, '.dsh');
  if (!isAbsolute(root)) throw new Error('DSH_HOME must be absolute.');
  if (profile === DSH_DEFAULT_PROFILE && dshDesktopRunning()) {
    throw new Error('DeepSeek Harness Desktop is running. DSH changes its desktop profile only while the app is closed: ' +
      'quit DeepSeek Harness, rerun `lcu setup --agent dsh`, then open it again.');
  }
  const adapter = join(release, 'adapters/dsh/plugin.mjs');
  if (!existsSync(adapter)) throw new Error(`LCU DSH plugin missing: ${adapter}`);
  const suffix = createHash('sha256').update(spacedJson([profile, real(root)])).digest('hex').slice(0, 16);
  const data = join(home, process.platform === 'win32' ? 'AppData/Local/LCU' : '.local/share/lcu');
  const destination = join(data, 'dsh', `${profile}-${suffix}`);
  // An import specifier is a URL: each relative segment is percent-encoded so `#`, `?` and `%` stay in the path.
  let specifier = relative(destination, adapter);
  if (isAbsolute(specifier)) specifier = pathToFileURL(adapter).href;
  else {
    specifier = specifier.split(/[\\/]/).map(encodeURIComponent).join('/');
    if (!specifier.startsWith('.')) specifier = `./${specifier}`;
  }
  const manifest = {
    name: DSH_PACKAGE, version: '0.1.0', private: true, type: 'module',
    description: 'LCU: computer use through the installed OpenAI computer-use runtime.',
    exports: { '.': './index.js', './locale/*.json': './locale/*.json', './icon': './icon.svg' },
    files: ['index.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg'],
    engines: { dsh: DSH_ENGINES },
    peerDependencies: { '@deepseek-ai/dsh-mcp-client': '*' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  };
  // JSON is YAML: the row's config is the runtime command, as the other generated packages carry it.
  const patch = `- insert:\n    - id: ${DSH_PACKAGE}\n      name: ${DSH_PACKAGE}\n      config: ${JSON.stringify({ command })}\n`;
  const wrapper = '// Generated by `lcu setup --agent dsh`; rerun setup instead of editing.\n' +
    "import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client';\n" +
    `import * as lcu from ${JSON.stringify(specifier)};\n\n` +
    'export const name = lcu.name;\nexport const inject = lcu.inject;\n' +
    // Async: Cordis 4 constructs a plugin function that has a prototype instead of awaiting it, so the first agent
    // request could start before LCU's tools are registered.
    'export async function apply(ctx, config) {\n  return lcu.apply(ctx, config, { createMcpToolDefinition });\n}\n';
  const locale = { meta: { title: 'LCU Computer Use',
    description: 'Controls desktop apps through the computer-use runtime of the installed ChatGPT app.' } };
  withPackage(destination, 'dsh', { 'package.json': json(manifest), 'cordis.patch.yml': patch, 'index.js': wrapper,
    'locale/en.json': json(locale), 'icon.svg': DSH_ICON },
  (pkg) => checked('installer', executable, ['plugin', '--profile', profile, 'add', pkg], { cwd: home, env, timeout: 300_000 }));
  return { profile, destination };
}


// Junie --------------------------------------------------------------------------------------------------

export const JUNIE_SERVER = 'lcu';
/** The Junie hook events the relay's `--hook` mode handles, with Junie's timeout for each, in seconds. */
export const JUNIE_HOOKS = { SessionStart: 10, UserPromptSubmit: 30, Stop: 60, StopFailure: 60, SessionEnd: 10 };
// Junie's default MCP request timeout, 60 s, also bounds each tool call; the relay bounds its own calls.
const JUNIE_MCP_TIMEOUT_MS = 3_600_000;
const JUNIE_HOOK = /(^|[\\/])adapters[\\/]junie\.mjs'? --hook$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Whether a Junie hook entry is one LCU wrote, from any release. */
export const isJunieHook = (hook) => isObject(hook) && hook.type === 'command' && typeof hook.command === 'string' &&
  JUNIE_HOOK.test(hook.command);

/**
 * Register the Junie relay as the `lcu` server of `~/.junie/mcp/mcp.json` and its hooks in `~/.junie/config.json`,
 * replacing only LCU's own entries. Junie has no installer for either; it reads both files as written here.
 * Project scope is rejected: Junie ignores a project's config.json hooks unless it is started with that file.
 */
export function configureJunie(home, command, node, release, { scope }) {
  if (process.platform === 'win32') throw new Error('Junie is not supported on Windows yet.');
  if (scope !== 'user') {
    throw new Error('Junie runs hooks only from ~/.junie/config.json, which LCU needs to end its turns. Use --scope user; project scope is not supported.');
  }
  const adapter = join(release, 'adapters/junie.mjs');
  if (!existsSync(adapter)) throw new Error(`LCU Junie relay missing: ${adapter}`);
  const mcpPath = join(home, '.junie/mcp/mcp.json');
  const configPath = join(home, '.junie/config.json');

  const mcpBefore = readFile(mcpPath);
  const mcp = parseJson(mcpBefore);
  if (!isObject(mcp)) throw new Error(`Junie MCP configuration must be an object: ${mcpPath}`);
  const servers = member(mcp, 'mcpServers', {}, `Junie mcpServers must be an object: ${mcpPath}`);
  servers[JUNIE_SERVER] = { command: String(node), args: [adapter, ...command], timeout: JUNIE_MCP_TIMEOUT_MS };

  const configBefore = readFile(configPath);
  const config = parseJson(configBefore);
  if (!isObject(config)) throw new Error(`Junie configuration must be an object: ${configPath}`);
  const hooks = member(config, 'hooks', {}, `Junie hooks must be an object: ${configPath}`);
  const hookCommand = `${shellQuote(String(node))} ${shellQuote(adapter)} --hook`;
  for (const [event, timeout] of Object.entries(JUNIE_HOOKS)) {
    const groups = member(hooks, event, [], `Junie ${event} hooks must be an array of objects`);
    if (!groups.every((group) => isObject(group) && Array.isArray(group.hooks))) {
      throw new Error(`Junie ${event} hooks must be an array of objects with a hooks array: ${configPath}`);
    }
    // An earlier release's entry points at its own adapter path; only LCU's entries are replaced.
    const kept = groups.map((group) => ({ ...group, hooks: group.hooks.filter((hook) => !isJunieHook(hook)) }))
      .filter((group, index) => group.hooks.length || !groups[index].hooks.length);
    kept.push({ hooks: [{ type: 'command', command: hookCommand, timeout }] });
    hooks[event] = kept;
  }
  const changes = [];
  if (mcpBefore === null || !isDeepStrictEqual(parseJson(mcpBefore), mcp)) changes.push(change(mcpPath, mcpBefore, json(mcp)));
  if (configBefore === null || !isDeepStrictEqual(parseJson(configBefore), config)) {
    changes.push(change(configPath, configBefore, json(config)));
  }
  applyChanges(changes);
  return { mcpPath, configPath };
}


// Antigravity --------------------------------------------------------------------------------------------

export const ANTIGRAVITY_SERVER = 'lcu';
export const ANTIGRAVITY_HOOK_NAME = 'lcu';
/** The Antigravity hook events the relay's `--hook` mode handles, with Antigravity's timeout for each, in seconds. */
export const ANTIGRAVITY_HOOKS = { SessionStart: 10, PreInvocation: 30, Stop: 60 };
// Antigravity's default per-tool-call MCP timeout is 180 s; the relay bounds its own calls.
const ANTIGRAVITY_MCP_TIMEOUT_SECONDS = 3_600;
const ANTIGRAVITY_HOOK = /(^|[\\/])adapters[\\/]antigravity\.mjs'? --hook$/;

/** Whether an Antigravity hook handler is one LCU wrote, from any release. */
export const isAntigravityHook = (hook) => isObject(hook) && (hook.type === undefined || hook.type === 'command') &&
  typeof hook.command === 'string' && ANTIGRAVITY_HOOK.test(hook.command);

/**
 * Register the Antigravity relay as the `lcu` server of `mcp_config.json` and its lifecycle hooks under the `lcu`
 * key of `hooks.json` (user scope: `~/.gemini/config/`; project scope: `<project>/.agents/`), replacing only LCU's
 * own entries. Both files are shared by Antigravity CLI, App and IDE.
 */
export function configureAntigravity(home, command, node, release, { scope = 'user', project = null } = {}) {
  if (process.platform === 'win32') throw new Error('Antigravity is not supported on Windows yet.');
  if (scope === 'project' && !project) throw new Error('Antigravity project scope requires a project directory.');
  const adapter = join(release, 'adapters/antigravity.mjs');
  if (!existsSync(adapter)) throw new Error(`LCU Antigravity relay missing: ${adapter}`);
  const root = scope === 'project' ? join(project, '.agents') : join(home, '.gemini/config');
  const mcpPath = join(root, 'mcp_config.json');
  const hooksPath = join(root, 'hooks.json');

  const mcpBefore = readFile(mcpPath);
  const mcp = parseJson(mcpBefore);
  if (!isObject(mcp)) throw new Error(`Antigravity MCP configuration must be an object: ${mcpPath}`);
  const servers = member(mcp, 'mcpServers', {}, `Antigravity mcpServers must be an object: ${mcpPath}`);
  // Omit `tools` (`eager: true`) so Antigravity registers `js` and `js_reset` as lazy tools.
  // Eager MCP tools are silently disabled by Antigravity CLI when over its eager size limit or prompt budget.
  servers[ANTIGRAVITY_SERVER] = {
    command: String(node),
    args: [adapter, ...command],
    timeoutSeconds: ANTIGRAVITY_MCP_TIMEOUT_SECONDS,
  };

  const hooksBefore = readFile(hooksPath);
  const hooks = parseJson(hooksBefore);
  if (!isObject(hooks)) throw new Error(`Antigravity hooks configuration must be an object: ${hooksPath}`);
  const entry = member(hooks, ANTIGRAVITY_HOOK_NAME, {}, `Antigravity ${ANTIGRAVITY_HOOK_NAME} hook entry must be an object: ${hooksPath}`);
  const hookCommand = `${shellQuote(String(node))} ${shellQuote(adapter)} --hook`;
  for (const [event, timeout] of Object.entries(ANTIGRAVITY_HOOKS)) {
    const handlers = member(entry, event, [], `Antigravity ${event} hooks must be an array of objects: ${hooksPath}`);
    if (!handlers.every(isObject)) {
      throw new Error(`Antigravity ${event} hooks must be an array of objects: ${hooksPath}`);
    }
    const kept = handlers.filter((handler) => !isAntigravityHook(handler));
    kept.push({ type: 'command', command: hookCommand, timeout });
    entry[event] = kept;
  }

  const changes = [];
  if (mcpBefore === null || !isDeepStrictEqual(parseJson(mcpBefore), mcp)) changes.push(change(mcpPath, mcpBefore, json(mcp)));
  if (hooksBefore === null || !isDeepStrictEqual(parseJson(hooksBefore), hooks)) changes.push(change(hooksPath, hooksBefore, json(hooks)));
  applyChanges(changes);
  return { mcpPath, hooksPath };
}

export const DEVIN_SERVER = 'lcu';
export const DEVIN_DESCRIPTION = 'LCU local computer use (original Codex runtime)';
/** The Devin hook events the relay's `--hook` mode handles, with Devin's timeout for each, in seconds. */
export const DEVIN_HOOKS = {
  SessionStart: 10,
  UserPromptSubmit: 30,
  PreToolUse: 10,
  PostCompaction: 10,
  PostCompact: 10,
  Stop: 45,
  SessionEnd: 10,
};
export const DEVIN_TOOL_MATCHER = '^mcp__lcu__(js|js_reset)$';
const DEVIN_HOOK = /(^|[\\/])adapters[\\/]devin\.mjs'? --hook$/;
// Remote HTTP/SSE/OAuth fields on Devin's ServerConfig that conflict with a stdio server registration.
const DEVIN_REMOTE_FIELDS = new Set([
  'url', 'serverUrl', 'transport', 'type', 'headers', 'oauthClientId', 'oauthClientSecret',
  'oauthScopes', 'oauthResource', 'urlOptions', 'tokenScope', 'oauthGrantType', 'installationId',
]);

/** Whether a Devin hook handler is one LCU wrote, from any release. */
export const isDevinHook = (hook) => isObject(hook) && hook.type === 'command' &&
  typeof hook.command === 'string' && DEVIN_HOOK.test(hook.command);

/** Directory holding Devin configuration for `scope` (respecting absolute `XDG_CONFIG_HOME` in user scope). */
export function devinConfigRoot(home, { scope = 'user', project = null, env = {} } = {}) {
  if (scope === 'project') {
    if (!project) throw new Error('Devin project scope requires a project directory.');
    return join(project, '.devin');
  }
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : null;
  return xdg ? join(xdg, 'devin') : join(home, '.config/devin');
}

/**
 * Register the Devin relay as the `lcu` server of Devin's MCP configuration and its lifecycle hooks in Devin's
 * hook configuration, replacing only LCU's own entries. User scope writes `$XDG_CONFIG_HOME/devin/mcp_config.json`
 * (default `~/.config/devin/mcp_config.json`) and the `hooks` key of `config.json`. Project scope is machine-local
 * because the registration contains absolute paths: `<project>/.devin/mcp_config.local.json` and the `hooks` key
 * of `<project>/.devin/config.local.json`. Devin configuration is JSON-with-comments; edits preserve unrelated
 * values and comments outside edited values, although comments inside an array whose membership is rewritten can be lost.
 */
export function configureDevin(home, command, node, release, { scope = 'user', project = null, env = {} } = {}) {
  if (process.platform === 'win32') throw new Error('Devin is not supported on Windows yet.');
  const adapter = join(release, 'adapters/devin.mjs');
  if (!existsSync(adapter)) throw new Error(`LCU Devin relay missing: ${adapter}`);
  const projectScope = scope === 'project';
  const root = devinConfigRoot(home, { scope, project, env });
  const mcpPath = join(root, projectScope ? 'mcp_config.local.json' : 'mcp_config.json');
  const hooksPath = join(root, projectScope ? 'config.local.json' : 'config.json');

  const mcpBefore = readFile(mcpPath);
  const mcpOriginal = parseJsonc(mcpBefore);
  if (!isObject(mcpOriginal)) throw new Error(`Devin MCP configuration must be an object: ${mcpPath}`);
  const mcp = structuredClone(mcpOriginal);
  const servers = member(mcp, 'mcpServers', {}, `Devin mcpServers must be an object: ${mcpPath}`);
  const existing = Object.hasOwn(servers, DEVIN_SERVER) ? servers[DEVIN_SERVER] : undefined;
  if (existing !== undefined && !isObject(existing)) throw new Error(`Devin MCP server ${DEVIN_SERVER} must be an object: ${mcpPath}`);
  if (existing?.disabled === true) {
    throw new Error(`Devin MCP server ${DEVIN_SERVER} is disabled in ${mcpPath}; enable it with \`devin mcp enable ${DEVIN_SERVER}\` or remove the disabled flag, then rerun setup.`);
  }
  if (Object.hasOwn(existing ?? {}, 'disabledTools')) {
    if (!Array.isArray(existing.disabledTools) || existing.disabledTools.some((tool) => typeof tool !== 'string')) {
      throw new Error(`Devin disabledTools for ${DEVIN_SERVER} must be a string array: ${mcpPath}`);
    }
    const hidden = existing.disabledTools.filter((tool) => ['js', 'js_reset'].includes(tool));
    if (hidden.length) {
      throw new Error(`Devin MCP server ${DEVIN_SERVER} hides required LCU tools (${hidden.join(', ')}) in ${mcpPath}; remove those disabledTools entries, then rerun setup.`);
    }
  }
  const server = {};
  for (const [key, value] of Object.entries(existing ?? {})) {
    if (!DEVIN_REMOTE_FIELDS.has(key)) server[key] = value;
  }
  server.command = String(node);
  server.args = [adapter, ...command];
  if (typeof server.description !== 'string' || !server.description.trim()) {
    server.description = DEVIN_DESCRIPTION;
  }
  servers[DEVIN_SERVER] = server;

  const hooksBefore = readFile(hooksPath);
  const hooksOriginal = parseJsonc(hooksBefore);
  if (!isObject(hooksOriginal)) throw new Error(`Devin configuration must be an object: ${hooksPath}`);
  const document = structuredClone(hooksOriginal);
  const hooks = member(document, 'hooks', {}, `Devin hooks must be an object: ${hooksPath}`);
  const hookCommand = `${shellQuote(String(node))} ${shellQuote(adapter)} --hook`;
  for (const [event, timeout] of Object.entries(DEVIN_HOOKS)) {
    const groups = member(hooks, event, [], `Devin ${event} hooks must be an array of objects: ${hooksPath}`);
    if (!groups.every((group) => isObject(group) && Array.isArray(group.hooks) && group.hooks.every(isObject))) {
      throw new Error(`Devin ${event} hooks must be an array of objects with a hooks array: ${hooksPath}`);
    }
    const kept = groups.map((group) => ({ ...group, hooks: group.hooks.filter((hook) => !isDevinHook(hook)) }))
      .filter((group, index) => group.hooks.length || !groups[index].hooks.length);
    const handler = { type: 'command', command: hookCommand, timeout };
    kept.push(event === 'PreToolUse' ? { matcher: DEVIN_TOOL_MATCHER, hooks: [handler] } : { hooks: [handler] });
    hooks[event] = kept;
  }

  const changes = [];
  if (hooksBefore === null || !isDeepStrictEqual(hooksOriginal, document)) {
    changes.push(change(hooksPath, hooksBefore, updateJsoncText(hooksBefore, document)));
  }
  if (mcpBefore === null || !isDeepStrictEqual(mcpOriginal, mcp)) {
    changes.push(change(mcpPath, mcpBefore, updateJsoncText(mcpBefore, mcp)));
  }
  applyChanges(changes);
  return { mcpPath, hooksPath };
}

/** Install Grok's MCP server and lifecycle hooks together, through Grok's own local plugin installer. */
export function configureGrok(home, command, node, release, { scope, env }) {
  if (scope !== 'user') throw new Error('The Grok plugin is user-scoped. Use --scope user.');
  const root = env.GROK_HOME || join(home, '.grok');
  if (!isAbsolute(root)) throw new Error('GROK_HOME must be absolute.');
  const executable = seams.which('grok', env.PATH) ?? seams.which('grok', join(home, '.grok/bin'));
  if (!executable) throw new Error('Install Grok CLI, then rerun `lcu setup --agent grok`.');
  const adapter = join(release, 'adapters/grok.mjs');
  if (!existsSync(adapter)) throw new Error(`LCU Grok relay missing: ${adapter}`);
  const name = 'lcu-computer-use';
  const destination = join(root, 'lcu-plugin-source');
  const grok = (...args) => checked('Grok plugin', executable, ['plugin', ...args], { cwd: home, env, timeout: 30_000 });
  const listing = JSON.parse(grok('list', '--json').stdout);
  const installed = listing.find(plugin => plugin.name === name);
  if (installed && installed.source !== destination) throw new Error(`Another Grok plugin already uses the name ${name}.`);

  // Grok copies a local plugin on install. The copied descriptors refer back to these stable launchers
  // so rerunning setup can change release paths and runtime flags without an uninstall/reinstall gap.
  const run = (...args) => `exec ${[node, adapter, ...args].map(shellQuote).join(' ')}\n`;
  const server = { command: '/bin/sh', args: [join(destination, 'relay.sh')] };
  const handler = { type: 'command', command: '/bin/sh', args: [join(destination, 'hook.sh')], timeout: 10 };
  const hooks = Object.fromEntries(['UserPromptSubmit', 'Stop', 'StopCancelled', 'StopFailure', 'SessionEnd']
    .map(event => [event, [{ hooks: [handler] }]]));
  // Grok's backstop for turns that send no end report (a rewind, a superseded turn).
  hooks.Notification = [{ matcher: 'idle_prompt', hooks: [handler] }];
  withPackage(destination, 'grok', {
    '.grok-plugin/plugin.json': json({ name, version: '0.1.0', description: 'Computer use through LCU.' }),
    '.mcp.json': json({ mcpServers: { lcu: server } }),
    'hooks/hooks.json': json({ hooks }),
    'relay.sh': run(...command),
    'hook.sh': run('--hook'),
  }, pkg => installed ? grok('enable', name) : grok('install', pkg, '--trust'));
}

// MiniMax Code's default user profile. Project hooks require separate opt-in and cannot register the server.
export function configureMcode(home, command, node, release, { scope = 'user' } = {}) {
  if (scope !== 'user') throw new Error('MiniMax Code requires --scope user.');
  if (process.platform === 'win32') throw new Error('MiniMax Code is not supported on Windows yet.');
  const adapter = join(release, 'adapters/mcode.mjs');
  if (!existsSync(adapter)) throw new Error(`LCU MiniMax Code relay missing: ${adapter}`);
  const mcpPath = join(home, '.minimax/mcp.json');
  const hooksPath = join(home, '.minimax/hooks.json');
  const before = readFile(mcpPath);
  const hooksBefore = readFile(hooksPath);
  const mcp = parseJson(before);
  const config = hooksBefore === null ? { enabled: true } : parseJson(hooksBefore);
  if (!isObject(mcp)) throw new Error(`Expected an object in ${mcpPath}`);
  if (!isObject(config) || config.enabled !== true) {
    throw new Error(`MiniMax Code user hooks are disabled. Review and enable them first: ${hooksPath}`);
  }
  const servers = member(mcp, 'mcpServers', {}, `Invalid mcpServers in ${mcpPath}`);
  const existing = servers.lcu;
  if (existing !== undefined && (!isObject(existing) || existing.type !== 'stdio' ||
      existing.enabled !== true || !Array.isArray(existing.args) ||
      typeof existing.args[0] !== 'string' || !existing.args[0].endsWith('/adapters/mcode.mjs'))) {
    throw new Error(`Refusing to replace an unrelated or disabled lcu server in ${mcpPath}`);
  }
  servers.lcu = { timeout: 120000, ...existing, type: 'stdio', command: String(node), args: [adapter, ...command], enabled: true };
  const hooks = member(config, 'hooks', {}, `Invalid hooks in ${hooksPath}`);
  const hookCommand = `exec ${shellQuote(String(node))} ${shellQuote(adapter)} --hook`;
  for (const event of ['PreToolUse', 'UserPromptSubmit', 'Stop', 'SessionEnd']) {
    const groups = member(hooks, event, [], `Invalid ${event} in ${hooksPath}`);
    const kept = [];
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks)) throw new Error(`Invalid ${event} group in ${hooksPath}`);
      const other = group.hooks.filter(handler => {
        if (handler?.type !== 'command' || handler.name !== 'LCU MiniMax Code' ||
            !/^exec .*\/adapters\/mcode\.mjs'? --hook$/.test(handler.command)) return true;
        if (handler.enabled === false) throw new Error(`LCU ${event} hook disabled in ${hooksPath}`);
        return false;
      });
      if (other.length || !group.hooks.length) kept.push({ ...group, hooks: other });
    }
    const handler = { type: 'command', name: 'LCU MiniMax Code', command: hookCommand, timeout: event === 'SessionEnd' ? 3 : 10 };
    kept.push(event === 'PreToolUse' ? { matcher: 'mcp__lcu__js|mcp__lcu__js_reset', hooks: [handler] } : { hooks: [handler] });
    hooks[event] = kept;
  }
  const count = Object.values(hooks).flat().reduce((n, group) => n + (Array.isArray(group?.hooks) ? group.hooks.length : 0), 0);
  if (count > 64 || Buffer.byteLength(json(config)) > 256 * 1024) throw new Error(`MiniMax Code hook limit exceeded: ${hooksPath}`);
  applyChanges([change(mcpPath, before, json(mcp)), change(hooksPath, hooksBefore, json(config))]);
  return { mcpPath, hooksPath };
}
