// Independent review (Gate 2): adversarial tests written without the builder's context.
// Run with: node --test test/review/
//
// Tests named "review: ..." encode the behaviour the tool promises (never corrupt or lose a
// user's config, never write a secret into a project file). A failing test here is a finding;
// see the round-1 review for the severity and suggested fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox, put, run, snapshot } from '../helpers.js';
import { main } from '../../src/cli.js';
import { getClient } from '../../src/clients/index.js';
import { parseJson, editJson } from '../../src/jsonfile.js';
import { parseToml, editToml } from '../../src/tomlfile.js';

const userYml = (sb) => path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml');
const zedSettings = (sb) => path.join(sb.home, '.config', 'zed', 'settings.json');

/** Run main() in-process, collecting output. */
async function runIn(sb, args, env = {}) {
  const lines = [];
  const code = await main(args, {
    cwd: sb.project,
    home: sb.home,
    env,
    platform: 'linux',
    isTTY: false,
    stdout: (s) => lines.push(s),
    stderr: (s) => lines.push(s),
  });
  return { code, out: lines.join('\n') };
}

const plain = (o) => JSON.parse(JSON.stringify(o));

function assertValidJson(file) {
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotThrow(() => parseJson(text, file), `${file} must still parse after mcp-same-page wrote it:\n${text}`);
}

// ---------------------------------------------------------------------------
// 1. Never corrupt an existing config
// ---------------------------------------------------------------------------

test('review: disabling the only Zed server in a settings.json with trailing commas keeps it valid JSONC', () => {
  const sb = sandbox();
  put(
    zedSettings(sb),
    '// Zed settings\n{\n  "theme": "One Dark",\n  "context_servers": {\n    "github": { "command": "npx", "args": ["-y", "gh-mcp"] },\n  },\n  "vim_mode": true,\n}\n'
  );
  put(userYml(sb), 'clients: [zed]\nservers:\n  github:\n    command: npx\n    args: ["-y", "gh-mcp"]\n    enabled: false\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assertValidJson(zedSettings(sb));
  const doc = parseJson(fs.readFileSync(zedSettings(sb), 'utf8'), 'zed');
  assert.equal(doc.theme, 'One Dark');
  assert.equal(doc.vim_mode, true);
});

test('review: --prune of the last server in a .mcp.json with a trailing comma keeps it valid', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '{\n  "mcpServers": {\n    "old": { "command": "x" }, // stale\n  },\n}\n');
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers: {}\n');
  const r = run(sb, ['--prune', '--yes']);
  assert.equal(r.code, 0, r.out);
  assertValidJson(path.join(sb.project, '.mcp.json'));
});

test('review: editJson never returns text that fails to parse (removal next to trailing comma)', () => {
  const cases = [
    ['{\n  "mcpServers": {\n    "a": { "command": "x" },\n  },\n  "z": 1,\n}\n', [['mcpServers', 'a']]],
    ['{\n  "mcpServers": {\n    "a": { "command": "x" }, // only one\n  },\n}\n', [['mcpServers', 'a']]],
  ];
  for (const [text, removes] of cases) {
    const out = editJson(text, [], removes, {});
    assert.doesNotThrow(() => parseJson(out, 'x'), `invalid output:\n${out}`);
  }
});

test('review: JSONC comments, trailing commas and unrelated settings survive adding a server', () => {
  const sb = sandbox();
  const before =
    '// Zed settings\n{\n  /* fonts */ "buffer_font_size": 15,\n  "context_servers": {\n    "a": { "command": "x" }, // keep me\n  },\n  "vim_mode": true,\n}\n';
  put(zedSettings(sb), before);
  put(userYml(sb), 'clients: [zed]\nservers:\n  a:\n    command: x\n  b:\n    command: y\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  const after = fs.readFileSync(zedSettings(sb), 'utf8');
  assertValidJson(zedSettings(sb));
  for (const keep of ['// Zed settings', '/* fonts */', '// keep me', '"vim_mode": true']) assert.ok(after.includes(keep), `lost ${keep}:\n${after}`);
});

test('review: a UTF-8 BOM in claude_desktop_config.json (Windows Notepad) is accepted, not reported as invalid JSON', () => {
  const sb = sandbox();
  const file = getClient('claude-desktop').paths.user({ home: sb.home, env: {}, platform: process.platform });
  put(file, '\uFEFF{\n  "mcpServers": {}\n}\n');
  put(userYml(sb), 'clients: [claude-desktop]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(fs.readFileSync(file, 'utf8'), /"fs"/);
});

test('review: CRLF JSON stays CRLF after an edit', () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.mcp.json');
  put(f, '{\r\n  "mcpServers": {\r\n    "a": { "command": "x" }\r\n  }\r\n}\r\n');
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  a:\n    command: x\n  b:\n    command: "C:\\\\Program Files\\\\nodejs\\\\npx.cmd"\n');
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 0, r.out);
  const out = fs.readFileSync(f, 'utf8');
  assert.ok(!/[^\r]\n/.test(out), 'no bare LF line endings');
  assert.equal(parseJson(out, f).mcpServers.b.command, 'C:\\Program Files\\nodejs\\npx.cmd');
  assert.equal(run(sb, ['status']).code, 0);
});

