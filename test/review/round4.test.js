// Independent review, round 4 (Gate 2 re-run on c27d2a0).
// Attacks the round-3 fixes with new variants: secrets after variable hosts,
// masking of escaped / quoted forms in diffs, restore against more symlink
// shapes, and the new line-based JSON server removal (chained add / remove /
// change sequences on JSONC with comments, trailing commas, CRLF, tabs, BOM and
// minified files).
//
// Tests marked `todo` encode OPEN round-4 findings (see mcp-sync.review4.md).
// They are expected to fail until fixed; drop the todo option when the fix lands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jsonc from 'jsonc-parser';
import { sandbox, put, run } from '../helpers.js';
import { main } from '../../src/cli.js';
import { editJson } from '../../src/jsonfile.js';
import { deepEqual } from '../../src/model.js';
import { looksLikeSecret } from '../../src/secrets.js';

const userYml = (sb) => path.join(sb.home, '.config', 'mcp-sync', 'mcp.yml');
const projYml = (sb) => path.join(sb.project, 'mcp.yml');

async function runIn(sb, args, { env = {}, tty = false } = {}) {
  const lines = [];
  const code = await main(args, {
    cwd: sb.project,
    home: sb.home,
    env,
    platform: 'linux',
    isTTY: tty,
    stdout: (s) => lines.push(s),
    stderr: (s) => lines.push(s),
  });
  return { code, out: lines.join('\n') };
}

const T = 'abc12345xyz'; // short query token: only a secret because of its name

// ---------------------------------------------------------------------------
// 1. Secrets after a variable host, in every placeholder syntax
// ---------------------------------------------------------------------------

test('r4 secrets: a token after a ${VAR} host is caught in every reference syntax mcp-sync strips', () => {
  for (const url of [
    `\${MCP_BASE}?token=${T}`,
    `\${MCP_BASE}#access_token=${T}`,
    `\${env:MCP_BASE}/sse?token=${T}`,
    `\${input:base}/sse?token=${T}`,
    `{env:MCP_BASE}/sse?token=${T}`,
    `\${MCP_BASE:-https://x.io}/sse?token=${T}`,
    `\${A}\${B}/sse?token=${T}`,
    `https://\${HOST}/sse?token=${T}`,
    `https://api.\${DOMAIN}/sse?token=${T}`,
    `https://\${SUB}.example.com/sse?token=${T}`,
    `wss://\${HOST}/sse?token=${T}`,
    `\${BASE}/sse?x=1&TOKEN=${T}`,
    `\${BASE}/sse?token=abc%31%32345xyz`,
    '${BASE}/u/3f9aK2mQ8xL0pR7vT4wY1zB6/sse',
  ]) {
    assert.equal(looksLikeSecret(url, 'url'), true, url);
  }
});

test('r4 secrets: a token after a ${HOST}:port is caught (scheme://${HOST}:8443/...?token=)', { todo: 'R4-M1 open' }, () => {
  for (const url of [
    `https://\${HOST}:8443/sse?token=${T}`,
    `https://\${HOST}:\${PORT}/sse?token=${T}`,
    `http://\${HOST}:8080/mcp?api_key=${T}`,
    `\${HOST}:8443/sse?token=${T}`,
  ]) {
    assert.equal(looksLikeSecret(url, 'url'), true, url);
  }
});

test('r4 secrets: a literal password before a ${HOST} is caught (https://${USER}:pw@${HOST}/)', { todo: 'R4-M1 open' }, () => {
  assert.equal(looksLikeSecret('https://${USER}:hunter2hunter2@${HOST}/x', 'url'), true);
});

test('r4 secrets: project scope refuses a ${HOST}:port URL with a token and writes nothing', { todo: 'R4-M1 open' }, () => {
  const sb = sandbox();
  put(projYml(sb), `clients: [claude-code]\nservers:\n  s:\n    url: https://\${HOST}:8443/sse?token=${T}\n`);
  const r = run(sb, ['--yes']);
  assert.notEqual(r.code, 0, r.out);
  const f = path.join(sb.project, '.mcp.json');
  assert.ok(!fs.existsSync(f) || !fs.readFileSync(f, 'utf8').includes(T), 'the token went into .mcp.json');
  assert.ok(!r.out.includes(T), r.out);
});

