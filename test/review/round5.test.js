// Independent review, round 5 (Gate 2 + Gate 3 re-run on 01a66bc, after the
// rename to mcp-same-page).
// Attacks the round-4 fixes with new variants: variable-host URLs with ports,
// user info, IPv6 literals and nested references; single-quoted and literal
// TOML strings (including ''' and """); \u and other escapes in diffs; restore
// against symlink loops, folders and unreadable files; one-line (minified)
// server lists through add / change / remove sequences; a seeded fuzz of
// 6,000 mixed JSON and TOML edits; and the rename.
//
// Tests marked `todo` encode open round-5 findings (see the round-5 review).
// Remove the `todo` option once each fix lands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import jsonc from 'jsonc-parser';
import { sandbox, put, run } from '../helpers.js';
import { main } from '../../src/cli.js';
import { editJson, parseJson } from '../../src/jsonfile.js';
import { editToml, parseToml } from '../../src/tomlfile.js';
import { deepEqual } from '../../src/model.js';
import { looksLikeSecret, maskLine } from '../../src/secrets.js';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const userYml = (sb) => path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml');
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

async function runIn(sb, args, { env = {} } = {}) {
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

const T = 'abc12345xyz'; // short query token: only a secret because of its name
const S = 'SECRETabc12345xyz02'; // short literal: only a secret because of its key

// ---------------------------------------------------------------------------
// 1. Variable-host URLs: ports, user info, IPv6 literals, nested references
// ---------------------------------------------------------------------------

test('r5 secrets: tokens after a reference host with a port, default or nested reference are caught', () => {
  for (const url of [
    `https://\${HOST}:8443?token=${T}`,
    `https://\${HOST}:8443#access_token=${T}`,
    `https://\${HOST}:\${PORT}?token=${T}`,
    `https://\${HOST}:\${PORT:-8443}/sse?token=${T}`,
    `https://\${HOST:-localhost}:8443/sse?token=${T}`,
    `https://\${HOST:-https://x:1}/sse?token=${T}`,
    `https://\${HOST:-\${OTHER}}/sse?token=${T}`,
    `https://\${A:-\${B:-c}}/sse?token=${T}`,
    `https://\${HOST}.\${DOMAIN}:8443/sse?token=${T}`,
    `https://\${HOST}:8443/\${PATH}?token=${T}`,
    `\${SCHEME}://\${HOST}:8443/sse?token=${T}`,
    `https://\${env:HOST}:8443/sse?token=${T}`,
    `https://{env:HOST}:8443/sse?token=${T}`,
    `https://\${input:host}:8443/sse?token=${T}`,
    `HTTPS://\${HOST}:8443/sse?TOKEN=${T}`,
    `https://\${HOST}:8443/sse?\${Q}&token=${T}`,
    `https://a@\${HOST}:8443/sse?token=${T}`,
    `https://[::1]:8443/sse?token=${T}`,
    `http://[::1]/sse?api_key=${T}`,
  ]) {
    assert.equal(looksLikeSecret(url, 'url'), true, url);
  }
});

test('r5 secrets: passwords in user info next to reference hosts and ports are caught (any scheme)', () => {
  for (const url of [
    'https://user:hunter2hunter2@${HOST}:8443/x',
    'https://${USER}:hunter2hunter2@${HOST}:8443/x',
    '${SCHEME}://user:hunter2hunter2@${HOST}/',
    'https://${USER}:p%40ss%3Aword99@${HOST}/x',
    'postgres://${USER}:hunter2hunter2@${HOST}:5432/db',
    'redis://:hunter2hunter2@${HOST}:6379',
    'mongodb+srv://${USER}:hunter2hunter2@${HOST}/db?retryWrites=true',
  ]) {
    assert.equal(looksLikeSecret(url, 'url'), true, url);
    assert.equal(looksLikeSecret(url, 'DATABASE_URL'), true, url);
  }
});

test('r5 secrets: a token after an IPv6 literal host that is a reference is caught', { todo: 'R5-L1 open' }, () => {
  assert.equal(looksLikeSecret(`https://[\${V6}]:8443/sse?token=${T}`, 'url'), true);
  assert.equal(looksLikeSecret('https://${USER}:hunter2hunter2@[${V6}]/x', 'url'), true);
});

// ---------------------------------------------------------------------------
// 2. TOML single-quoted and literal strings in diff lines
// ---------------------------------------------------------------------------

test('r5 mask: single-quoted TOML values under bare, quoted, dotted and inline-table keys are masked', () => {
  for (const line of [
    `X-Api-Key = '${S}'`,
    `"X-Api-Key" = '${S}'`,
    `'X-Api-Key' = '${S}'`,
    `http_headers = { "api-key" = '${S}' }`,
    `http_headers = { api-key = '${S}' }`,
    `env = {API_KEY='${S}'}`,
    `a.api_key = '${S}'`,
    `"a"."api_key" = '${S}'`,
    `api_key = '${S}' # it's mine`,
    `api_key = "\\U00000053ECRETabc12345xyz02"`,
  ]) {
    assert.doesNotMatch(maskLine(line), /abc12345xyz02/, line);
  }
  // plain values stay as they are
  assert.equal(maskLine(`model = 'o3'`), `model = 'o3'`);
});

test('r5 mask: a secret in a one-line \'\'\' or """ TOML string next to the change is masked', { todo: 'R5-M1 open' }, () => {
  assert.doesNotMatch(maskLine(`api_key = '''${S}'''`), /abc12345xyz02/);
  assert.doesNotMatch(maskLine(`api_key = """${S}"""`), /abc12345xyz02/);
});

test('r5 mask: user-scope diffs never print a secret from the rest of config.toml (\'\'\', """, multi-line, flag args)', { todo: 'R5-M1 open' }, async () => {
  const tails = {
    tripleLiteral: `model = "o3"\n\n[model_providers.az]\nname = "az"\napi_key = '''${S}'''\n`,
    tripleBasic: `model = "o3"\n\n[model_providers.az]\nname = "az"\napi_key = """${S}"""\n`,
    multiLine: `model = "o3"\n\n[model_providers.az]\napi_key = '''\n${S}\n'''\n`,
    flagArgs: `model = "o3"\n\n[profiles.x]\nnotify = ["notify-send", "--api-key", "${S}"]\n`,
  };
  const leaks = [];
  for (const [name, text] of Object.entries(tails)) {
    const sb = sandbox();
    put(userYml(sb), 'clients: [codex]\nservers:\n  docs:\n    command: npx\n');
    put(path.join(sb.home, '.codex', 'config.toml'), text);
    const r = await runIn(sb, ['--user']);
    assert.equal(r.code, 0, r.out);
    if (r.out.includes('abc12345xyz02')) leaks.push(name);
  }
  assert.deepEqual(leaks, []);
});

// ---------------------------------------------------------------------------
// 3. \u and other escapes in diffs
// ---------------------------------------------------------------------------

const TOK = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const RND = 'Zq8LmN3pR7tV2xW9yB4cD6fH1jK5sA0e';
const esc = (s, idx, upper = false) =>
  s
    .split('')
    .map((ch, i) => {
      if (!idx.includes(i)) return ch;
      const h = ch.charCodeAt(0).toString(16).padStart(4, '0');
      return '\\u' + (upper ? h.toUpperCase() : h);
    })
    .join('');
const visible = (out, secret) => {
  const decoded = out.replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\\//g, '/');
  for (let i = 0; i + 10 <= secret.length; i++) if (decoded.includes(secret.slice(i, i + 10))) return true;
  return false;
};

test('r5 mask: \\u escapes anywhere in a token (first, middle, many, all, upper-case hex, after a surrogate pair) are masked', async () => {
  const variants = {
    first: esc(TOK, [0]),
    middle: esc(TOK, [10]),
    many: esc(TOK, [0, 3, 7, 11, 15, 19, 23, 27]),
    all: esc(TOK, [...TOK].map((_, i) => i)),
    upper: esc(TOK, [1, 2], true),
    surrogate: '\\ud83d\\ude00' + TOK,
    randomMid: esc(RND, [5, 20]),
    randomAll: esc(RND, [...RND].map((_, i) => i)),
    bearer: 'Bearer ' + esc(RND, [0]),
    bearerSpace: 'Bearer\\u0020' + RND,
  };
  const leaks = [];
  for (const [name, v] of Object.entries(variants)) {
    for (const where of ['prune-arg', 'prune-env', 'other-key']) {
      const sb = sandbox();
      put(userYml(sb), 'clients: [claude-code]\nservers:\n  docs:\n    command: npx\n');
      const file =
        where === 'prune-arg'
          ? `{\n  "mcpServers": {\n    "old": {\n      "command": "x",\n      "args": [\n        "${v}"\n      ]\n    }\n  }\n}\n`
          : where === 'prune-env'
            ? `{\n  "mcpServers": {\n    "old": {\n      "command": "x",\n      "env": {\n        "X": "${v}"\n      }\n    }\n  }\n}\n`
            : `{\n  "a": 1,\n  "note": "${v}"\n}\n`;
      put(path.join(sb.home, '.claude.json'), file);
      const r = await runIn(sb, ['--user', '--prune']);
      const secret = /^(random|bearer)/.test(name) ? RND.slice(8, 28) : TOK.slice(8, 30);
      if (visible(r.out, secret)) leaks.push(`${name}/${where}`);
    }
  }
  assert.deepEqual(leaks, []);
});

test('r5 mask: a token written with \\/ escapes in a non-server key of ~/.claude.json is masked', { todo: 'R5-L2 open' }, async () => {
  const leaks = [];
  for (const v of [TOK.slice(0, 10) + '\\/' + TOK.slice(10), RND.slice(0, 8) + '\\/' + RND.slice(8)]) {
    const sb = sandbox();
    put(userYml(sb), 'clients: [claude-code]\nservers:\n  docs:\n    command: npx\n');
    put(path.join(sb.home, '.claude.json'), `{\n  "a": 1,\n  "note": "${v}"\n}\n`);
    const r = await runIn(sb, ['--user']);
    if (visible(r.out, v.includes('ghp_') ? TOK.slice(12, 30) : RND.slice(10, 28))) leaks.push(v);
  }
  assert.deepEqual(leaks, []);
});

// ---------------------------------------------------------------------------
// 4. restore against loops, folders, unreadable and odd files
// ---------------------------------------------------------------------------

function syncedUser(existing) {
  const sb = sandbox();
  put(userYml(sb), 'clients: [cursor, codex]\nservers:\n  docs:\n    command: npx\n');
  if (existing) put(path.join(sb.home, '.cursor', 'mcp.json'), '{\n  // mine\n  "mcpServers": {}\n}\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  return sb;
}

test('r5 restore: loops (self, two-link, parent folder), folders, a link to a folder and a file in place of the parent are refused cleanly', () => {
  const shapes = {
    selfLoop: (f) => {
      fs.rmSync(f);
      fs.symlinkSync(f, f);
    },
    twoLoop: (f) => {
      fs.rmSync(f);
      fs.symlinkSync(f, f + '.other');
      fs.symlinkSync(f + '.other', f);
    },
    parentLoop: (f) => {
      const d = path.dirname(f);
      fs.rmSync(d, { recursive: true });
      fs.symlinkSync(d + 'x', d);
      fs.symlinkSync(d, d + 'x');
    },
    folder: (f) => {
      fs.rmSync(f);
      fs.mkdirSync(f);
      fs.writeFileSync(path.join(f, 'keep.txt'), 'keep');
    },
    linkToFolder: (f) => {
      fs.rmSync(f);
      fs.mkdirSync(f + '.d');
      fs.symlinkSync(f + '.d', f);
    },
    parentIsFile: (f) => {
      const d = path.dirname(f);
      fs.rmSync(d, { recursive: true });
      fs.writeFileSync(d, 'i am a file');
    },
  };
  for (const [name, mutate] of Object.entries(shapes)) {
    for (const existing of [true, false]) {
      const sb = syncedUser(existing);
      const f = path.join(sb.home, '.cursor', 'mcp.json');
      const codex = path.join(sb.home, '.codex', 'config.toml');
      mutate(f);
      const r = run(sb, ['restore', '--yes', '--force']);
      const label = `${name}/${existing ? 'existed' : 'created'}`;
      assert.equal(r.code, 1, `${label}: ${r.out}`);
      assert.match(r.out, /refused/, label);
      assert.doesNotMatch(r.out, /at .*\.js:\d+/, label);
      // the other file is still put back
      assert.equal(fs.existsSync(codex), false, `${label}: codex config should have been removed`);
      if (name === 'folder') assert.equal(fs.readFileSync(path.join(f, 'keep.txt'), 'utf8'), 'keep');
      if (name === 'parentIsFile') assert.equal(fs.readFileSync(path.dirname(f), 'utf8'), 'i am a file');
    }
  }
});

test('r5 restore: a missing or folder backup copy stops with a clear message and no stack trace', () => {
  for (const shape of ['missing', 'folder']) {
    const sb = syncedUser(true);
    const root = path.join(sb.home, '.mcp-same-page', 'backups');
    const dir = path.join(root, fs.readdirSync(root)[0]);
    for (const x of fs.readdirSync(dir)) {
      if (x === 'manifest.json') continue;
      fs.rmSync(path.join(dir, x));
      if (shape === 'folder') fs.mkdirSync(path.join(dir, x));
    }
    const r = run(sb, ['restore', '--yes']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Restore stopped part-way/);
    assert.doesNotMatch(r.out, /at .*\.js:\d+/);
  }
});

test('r5 restore: a folder that can no longer be read gives a clean error, not a stack trace', { todo: 'R5-L3 open', skip: isRoot ? 'root can read any folder' : false }, () => {
  const sb = syncedUser(true);
  const dir = path.join(sb.home, '.cursor');
  fs.chmodSync(dir, 0);
  try {
    const r = run(sb, ['restore']);
    assert.doesNotMatch(r.out, /at .*\.js:\d+/, r.out);
    const s = run(sb, ['--user']);
    assert.doesNotMatch(s.out, /at .*\.js:\d+/, s.out);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('r5 restore: a named pipe where the file was is refused instead of hanging', { todo: 'R5-L4 open' }, () => {
  const sb = syncedUser(true);
  const f = path.join(sb.home, '.cursor', 'mcp.json');
  fs.rmSync(f);
  const mk = spawnSync('mkfifo', [f]);
  if (mk.status !== 0) return; // no mkfifo here
  const r = spawnSync(process.execPath, [path.join(REPO, 'bin', 'mcp-same-page.js'), 'restore'], {
    cwd: sb.project,
    env: { PATH: process.env.PATH, HOME: sb.home, NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 4000,
  });
  fs.rmSync(f);
  assert.notEqual(r.error?.code, 'ETIMEDOUT', 'restore hung reading a named pipe');
});

// ---------------------------------------------------------------------------
// 5. One-line (minified) server lists through add, change and remove
// ---------------------------------------------------------------------------

const containerText = (out, p) => {
  const body = out.replace(/^\ufeff/, '');
  const node = jsonc.findNodeAtLocation(jsonc.parseTree(body, [], { allowTrailingComma: true }), p);
  return body.slice(node.offset, node.offset + node.length);
};

test('r5 minified: add, change, remove, add on a one-line list with comments keeps it on one line, comments in place', () => {
  let t = '{"x":1,"mcpServers":{/*A*/"a":{"command":"x"},/*B*/"b":{"command":"y"}},"z":[1]}';
  t = editJson(t, [[['mcpServers', 'c'], { command: 'c' }]], [], {}, 'f');
  t = editJson(t, [[['mcpServers', 'a'], { command: 'a2' }]], [], {}, 'f');
  t = editJson(t, [], [['mcpServers', 'a']], {}, 'f');
  t = editJson(t, [[['mcpServers', 'd'], { url: 'https://d.io' }]], [['mcpServers', 'b']], {}, 'f');
  assert.equal(t.trimEnd().includes('\n'), false, t);
  assert.match(t, /\/\*A\*\//);
  assert.match(t, /\/\*B\*\//);
  assert.deepEqual(parseJson(t, 'f'), { x: 1, mcpServers: { c: { command: 'c' }, d: { url: 'https://d.io' } }, z: [1] });
});

test('r5 minified: an empty one-line list stays on one line when a server is added', { todo: 'R5-L6 open' }, () => {
  for (const start of ['{"mcpServers":{}}', '{"a":1,"mcpServers":{"x":{"command":"x"}}}']) {
    let t = start;
    if (start.includes('"x"')) t = editJson(t, [[['mcpServers', 'y'], { command: 'y' }]], [['mcpServers', 'x']], {}, 'f');
    else t = editJson(t, [[['mcpServers', 'y'], { command: 'y' }]], [], {}, 'f');
    assert.equal(containerText(t, ['mcpServers']).includes('\n'), false, t);
  }
});

// ---------------------------------------------------------------------------
// 6. Fuzz: 6,000 mixed JSON and TOML edits
// ---------------------------------------------------------------------------

function fuzz(seed0, sequences) {
  let seed = seed0;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const NAMES = ['a', 'b', 'c', 'docs', 'git-hub', 'x.y', 'with space', 'ünï', 'q"uote', 'back\\slash', 'sl//ash', '/*c*/', '', 'tab\tname', 'emoji😀', 'n1', 'n2', 'n3', 'n4'];
  const val = () =>
    pick([
      { command: 'npx', args: ['-y', 'pkg' + Math.floor(rnd() * 100)] },
      { type: 'http', url: 'https://h' + Math.floor(rnd() * 100) + '.io/mcp' },
      { command: 'node', env: { A: 'x' + Math.floor(rnd() * 9), 'B "q"': '\\u0041 /*not*/ //no' } },
      { url: 'https://x.io/' + '//'.repeat(Math.floor(rnd() * 3)), headers: { 'X-A': '${TOK}' } },
      { command: 'c', args: [] },
    ]);
  let n = 0;
  const tag = () => `T${++n}Z`;
  const st = { jsonEdits: 0, tomlEdits: 0, problems: [] };
  const bad = (kind, info) => st.problems.length < 5 && st.problems.push({ kind, ...info });
  const getP = (d, p) => p.reduce((o, k) => (o == null ? undefined : o[k]), d);
  const strictOk = (t) => {
    try {
      JSON.parse(t.replace(/^\ufeff/, ''));
      return true;
    } catch {
      return false;
    }
  };
  for (let s = 0; s < sequences; s++) {
    // ---- JSON / JSONC
    const minified = rnd() < 0.5;
    const container = pick([['mcpServers'], ['servers'], ['mcp', 'servers'], ['context_servers']]);
    const eol = !minified && rnd() < 0.3 ? '\r\n' : '\n';
    const ind = pick(['  ', '    ', '\t']);
    const bom = rnd() < 0.15 ? '\ufeff' : '';
    const strict = rnd() < 0.3;
    const model = {};
    for (let i = 0, k = Math.floor(rnd() * 5); i < k; i++) model[pick(NAMES)] = val();
    const tags = [];
    const cmt = (line) => {
      if (strict) return '';
      const x = tag();
      tags.push(x);
      return line ? `// ${x}` : `/* ${x} */`;
    };
    const other = { model: 'm' + Math.floor(rnd() * 9), nested: { k: [1, 2, { z: null }], s: 'a//b /*c*/' }, flag: true };
    let text;
    if (minified) {
      const sp = rnd() < 0.5 ? ' ' : '';
      const ents = Object.entries(model).map(([k, v]) => (rnd() < 0.5 ? cmt(false) : '') + JSON.stringify(k) + ':' + sp + JSON.stringify(v));
      let inner = '{' + ents.join(',' + sp) + (!strict && rnd() < 0.3 && ents.length ? ',' : '') + (rnd() < 0.3 ? cmt(false) : '') + '}';
      for (let i = container.length - 1; i >= 1; i--) inner = `{${JSON.stringify(container[i])}:${sp}${inner}}`;
      const parts = [`"model":${sp}${JSON.stringify(other.model)}`, `${JSON.stringify(container[0])}:${sp}${inner}`, `"nested":${sp}${JSON.stringify(other.nested)}`, `"flag":${sp}true`];
      text = bom + cmt(false) + '{' + parts.join(',' + sp) + '}' + (rnd() < 0.5 ? '\n' : '');
    } else {
      const L = [cmt(true), '{', `${ind}"model": ${JSON.stringify(other.model)},`, ind + cmt(true)].filter((l) => l.trim());
      let depth = 1;
      for (const k of container) L.push(`${ind.repeat(depth++)}${JSON.stringify(k)}: {`);
      const ents = Object.entries(model);
      ents.forEach(([k, v], i) => {
        if (rnd() < 0.5 && !strict) L.push(ind.repeat(depth) + cmt(rnd() < 0.5));
        const body = JSON.stringify(v, null, ind).split('\n').join(eol + ind.repeat(depth));
        L.push(ind.repeat(depth) + JSON.stringify(k) + ': ' + body + (i < ents.length - 1 || (!strict && rnd() < 0.2) ? ',' : ''));
      });
      if (!strict && rnd() < 0.4) L.push(ind.repeat(depth) + cmt(true));
      for (let i = container.length - 1; i >= 0; i--) L.push(ind.repeat(--depth) + '}' + (i === 0 ? ',' : ''));
      L.push(`${ind}"nested": ${JSON.stringify(other.nested)},`, `${ind}"flag": true${!strict && rnd() < 0.3 ? ',' : ''}`, '}');
      if (!strict) L.push(cmt(true));
      text = bom + L.join(eol) + eol;
    }
    for (let step = 0; step < 20; step++) {
      const cur = Object.keys(model);
      const sets = [];
      const removes = [];
      const used = new Set();
      for (let i = 0, k = 1 + Math.floor(rnd() * 3); i < k; i++) {
        const r = rnd();
        const nm = r < 0.4 || !cur.length ? pick(NAMES) : pick(cur);
        if (used.has(nm)) continue;
        used.add(nm);
        if (r >= 0.7 && cur.length) removes.push([...container, nm]);
        else sets.push([[...container, nm], val()]);
      }
      if (!sets.length && !removes.length) continue;
      st.jsonEdits++;
      let out;
      try {
        out = editJson(text, sets, removes, {}, 'f.json');
      } catch (e) {
        bad('refused', { msg: e.message, text });
        break;
      }
      let doc;
      try {
        doc = parseJson(out, 'f');
      } catch {
        bad('parse', { text, out });
        break;
      }
      for (const p of removes) delete model[p.at(-1)];
      for (const [p, v] of sets) model[p.at(-1)] = v;
      if (strict && !strictOk(out)) bad('strict', { text, out });
      if (!deepEqual(getP(doc, container), model)) bad('servers', { text, out });
      if (!deepEqual({ model: doc.model, nested: doc.nested, flag: doc.flag }, other) || Object.keys(doc).length !== 4) bad('other keys', { text, out });
      for (const x of tags) if (!out.includes(x)) bad('comment', { tag: x, text, out });
      if (bom && !out.startsWith('\ufeff')) bad('bom', { out });
      if (out.includes('\r\n') && /[^\r]\n/.test(out)) bad('mixed eol', { out });
      text = out;
    }
    // ---- TOML (Codex)
    const owner = {};
    let curOwner = null;
    const ttags = [];
    const t = () => {
      const x = tag();
      ttags.push(x);
      if (curOwner) owner[x] = curOwner;
      return x;
    };
    const L = [`# ${t()}`, `model = "o3" # ${t()}`, `notes = '''`, '[mcp_servers.fake] # not a header', "it's literal '' ok", "'''", `path = 'C:\\Users\\x' # ${t()}`, 'prompt = """', '  [mcp_servers.alsofake]', '  quote \\""" inside', '"""'];
    const tmodel = {};
    for (let i = 0, k = Math.floor(rnd() * 4); i < k; i++) {
      const nm = pick(['a', 'b', 'docs', 'git-hub', 'n1', 'n2', 'x.y', 'sp ace']);
      if (tmodel[nm]) continue;
      const v = { command: 'npx', args: ['-y', 'p' + i] };
      if (rnd() < 0.5) v.env = { K: 'v' + i };
      tmodel[nm] = v;
      curOwner = nm;
      const key = /^[A-Za-z0-9_-]+$/.test(nm) ? nm : JSON.stringify(nm);
      L.push('', `# ${t()}`, `[mcp_servers.${key}]`, "command = 'npx'", `# ${t()}`, `args = ['-y', 'p${i}']`);
      if (v.env) L.push(`[mcp_servers.${key}.env]`, `K = '''v${i}'''`);
    }
    curOwner = null;
    L.push('', `[profiles.x] # ${t()}`, `model = 'm' # ${t()}`, "lit = '''one 'line' '''", `# ${t()}`);
    if (rnd() < 0.5) L.push('[[arr]]', 'k = 1');
    const teol = rnd() < 0.3 ? '\r\n' : '\n';
    let ttext = L.join(teol) + teol;
    const tother = parseToml(ttext, 'c');
    delete tother.mcp_servers;
    for (let step = 0; step < 10; step++) {
      const cur = Object.keys(tmodel);
      const sets = {};
      const removes = [];
      for (let i = 0, k = 1 + Math.floor(rnd() * 3); i < k; i++) {
        const r = rnd();
        const nm = r < 0.4 || !cur.length ? pick(['a', 'b', 'c', 'docs', 'n3', 'n4', 'x.y', 'sp ace', 'q"t']) : pick(cur);
        if (sets[nm] || removes.includes(nm)) continue;
        if (r >= 0.7 && cur.length) removes.push(nm);
        else sets[nm] = rnd() < 0.5 ? { command: 'node', args: ['s' + step] } : { url: 'https://u' + step + '.io', env_vars: ['A'], startup_timeout_sec: 5 };
      }
      st.tomlEdits++;
      let out;
      try {
        out = editToml(ttext, sets, removes, 'c.toml');
      } catch (e) {
        bad('toml refused', { msg: e.message, ttext });
        break;
      }
      let doc;
      try {
        doc = parseToml(out, 'c');
      } catch {
        bad('toml parse', { ttext, out });
        break;
      }
      for (const r of removes) delete tmodel[r];
      Object.assign(tmodel, sets);
      if (!deepEqual(doc.mcp_servers ?? {}, tmodel)) bad('toml servers', { ttext, out });
      const o = { ...doc };
      delete o.mcp_servers;
      if (!deepEqual(o, tother)) bad('toml other keys', { ttext, out });
      // comments that belong to a removed table go with it (see R5-L5); every other comment stays
      for (const x of [...ttags]) {
        if (out.includes(x)) continue;
        if (!(owner[x] && removes.includes(owner[x]))) bad('toml comment', { tag: x, ttext, out });
        ttags.splice(ttags.indexOf(x), 1);
      }
      ttext = out;
    }
  }
  return st;
}

test('r5 fuzz: 6,000 mixed JSON and TOML edits all parse, keep other keys and keep comments', () => {
  let json = 0;
  let toml = 0;
  const problems = [];
  for (const seed of [11, 22]) {
    const st = fuzz(seed, 100);
    json += st.jsonEdits;
    toml += st.tomlEdits;
    problems.push(...st.problems);
  }
  assert.ok(json + toml >= 5000, `only ${json + toml} edits`);
  assert.deepEqual(problems, []);
});

test('r5 TOML: removing a Codex server keeps the comment written above its table (as JSON does)', { todo: 'R5-L5 open (or document it under Limits)' }, () => {
  const text = 'model = "o3"\n\n# about a\n[mcp_servers.a]\ncommand = "x"\n\n[mcp_servers.b]\ncommand = "y"\n';
  const out = editToml(text, {}, ['a'], 'c.toml');
  assert.match(out, /# about a/);
});

// ---------------------------------------------------------------------------
// 7. The rename
// ---------------------------------------------------------------------------

test('r5 rename: no mcp-sync / mcpsync / MCP_SYNC left in the shipped files, help or package.json', () => {
  const files = ['README.md', 'package.json', 'bin/mcp-same-page.js', ...fs.readdirSync(path.join(REPO, 'src'), { recursive: true }).map((f) => path.join('src', f))];
  for (const rel of files) {
    const p = path.join(REPO, rel);
    if (!fs.statSync(p).isFile()) continue;
    assert.doesNotMatch(fs.readFileSync(p, 'utf8'), /mcp[-_ ]?sync/i, rel);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'mcp-same-page');
  assert.deepEqual(Object.keys(pkg.bin), ['mcp-same-page']);
  const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
  for (const line of readme.split('\n').filter((l) => /\bnpx (?!-y\b)[a-z]/.test(l) && !/command: npx|"npx"/.test(l))) {
    assert.match(line, /npx mcp-same-page/, line);
  }
});

test('r5 rename: help, backups and the user config use the new name', async () => {
  const sb = sandbox();
  const h = run(sb, ['--help']);
  assert.match(h.out, /^mcp-same-page \d/);
  assert.doesNotMatch(h.out, /mcp-sync/);
  put(userYml(sb), 'clients: [cursor]\nservers:\n  docs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Backups in ~\/\.mcp-same-page\/backups\//);
  assert.equal(fs.readdirSync(path.join(sb.home, '.mcp-same-page', 'backups')).length, 1);
  assert.equal(fs.existsSync(path.join(sb.home, '.mcp-sync')), false);
});
