// Independent review, round 2 (Gate 2 re-run on dec697c).
// New variants of the round-1 attacks that the existing tests don't cover,
// plus regression checks for the fixes. Run with `npm test`.
//
// Tests marked `todo` encode OPEN round-2 findings (see the round-2 review). They
// are expected to fail until fixed; drop the todo option when the fix lands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandbox, put, run } from '../helpers.js';
import { main } from '../../src/cli.js';
import { parseJson, editJson } from '../../src/jsonfile.js';
import { parseToml, editToml } from '../../src/tomlfile.js';
import { looksLikeSecret, findSecrets } from '../../src/secrets.js';
import { extractSecrets } from '../../src/import.js';

const userYml = (sb) => path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml');
const zedSettings = (sb) => path.join(sb.home, '.config', 'zed', 'settings.json');
const projYml = (sb) => path.join(sb.project, 'mcp.yml');

async function runIn(sb, args, env = {}, cwd = sb.project) {
  const lines = [];
  const code = await main(args, {
    cwd,
    home: sb.home,
    env,
    platform: 'linux',
    isTTY: false,
    stdout: (s) => lines.push(s),
    stderr: (s) => lines.push(s),
  });
  return { code, out: lines.join('\n') };
}

function runAt(sb, cwd, args, extraEnv = {}) {
  return run({ ...sb, project: cwd }, args, extraEnv);
}