test('r4 secrets: the user-scope dry run masks a ${HOST}:port token and a password before ${HOST}', { todo: 'R4-M1 open' }, async () => {
  const sb = sandbox();
  put(userYml(sb), `clients: [claude-code]\nservers:\n  s:\n    url: https://\${HOST}:8443/sse?token=${T}\n  p:\n    url: https://\${USER}:hunter2hunter2@\${HOST}/x\n`);
  const r = await runIn(sb, ['--user']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(T), r.out);
  assert.ok(!r.out.includes('hunter2hunter2'), r.out);
});

test('r4 secrets: a secret-named header with a ${PREFIX} before a literal token is caught', { todo: 'R4-L1 open' }, () => {
  assert.equal(looksLikeSecret(`\${ORG}-${T}99`, 'X-Api-Key'), true);
});

// ---------------------------------------------------------------------------
// 2. Masking of escaped, encoded and quoted forms in the diff, status and errors
// ---------------------------------------------------------------------------

test('r4 mask: a JSON header blob and a secret env value stay masked with colour on (TTY)', async () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.home, '.codex'));
  put(userYml(sb), `clients: [codex, claude-code]\nservers:\n  s:\n    command: npx\n    args: [mcp-remote, --headers, '{"X-Api-Key":"hunter2hunter2"}']\n    env:\n      API_KEY: abc12345xyz99\n`);
  const r = await runIn(sb, ['--user'], { tty: true });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\x1b\[/); // colour really is on
  assert.ok(!r.out.includes('hunter2hunter2') && !r.out.includes('abc12345xyz99'), r.out);
});

test('r4 mask: values resolved from the environment are masked even with quotes, backslashes, < > & and spaces', async () => {
  const sb = sandbox();
  put(userYml(sb), 'clients: [zed, codex]\nservers:\n  s:\n    command: npx\n    args: ["--k", "${K}"]\n    env:\n      GH: ${GITHUB_TOKEN}\n  u:\n    url: https://h.io/mcp/${TOK}\n');
  fs.mkdirSync(path.join(sb.home, '.codex'));
  const env = { K: 'a<b>c&d"e\\f', GITHUB_TOKEN: 'shortpw"x\\y', TOK: 'p@ss w/rd&1' };
  const r = await runIn(sb, ['--user'], { env });
  assert.equal(r.code, 0, r.out);
  for (const v of ['a<b>c&d', 'shortpw', 'p@ss w/rd&1', 'p%40ss']) assert.ok(!r.out.includes(v), `${v} printed:\n${r.out}`);
});

test('r4 mask: a token in an existing file written with escaped slashes (\\/) is masked when --prune removes it', async () => {
  const sb = sandbox();
  put(userYml(sb), 'clients: [claude-code]\nservers: {}\n');
  const b64 = 'Zm9vYmFy/YmF6cXV4+MTIzNDU2Nzg5MGFiY2Rl';
  put(path.join(sb.home, '.claude.json'), `{"mcpServers": {"old": {"type":"http","url": "https:\\/\\/h.io\\/sse?token=${T}"}, "o2": {"command":"x","args": ["--secret", "${b64.replace(/\//g, '\\/')}"]}}}\n`);
  const r = await runIn(sb, ['--user', '--prune']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /-old/);
  for (const v of [T, 'YmF6cXV4', 'MTIzNDU2Nzg5MGFiY2Rl']) assert.ok(!r.out.includes(v), `${v} printed:\n${r.out}`);
});

test('r4 mask: status and the project-scope refusal never print the value', () => {
  const sb = sandbox();
  put(projYml(sb), `clients: [codex, claude-code]\nservers:\n  s:\n    url: https://h.io/sse?token=${T}\n    headers:\n      X-Api-Key: '{"k":"hunter2hunter2"}'\n`);
  for (const args of [['status'], ['--yes'], []]) {
    const r = run(sb, args);
    assert.equal(r.code, 1, r.out);
    assert.ok(!r.out.includes(T) && !r.out.includes('hunter2hunter2'), `${args}: ${r.out}`);
  }
});

