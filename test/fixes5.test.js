// Builder tests for the round-5 fixes (the round-5 review), beyond the
// reviewer's own tests in test/review/round5.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, put, run, BIN } from './helpers.js';
import { main } from '../src/cli.js';
import { looksLikeSecret, maskLine, maskForms } from '../src/secrets.js';
import { editJson } from '../src/jsonfile.js';
import { editToml } from '../src/tomlfile.js';

const userYml = (sb) => path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml');
const projYml = (sb) => path.join(sb.project, 'mcp.yml');
const S = 'SECRETabc12345xyz02';
const PEM = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';

async function runIn(sb, args, env = {}) {
  const lines = [];
  const code = await main(args, { cwd: sb.project, home: sb.home, env, platform: 'linux', isTTY: false, stdout: (s) => lines.push(s), stderr: (s) => lines.push(s) });
  return { code, out: lines.join('\n') };
}

test('fixes5 M1: no secret anywhere in the old Codex or Claude Code file is printed by the dry run, --yes, status or prune', async () => {
  const sb = sandbox();
  put(path.join(sb.home, '.codex', 'config.toml'), [
    'model = "o3"',
    `notify = ["notify-send", "--api-key", "${S}1"]`,
    '',
    '[model_providers.az]',
    `api_key = '''${S}2'''`,
    `token = """${S}3"""`,
    'private_key = """',
    PEM,
    '"""',
    '',
    '[mcp_servers.old]',
    'command = "x"',
    `env = { API_KEY = '${S}4' }`,
    '',
  ].join('\n'));
  put(path.join(sb.home, '.claude.json'), JSON.stringify({ projects: { '/p': { mcpServers: { local: { command: 'x', env: { TOKEN: `${S}5` } } } } }, apiKey: `${S}6`, mcpServers: {} }, null, 2));
  put(userYml(sb), 'clients: [codex, claude-code]\nservers:\n  docs:\n    command: npx\n');
  for (const args of [['--user'], ['--user', '--prune'], ['--user', 'status'], ['--user', '--prune', '--yes'], ['--user', 'status']]) {
    const r = await runIn(sb, args);
    assert.ok(!r.out.includes('abc12345xyz') && !r.out.includes(PEM.slice(10, 40)), `${args.join(' ')} printed a secret:\n${r.out}`);
  }
});

test('fixes5 M1: maskLine masks one-line \'\'\' and """ strings and leaves plain ones', () => {
  assert.equal(maskLine(`api_key = '''${S}'''`), `api_key = '''***'''`);
  assert.equal(maskLine(`"api-key" = """${S}"""`), `"api-key" = """***"""`);
  assert.equal(maskLine(`instructions = '''be brief'''`), `instructions = '''be brief'''`);
});

test('fixes5 L1: IPv6 literal hosts that are references are parsed; plain IPv6 literals still work', () => {
  assert.equal(looksLikeSecret('https://[${V6}]:8443/sse?token=abc12345xyz', 'url'), true);
  assert.equal(looksLikeSecret('https://[${V6}]:${PORT}/sse', 'url'), false);
  assert.equal(looksLikeSecret('https://[::1]:8443/sse?token=abc12345xyz', 'url'), true);
});

test('fixes5 L2: maskForms includes the \\/-escaped form of a value with a slash', () => {
  assert.ok(maskForms('abc/def/ghi12345').includes('abc\\/def\\/ghi12345'));
});