test('review: Codex config.toml with BOM + CRLF: only the managed table changes', () => {
  const text = '\uFEFFmodel = "o3"\r\n\r\n[mcp_servers.a]\r\ncommand = "old"\r\n\r\n[profiles.fast]\r\nmodel = "o4-mini"\r\n';
  const out = editToml(text, { a: { command: 'C:\\Users\\me\\bin\\srv.exe', args: ['--root', 'D:\\data'] } }, [], 'c.toml');
  const doc = parseToml(out, 'c.toml');
  assert.equal(doc.model, 'o3');
  assert.deepEqual(plain(doc.profiles), { fast: { model: 'o4-mini' } });
  assert.deepEqual(plain(doc.mcp_servers.a), { command: 'C:\\Users\\me\\bin\\srv.exe', args: ['--root', 'D:\\data'] });
  assert.ok(!/[^\r]\n/.test(out), 'CRLF kept');
});

test('review: TOML comments and section banners after a managed [mcp_servers.x] table are kept', () => {
  const text =
    'model = "o3"\n\n[mcp_servers.fs]\ncommand = "old"\n# startup_timeout_sec = 60   # keep for slow machines\n\n' +
    '# =========================\n# Profiles (hand-written)\n# =========================\n\n[profiles.fast]\nmodel = "o4-mini"\n';
  const out = editToml(text, { fs: { command: 'npx' } }, [], 'c.toml');
  assert.ok(out.includes('# Profiles (hand-written)'), `section banner comment was deleted:\n${out}`);
});

test("review: TOML tables mcp-same-page shouldn't touch stay byte-identical", () => {
  const sb = sandbox();
  const f = path.join(sb.home, '.codex', 'config.toml');
  const untouched =
    '# top comment\nmodel = "o3"\napproval_policy = "on-request"\n\n' +
    '[profiles.fast]\nmodel = "o4-mini"   # inline comment\n\n' +
    '[[skills]]\nname = "one"\n\n[[skills]]\nname = "two"\n\n' +
    '[notes]\ntext = """\n[mcp_servers.fake]\ncommand = "inside a string"\n"""\n\n' +
    '[mcp_servers.handwritten]\ncommand = "keep"\n';
  put(f, untouched + '\n[mcp_servers.fs]\ncommand = "old"\n');
  put(userYml(sb), 'clients: [codex]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  const out = fs.readFileSync(f, 'utf8');
  assert.ok(out.startsWith(untouched), `unrelated content changed:\n${out}`);
  const doc = parseToml(out, f);
  assert.equal(doc.notes.text, '[mcp_servers.fake]\ncommand = "inside a string"\n');
  assert.deepEqual(plain(doc.mcp_servers.fs), { command: 'npx' });
});

test('review: a server defined inline in [mcp_servers] is refused and the file is untouched', () => {
  const sb = sandbox();
  const f = path.join(sb.home, '.codex', 'config.toml');
  const text = '[mcp_servers]\nfs = { command = "old" }\n';
  put(f, text);
  put(userYml(sb), 'clients: [codex]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.notEqual(r.code, 0);
  assert.equal(fs.readFileSync(f, 'utf8'), text);
});

for (const [label, text] of [
  ['truncated JSON', '{\n  "mcpServers": {\n    "a": { "command": "x"'],
  ['mcpServers is null', '{ "mcpServers": null }'],
  ['mcpServers is an array', '{ "mcpServers": [ { "command": "x" } ] }'],
  ['top level is an array', '[1, 2]'],
  ['binary junk', '\u0000\u0001\u0002garbage'],
]) {
  test(`review: malformed existing .mcp.json (${label}) is refused and NOTHING is written anywhere`, () => {
    const sb = sandbox();
    put(path.join(sb.project, '.mcp.json'), text);
    put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code, cursor, gemini]\nservers:\n  fs:\n    command: npx\n');
    const before = snapshot(sb.root);
    const r = run(sb, ['--yes']);
    assert.notEqual(r.code, 0, r.out);
    assert.deepEqual(snapshot(sb.root), before, 'no file may change when any client file is malformed');
  });
}

test('review: a symlinked config (dotfiles) stays a symlink and the real file gets the change', () => {
  const sb = sandbox();
  const real = path.join(sb.home, 'dotfiles', 'claude.json');
  put(real, '{\n  "theme": "dark",\n  "mcpServers": {}\n}\n');
  fs.symlinkSync(real, path.join(sb.home, '.claude.json'));
  put(userYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.lstatSync(path.join(sb.home, '.claude.json')).isSymbolicLink(), '~/.claude.json was replaced by a regular file');
  assert.match(fs.readFileSync(real, 'utf8'), /"fs"/);
});

test('review: a read-only config file is not silently overwritten', () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.mcp.json');
  const text = '{\n  "mcpServers": {}\n}\n';
  put(f, text);
  fs.chmodSync(f, 0o444);
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--yes']);
  const changed = fs.readFileSync(f, 'utf8') !== text;
  assert.ok(!changed || /read-only|permission/i.test(r.out), `read-only file was overwritten without a word:\n${r.out}`);
});