test('r4 mask: a secret in a Codex TOML literal string (single quotes) next to the change is masked', { todo: 'R4-M2 open' }, async () => {
  // new servers are appended at the end of config.toml, so its last lines are diff context
  const sb = sandbox();
  put(userYml(sb), 'clients: [codex]\nservers:\n  n:\n    command: npx\n');
  put(path.join(sb.home, '.codex', 'config.toml'), `model = "o3"\n\n[model_providers.az]\nhttp_headers = { "api-key" = '${T}01' }\n\n[model_providers.az.env_http]\nX-Api-Key = '${T}02'\n`);
  const r = await runIn(sb, ['--user']);
  assert.equal(r.code, 0, r.out);
  // the same lines with double quotes ARE masked:
  assert.ok(!r.out.includes(`${T}01`) && !r.out.includes(`${T}02`), r.out);
});

test('r4 mask: the double-quoted twin of the R4-M2 lines is masked (control)', async () => {
  const sb = sandbox();
  put(userYml(sb), 'clients: [codex]\nservers:\n  n:\n    command: npx\n');
  put(path.join(sb.home, '.codex', 'config.toml'), `model = "o3"\n\n[model_providers.az.env_http]\nX-Api-Key = "${T}02"\n`);
  const r = await runIn(sb, ['--user']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /X-Api-Key = "\*\*\*"/);
});

test('r4 mask: a \\u-escaped token in an existing client file is masked when --prune removes it', { todo: 'R4-L2 open' }, async () => {
  const sb = sandbox();
  put(userYml(sb), 'clients: [claude-code]\nservers: {}\n');
  put(path.join(sb.home, '.claude.json'), '{"mcpServers": {"old": {"command":"x","args": ["--token", "\\u0067hp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"]}}}\n');
  const r = await runIn(sb, ['--user', '--prune']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes('A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'), r.out);
});

// ---------------------------------------------------------------------------
// 3. restore against more symlink shapes
// ---------------------------------------------------------------------------

const CC = 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n';

test('r4 restore: a user file whose link was re-pointed at another dotfile is refused, even with --force', () => {
  const sb = sandbox();
  put(path.join(sb.home, 'dot', 'a.json'), '{"mcpServers":{}}\n');
  put(path.join(sb.home, 'dot', 'b.json'), '{"precious":1}\n');
  fs.symlinkSync('dot/a.json', path.join(sb.home, '.claude.json'));
  put(userYml(sb), CC);
  assert.equal(run(sb, ['--user', '--yes']).code, 0);
  fs.unlinkSync(path.join(sb.home, '.claude.json'));
  fs.symlinkSync('dot/b.json', path.join(sb.home, '.claude.json'));
  const r = run(sb, ['restore', '--yes', '--force']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /now leads to/);
  assert.equal(fs.readFileSync(path.join(sb.home, 'dot', 'b.json'), 'utf8'), '{"precious":1}\n');
});

test('r4 restore: a created user file swapped for a link is not deleted through the link (--force)', () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.home, '.gemini'));
  put(path.join(sb.home, 'precious'), 'p');
  put(userYml(sb), 'clients: [gemini]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--user', '--yes']).code, 0);
  const f = path.join(sb.home, '.gemini', 'settings.json');
  fs.unlinkSync(f);
  fs.symlinkSync(path.join(sb.home, 'precious'), f);
  const r = run(sb, ['restore', '--yes', '--force']);
  assert.equal(r.code, 1, r.out);
  assert.equal(fs.readFileSync(path.join(sb.home, 'precious'), 'utf8'), 'p');
});

test('r4 restore: a created project file swapped for a link INSIDE the project is not deleted through it (--force)', () => {
  const sb = sandbox();
  put(projYml(sb), CC);
  assert.equal(run(sb, ['--yes']).code, 0);
  put(path.join(sb.project, 'cfg', 'keep.json'), 'k');
  fs.unlinkSync(path.join(sb.project, '.mcp.json'));
  fs.symlinkSync('cfg/keep.json', path.join(sb.project, '.mcp.json'));
  const r = run(sb, ['restore', '--yes', '--force']);
  assert.equal(r.code, 1, r.out);
  assert.equal(fs.readFileSync(path.join(sb.project, 'cfg', 'keep.json'), 'utf8'), 'k');
});