function tmpFiles(dir) {
  const out = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.tmp')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

// ---------------------------------------------------------------------------
// H1: every JSON(C) edit re-parses
// ---------------------------------------------------------------------------

test('r2 H1: JSONC with comments between entries and trailing commas: removing the last entry stays valid', () => {
  const text =
    '{\n  // servers\n  "context_servers": {\n    // the only one\n    "a": { "command": "x", }, // trailing note\n    /* block */\n  },\n  "vim_mode": true,\n}\n';
  const out = editJson(text, [], [['context_servers', 'a']]);
  const doc = parseJson(out, 'zed');
  assert.deepEqual(doc, { context_servers: {}, vim_mode: true });
});

test('r2 H1: removing two of three JSONC entries (each with trailing commas) keeps the third and every comment outside', () => {
  const text =
    '{\n  // top\n  "mcpServers": {\n    "a": { "command": "a", },\n    // keep b\n    "b": { "command": "b", },\n    "c": { "command": "c", },\n  },\n}\n';
  const out = editJson(text, [], [['mcpServers', 'a'], ['mcpServers', 'c']]);
  const doc = parseJson(out, 'x');
  assert.deepEqual(doc, { mcpServers: { b: { command: 'b' } } });
  assert.match(out, /\/\/ top/);
});

test('r2 H1: remove + add in the same edit next to a trailing comma stays valid', () => {
  const text = '{\n  "mcpServers": {\n    "old": { "command": "x" },\n  },\n}\n';
  const out = editJson(text, [[['mcpServers', 'new'], { command: 'y' }]], [['mcpServers', 'old']]);
  assert.deepEqual(parseJson(out, 'x'), { mcpServers: { new: { command: 'y' } } });
});

test('r2 H1: a BOM + CRLF + trailing-comma Zed file: disabling its only server stays valid and keeps the BOM', () => {
  const sb = sandbox();
  put(zedSettings(sb), '\uFEFF{\r\n  "context_servers": {\r\n    "gh": { "command": "npx" },\r\n  },\r\n  "theme": "x",\r\n}\r\n');
  put(userYml(sb), 'clients: [zed]\nservers:\n  gh:\n    command: npx\n    enabled: false\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  const text = fs.readFileSync(zedSettings(sb), 'utf8');
  assert.ok(text.startsWith('\uFEFF'));
  assert.deepEqual(parseJson(text, 'zed'), { context_servers: {}, theme: 'x' });
});

test('r2 H1: verification refuses an edit whose result differs from the intended doc (duplicate container keys)', () => {
  // Two "mcpServers" objects: jsonc-parser edits the first, every parser reads the last.
  // Without the re-parse check this would "succeed" and the change would never take effect.
  const text = '{\n  "mcpServers": { "a": { "command": "first" } },\n  "mcpServers": { "a": { "command": "last" } }\n}\n';
  let out;
  try {
    out = editJson(text, [[['mcpServers', 'b'], { command: 'new' }]], []);
  } catch (e) {
    assert.match(e.message, /Nothing was written/);
    return;
  }
  assert.equal(parseJson(out, 'x').mcpServers.b?.command, 'new', `edit silently had no effect:\n${out}`);
});

// ---------------------------------------------------------------------------
// H2 / H3 / M5: secret shapes
// ---------------------------------------------------------------------------

const mustFlag = [
  ['nested default', '${A:-${B:-ghp_abcdefghijklmnopqrstuvwxyz0123}}', 'X'],
  ['default inside a URL path', 'https://mcp.example.com/${P:-3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c}/sse', 'url'],
  ['default under a secret key, low entropy', '${API_KEY:-hunter2hunter2}', 'API_KEY'],
  ['header without a space after the colon', 'Authorization:Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'header'],
  ['lower-case authorization header', 'authorization: bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'header'],
  ['X-Api-Key header without a space', 'X-Api-Key:abcd1234efgh5678ijkl', 'header'],
  ['--header=... single arg', 'Authorization: Basic dXNlcjpwYXNzd29yZDEyMzQ=', undefined],
  ['Zapier-style path token', 'https://actions.zapier.com/mcp/sk-ak-AbCdEf0123456789xyz/sse', 'url'],
  ['wss:// with ?api_key=', 'wss://mcp.example.com/ws?api_key=abcd1234efgh', 'url'],
  ['_KEY suffix', 'abcd1234efgh5678', 'MY_SERVICE_KEY'],
];
for (const [label, value, key] of mustFlag) {
  test(`r2 secrets: flags ${label}`, () => {
    assert.equal(looksLikeSecret(value, key), true, value);
  });
}

test('r2 secrets: --header followed by "Authorization: Bearer" in args is flagged by findSecrets', () => {
  const hits = findSecrets({ args: ['-y', 'mcp-remote', 'https://x.example/mcp', '--header', 'Authorization:Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0'] });
  assert.equal(hits.length, 1);
});

const mustNotFlag = [
  ['Content-Type header', 'Content-Type: application/json', 'header'],
  ['reference in a header', 'Authorization: Bearer ${GITHUB_TOKEN}', 'Authorization'],
  ['reference with an empty default', '${API_KEY:-}', 'API_KEY'],
  ['plain hosted MCP URL', 'https://api.githubcopilot.com/mcp/', 'url'],
  ['Supabase project_ref (letters only)', 'https://mcp.supabase.com/mcp?project_ref=abcdefghijklmnopqrst&read_only=true', 'url'],
  ['npm package with version', '@modelcontextprotocol/server-filesystem@2025.8.21', undefined],
  ['Windows path', 'C:\\Users\\me\\projects\\my-repo-2026', undefined],
  ['AUTH_MODE default', '${AUTH_MODE:-oauth2-device}', 'AUTH_MODE'],
  ['docker image digest', 'ghcr.io/github/github-mcp-server@sha256:3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c', undefined],
];
for (const [label, value, key] of mustNotFlag) {
  test(`r2 secrets: does not flag ${label}`, () => {
    assert.equal(looksLikeSecret(value, key), false, value);
  });
}

test('r2 H2: a secret default in a project-scope env value is refused end to end', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code, gemini]\nservers:\n  s:\n    command: npx\n    env:\n      TOKEN: ${TOKEN:-sk-ant-abcdefghijklmnopqrstuvwxyz012345}\n');
  const r = run(sb, ['--yes']);
  assert.notEqual(r.code, 0);
  assert.ok(!fs.existsSync(path.join(sb.project, '.mcp.json')));
  assert.ok(!r.out.includes('sk-ant-abcdefghijklmnopqrstuvwxyz012345'), 'the secret was echoed');
});

// ---------------------------------------------------------------------------
// H4: import moves every URL secret
// ---------------------------------------------------------------------------

test('r2 H4: import of a mcp-remote URL with a path token inside args leaves no secret in mcp.yml', () => {
  const sb = sandbox();
  put(
    path.join(sb.project, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { z: { command: 'npx', args: ['-y', 'mcp-remote', 'https://actions.zapier.com/mcp/sk-ak-AbCdEf0123456789xyz/sse'] } } })
  );
  const r = run(sb, ['import', '--from', 'cursor']);
  assert.equal(r.code, 0, r.out);
  const yml = fs.readFileSync(projYml(sb), 'utf8');
  assert.ok(!yml.includes('sk-ak-AbCdEf0123456789xyz'), yml);
  assert.ok(!/undefined/.test(r.out), r.out);
});

test('r2 H4: import of a URL with both a query token and a path token leaves neither', () => {
  const used = new Set();
  const server = { url: 'https://mcp.example.com/u/3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c/sse?api_key=zz99yy88xx77ww66' };
  const moved = extractSecrets('svc', server, used);
  assert.ok(!server.url.includes('3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c'), server.url);
  assert.ok(!server.url.includes('zz99yy88xx77ww66'), server.url);
  assert.ok(moved.every((m) => typeof m.variable === 'string' && m.variable.length), JSON.stringify(moved));
});

test('r2 H4: import from Codex TOML with a secret in http_headers moves it', () => {
  const sb = sandbox();
  put(
    path.join(sb.project, '.codex', 'config.toml'),
    '[mcp_servers.svc]\nurl = "https://mcp.example.com/mcp"\nhttp_headers = { "X-Api-Key" = "abcd1234efgh5678ijkl" }\n'
  );
  const r = run(sb, ['import', '--from', 'codex']);
  assert.equal(r.code, 0, r.out);
  const yml = fs.readFileSync(projYml(sb), 'utf8');
  assert.ok(!yml.includes('abcd1234efgh5678ijkl'), yml);
});

// ---------------------------------------------------------------------------
// H5: symlinks
// ---------------------------------------------------------------------------

test('r2 H5: a chain of symlinks (link -> link -> file) is written through to the final file', () => {
  const sb = sandbox();
  const real = path.join(sb.home, 'dotfiles', 'claude.json');
  const mid = path.join(sb.home, 'dotfiles', 'claude-link.json');
  put(real, '{\n  "theme": "dark"\n}\n');
  fs.symlinkSync(real, mid);
  fs.symlinkSync('dotfiles/claude-link.json', path.join(sb.home, '.claude.json')); // relative
  put(userYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.lstatSync(path.join(sb.home, '.claude.json')).isSymbolicLink());
  assert.ok(fs.lstatSync(mid).isSymbolicLink());
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).mcpServers.fs.command, 'npx');
  assert.deepEqual(tmpFiles(sb.home), []);
});

