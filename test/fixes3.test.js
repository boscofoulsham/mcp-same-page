// Builder tests for the round-3 fixes (the round-3 review), beyond the
// reviewer's own tests in test/review/round3.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandbox, put, run, snapshot, cleanupSandboxes } from './helpers.js';
import { looksLikeSecret, secretFragments, maskForms } from '../src/secrets.js';
import { editJson, parseJson } from '../src/jsonfile.js';
import { editToml, parseToml, multilineAfter } from '../src/tomlfile.js';
import { realLocation, SymlinkLoopError } from '../src/backup.js';

const projYml = (sb) => path.join(sb.project, 'mcp.yml');
const userYml = (sb) => path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml');

// --- R3-M1: tokens after a ${VAR} host --------------------------------------

test('fixes3 M1: query, fragment and path tokens are caught when the host is a reference of any flavour', () => {
  for (const v of [
    '${MCP_BASE}/sse?token=abc12345xyz',
    '${MCP_BASE}?api_key=s3cr3tvalue99',
    '{env:MCP_BASE}/sse?access_token=abc12345xyz',
    '${env:MCP_BASE}/cb#access_token=abc12345xyz',
    '${MCP_BASE}/u/9f8e7d6c5b4a39281706f5e4d3c2b1a0/sse',
  ]) assert.equal(looksLikeSecret(v, 'url'), true, v);
});

test('fixes3 M1: no false alarm for a reference host with plain paths or referenced tokens', () => {
  for (const v of ['${MCP_BASE}/sse', '${MCP_BASE}/sse?token=${MCP_TOKEN}', '${MCP_BASE}/mcp?region=eu-west-1', '${HOME}/.config/mcp/servers.json', '${workspaceFolder}/scripts/run.sh']) {
    assert.equal(looksLikeSecret(v, 'url'), false, v);
  }
});