test('review: a concurrent write to the client file between read and write is not lost', async () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.mcp.json');
  put(f, '{\n  "mcpServers": {}\n}\n');
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  // Simulate another process (e.g. Claude Code) writing the file just before mcp-same-page renames over it.
  const orig = fs.copyFileSync;
  fs.copyFileSync = (a, b, ...rest) => {
    orig(a, b, ...rest);
    fs.writeFileSync(f, '{\n  "mcpServers": { "theirs": { "command": "keep-me" } }\n}\n');
  };
  let r;
  try {
    r = await runIn(sb, ['--yes']);
  } finally {
    fs.copyFileSync = orig;
  }
  const after = fs.readFileSync(f, 'utf8');
  assert.ok(after.includes('keep-me') || r.code !== 0, `concurrent edit silently lost:\n${after}`);
});

test('review: dry run, then the file is edited, then --yes keeps the edit (plan is recomputed)', () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.mcp.json');
  put(f, '{\n  "mcpServers": {}\n}\n');
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, []).code, 0);
  put(f, '{\n  "mcpServers": { "mine": { "command": "added-after-dry-run" } }\n}\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  const doc = parseJson(fs.readFileSync(f, 'utf8'), f);
  assert.equal(doc.mcpServers.mine.command, 'added-after-dry-run');
  assert.equal(doc.mcpServers.fs.command, 'npx');
});