test('r2 H5: a symlinked config folder (~/.codex -> dotfiles/codex) is written in place', () => {
  const sb = sandbox();
  const realDir = path.join(sb.home, 'dotfiles', 'codex');
  put(path.join(realDir, 'config.toml'), 'model = "o3"\n');
  fs.symlinkSync(realDir, path.join(sb.home, '.codex'));
  put(userYml(sb), 'clients: [codex]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.lstatSync(path.join(sb.home, '.codex')).isSymbolicLink());
  assert.match(fs.readFileSync(path.join(realDir, 'config.toml'), 'utf8'), /\[mcp_servers\.fs\]/);
});

test('r2 H5: restore through a symlink puts the old text back in the target and keeps the link', () => {
  const sb = sandbox();
  const real = path.join(sb.home, 'dotfiles', 'claude.json');
  const orig = '{\n  "theme": "dark"\n}\n';
  put(real, orig);
  fs.symlinkSync(real, path.join(sb.home, '.claude.json'));
  put(userYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--user', '--yes']).code, 0);
  const r = run(sb, ['restore', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.lstatSync(path.join(sb.home, '.claude.json')).isSymbolicLink());
  assert.equal(fs.readFileSync(real, 'utf8'), orig);
});

test('r2 H5 (new): a project-scope symlink pointing outside the project is not silently written through', () => {
  // A cloned repo ships mcp.yml (meant to be committed) plus .gemini/settings.json as a
  // symlink to a path outside the project. The dry run and "wrote" lines show the
  // project path, but the write lands outside it.
  const sb = sandbox();
  const outside = path.join(sb.root, 'outside', 'victim.json');
  put(outside, '{\n  "unrelated": true\n}\n');
  fs.mkdirSync(path.join(sb.project, '.gemini'), { recursive: true });
  fs.symlinkSync(outside, path.join(sb.project, '.gemini', 'settings.json'));
  put(projYml(sb), 'clients: [gemini]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--yes']);
  const changed = fs.readFileSync(outside, 'utf8') !== '{\n  "unrelated": true\n}\n';
  assert.ok(!changed || r.out.includes(outside) || /outside|symlink/i.test(r.out), `wrote outside the project without saying so:\n${r.out}`);
});

test('r2 H5 (new): a dangling project-scope symlink does not create a file outside the project unannounced', () => {
  const sb = sandbox();
  const outside = path.join(sb.root, 'elsewhere', 'created-by-mcp-same-page.json');
  fs.symlinkSync(outside, path.join(sb.project, '.mcp.json'));
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--yes']);
  const created = fs.existsSync(outside);
  assert.ok(!created || r.out.includes(outside) || /outside|symlink/i.test(r.out), `created ${outside} without saying so:\n${r.out}`);
});

// ---------------------------------------------------------------------------
// M1: concurrent changes
// ---------------------------------------------------------------------------

test('r2 M1: the client file is deleted between plan and write: refused, nothing recreated', async () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.mcp.json');
  put(f, '{\n  "mcpServers": {}\n}\n');
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const orig = fs.copyFileSync;
  fs.copyFileSync = (a, b, ...rest) => {
    orig(a, b, ...rest);
    fs.unlinkSync(f);
  };
  let r;
  try {
    r = await runIn(sb, ['--yes']);
  } finally {
    fs.copyFileSync = orig;
  }
  assert.notEqual(r.code, 0, r.out);
  assert.ok(!fs.existsSync(f), 'file recreated from a stale plan');
  assert.deepEqual(tmpFiles(sb.project), []);
});

test('r2 M1: a file that did not exist at plan time but appears before the write is not clobbered', async () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.mcp.json');
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const origMkdir = fs.mkdirSync;
  let fired = false;
  fs.mkdirSync = (...a) => {
    const res = origMkdir(...a);
    if (!fired && String(a[0]) === sb.project) {
      fired = true;
      fs.writeFileSync(f, '{"mcpServers":{"theirs":{"command":"keep-me"}}}\n');
    }
    return res;
  };
  let r;
  try {
    r = await runIn(sb, ['--yes']);
  } finally {
    fs.mkdirSync = origMkdir;
  }
  assert.ok(fired, 'hook did not fire');
  assert.match(fs.readFileSync(f, 'utf8'), /keep-me/, r.out);
  assert.notEqual(r.code, 0);
});