test('fixes5 L3: a folder that can\'t be read gives a one-line error from sync and restore (simulated, so it runs as root too)', async () => {
  const sb = sandbox();
  put(userYml(sb), 'clients: [cursor]\nservers:\n  docs:\n    command: npx\n');
  fs.mkdirSync(path.join(sb.home, '.cursor'));
  assert.equal((await runIn(sb, ['--user', '--yes'])).code, 0);
  const denied = (p) => String(p).includes(`${path.sep}.cursor`);
  const deniedDir = (p) => denied(p) || String(p).endsWith(`${path.sep}backups`); // the backups folder can't be listed
  const orig = { lstatSync: fs.lstatSync, statSync: fs.statSync, existsSync: fs.existsSync, readdirSync: fs.readdirSync, native: fs.realpathSync.native };
  const eacces = (p) => Object.assign(new Error(`EACCES: permission denied, '${p}'`), { code: 'EACCES' });
  fs.lstatSync = (p, ...a) => (denied(p) ? (() => { throw eacces(p); })() : orig.lstatSync(p, ...a));
  fs.statSync = (p, ...a) => (denied(p) ? (() => { throw eacces(p); })() : orig.statSync(p, ...a));
  fs.existsSync = (p) => (denied(p) ? false : orig.existsSync(p));
  fs.readdirSync = (p, ...a) => (deniedDir(p) ? (() => { throw eacces(p); })() : orig.readdirSync(p, ...a));
  fs.realpathSync.native = (p, ...a) => (denied(p) ? (() => { throw eacces(p); })() : orig.native(p, ...a));
  try {
    const s = await runIn(sb, ['--user']);
    assert.equal(s.code, 1, s.out);
    assert.match(s.out, /can't be checked: a folder in its path can't be read \(EACCES\)/);
    const r = await runIn(sb, ['restore']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^mcp-same-page: EACCES: permission denied/m);
    assert.doesNotMatch(s.out + r.out, /at .*\.js:\d+/);
  } finally {
    Object.assign(fs, { lstatSync: orig.lstatSync, statSync: orig.statSync, existsSync: orig.existsSync, readdirSync: orig.readdirSync });
    fs.realpathSync.native = orig.native;
  }
});

test('fixes5 L4: sync refuses a named pipe as a client file or as mcp.yml instead of hanging', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  docs:\n    command: npx\n');
  if (spawnSync('mkfifo', [path.join(sb.project, '.mcp.json')]).status !== 0) return; // no mkfifo here
  const r = spawnSync(process.execPath, [BIN, '--yes'], {
    cwd: sb.project,
    env: { PATH: process.env.PATH, HOME: sb.home, NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 4000,
  });
  assert.notEqual(r.error?.code, 'ETIMEDOUT', 'sync hung on a named pipe');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /not a regular file \(a named pipe, socket or device\)/);
  fs.rmSync(path.join(sb.project, '.mcp.json'));
  fs.rmSync(projYml(sb));
  spawnSync('mkfifo', [projYml(sb)]);
  const c = run(sb, ['--yes']);
  assert.equal(c.code, 1, c.out);
  assert.match(c.out, /can't read .*mcp\.yml/);
});

test('fixes5 L5: removing a Codex server keeps the comments above its table; its inner comments go with it', () => {
  const text = 'model = "o3"\n\n# about a\n# second line\n[mcp_servers.a]\n# inside a\ncommand = "x"\n\n# about b\n[mcp_servers.b]\ncommand = "y"\n';
  const out = editToml(text, {}, ['a'], 'c.toml');
  assert.equal(out, 'model = "o3"\n\n# about a\n# second line\n\n# about b\n[mcp_servers.b]\ncommand = "y"\n');
  const both = editToml(text, { c: { command: 'z' } }, ['a', 'b'], 'c.toml');
  for (const c of ['# about a', '# about b']) assert.ok(both.includes(c), both);
});

test('fixes5 L6: an empty list in a one-line file stays one line; in a pretty file it is still spread out', () => {
  assert.equal(editJson('{"mcpServers":{}}', [[['mcpServers', 'a'], { command: 'a' }]], [], {}, 'f'), '{"mcpServers":{"a":{"command":"a"}}}\n');
  assert.equal(editJson('{}', [[['mcpServers', 'a'], { command: 'a' }]], [], {}, 'f'), '{\n  "mcpServers": {\n    "a": {\n      "command": "a"\n    }\n  }\n}\n', 'a new or empty file is written pretty');
  assert.equal(editJson('{\n  "mcpServers": {}\n}\n', [[['mcpServers', 'a'], { command: 'a' }]], [], {}, 'f'), '{\n  "mcpServers": {\n    "a": {\n      "command": "a"\n    }\n  }\n}\n');
});
