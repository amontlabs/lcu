// A minimal LCU release tree, as `lcu setup` installs it, selecting a fake app that holds @oai/cua-repl
// task-completion files. Symbolic links and execute bits as the macOS and Linux release trees have them.
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Write the tree under `directory`. The app has the macOS (`darwin`) or Linux resource layout and the
 * task-completion `files` ({name: text}); `bin/lcu` runs `server` (an MCP server script) with this Node, or
 * does nothing. Returns `{app, root, launcher, instructions}`.
 */
export function releaseTree(directory, { platform = 'darwin', files = {}, server } = {}) {
  const app = join(directory, `app-${platform}`);
  const instructions = join(app, ...(platform === 'darwin' ? ['Contents', 'Resources'] : ['resources']),
    'cua_node', 'lib', 'node_modules', '@oai', 'cua-repl', 'instructions');
  mkdirSync(instructions, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(instructions, name), text);
  const root = join(directory, `release-${platform}`);
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(join(root, 'lcu'), { recursive: true });
  const launcher = join(root, 'bin', 'lcu');
  writeFileSync(launcher, server
    ? `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(server)} "$@"\n` : '#!/bin/sh\n');
  writeFileSync(join(root, 'bin', 'lcu-session'), '#!/bin/sh\n');
  for (const name of ['lcu', 'lcu-session']) chmodSync(join(root, 'bin', name), 0o755);
  writeFileSync(join(root, 'lcu', 'runtime.mjs'), '');
  writeFileSync(join(root, 'lcu', 'session.mjs'), '');
  writeFileSync(join(root, 'installation.json'), JSON.stringify({ platform, app }));
  symlinkSync(app, join(root, 'app'), 'dir');
  return { app, root, launcher, instructions };
}