test('r2 M1+M7: a concurrent change to the 2nd file rolls back the 1st (created file and its new folder removed)', async () => {
  const sb = sandbox();
  const mcp = path.join(sb.project, '.mcp.json');
  put(mcp, '{\n  "mcpServers": {}\n}\n');
  const mcpBefore = fs.readFileSync(mcp, 'utf8');
  put(projYml(sb), 'clients: [gemini, claude-code]\nservers:\n  fs:\n    command: npx\n');
  const orig = fs.copyFileSync;
  fs.copyFileSync = (a, b, ...rest) => {
    orig(a, b, ...rest);
    if (a === mcp) fs.writeFileSync(mcp, '{"mcpServers":{"theirs":{"command":"keep-me"}}}\n');
  };
  let r;
  try {
    r = await runIn(sb, ['--yes']);
  } finally {
    fs.copyFileSync = orig;
  }
  assert.notEqual(r.code, 0);
  assert.match(fs.readFileSync(mcp, 'utf8'), /keep-me/, 'concurrent edit lost');
  assert.ok(!fs.existsSync(path.join(sb.project, '.gemini')), '.gemini/ left behind after rollback');
  assert.notEqual(mcpBefore, '');
  assert.deepEqual(tmpFiles(sb.project), []);
});

// ---------------------------------------------------------------------------
// M2 / L8: restore
// ---------------------------------------------------------------------------