test('review: restore does not silently discard changes made to the file after the backup', () => {
  const sb = sandbox();
  const cj = path.join(sb.home, '.claude.json');
  put(cj, '{\n  "numStartups": 1,\n  "mcpServers": {}\n}\n');
  put(userYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--user', '--yes']).code, 0);
  const j = JSON.parse(fs.readFileSync(cj, 'utf8'));
  j.oauthAccount = { emailAddress: 'written-later-by-claude-code' };
  fs.writeFileSync(cj, JSON.stringify(j, null, 2));
  const r = run(sb, ['restore', '--yes']);
  const kept = fs.readFileSync(cj, 'utf8').includes('written-later-by-claude-code');
  assert.ok(kept || /changed since|modified since|newer/i.test(r.out), `restore clobbered later changes with no warning:\n${r.out}`);
});

test('review: a 10 MB ~/.claude.json keeps every other key and syncs in under 10s', () => {
  const sb = sandbox();
  const big = { numStartups: 7, projects: {} };
  for (let i = 0; i < 35000; i++) big.projects[`/work/p${i}`] = { history: ['x'.repeat(200)], allowedTools: [] };
  big.mcpServers = { a: { command: 'x' } };
  put(path.join(sb.home, '.claude.json'), JSON.stringify(big, null, 2));
  put(userYml(sb), 'clients: [claude-code]\nservers:\n  a:\n    command: y\n  b:\n    command: z\n');
  const t0 = Date.now();
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(Date.now() - t0 < 10000, 'too slow');
  const after = JSON.parse(fs.readFileSync(path.join(sb.home, '.claude.json'), 'utf8'));
  assert.equal(Object.keys(after.projects).length, 35000);
  assert.equal(after.numStartups, 7);
  assert.deepEqual(Object.keys(after.mcpServers).sort(), ['a', 'b']);
});

// ---------------------------------------------------------------------------
// 2. Names
// ---------------------------------------------------------------------------

test('review: server names with dots, spaces, quotes, backslashes and unicode round-trip and stay in sync', () => {
  const sb = sandbox();
  const names = ['my.server', 'a b', 'q"uote', 'back\\slash', 'ünïcødé', '日本'];
  const yml = 'clients: [claude-code, codex, gemini, cursor, vscode, opencode]\nservers:\n' + names.map((n) => `  ${JSON.stringify(n)}:\n    command: npx\n`).join('');
  put(path.join(sb.project, 'mcp.yml'), yml);
  let r = run(sb, ['--yes']);
  assert.equal(r.code, 0, r.out);
  r = run(sb, ['--yes']); // second write must be stable
  assert.equal(r.code, 0, r.out);
  const st = run(sb, ['status']);
  assert.equal(st.code, 0, st.out);
  const toml = parseToml(fs.readFileSync(path.join(sb.project, '.codex', 'config.toml'), 'utf8'), 'c');
  assert.deepEqual(Object.keys(toml.mcp_servers).sort(), [...names].sort());
});

test('review: an empty server name is rejected up front, not half-written', () => {
  const sb = sandbox();
  put(path.join(sb.project, 'mcp.yml'), 'clients: [codex]\nservers:\n  "":\n    command: npx\n');
  const first = run(sb, ['--yes']);
  if (first.code !== 0) return; // rejected: fine
  put(path.join(sb.project, 'mcp.yml'), 'clients: [codex]\nservers:\n  "":\n    command: npx2\n');
  const second = run(sb, ['--yes']);
  assert.equal(second.code, 0, `first write succeeded but the second run fails on its own output:\n${second.out}`);
});

test('review: duplicate server names in mcp.yml are rejected', () => {
  const sb = sandbox();
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  a:\n    command: x\n  a:\n    command: y\n');
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1, r.out);
  assert.ok(!fs.existsSync(path.join(sb.project, '.mcp.json')));
});

test('review: duplicate keys in an existing client file: the write takes effect (client reads the last one)', () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.mcp.json');
  put(f, '{\n  "mcpServers": {\n    "a": { "command": "first" },\n    "a": { "command": "second" }\n  }\n}\n');
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  a:\n    command: wanted\n');
  run(sb, ['--yes']);
  assert.equal(parseJson(fs.readFileSync(f, 'utf8'), f).mcpServers.a.command, 'wanted');
});

test('review: Windows-style config paths resolve under APPDATA for claude-desktop and zed', () => {
  const ctx = { home: 'C:\\Users\\me', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, platform: 'win32' };
  assert.match(getClient('claude-desktop').paths.user(ctx), /AppData.Roaming.Claude.claude_desktop_config\.json$/);
  assert.match(getClient('zed').paths.user(ctx), /AppData.Roaming.Zed.settings\.json$/);
});

// ---------------------------------------------------------------------------
// 3. Never write a secret into a project file
// ---------------------------------------------------------------------------

const PROJECT_CLIENTS = 'clients: [claude-code, gemini, cursor, vscode, codex, opencode]\n';