for (const force of [false, true]) {
  test(`r4 restore: a created project folder swapped for a link to ~/.cursor never touches ~/.cursor/mcp.json${force ? ' (--force)' : ' (same content)'}`, () => {
    const sb = sandbox();
    put(projYml(sb), 'clients: [cursor]\nservers:\n  fs:\n    command: npx\n');
    assert.equal(run(sb, ['--yes']).code, 0);
    const written = fs.readFileSync(path.join(sb.project, '.cursor', 'mcp.json'), 'utf8');
    const mine = force ? '{"mine":1}' : written; // same bytes: the "changed since" check can't help
    put(path.join(sb.home, '.cursor', 'mcp.json'), mine);
    fs.rmSync(path.join(sb.project, '.cursor'), { recursive: true });
    fs.symlinkSync(path.join(sb.home, '.cursor'), path.join(sb.project, '.cursor'));
    const r = run(sb, ['restore', '--yes', ...(force ? ['--force'] : [])]);
    assert.equal(r.code, 1, r.out);
    assert.equal(fs.readFileSync(path.join(sb.home, '.cursor', 'mcp.json'), 'utf8'), mine);
  });
}

test('r4 restore: a project file that became a dangling link inside the project creates nothing', () => {
  const sb = sandbox();
  put(projYml(sb), CC);
  put(path.join(sb.project, '.mcp.json'), '{}\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  fs.unlinkSync(path.join(sb.project, '.mcp.json'));
  fs.symlinkSync('nope/x.json', path.join(sb.project, '.mcp.json'));
  const r = run(sb, ['restore', '--yes', '--force']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /broken symlink/);
  assert.equal(fs.existsSync(path.join(sb.project, 'nope')), false);
});

test('r4 restore: when the project folder itself is now a link to another folder, that folder is untouched', () => {
  const sb = sandbox();
  put(projYml(sb), CC);
  put(path.join(sb.project, '.mcp.json'), '{}\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  fs.renameSync(sb.project, sb.project + '-moved');
  const other = path.join(sb.root, 'other');
  put(path.join(other, '.mcp.json'), 'precious');
  fs.symlinkSync(other, sb.project);
  const r = run({ ...sb, project: sb.root }, ['restore', '--yes', '--force']);
  assert.equal(r.code, 1, r.out);
  assert.equal(fs.readFileSync(path.join(other, '.mcp.json'), 'utf8'), 'precious');
});

test('r4 restore: ~/.codex swapped for a link to another folder is refused, the other config.toml untouched', () => {
  const sb = sandbox();
  put(path.join(sb.home, '.codex', 'config.toml'), 'model = "x"\n');
  put(userYml(sb), 'clients: [codex]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--user', '--yes']).code, 0);
  fs.renameSync(path.join(sb.home, '.codex'), path.join(sb.home, 'codex-old'));
  const ext = path.join(sb.root, 'ext');
  put(path.join(ext, 'config.toml'), 'precious');
  fs.symlinkSync(ext, path.join(sb.home, '.codex'));
  const r = run(sb, ['restore', '--yes', '--force']);
  assert.equal(r.code, 1, r.out);
  assert.equal(fs.readFileSync(path.join(ext, 'config.toml'), 'utf8'), 'precious');
});

test('r4 restore: a project file replaced by a HARD link to ~/.claude.json leaves ~/.claude.json alone', () => {
  const sb = sandbox();
  put(projYml(sb), CC);
  assert.equal(run(sb, ['--yes']).code, 0);
  const victim = path.join(sb.home, '.claude.json');
  put(victim, '{"precious":1}\n');
  fs.unlinkSync(path.join(sb.project, '.mcp.json'));
  fs.linkSync(victim, path.join(sb.project, '.mcp.json'));
  run(sb, ['restore', '--yes', '--force']);
  assert.equal(fs.readFileSync(victim, 'utf8'), '{"precious":1}\n');
});