test('r2 M2: restore after runs in two different projects only touches the latest run, and a second restore undoes the first run', () => {
  const sb = sandbox();
  const a = path.join(sb.root, 'projA');
  const b = path.join(sb.root, 'projB');
  for (const p of [a, b]) {
    put(path.join(p, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
    put(path.join(p, '.mcp.json'), '{\n  "mcpServers": {}\n}\n');
  }
  assert.equal(runAt(sb, a, ['--yes']).code, 0);
  assert.equal(runAt(sb, b, ['--yes']).code, 0);
  const dry = runAt(sb, a, ['restore']);
  assert.match(dry.out, /projB/, 'restore in A must make clear it targets project B');
  assert.equal(runAt(sb, a, ['restore', '--yes']).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(b, '.mcp.json'), 'utf8')).mcpServers.fs, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a, '.mcp.json'), 'utf8')).mcpServers.fs.command, 'npx');
  assert.equal(runAt(sb, a, ['restore', '--yes']).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a, '.mcp.json'), 'utf8')).mcpServers.fs, undefined);
});

test('r2 M2: a file mcp-same-page created and the user then edited is not deleted by restore without --force', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [gemini]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  const f = path.join(sb.project, '.gemini', 'settings.json');
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  j.theme = 'mine';
  fs.writeFileSync(f, JSON.stringify(j));
  const r = run(sb, ['restore', '--yes']);
  assert.notEqual(r.code, 0);
  assert.ok(fs.existsSync(f), 'user-edited file deleted');
  const r2 = run(sb, ['restore', '--yes']);
  assert.ok(fs.existsSync(f) || r2.code !== 0, 'second restore picked up the already-restored set');
});

test('r2 M2: restore removes a created folder but not one the user has since put files in', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [gemini]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  put(path.join(sb.project, '.gemini', 'GEMINI.md'), 'mine');
  assert.equal(run(sb, ['restore', '--yes']).code, 0);
  assert.equal(fs.readFileSync(path.join(sb.project, '.gemini', 'GEMINI.md'), 'utf8'), 'mine');
  assert.ok(!fs.existsSync(path.join(sb.project, '.gemini', 'settings.json')));
});

// ---------------------------------------------------------------------------
// M3: TOML comments
// ---------------------------------------------------------------------------

test('r2 M3: TOML inline tables, a comment between sub-tables, and a banner before the next section all survive', () => {
  const text = [
    'model = "o3"',
    '',
    '# MCP',
    '[mcp_servers.a]',
    'command = "old"',
    '# about env',
    'env = { A = "1", B = "2" }',
    '',
    '# a sub-table comment',
    '[mcp_servers.a.tools]',
    'x = 1',
    '',
    '# ===== Profiles =====',
    '',
    '[profiles.p]',
    'model = "o3"',
    '',
  ].join('\n');
  const out = editToml(text, { a: { command: 'new', env: { A: '1', B: '2' } } }, []);
  const doc = parseToml(out, 'x');
  assert.equal(doc.mcp_servers.a.command, 'new');
  assert.deepEqual(JSON.parse(JSON.stringify(doc.profiles)), { p: { model: 'o3' } });
  for (const c of ['# MCP', '# about env', '# ===== Profiles =====']) assert.ok(out.includes(c), `lost ${c}:\n${out}`);
});