const SECRET_CASES = [
  ['OpenAI key in env', 'command: npx\n    env:\n      X: sk-proj-abcdefghijklmnopqrstuvwx'],
  ['GitHub PAT in env', 'command: npx\n    env:\n      GH: ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['fine-grained GitHub PAT in args', 'command: npx\n    args: ["github_pat_11ABCDEFG0abcdefghijklmnopqrstuv"]'],
  ['JWT in header', 'url: https://mcp.example.com/mcp\n    headers:\n      X-Session: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
  ['base64 blob in env with a neutral name', 'command: npx\n    env:\n      BLOB: dGhpcyBpcyBhIHNlY3JldCBibG9iIHZhbHVlIDEyMzQ='],
  ['AWS key id', 'command: npx\n    env:\n      AWS_ID: AKIAIOSFODNN7EXAMPLE'],
  ['Slack bot token', 'command: npx\n    env:\n      SLACK: xoxb-123456789012-abcdefghijkl'],
  ['Bearer opaque token', 'url: https://mcp.example.com/mcp\n    headers:\n      Authorization: Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0'],
  ['password in URL userinfo', 'url: https://admin:hunter2secret@mcp.example.com/mcp'],
  ['secret in overrides.<client>.native', 'command: npx\n    overrides:\n      gemini:\n        native: { apiKey: 9f8e7d6c5b4a39281706f5e4d3c2b1a0 }'],
  // the next cases are the common real-world shapes that slip through
  [
    'mcp-remote --header "Authorization: Bearer <token>" in args',
    'command: npx\n    args: ["-y", "mcp-remote", "https://mcp.example.com/mcp", "--header", "Authorization: Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0"]',
  ],
  ['literal secret hidden in a ${VAR:-default}', 'url: https://api.githubcopilot.com/mcp/\n    headers:\n      Authorization: Bearer ${GITHUB_TOKEN:-ghp_abcdefghijklmnopqrstuvwxyz0123456789}'],
  ['opaque token in the URL path', 'url: https://mcp.example.com/u/3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c/sse\n    type: sse'],
  ['token in a ?key= query parameter', 'url: https://mcp.example.com/mcp?key=3f9a8b7c6d5e4f3a'],
];

for (const [label, body] of SECRET_CASES) {
  test(`review: project-scope write is refused for ${label}`, () => {
    const sb = sandbox();
    put(path.join(sb.project, 'mcp.yml'), `${PROJECT_CLIENTS}servers:\n  s:\n    ${body}\n`);
    const before = snapshot(sb.root);
    const r = run(sb, ['--yes']);
    assert.notEqual(r.code, 0, `wrote a literal secret into project files:\n${r.out}`);
    assert.deepEqual(snapshot(sb.root), before, 'nothing may be written');
  });
}

test('review: import does not leave a URL-embedded token in mcp.yml (Zapier-style URL)', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.cursor', 'mcp.json'), '{ "mcpServers": { "zapier": { "url": "https://actions.zapier.com/mcp/sk-ak-abcdefghijklmnop1234/sse" } } }');
  const r = run(sb, ['import', '--from', 'cursor']);
  assert.equal(r.code, 0, r.out);
  const yml = fs.readFileSync(path.join(sb.project, 'mcp.yml'), 'utf8');
  assert.ok(!yml.includes('sk-ak-abcdefghijklmnop1234'), `secret left in mcp.yml:\n${yml}`);
  assert.ok(!/\bundefined\b/.test(r.out), `told the user to export "undefined":\n${r.out}`);
});

test('review: import does not leave a password from a connection-string URL in mcp.yml', () => {
  const sb = sandbox();
  put(
    path.join(sb.project, '.cursor', 'mcp.json'),
    '{ "mcpServers": { "db": { "url": "https://admin:hunter2secret@mcp.example.com/mcp" } } }'
  );
  const r = run(sb, ['import', '--from', 'cursor']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.readFileSync(path.join(sb.project, 'mcp.yml'), 'utf8').includes('hunter2secret'));
});

test('review: import replaces env secrets with ${VAR} and never prints the value', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '{ "mcpServers": { "gh": { "command": "npx", "env": { "GITHUB_TOKEN": "ghp_abcdefghijklmnopqrstuvwxyz0123456789" } } } }');
  const r = run(sb, ['import', '--from', 'claude-code']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
  const yml = fs.readFileSync(path.join(sb.project, 'mcp.yml'), 'utf8');
  assert.match(yml, /GITHUB_TOKEN: \$\{GITHUB_TOKEN\}/);
});

test('review: the dry-run diff never prints literal secrets that are already in the client file', () => {
  const sb = sandbox();
  put(
    path.join(sb.project, '.mcp.json'),
    '{\n  "mcpServers": {\n    "gh": { "command": "npx", "env": { "GITHUB_TOKEN": "ghp_REALTOKENabcdefghijklmnopqrstuv12" } },\n' +
      '    "other": { "command": "x", "env": { "OPENAI_API_KEY": "sk-proj-REALKEYabcdefghijklmnop" } }\n  }\n}\n'
  );
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  gh:\n    command: npx\n    env:\n      GITHUB_TOKEN: ${GITHUB_TOKEN}\n');
  const r = run(sb, []);
  assert.ok(!/ghp_REALTOKEN|sk-proj-REALKEY/.test(r.out), `diff printed a secret from the existing file:\n${r.out}`);
});