test('fixes3 M1: user scope warns and masks the query token in every client diff', () => {
  const sb = sandbox();
  put(path.join(sb.home, '.claude.json'), '{}\n');
  fs.mkdirSync(path.join(sb.home, '.codex'));
  put(userYml(sb), 'clients: [claude-code, codex]\nservers:\n  base:\n    url: ${MCP_BASE}/sse?token=abc12345xyz\n');
  const r = run(sb, ['--user'], { MCP_BASE: 'https://mcp.example.com' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /looks like a literal secret/);
  assert.ok(!r.out.includes('abc12345xyz'), r.out);
});

// --- R3-M2: escaped and encoded forms in the diff ----------------------------

test('fixes3 M2: maskForms covers raw, JSON/TOML-escaped (once and twice) and URL-encoded forms', () => {
  const forms = maskForms('{"X-Api-Key":"hunter2hunter2"}');
  assert.ok(forms.includes('{"X-Api-Key":"hunter2hunter2"}'));
  assert.ok(forms.includes('{\\"X-Api-Key\\":\\"hunter2hunter2\\"}'));
  assert.ok(forms.includes('{\\\\\\"X-Api-Key\\\\\\":\\\\\\"hunter2hunter2\\\\\\"}'));
  assert.ok(forms.includes(encodeURIComponent('{"X-Api-Key":"hunter2hunter2"}')));
});

test('fixes3 M2: secretFragments reaches inside plain, double-encoded and invalid JSON blobs', () => {
  const f = (v) => secretFragments({ args: ['--headers', v] });
  assert.ok(f('{"X-Api-Key":"hunter2hunter2"}').has('hunter2hunter2'));
  assert.ok(f('{"headers":"{\\"X-Api-Key\\":\\"hunter2-is-my-password\\"}"}').has('hunter2-is-my-password'));
  assert.ok(f("{'X-Api-Key': 'hunter2hunter2', 'timeout': ${T}}").has('hunter2hunter2'));
});

test('fixes3 M2: a double-encoded header blob in env is masked in the user-scope diff of JSON and TOML clients', () => {
  // properly double-encoded, and with a broken escape (\\" where \" was meant) that isn't valid JSON
  for (const blob of ['{"headers":"{\\"X-Api-Key\\":\\"hunter2-is-my-password\\"}"}', '{"headers":"{\\\\"X-Api-Key\\\\":\\\\"hunter2-is-my-password\\\\"}"}']) {
    const sb = sandbox();
    put(path.join(sb.home, '.claude.json'), '{\n  "numStartups": 3\n}\n');
    fs.mkdirSync(path.join(sb.home, '.codex'));
    fs.mkdirSync(path.join(sb.home, '.gemini'));
    put(userYml(sb), `clients: [claude-code, codex, gemini]\nservers:\n  r:\n    command: npx\n    env:\n      MCP_CONFIG: '${blob}'\n`);
    const r = run(sb, ['--user']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /looks like a literal secret/);
    assert.match(r.out, /\.codex\/config\.toml/);
    assert.ok(!r.out.includes('hunter2'), r.out);
  }
});

test('fixes3 M2: a secret with a quote inside, in a header blob, is masked in its escaped form too', () => {
  const sb = sandbox();
  put(path.join(sb.home, '.claude.json'), '{}\n');
  fs.mkdirSync(path.join(sb.home, '.codex'));
  put(userYml(sb), `clients: [claude-code, codex]\nservers:\n  r:\n    command: npx\n    env:\n      MCP_HEADERS: '{"X-Api-Key":"abc\\"def-ghi-jkl-mno"}'\n`);
  const r = run(sb, ['--user']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /looks like a literal secret/);
  assert.ok(!r.out.includes('def-ghi-jkl-mno'), r.out);
});

// --- R3-L4: JSON-like blobs that don't parse ---------------------------------

test('fixes3 L4: single-quoted and ${VAR}-holding blobs are scanned; clean blobs are not flagged', () => {
  assert.equal(looksLikeSecret("{'X-Api-Key': 'hunter2hunter2'}", 'MCP_HEADERS'), true);
  assert.equal(looksLikeSecret('{"timeout": ${T}, "auth": "x", "id": "9f8e7d6c5b4a39281706f5e4d3c2b1a0"', 'MCP_HEADERS'), true);
  assert.equal(looksLikeSecret('{"timeout": ${T}, "X-Api-Key": "${API_KEY}"}', 'MCP_HEADERS'), false);
  assert.equal(looksLikeSecret('{"timeout": 30, "retries": 2}', 'MCP_OPTIONS'), false);
  assert.equal(looksLikeSecret("{'mode': 'fast', 'region': 'eu'}", 'MCP_OPTIONS'), false);
});

// --- R3-M3: restore applies the project symlink rule ------------------------

test('fixes3 M3: the restore dry run names the refused file and why, and --yes exits 1 without touching the target', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  put(path.join(sb.project, '.mcp.json'), '{\n  "mcpServers": {}\n}\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  const outside = path.join(sb.root, 'outside.json');
  put(outside, '{ "mine": true }\n');
  fs.unlinkSync(path.join(sb.project, '.mcp.json'));
  fs.symlinkSync(outside, path.join(sb.project, '.mcp.json'));
  const dry = run(sb, ['restore']);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /skip\s+\.mcp\.json\s+\(refused: it is a symlink to .*outside the project/);
  const r = run(sb, ['restore', '--yes', '--force']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /won't touch/);
  assert.equal(fs.readFileSync(outside, 'utf8'), '{ "mine": true }\n');
  assert.ok(fs.lstatSync(path.join(sb.project, '.mcp.json')).isSymbolicLink(), 'the link itself is left alone');
});

test('fixes3 M3: restore refuses a project file that became a link inside the project, too (it leads somewhere new)', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0); // creates .mcp.json
  const other = path.join(sb.project, 'notes.json');
  put(other, '{ "notes": 1 }\n');
  fs.unlinkSync(path.join(sb.project, '.mcp.json'));
  fs.symlinkSync('notes.json', path.join(sb.project, '.mcp.json'));
  const r = run(sb, ['restore', '--yes', '--force']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /now leads to notes\.json/);
  assert.equal(fs.readFileSync(other, 'utf8'), '{ "notes": 1 }\n');
});