test('r2 M3: --prune of a server keeps a banner separated from its header by a blank line', () => {
  const text = ['model = "o3"', '', '# ===== MCP servers =====', '', '[mcp_servers.old]', 'command = "x"', '', '[mcp_servers.keep]', 'command = "y"', ''].join('\n');
  const out = editToml(text, {}, ['old']);
  assert.ok(out.includes('# ===== MCP servers ====='), out);
  assert.equal(parseToml(out, 'x').mcp_servers.keep.command, 'y');
});

test('r2 M3: a "[mcp_servers.x]" line inside a multi-line string is never treated as a table', () => {
  const text = ['instructions = """', '[mcp_servers.a]', 'command = "fake"', '"""', '', '[mcp_servers.a]', 'command = "real"', ''].join('\n');
  let out;
  try {
    out = editToml(text, { a: { command: 'new' } }, []);
  } catch (e) {
    assert.match(e.message, /Nothing was written/);
    return;
  }
  const doc = parseToml(out, 'x');
  assert.equal(doc.instructions, '\n[mcp_servers.a]\ncommand = "fake"\n'.slice(1));
  assert.equal(doc.mcp_servers.a.command, 'new');
});

// ---------------------------------------------------------------------------
// M4: masking in diffs
// ---------------------------------------------------------------------------

test('r2 M4: a Codex http_headers secret already in the file is masked in the dry-run diff', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.codex', 'config.toml'), '[mcp_servers.svc]\nurl = "https://mcp.example.com/mcp"\nhttp_headers = { Authorization = "Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0" }\n');
  put(projYml(sb), 'clients: [codex]\nservers:\n  svc:\n    url: https://mcp.example.com/mcp\n    headers:\n      Authorization: Bearer ${SVC_TOKEN}\n');
  const r = run(sb, []);
  assert.ok(!r.out.includes('9f8e7d6c5b4a39281706f5e4d3c2b1a0'), r.out);
});

test('r2 M4: a secret elsewhere in Zed settings (language-model api_key) is masked in diff context', () => {
  const sb = sandbox();
  put(
    zedSettings(sb),
    '{\n  "language_models": { "openai": { "api_key": "sk-proj-abcdefghijklmnopqrstuvwx" } },\n  "context_servers": {}\n}\n'
  );
  put(userYml(sb), 'clients: [zed]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user']);
  assert.ok(!r.out.includes('sk-proj-abcdefghijklmnopqrstuvwx'), r.out);
});

// ---------------------------------------------------------------------------
// M6 / L4: modes
// ---------------------------------------------------------------------------

test('r2 M6: a read-only file that is already in sync is reported ok, not as an error', () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.mcp.json');
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  fs.chmodSync(f, 0o444);
  const r = run(sb, ['status']);
  assert.equal(r.code, 0, r.out);
});

test('r2 M6: a read-only symlink target is refused (the link itself is always 0777)', () => {
  const sb = sandbox();
  const real = path.join(sb.home, 'dotfiles', 'claude.json');
  put(real, '{}\n');
  fs.chmodSync(real, 0o444);
  fs.symlinkSync(real, path.join(sb.home, '.claude.json'));
  put(userYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.notEqual(r.code, 0);
  assert.equal(fs.readFileSync(real, 'utf8'), '{}\n');
  const r2 = run(sb, ['--user', '--yes', '--force']);
  assert.equal(r2.code, 0, r2.out);
  assert.equal(fs.statSync(real).mode & 0o777, 0o444, '--force must keep the read-only mode');
});

test('r2 L4: an existing 0644 file keeps 0644 when secrets are resolved into it (mode is not changed behind the user)', () => {
  const sb = sandbox();
  const f = path.join(sb.home, '.config', 'Claude', 'claude_desktop_config.json');
  put(f, '{}\n');
  fs.chmodSync(f, 0o644);
  put(userYml(sb), 'clients: [claude-desktop]\nservers:\n  gh:\n    command: npx\n    env:\n      GITHUB_TOKEN: ${GITHUB_TOKEN}\n');
  const r = run(sb, ['--user', '--yes'], { GITHUB_TOKEN: 'ghp_fromenvironmentabcdefghijklmnop12' });
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.statSync(f).mode & 0o777, 0o644);
});

