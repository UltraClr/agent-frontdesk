// `npm start`: runs the server, building first only when `dist` is older than the sources.
// A full build takes about 20 seconds on every core of this machine (vite + tsc), so building on
// every launch made starting the console the heaviest thing it ever did — a fan on, hot machine
// for a build whose output had not changed. `npm run start:build` still builds unconditionally.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputs = ['dist/server/server.js', path.join('dist', 'public', 'index.html')];
const skipped = new Set(['node_modules', 'dist', '.git', 'exports']);

/** The most recently written file under `dir`, and inside it, ignoring build output. */
function newest(dir) {
  let at = 0;
  const walk = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (skipped.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      try { at = Math.max(at, fs.statSync(full).mtimeMs); } catch { /* removed while walking */ }
    }
  };
  walk(dir);
  return at;
}

// The files that decide how the sources become `dist`. `package.json` is not one of them: a version
// bump rewrites it without changing the output, and a dependency edit goes through `npm install`.
let configAt = 0;
for (const name of fs.readdirSync(root)) {
  if (!/^(vite\.config\.|tsconfig.*\.json$|index\.html$)/.test(name)) continue;
  try { configAt = Math.max(configAt, fs.statSync(path.join(root, name)).mtimeMs); } catch { /* removed */ }
}
const sourceAt = Math.max(newest(path.join(root, 'src')), configAt);

const outputTimes = outputs.map(name => {
  try { return fs.statSync(path.join(root, name)).mtimeMs; } catch { return 0; }
});
const built = Math.min(...outputTimes);
const fresh = built > 0 && built >= sourceAt;

if (fresh) {
  console.log('dist 与源码一致，跳过构建（改过源码后会自动重建；要强制构建用 npm run start:build）');
} else {
  console.log(built ? '源码比 dist 新，开始构建…' : '还没有可用的 dist，开始构建…');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['run', 'build'], { cwd: root, stdio: 'inherit', env: process.env, shell: process.platform === 'win32' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const child = spawn(process.execPath, [path.join(root, 'dist', 'server', 'server.js')], { cwd: root, stdio: 'inherit', env: process.env });
child.on('exit', code => process.exit(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