test('fixes3 M3: restore still works through a link that was there at sync time, and says so', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const orig = '{\n  "mcpServers": {}\n}\n';
  put(path.join(sb.project, 'cfg', 'real.json'), orig);
  fs.symlinkSync('cfg/real.json', path.join(sb.project, '.mcp.json'));
  assert.equal(run(sb, ['--yes']).code, 0);
  const dry = run(sb, ['restore']);
  assert.match(dry.out, /restore \.mcp\.json\s+\(via symlink -> cfg\/real\.json\)/);
  const r = run(sb, ['restore', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(sb.project, 'cfg', 'real.json'), 'utf8'), orig);
  assert.ok(fs.lstatSync(path.join(sb.project, '.mcp.json')).isSymbolicLink());
});

test('fixes3 M3: user-scope restore through a dotfiles symlink still works', () => {
  const sb = sandbox();
  const dot = path.join(sb.root, 'dotfiles', 'claude.json');
  const orig = '{\n  "numStartups": 1\n}\n';
  put(dot, orig);
  fs.symlinkSync(dot, path.join(sb.home, '.claude.json'));
  put(userYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--user', '--yes']).code, 0);
  assert.ok(fs.readFileSync(dot, 'utf8').includes('"fs"'));
  const r = run(sb, ['restore', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(dot, 'utf8'), orig);
});

// --- R3-L3 / R3-L5: loops and ".." after a symlinked folder ------------------

test('fixes3 L3: realLocation throws SymlinkLoopError on a loop instead of overflowing the stack', () => {
  const sb = sandbox();
  fs.symlinkSync('b', path.join(sb.project, 'a'));
  fs.symlinkSync('a', path.join(sb.project, 'b'));
  assert.throws(() => realLocation(path.join(sb.project, 'a')), SymlinkLoopError);
  assert.throws(() => realLocation(path.join(sb.project, 'a', 'x.json')), SymlinkLoopError);
  // a long but finite chain is fine
  for (let i = 0; i < 10; i++) fs.symlinkSync(i === 0 ? 'end.json' : `c${i - 1}`, path.join(sb.project, `c${i}`));
  assert.deepEqual(realLocation(path.join(sb.project, 'c9')), { real: path.join(sb.project, 'end.json'), dangling: true });
});

test('fixes3 L3: a symlink loop under a project folder is reported clearly, in user scope too', () => {
  const sb = sandbox();
  fs.symlinkSync('.gemini', path.join(sb.project, '.gemini'));
  put(projYml(sb), 'clients: [gemini]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, []);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /symlink loop/);
  assert.doesNotMatch(r.out, /call stack/);
  const sb2 = sandbox();
  fs.symlinkSync('.claude.json', path.join(sb2.home, '.claude.json'));
  put(userYml(sb2), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r2 = run(sb2, ['--user']);
  assert.equal(r2.code, 1, r2.out);
  assert.match(r2.out, /symlink loop/);
});

test('fixes3 L5: ".." after a symlinked folder resolves like the OS does', () => {
  const sb = sandbox();
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(path.join(outside, 'a', 'b'), { recursive: true });
  put(path.join(outside, 'a', 'x.json'), '{}\n');
  fs.symlinkSync('../outside/a/b', path.join(sb.project, 'sub'));
  fs.symlinkSync('sub/../x.json', path.join(sb.project, 'link.json'));
  fs.symlinkSync('sub/../nope.json', path.join(sb.project, 'dangling.json'));
  assert.deepEqual(realLocation(path.join(sb.project, 'link.json')), { real: path.join(outside, 'a', 'x.json'), dangling: false });
  assert.deepEqual(realLocation(path.join(sb.project, 'dangling.json')), { real: path.join(outside, 'a', 'nope.json'), dangling: true });
});

test('fixes3 L5: such a link is reported as leading outside the project, not as a broken symlink', () => {
  const sb = sandbox();
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(path.join(outside, 'a', 'b'), { recursive: true });
  put(path.join(outside, 'a', 'x.json'), '{\n  "mcpServers": {}\n}\n');
  fs.symlinkSync('../outside/a/b', path.join(sb.project, 'sub'));
  fs.symlinkSync('sub/../x.json', path.join(sb.project, '.mcp.json'));
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is a symlink to .*outside[\\/]a[\\/]x\.json, outside the project/);
  assert.doesNotMatch(r.out, /broken/);
});

test('fixes3 L5: a dangling link inside the project names its target and says it does not exist', () => {
  const sb = sandbox();
  fs.symlinkSync('cfg/missing.json', path.join(sb.project, '.mcp.json'));
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is a broken symlink \(it points to .*cfg[\\/]missing\.json, which doesn't exist\)/);
  assert.equal(fs.existsSync(path.join(sb.project, 'cfg')), false);
});

// --- R3-L1: comments next to a removed server --------------------------------

test('fixes3 L1: removing a server keeps the comments above it and above its neighbours; only its own line goes', () => {
  const text = [
    '{',
    '  "mcpServers": {',
    '    // section: my servers',
    '    "a": { "command": "a" },',
    '    // about b',
    '    "b": { "command": "b" }, // b eol',
    '    /* about c */',
    '    "c": { "command": "c" }',
    '  }',
    '}',
    '',
  ].join('\n');
  for (const gone of ['a', 'b', 'c']) {
    const out = editJson(text, [], [['mcpServers', gone]], {}, 'mcp.json');
    for (const c of ['// section: my servers', '// about b', '/* about c */']) assert.ok(out.includes(c), `removing ${gone} lost ${c}\n${out}`);
    for (const n of ['a', 'b', 'c'].filter((x) => x !== gone)) assert.ok(out.includes(`"${n}": { "command": "${n}" }`), `removing ${gone} reformatted ${n}\n${out}`);
    assert.equal(out.includes('// b eol'), gone !== 'b', out);
    assert.deepEqual(Object.keys(parseJson(out, 'x').mcpServers), ['a', 'b', 'c'].filter((x) => x !== gone));
  }
});

test('fixes3 L1: removing the last server of a strict JSON file leaves strict JSON and no stray comma', () => {
  const text = JSON.stringify({ mcpServers: { a: { command: 'a' }, b: { command: 'b' } }, other: 1 }, null, 2) + '\n';
  const out = editJson(text, [], [['mcpServers', 'b']], {}, '.claude.json');
  assert.deepEqual(JSON.parse(out), { mcpServers: { a: { command: 'a' } }, other: 1 });
  const empty = editJson(out, [], [['mcpServers', 'a']], {}, '.claude.json');
  assert.equal(empty, '{\n  "mcpServers": {},\n  "other": 1\n}\n');
});

test('fixes3 L1: adding a server leaves the one-line entry above it as written (CRLF, tabs and trailing commas too)', () => {
  const cases = [
    ['{\n  "mcpServers": {\n    "a": { "command": "a" }\n  }\n}\n', '\n'],
    ['{\r\n\t"mcpServers": {\r\n\t\t"a": { "command": "a" }, // eol\r\n\t}\r\n}\r\n', '\r\n'],
    ['{\n    "servers": {\n        "a": { "command": "a" },\n    },\n}\n', '\n'],
  ];
  for (const [text, eol] of cases) {
    const container = text.includes('"servers"') ? 'servers' : 'mcpServers';
    const out = editJson(text, [[[container, 'n'], { command: 'n', args: ['x'] }]], [], {}, 'mcp.json');
    assert.ok(out.includes('"a": { "command": "a" }'), out);
    assert.deepEqual(parseJson(out, 'x')[container].n, { command: 'n', args: ['x'] });
    assert.ok(!out.replace(/\r\n/g, '').includes('\n') || eol === '\n', `mixed line endings: ${JSON.stringify(out)}`);
    if (text.includes('// eol')) assert.ok(out.includes('"a": { "command": "a" }, // eol'), out);
  }
});

test('fixes3 L1: seeded check, every comment not on a removed entry\'s own lines survives a random edit', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let run = 0; run < 300; run++) {
    const n = 1 + Math.floor(rnd() * 5);
    const names = Array.from({ length: n }, (_, i) => `s${i}`);
    const trailing = rnd() < 0.5;
    const lines = names.map((nm, i) => {
      const above = rnd() < 0.5 ? `    // above ${nm}\n` : '';
      const comma = i < n - 1 || trailing ? ',' : '';
      const eolc = rnd() < 0.3 ? ` // eol ${nm}` : '';
      return `${above}    "${nm}": { "command": "${nm}" }${comma}${eolc}`;
    });
    const text = `{\n  // top\n  "servers": {\n${lines.join('\n')}\n  }, // after\n  "x": 1\n}\n`;
    const removes = names.filter(() => rnd() < 0.4).map((nm) => ['servers', nm]);
    const sets = rnd() < 0.5 ? [[['servers', 'new'], { command: 'n' }]] : [];
    if (!removes.length && !sets.length) continue;
    const out = editJson(text, sets, removes, {}, 'mcp.json');
    const gone = new Set(removes.map((p) => p[1]));
    for (const c of text.match(/\/\/ [a-z]+(?: s\d)?/g)) {
      const owner = /eol (s\d)/.exec(c)?.[1];
      if (owner && gone.has(owner)) continue;
      assert.ok(out.includes(c), `lost "${c}"\n${text}\n---\n${out}`);
    }
    for (const nm of names.filter((x) => !gone.has(x))) assert.ok(out.includes(`"${nm}": { "command": "${nm}" }`), `reformatted ${nm}\n${out}`);
  }
});

// --- R3-L2: TOML multi-line string scanner -----------------------------------

test('fixes3 L2: """ and \'\'\' in comments and one-line strings do not hide later tables', () => {
  assert.equal(multilineAfter('# use """ for prompts', null), null);
  assert.equal(multilineAfter('args = ["\'\'\'"]', null), null);
  assert.equal(multilineAfter('prompt = """starts here', null), '"""');
  assert.equal(multilineAfter('ends here""" # and a """ in a comment', '"""'), null);
  const text = "args = [\"'''\"]\n\n[mcp_servers.a]\ncommand = \"a\"\n\n[mcp_servers.b]\ncommand = \"keep\" # '''\n";
  const out = editToml(text, { a: { command: 'new' } }, ['b'], 'config.toml');
  assert.deepEqual(JSON.parse(JSON.stringify(parseToml(out, 'x'))), { args: ["'''"], mcp_servers: { a: { command: 'new' } } });
});

test('fixes3 L2: a real multi-line string holding a fake header is still skipped', () => {
  const text = 'instructions = """\n[mcp_servers.fake]\ncommand = "no"\n"""\n\n[mcp_servers.a]\ncommand = "a"\n';
  const out = editToml(text, { a: { command: 'b' } }, [], 'config.toml');
  const doc = parseToml(out, 'x');
  assert.equal(doc.mcp_servers.a.command, 'b');
  assert.ok(doc.instructions.includes('[mcp_servers.fake]'));
});

// --- test helper cleanup -----------------------------------------------------

test('fixes3 helpers: cleanupSandboxes deletes every sandbox, read-only folders included', () => {
  const a = sandbox();
  const b = sandbox();
  put(path.join(b.project, 'deep', 'f.json'), '{}');
  fs.chmodSync(path.join(b.project, 'deep'), 0o500);
  cleanupSandboxes();
  assert.equal(fs.existsSync(a.root), false);
  assert.equal(fs.existsSync(b.root), false);
  assert.ok(fs.existsSync(os.tmpdir()));
  assert.ok(snapshot); // still exported
});