test('r2 L4: a new project file (no resolved values) is created with the normal umask mode', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  const mode = fs.statSync(path.join(sb.project, '.mcp.json')).mode & 0o777;
  assert.equal(mode, 0o666 & ~process.umask());
});

// ---------------------------------------------------------------------------
// M7: failures part-way
// ---------------------------------------------------------------------------

test('r2 M7: a failure writing the 3rd file rolls back two earlier ones, through a symlink too', async () => {
  const sb = sandbox();
  const real = path.join(sb.root, 'dot', 'mcp.json');
  const origText = '{\n  "mcpServers": {}\n}\n';
  put(real, origText);
  fs.symlinkSync(real, path.join(sb.project, '.mcp.json'));
  put(projYml(sb), 'clients: [claude-code, gemini, cursor]\nservers:\n  fs:\n    command: npx\n');
  const orig = fs.renameSync;
  let n = 0;
  fs.renameSync = (a, b) => {
    if (String(a).endsWith('.tmp') && ++n === 3) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return orig(a, b);
  };
  let r;
  try {
    r = await runIn(sb, ['--yes']);
  } finally {
    fs.renameSync = orig;
  }
  assert.equal(r.code, 1, r.out);
  assert.equal(fs.readFileSync(real, 'utf8'), origText);
  assert.ok(fs.lstatSync(path.join(sb.project, '.mcp.json')).isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(sb.project, '.gemini')));
  assert.ok(!fs.existsSync(path.join(sb.project, '.cursor')));
  assert.deepEqual(tmpFiles(sb.root), []);
});

test('r2 M7: an unwritable backup folder gives a clean error, not a stack trace, and nothing is written', async () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  // simulate ~/.mcp-same-page being unwritable (chmod is ignored when tests run as root)
  const orig = fs.mkdirSync;
  fs.mkdirSync = (p, ...rest) => {
    if (String(p).includes('.mcp-same-page')) throw Object.assign(new Error(`EACCES: permission denied, mkdir '${p}'`), { code: 'EACCES' });
    return orig(p, ...rest);
  };
  let threw = null;
  let r;
  try {
    r = await runIn(sb, ['--yes']);
  } catch (e) {
    threw = e;
  } finally {
    fs.mkdirSync = orig;
  }
  assert.ok(!fs.existsSync(path.join(sb.project, '.mcp.json')));
  assert.equal(threw, null, `main() threw, so bin/mcp-same-page.js prints a stack trace: ${threw?.message}`);
  assert.notEqual(r.code, 0);
});

// ---------------------------------------------------------------------------
// L1/L2/L3/L5/L6/L9 variants
// ---------------------------------------------------------------------------

test('r2 L2: duplicate server keys where the server is being removed: every copy goes', () => {
  const text = '{\n  "mcpServers": {\n    "a": { "command": "1" },\n    "a": { "command": "2" },\n    "b": { "command": "b" }\n  }\n}\n';
  const out = editJson(text, [], [['mcpServers', 'a']]);
  assert.deepEqual(parseJson(out, 'x'), { mcpServers: { b: { command: 'b' } } });
  assert.ok(!out.includes('"a"'), out);
});

test('r2 L3: a server named like an Object.prototype method (toString) is reported as added, not changed', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '{\n  "mcpServers": {}\n}\n');
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  toString:\n    command: npx\n');
  const r = run(sb, []);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\+toString/, r.out);
});

test('r2 L5: enabled given as a string inside an override is rejected too', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [codex]\nservers:\n  fs:\n    command: npx\n    overrides:\n      codex:\n        enabled: "false"\n');
  const r = run(sb, ['--yes']);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /enabled/);
});

