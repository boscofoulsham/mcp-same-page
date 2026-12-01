import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.join(here, 'fixtures');
export const BIN = path.join(here, '..', 'bin', 'mcp-sync.js');

export function fixture(rel) {
  return fs.readFileSync(path.join(FIXTURES, rel), 'utf8');
}

/** A throwaway HOME plus a project folder inside it. */
export function sandbox() {
  // realpath: on macOS the temp folder is behind a symlink (/var -> /private/var), and a
  // child process reports the real path as its cwd
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sync-test-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  return { root, home, project };
}

export function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Run the real CLI in a child process with HOME pointed at the sandbox. */
export function run(sb, args, extraEnv = {}) {
  const env = { PATH: process.env.PATH, HOME: sb.home, USERPROFILE: sb.home, NO_COLOR: '1', ...extraEnv };
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: sb.project, env, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: r.stdout + r.stderr };
}

/** Snapshot every file under a folder: path -> contents. */
export function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

export function ctxFor(sb, extra = {}) {
  return { home: sb.home, cwd: sb.project, projectDir: sb.project, env: {}, platform: 'linux', ...extra };
}