test('review: user-scope values resolved from the environment are not echoed in the diff', () => {
  const sb = sandbox();
  put(path.join(sb.home, '.config', 'Claude', 'claude_desktop_config.json'), '{}');
  put(userYml(sb), 'clients: [claude-desktop]\nservers:\n  gh:\n    command: npx\n    env:\n      GITHUB_TOKEN: ${GITHUB_TOKEN}\n');
  const r = run(sb, ['--user'], { GITHUB_TOKEN: 'ghp_fromenvironmentabcdefghijklmnop12' });
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes('ghp_fromenvironment'), r.out);
});

// ---------------------------------------------------------------------------
// 4. Dry-run guard (used by the mutation check)
// ---------------------------------------------------------------------------

test('review: without --yes nothing on disk changes, including backups', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '{\n  "mcpServers": { "old": { "command": "x" } }\n}\n');
  put(path.join(sb.home, '.codex', 'config.toml'), 'model = "o3"\n');
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code, codex, gemini]\nservers:\n  fs:\n    command: npx\n');
  const before = snapshot(sb.root);
  const r = run(sb, ['--prune']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Dry run: nothing written/);
  assert.deepEqual(snapshot(sb.root), before);
});

test('review: a token found only by its known prefix blocks a project write (no help from key name or entropy)', () => {
  const sb = sandbox();
  // no digits, neutral key, positional arg: only the sk- prefix pattern can catch it
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  s:\n    command: npx\n    args: ["sk-abcdefghijklmnopqrstuvwx"]\n');
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1, r.out);
  assert.ok(!fs.existsSync(path.join(sb.project, '.mcp.json')));
});

test('review: adding a server keeps every unrelated top-level setting in settings.json', () => {
  const sb = sandbox();
  const f = path.join(sb.project, '.gemini', 'settings.json');
  put(f, '{\n  "theme": "GitHub",\n  "general": { "vimMode": true },\n  "mcpServers": {}\n}\n');
  put(path.join(sb.project, 'mcp.yml'), 'clients: [gemini]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  const doc = parseJson(fs.readFileSync(f, 'utf8'), f);
  assert.equal(doc.theme, 'GitHub');
  assert.deepEqual(doc.general, { vimMode: true });
  assert.deepEqual(doc.mcpServers.fs, { command: 'npx' });
});

// ---------------------------------------------------------------------------
// 5. Failure part-way through a write
// ---------------------------------------------------------------------------

test('review: if writing the 2nd file fails, mcp-same-page reports it cleanly and says how to undo the 1st', async () => {
  const sb = sandbox();
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code, gemini]\nservers:\n  fs:\n    command: npx\n');
  const orig = fs.renameSync;
  let n = 0;
  fs.renameSync = (a, b) => {
    if (++n === 2) throw Object.assign(new Error(`EACCES: permission denied, rename '${a}' -> '${b}'`), { code: 'EACCES' });
    return orig(a, b);
  };
  let r;
  let threw = null;
  try {
    r = await runIn(sb, ['--yes']);
  } catch (e) {
    threw = e;
  } finally {
    fs.renameSync = orig;
  }
  assert.equal(threw, null, `main() threw (the CLI prints a raw stack trace): ${threw?.message}`);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /restore/, 'should point at `mcp-same-page restore` for the file already written');
  // round 2 (R2-L2): the empty .gemini/ mcp-same-page created is now removed too
  const gdir = path.join(sb.project, '.gemini');
  const leftovers = fs.existsSync(gdir) ? fs.readdirSync(gdir).filter((f) => f.endsWith('.tmp')) : [];
  assert.deepEqual(leftovers, [], 'temp file left next to the config');
});

test('review: a new user-level file that holds secrets resolved from the environment is not world-readable', () => {
  const sb = sandbox();
  // Claude Desktop keeps its config in a different folder on each OS (src/clients/claude-desktop.js).
  const desktopDir = process.platform === 'darwin'
    ? path.join(sb.home, 'Library', 'Application Support', 'Claude')
    : path.join(sb.home, '.config', 'Claude');
  fs.mkdirSync(desktopDir, { recursive: true });
  put(userYml(sb), 'clients: [claude-desktop]\nservers:\n  gh:\n    command: npx\n    env:\n      GITHUB_TOKEN: ${GITHUB_TOKEN}\n');
  const r = run(sb, ['--user', '--yes'], { GITHUB_TOKEN: 'ghp_fromenvironmentabcdefghijklmnop12' });
  assert.equal(r.code, 0, r.out);
  const mode = fs.statSync(path.join(desktopDir, 'claude_desktop_config.json')).mode & 0o777;
  assert.equal(mode & 0o077, 0, `created with mode ${mode.toString(8)}`);
});