test('r4 restore: a symlink loop or a folder in place of the file gives a clean error, not a stack trace', { todo: 'R4-L3 open' }, () => {
  for (const shape of ['loop', 'dir']) {
    const sb = sandbox();
    put(projYml(sb), CC);
    put(path.join(sb.project, '.mcp.json'), '{}\n');
    assert.equal(run(sb, ['--yes']).code, 0);
    fs.unlinkSync(path.join(sb.project, '.mcp.json'));
    if (shape === 'loop') {
      fs.symlinkSync('b', path.join(sb.project, '.mcp.json'));
      fs.symlinkSync('.mcp.json', path.join(sb.project, 'b'));
    } else fs.mkdirSync(path.join(sb.project, '.mcp.json'));
    const r = run(sb, ['restore', '--yes']);
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.out, /at .*\.js:\d+/, `${shape}: ${r.out}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Line-based server removal in JSONC: targeted shapes
// ---------------------------------------------------------------------------

const parseClean = (t) => {
  const errs = [];
  const v = jsonc.parse(t.replace(/^\uFEFF/, ''), errs, { allowTrailingComma: true });
  return errs.length ? null : v;
};

test('r4 JSONC removal: CRLF + tabs + trailing commas + comments, every position, keeps every other byte', () => {
  const names = ['a', 'b', 'c'];
  const mk = () =>
    '\uFEFF// head\r\n{\r\n\t"x": 1, // x\r\n\t"mcpServers": {\r\n' +
    names.map((n) => `\t\t// about ${n}\r\n\t\t"${n}": {\r\n\t\t\t"command": "${n}", /* in ${n} */\r\n\t\t}, // tail ${n}\r\n`).join('') +
    '\t},\r\n\t/* after */ "y": [1,2,],\r\n}\r\n// foot\r\n';
  for (const n of names) {
    const out = editJson(mk(), [], [['mcpServers', n]], {}, 'f.json');
    const doc = parseClean(out);
    assert.ok(doc, out);
    assert.deepEqual(Object.keys(doc.mcpServers), names.filter((x) => x !== n));
    assert.equal(doc.x, 1);
    assert.deepEqual(doc.y, [1, 2]);
    assert.ok(out.startsWith('\uFEFF'));
    assert.doesNotMatch(out, /[^\r]\n/, 'a bare \\n crept into a CRLF file');
    for (const c of ['// head', '// x', '/* after */', '// foot', ...names.map((x) => `// about ${x}`)]) assert.ok(out.includes(c), `${c} lost removing ${n}:\n${out}`);
    for (const x of names.filter((y) => y !== n)) assert.ok(out.includes(`// tail ${x}`) && out.includes(`/* in ${x} */`), out);
    assert.ok(!out.includes(`/* in ${n} */`));
    // only the removed entry's lines changed
    const kept = mk().split('\r\n').filter((l) => !l.includes(`"${n}"`) && !l.includes(`in ${n} */`) && !l.includes(`tail ${n}`));
    assert.deepEqual(out.replace(/^\uFEFF/, '').split('\r\n'), kept.map((l, i) => (i === 0 ? l.replace(/^\uFEFF/, '') : l)), out);
  }
});

test('r4 JSONC removal: a minified file with comments keeps all data and stays one line', () => {
  const t = '{"a":1,/*c1*/"mcpServers":{"x":{"command":"x"},/*c2*/"y":{"command":"y"}},"z":[1,{"mcpServers":{}}]}/*c3*/\n';
  for (const n of ['x', 'y']) {
    const out = editJson(t, [], [['mcpServers', n]], {}, 'f.json');
    const doc = parseClean(out);
    assert.deepEqual(doc, { a: 1, mcpServers: n === 'x' ? { y: { command: 'y' } } : { x: { command: 'x' } }, z: [1, { mcpServers: {} }] });
    assert.equal(out.split('\n').length, 2, out);
    for (const c of ['/*c1*/', '/*c3*/']) assert.ok(out.includes(c), out);
  }
});

test('r4 JSONC removal: a comment written above a server in a minified file survives an add followed by a remove', { todo: 'R4-L4 open' }, () => {
  let t = '{"mcpServers":{/*about a*/"a":{"command":"x"},/*about b*/"b":{"command":"y"}},"other":1}\n';
  t = editJson(t, [[['mcpServers', 'c'], { command: 'z' }]], [], {}, 'f.json'); // reflows the container
  t = editJson(t, [], [['mcpServers', 'a']], {}, 'f.json'); // takes "/*about b*/" with it
  assert.ok(t.includes('/*about b*/'), t);
});

// ---------------------------------------------------------------------------
// 5. Fuzz: chained add / remove / change sequences, comments tracked one by one
// ---------------------------------------------------------------------------

function prng(seed) {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { rnd, pick: (a) => a[Math.floor(rnd() * a.length)], chance: (p) => rnd() < p, int: (n) => Math.floor(rnd() * n) };
}

const FNAMES = ['github', 'fs', 'pw', 'my server', 'a.b', 'x/y', 'naïve-☃', 'c7', 'q"t', 'b\\s', '//nc', '/*x*/', 's-1', 'Ω', 'mcpServers', 'servers', '', ' '];
const FVALS = ['npx', '-y', 'https://h.io/mcp', 'a // b', '/* c */', 'q"uote', '${T}', '日本', ',', '}', 'x\ny'];
const FCONTAINERS = [['mcpServers'], ['servers'], ['mcp', 'servers'], ['context_servers']];

function fserver(g, tag) {
  const s = g.chance(0.5) ? { command: g.pick(FVALS), args: Array.from({ length: g.int(3) }, () => g.pick(FVALS)) } : { url: g.pick(FVALS) };
  if (g.chance(0.3)) s.env = { K: g.pick(FVALS) };
  s._v = tag;
  return s;
}

/** A JSONC file with a uniquely tagged comment above, inside and after every server, and outside the container. */
function fcase(g, cid) {
  let c = 0;
  const comments = [];
  const style = { eol: g.chance(0.4) ? '\r\n' : '\n', ind: g.pick(['  ', '    ', '\t']), minified: g.chance(0.2), comments: g.chance(0.75), trailing: g.chance(0.3), bom: g.chance(0.1), block: g.chance(0.3) };
  const cm = (owner) => {
    if (!style.comments) return '';
    const id = `C${cid}_${c++}Z`;
    comments.push({ id, owner });
    return style.minified || style.block ? `/*${id}*/` : `//${id}`;
  };
  const container = g.pick(FCONTAINERS);
  const servers = {};
  for (let i = g.int(5); i > 0; i--) {
    const nm = g.pick(FNAMES);
    if (!Object.hasOwn(servers, nm)) servers[nm] = fserver(g, 0);
  }
  const E = style.minified ? '' : style.eol;
  const I = (d) => (style.minified ? '' : style.ind.repeat(d));
  const sp = style.minified ? '' : ' ';
  const tc = (i, n) => (i < n - 1 || style.trailing ? ',' : '');
  const val = (v, d) => {
    if (Array.isArray(v)) return '[' + v.map((x) => JSON.stringify(x)).join(',' + sp) + ']';
    if (v && typeof v === 'object') {
      const ks = Object.keys(v);
      if (!ks.length) return '{}';
      return '{' + E + ks.map((k, i) => I(d + 1) + JSON.stringify(k) + ':' + sp + val(v[k], d + 1) + tc(i, ks.length)).join(E) + E + I(d) + '}';
    }
    return JSON.stringify(v);
  };
  const serverText = (name, s, d) => {
    const ks = Object.keys(s);
    const inner = cm('inside:' + name);
    return '{' + (inner ? sp + inner : '') + E + ks.map((k, i) => I(d + 1) + JSON.stringify(k) + ':' + sp + val(s[k], d + 1) + tc(i, ks.length)).join(E) + E + I(d) + '}';
  };
  const contText = (d) => {
    const names = Object.keys(servers);
    if (!names.length) return '{}';
    return '{' + E + names.map((nm, i) => {
      const above = cm('above:' + nm);
      const tail = cm('tail:' + nm);
      return (above ? I(d + 1) + above + E : '') + I(d + 1) + JSON.stringify(nm) + ':' + sp + serverText(nm, servers[nm], d + 1) + tc(i, names.length) + (tail ? sp + tail : '');
    }).join(E) + E + I(d) + '}';
  };
  const top = [['model', '"x"']];
  if (container.length === 2) top.push([container[0], '{' + E + I(2) + '"enabled":' + sp + 'true,' + sp + cm('outside') + E + I(2) + JSON.stringify(container[1]) + ':' + sp + contText(2) + E + I(1) + '}']);
  else top.push([container[0], contText(1)]);
  top.push(['z.list', '[1,' + sp + '2,' + sp + '{"a":"//"}]']);
  top.push(['nested', val({ k: 'v', mcpServers: { decoy: 1 } }, 1)]);
  const head = cm('outside');
  let text = (head ? head + E : '') + '{' + E + top.map(([k, v], i) => { const oc = cm('outside'); return (oc ? I(1) + oc + E : '') + I(1) + JSON.stringify(k) + ':' + sp + v + tc(i, top.length); }).join(E) + E + '}' + E;
  const foot = cm('outside');
  if (foot) text += foot + (style.minified ? '' : style.eol);
  if (style.minified) text += style.eol;
  return { text: (style.bom ? '\uFEFF' : '') + text, style, comments, container };
}

/** Run one seeded sequence of edits; returns failures (empty when all good) and the number of edits. */
function fsequence(seed, steps) {
  const g = prng(seed);
  const m = fcase(g, seed);
  let text = m.text;
  const strict = !m.style.comments && !m.style.trailing;
  const owner = Object.fromEntries(m.comments.map((c) => [c.id, c.owner]));
  const alive = new Set(Object.keys(owner));
  const expected = parseClean(text);
  const fails = [];
  let edits = 0;
  let ver = 1;
  const get = (o, p) => p.reduce((x, k) => (x == null ? undefined : x[k]), o);
  for (let s = 0; s < steps && !fails.length; s++) {
    const names = Object.keys(get(expected, m.container) ?? {});
    const sets = [];
    const removes = [];
    const touched = new Set();
    for (let k = 1 + g.int(3); k > 0; k--) {
      const r = g.rnd();
      const nm = r < 0.65 && names.length ? g.pick(names) : g.pick(FNAMES) + (g.chance(0.3) ? String(g.int(9)) : '');
      if (touched.has(nm)) continue;
      touched.add(nm);
      if (r < 0.35 && names.length) removes.push(nm);
      else sets.push([nm, fserver(g, ver++)]);
    }
    edits += sets.length + removes.length;
    let out;
    try {
      out = editJson(text, sets.map(([n, v]) => [[...m.container, n], v]), removes.map((n) => [...m.container, n]), {}, 'f.json');
    } catch (e) {
      fails.push(`seed ${seed} step ${s}: refused (${e.message})`);
      break;
    }
    const doc = parseClean(out);
    if (!doc) fails.push(`seed ${seed} step ${s}: does not parse`);
    else if (strict && (() => { try { JSON.parse(out.replace(/^\uFEFF/, '')); return false; } catch { return true; } })()) fails.push(`seed ${seed} step ${s}: no longer strict JSON`);
    let c = expected;
    for (const k of m.container) c = c[k] ??= {};
    for (const n of removes) delete c[n];
    for (const [n, v] of sets) c[n] = JSON.parse(JSON.stringify(v));
    if (doc && !deepEqual(doc, expected)) fails.push(`seed ${seed} step ${s}: content differs from a full parse-and-rewrite`);
    if (m.style.eol === '\r\n' && /[^\r]\n/.test(out)) fails.push(`seed ${seed} step ${s}: mixed line endings`);
    if (m.style.bom && !out.startsWith('\uFEFF')) fails.push(`seed ${seed} step ${s}: BOM lost`);
    // comments inside or at the end of a removed / rewritten entry may go; every other one must stay, once
    for (const id of [...alive]) {
      const o = owner[id];
      if (removes.some((n) => o === 'inside:' + n || o === 'tail:' + n)) alive.delete(id);
      else if (sets.some(([n]) => o === 'inside:' + n || o === 'tail:' + n) && !out.includes(id)) alive.delete(id);
    }
    for (const id of alive) {
      const k = out.split(id).length - 1;
      if (k !== 1) fails.push(`seed ${seed} step ${s}: comment ${id} (${owner[id]}) appears ${k} times${m.style.minified ? ' [minified]' : ''}`);
    }
    text = out;
  }
  return { fails, edits, minified: m.style.minified };
}

test('r4 fuzz: 10k+ chained add/remove/change edits on JSONC files parse, keep every non-server key, and keep every comment (non-minified)', () => {
  let edits = 0;
  const fails = [];
  for (let seed = 1; seed <= 320; seed++) {
    const r = fsequence(seed, 20);
    edits += r.edits;
    // R4-L4: a file that started minified can lose a comment that drifted onto a removed entry's line
    fails.push(...r.fails.filter((f) => !(r.minified && /comment .* appears 0 times/.test(f))));
  }
  assert.ok(edits >= 10000, `only ${edits} edits`);
  assert.deepEqual(fails, []);
});

test('r4 fuzz: files that start minified also keep every comment over chained edits', { todo: 'R4-L4 open' }, () => {
  const fails = [];
  for (let seed = 1; seed <= 320; seed++) fails.push(...fsequence(seed, 20).fails);
  assert.deepEqual(fails, []);
});