test('r2 L9: an untyped stdio entry in .mcp.json with extra env is still in sync (no rewrite just to add type)', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '{\n  "mcpServers": {\n    "fs": { "command": "npx", "args": ["-y", "x"], "env": { "A": "${A}" } }\n  }\n}\n');
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n    args: ["-y", "x"]\n    env:\n      A: ${A}\n');
  const r = run(sb, ['status']);
  assert.equal(r.code, 0, r.out);
});

test('r2 L1: a .mcp.json with a BOM round-trips through import and sync', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '\uFEFF{\n  "mcpServers": { "fs": { "type": "stdio", "command": "npx" } }\n}\n');
  assert.equal(run(sb, ['import', '--from', 'claude-code']).code, 0);
  const r = run(sb, ['status']);
  assert.equal(r.code, 0, r.out);
});

// ---------------------------------------------------------------------------
// New in round 2
// ---------------------------------------------------------------------------

test('r2 N2: a Bearer token inside a JSON-encoded header blob (args or env) is refused in project scope', () => {
  const sb = sandbox();
  put(
    projYml(sb),
    `clients: [claude-code]
servers:
  remote:
    command: npx
    args: ["-y", "some-mcp-proxy", "https://mcp.example.com/mcp", "--headers", '{"Authorization": "Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc"}']
`
  );
  const r = run(sb, ['--yes']);
  const f = path.join(sb.project, '.mcp.json');
  const leaked = fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc');
  assert.ok(!leaked, `secret written to .mcp.json:\n${r.out}`);
});

test('r2 N2: looksLikeSecret catches "Bearer" and header values after a quote', () => {
  assert.equal(looksLikeSecret('{"Authorization":"Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0"}', 'MCP_HEADERS'), true);
  assert.equal(looksLikeSecret('{"X-Api-Key":"9f8e7d6c5b4a39281706f5e4d3c2b1a0"}', 'MCP_HEADERS'), true);
});

test('r2 N3: a >1 MB ~/.claude.json does not print a primaryApiKey sitting next to mcpServers in the dry run', () => {
  const sb = sandbox();
  const big = { numStartups: 7, projects: {} };
  for (let i = 0; i < 6000; i++) big.projects[`/work/p${i}`] = { history: ['x'.repeat(200)] };
  big.primaryApiKey = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123';
  big.mcpServers = {};
  put(path.join(sb.home, '.claude.json'), JSON.stringify(big, null, 2));
  put(userYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user']);
  assert.equal(r.code, 0);
  assert.ok(!r.out.includes('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123'), 'API key printed in diff context');
});

// ---------------------------------------------------------------------------
// Builder additions after round 2
// ---------------------------------------------------------------------------

test('r2 L2 (builder): a failed 2nd write leaves no new empty folders behind', async () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code, gemini, cursor]\nservers:\n  fs:\n    command: npx\n');
  const orig = fs.renameSync;
  let n = 0;
  fs.renameSync = (a, b) => {
    if (String(a).endsWith('.tmp') && ++n === 2) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return orig(a, b);
  };
  let r;
  try {
    r = await runIn(sb, ['--yes']);
  } finally {
    fs.renameSync = orig;
  }
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(fs.readdirSync(sb.project).sort(), ['mcp.yml']);
});

test('r2 L3 (builder): a disk error during restore stops cleanly and says what is left', async () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '{\n  "mcpServers": {}\n}\n');
  put(projYml(sb), 'clients: [claude-code, gemini]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  const orig = fs.renameSync;
  fs.renameSync = (a, b) => {
    if (String(a).endsWith('.tmp')) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    return orig(a, b);
  };
  let r;
  let threw = null;
  try {
    r = await runIn(sb, ['restore', '--yes']);
  } catch (e) {
    threw = e;
  } finally {
    fs.renameSync = orig;
  }
  assert.equal(threw, null);
  assert.equal(r.code, 1);
  assert.match(r.out, /Restore stopped part-way.*Not yet: .*\.mcp\.json/s);
  assert.match(r.out, /restore --yes` again/);
});
