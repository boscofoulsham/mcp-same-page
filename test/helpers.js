import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.join(here, 'fixtures');
export const BIN = path.join(here, '..', 'bin', 'mcp-same-page.js');

export function fixture(rel) {
  return fs.readFileSync(path.join(FIXTURES, rel), 'utf8');
}

// every sandbox made by this test file, deleted when the file's tests finish
// (left behind, a full run used to add ~200 folders, some with 10 MB files, to /tmp)
const made = [];

/** Delete every sandbox made so far. Safe to call more than once. */
export function cleanupSandboxes() {
  while (made.length) {
    const dir = made.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // a test may have left a folder read-only: make it writable and try again
      try {
        const fix = (d) => {
          fs.chmodSync(d, 0o700);
          for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) fix(path.join(d, e.name));
        };
        fix(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* give up on this one */
      }
    }
  }
}
after(cleanupSandboxes);
process.on('exit', cleanupSandboxes); // also when a test file stops early

/** A throwaway HOME plus a project folder inside it. Deleted after the test file finishes. */
export function sandbox() {
  // realpath: on macOS the temp folder is behind a symlink (/var -> /private/var), and a
  // child process reports the real path as its cwd
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-same-page-test-')));
  made.push(root);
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
