// Independent review, round 3 (Gate 2 re-run on d0e999d).
// Fuzzes the text-splice JSON editor and the TOML editor against a full
// parse-and-rewrite, attacks the R2-M1 project symlink rule and the R2-M2
// secret checks, and re-checks the round-1 rollback test the builder edited.
//
// Tests marked `todo` encode OPEN round-3 findings (see mcp-sync.review3.md).
// They are expected to fail until fixed; drop the todo option when the fix lands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jsonc from 'jsonc-parser';
import { parse as parseTomlLib, stringify as stringifyToml } from 'smol-toml';
import { sandbox, put, run, snapshot } from '../helpers.js';
import { main } from '../../src/cli.js';
import { parseJson, editJson } from '../../src/jsonfile.js';
import { editToml, parseHeaderKey } from '../../src/tomlfile.js';
import { deepEqual } from '../../src/model.js';
import { looksLikeSecret, findSecrets } from '../../src/secrets.js';

const userYml = (sb) => path.join(sb.home, '.config', 'mcp-sync', 'mcp.yml');
const projYml = (sb) => path.join(sb.project, 'mcp.yml');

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

// ---------------------------------------------------------------------------
// Seeded generator shared by the fuzz tests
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
  return { rnd, pick: (a) => a[Math.floor(rnd() * a.length)], chance: (p) => rnd() < p };
}

const NAMES = ['github', 'fs', 'playwright', 'my server', 'a.b', 'x/y', 'naïve-☃', 'context7', 'zap"q', 'back\\slash', '//not-a-comment', '/*x*/', 'srv-1', 'Ω'];
const STRS = ['npx', '-y', '@modelcontextprotocol/server-filesystem', 'https://api.example.com/mcp', 'a // b', '/* c */', 'q"uote', 'b\\s', '${GITHUB_TOKEN}', 'line\nbreak', '日本語', '', ',', '}', ']'];

function jsonCase(g) {
  const { rnd, pick, chance } = g;
  const server = () =>
    chance(0.5)
      ? { command: pick(STRS), args: [pick(STRS), pick(STRS)], env: { TOKEN: '${TOKEN}', [pick(['A', 'B c', 'd"e'])]: pick(STRS) } }
      : { type: 'http', url: 'https://mcp.example.com/' + pick(['a', 'b']), headers: { Authorization: 'Bearer ${T}' } };
  const servers = () => {
    const o = {};
    for (let i = Math.floor(rnd() * 5); i > 0; i--) o[pick(NAMES) + (chance(0.3) ? i : '')] = server();
    return o;
  };
  const shapes = {
    claudeJson: () => ({
      container: ['mcpServers'],
      strict: true,
      doc: {
        numStartups: 42,
        tipsHistory: { 'new-user-warmup': 7 },
        projects: { '/Users/me/app': { allowedTools: [], history: [{ display: 'fix // the bug' }], mcpServers: { local: { command: 'node' } } } },
        ...(chance(0.85) ? { mcpServers: servers() } : {}),
        oauthAccount: { emailAddress: 'someone@example.com' },
        cachedChangelog: '## 1.0 { "mcpServers": {} } // not a comment',
      },
    }),
    cursor: () => ({ container: ['mcpServers'], strict: true, doc: chance(0.9) ? { mcpServers: servers() } : {} }),
    gemini: () => ({ container: ['mcpServers'], strict: true, doc: { theme: 'GitHub', general: { vimMode: true }, ...(chance(0.85) ? { mcpServers: servers() } : {}), security: { auth: { selectedType: 'oauth-personal' } } } }),
    vscodeMcp: () => ({ container: ['servers'], strict: false, doc: { inputs: [{ type: 'promptString', id: 'api-key', password: true }], ...(chance(0.9) ? { servers: servers() } : {}), sandbox: { enabled: false } } }),
    vscodeSettings: () => ({
      container: ['mcp', 'servers'],
      strict: false,
      doc: { 'editor.fontSize': 14, 'files.exclude': { '**/.git': true }, ...(chance(0.85) ? { mcp: { ...(chance(0.8) ? { servers: servers() } : {}), discovery: { enabled: true } } } : {}), 'workbench.colorTheme': 'Default Dark+' },
    }),
    zed: () => ({ container: ['context_servers'], strict: false, doc: { ui_font_size: 16, ...(chance(0.85) ? { context_servers: servers() } : {}), languages: { Python: { tab_size: 4 } } } }),
  };
  const shapeName = pick(Object.keys(shapes));
  const shape = shapes[shapeName]();
  const style = { comments: !shape.strict && chance(0.8), trailing: !shape.strict && chance(0.5), tabs: chance(0.15), eol: chance(0.2) ? '\r\n' : '\n' };
  const ind = pick([2, 4]);
  const ser = (v, lvl) => {
    const pad = (n) => (style.tabs ? '\t'.repeat(n) : ' '.repeat(ind * n));
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    const entries = Array.isArray(v) ? v.map((x) => [null, x]) : Object.entries(v);
    if (!entries.length) return Array.isArray(v) ? '[]' : '{}';
    const lines = entries.map(([k, x], i) => {
      const pre = style.comments && chance(0.25) ? pad(lvl + 1) + pick(['// note ' + i, '/* block ' + i + ' */', '// "quoted": {']) + style.eol : '';
      let s = pre + pad(lvl + 1) + (k === null ? '' : JSON.stringify(k) + ': ') + ser(x, lvl + 1);
      if (i < entries.length - 1) s += ',';
      else if (style.trailing && chance(0.6)) s += ',';
      if (style.comments && chance(0.2)) s += ' ' + pick(['// eol ' + i, '/* eol ' + i + ' */']);
      return s;
    });
    const [o, c] = Array.isArray(v) ? ['[', ']'] : ['{', '}'];
    return o + style.eol + lines.join(style.eol) + style.eol + pad(lvl) + c;
  };
  let text = (style.comments && chance(0.5) ? '// header comment' + style.eol + '/* { "mcpServers": } */' + style.eol : '') + ser(shape.doc, 0) + style.eol;
  if (chance(0.1)) text = '\uFEFF' + text;
  let cur = shape.doc;
  for (const k of shape.container) cur = cur && typeof cur === 'object' ? cur[k] : undefined;
  const sets = [];
  const removes = [];
  const used = new Set();
  for (const k of Object.keys(cur ?? {})) {
    const r = rnd();
    if (r < 0.3) removes.push([...shape.container, k]);
    else if (r < 0.6) sets.push([[...shape.container, k], server()]);
    used.add(k);
  }
  for (let i = Math.floor(rnd() * 3); i > 0; i--) {
    const k = pick(NAMES) + '-new' + i;
    if (!used.has(k)) {
      used.add(k);
      sets.push([[...shape.container, k], server()]);
    }
  }
  return { shapeName, shape, text, sets, removes };
}

function scanComments(text) {
  const out = [];
  const sc = jsonc.createScanner(text, false);
  for (let k = sc.scan(); k !== jsonc.SyntaxKind.EOF; k = sc.scan()) {
    if (k === jsonc.SyntaxKind.LineCommentTrivia || k === jsonc.SyntaxKind.BlockCommentTrivia) out.push(sc.getTokenValue());
  }
  return out;
}

/** Check one editJson result against a full parse-and-rewrite. Returns a list of problems. */
function checkJsonEdit({ shape, text, sets, removes }, out) {
  const problems = [];
  const body = text.replace(/^\uFEFF/, '');
  const obody = out.replace(/^\uFEFF/, '');
  if (text.startsWith('\uFEFF') !== out.startsWith('\uFEFF')) problems.push('BOM changed');
  const errs = [];
  const after = jsonc.parse(obody, errs, { allowTrailingComma: true });
  if (errs.length) return [...problems, 'result does not parse'];
  if (shape.strict) {
    try {
      JSON.parse(obody);
    } catch (e) {
      problems.push('strict JSON file is no longer strict JSON: ' + e.message);
    }
  }
  const expected = JSON.parse(JSON.stringify(jsonc.parse(body, [], { allowTrailingComma: true }) ?? {}));
  const setIn = (p, v) => {
    let c = expected;
    for (const k of p.slice(0, -1)) {
      if (!c[k] || typeof c[k] !== 'object' || Array.isArray(c[k])) c[k] = {};
      c = c[k];
    }
    if (v === undefined) delete c[p.at(-1)];
    else c[p.at(-1)] = JSON.parse(JSON.stringify(v));
  };
  for (const p of removes) setIn(p, undefined);
  for (const [p, v] of sets) setIn(p, v);
  if (!deepEqual(after, expected)) problems.push('differs from a full parse-and-rewrite');
  // text outside the container is byte-identical, so every comment and setting there survives
  const nodeOf = (t) => {
    const tree = jsonc.parseTree(t, [], { allowTrailingComma: true });
    return tree && jsonc.findNodeAtLocation(tree, shape.container);
  };
  const b = nodeOf(body);
  const a = nodeOf(obody);
  if (b && a) {
    if (body.slice(0, b.offset) !== obody.slice(0, a.offset)) problems.push('text before the container changed');
    if (body.slice(b.offset + b.length).trimEnd() !== obody.slice(a.offset + a.length).trimEnd()) problems.push('text after the container changed');
  } else if (b && !a) problems.push('container vanished');
  else if (!b) {
    const lost = scanComments(body).filter((c) => !obody.includes(c));
    if (lost.length) problems.push('comments lost when the container was added: ' + JSON.stringify(lost));
  }
  return problems;
}

// ---------------------------------------------------------------------------
// 1. Fuzz: text-splice JSON editing
// ---------------------------------------------------------------------------

test('r3 fuzz: 600 random add/remove/change edits on real-shaped JSON/JSONC files match a full parse-and-rewrite', () => {
  const g = prng(20261208);
  const failures = [];
  let runs = 0;
  for (let i = 0; i < 700 && runs < 600; i++) {
    const c = jsonCase(g);
    if (!c.sets.length && !c.removes.length) continue;
    runs++;
    let out;
    try {
      out = editJson(c.text, c.sets, c.removes, {}, 'fuzz.json');
    } catch (e) {
      failures.push({ why: 'refused a valid edit: ' + e.message, c });
      continue;
    }
    const p = checkJsonEdit(c, out);
    if (p.length) failures.push({ why: p.join('; '), c, out });
  }
  assert.ok(runs >= 500, `only ${runs} runs`);
  const f = failures[0];
  assert.equal(failures.length, 0, f && `${failures.length} bad edits. First (${f.c.shapeName}): ${f.why}\nsets=${JSON.stringify(f.c.sets)}\nremoves=${JSON.stringify(f.c.removes)}\n--- before\n${f.c.text}\n--- after\n${f.out}`);
});

test('r3 fuzz: a strict-JSON ~/.claude.json stays JSON.parse-able after removing every server, one at a time, with any neighbours', () => {
  // Claude Code reads ~/.claude.json with a strict parser; a leftover trailing comma
  // passes the jsonc re-parse (allowTrailingComma) but would break Claude Code
  const servers = { a: { command: 'x' }, b: { command: 'y' }, c: { command: 'z' } };
  for (const order of [['a', 'b', 'c'], ['c', 'b', 'a'], ['b', 'a', 'c'], ['b', 'c', 'a']]) {
    let text = JSON.stringify({ numStartups: 1, mcpServers: servers, projects: {} }, null, 2) + '\n';
    for (const n of order) {
      text = editJson(text, [], [['mcpServers', n]], {}, '.claude.json');
      assert.doesNotThrow(() => JSON.parse(text), `after removing ${n} (${order}):\n${text}`);
    }
    assert.deepEqual(JSON.parse(text), { numStartups: 1, mcpServers: {}, projects: {} });
  }
});

test('r3 JSON: a VS Code settings.json (comments, trailing commas, nested mcp.servers) keeps every comment and setting', () => {
  const text = `// Place your settings in this file to overwrite the default settings
{
  "editor.fontSize": 14, // bigger
  /* files */
  "files.exclude": {
    "**/.git": true,
    "**/node_modules": true,
  },
  "mcp": {
    // servers managed by mcp-sync
    "servers": {
      "old": { "command": "old" }, // going away
      // keep me: describes "keep"
      "keep": { "type": "stdio", "command": "node", "args": ["k.js",], },
      "change": { "command": "before" },
    },
    "discovery": { "enabled": true, }, // trailing
  },
  "workbench.colorTheme": "Default Dark+",
}
`;
  const out = editJson(text, [[['mcp', 'servers', 'change'], { command: 'after' }], [['mcp', 'servers', 'new'], { type: 'http', url: 'https://x.example/mcp' }]], [['mcp', 'servers', 'old']], {}, 'settings.json');
  const doc = parseJson(out, 'settings.json');
  assert.deepEqual(doc.mcp.servers, { keep: { type: 'stdio', command: 'node', args: ['k.js'] }, change: { command: 'after' }, new: { type: 'http', url: 'https://x.example/mcp' } });
  assert.deepEqual(doc.mcp.discovery, { enabled: true });
  assert.equal(doc['workbench.colorTheme'], 'Default Dark+');
  for (const c of ['// Place your settings', '// bigger', '/* files */', '// servers managed by mcp-sync', '// trailing']) assert.ok(out.includes(c), `lost ${c}\n${out}`);
});

test('r3 JSON: removing a server does not delete the comment that sits above the NEXT (untouched) server', { todo: 'R3-L1 open: jsonc-parser removal eats the next entry\'s leading comment' }, () => {
  const text = '{\n  "servers": {\n    "gone": { "command": "x" },\n    // keep me: why "next" is pinned\n    "next": { "command": "y" }\n  }\n}\n';
  const out = editJson(text, [], [['servers', 'gone']], {}, 'mcp.json');
  assert.ok(out.includes('// keep me'), out);
});

test('r3 JSON: removing a server leaves an untouched neighbour (and its comment) as the user wrote it', { todo: 'R3-L1 open: removal next to trailing commas reformats the next entry and drops its comment' }, () => {
  const text = '{\n  "servers": {\n    "old": { "command": "old" }, // going away\n    // keep me: describes "keep"\n    "keep": { "type": "stdio", "command": "node", "args": ["k.js",], },\n  },\n}\n';
  const out = editJson(text, [[['servers', 'new'], { command: 'n' }]], [['servers', 'old']], {}, 'mcp.json');
  assert.ok(out.includes('// keep me'), out);
  assert.ok(out.includes('"keep": { "type": "stdio", "command": "node", "args": ["k.js",], }'), out);
});

test('r3 JSON: real-shaped user files through the CLI (claude.json, Zed JSONC, Gemini) keep every non-server key and comment', () => {
  const sb = sandbox();
  const claude = {
    numStartups: 42,
    installMethod: 'native',
    projects: { '/Users/me/app': { allowedTools: [], mcpServers: { local: { command: 'node' } }, history: [{ display: '"mcpServers": {' }] } },
    mcpServers: { old: { type: 'stdio', command: 'old' }, keep: { type: 'stdio', command: 'keep' } },
    oauthAccount: { emailAddress: 'someone@example.com' },
  };
  put(path.join(sb.home, '.claude.json'), JSON.stringify(claude, null, 2));
  const zed = path.join(sb.home, '.config', 'zed', 'settings.json');
  put(zed, '// Zed settings\n{\n  "ui_font_size": 16, // big\n  "context_servers": {\n    "old": { "command": "old", "args": [], },\n    // hand-added, not in mcp.yml\n    "mine": { "command": "mine", "args": [] },\n  },\n  /* theme */\n  "theme": { "mode": "system", },\n}\n');
  const gem = path.join(sb.home, '.gemini', 'settings.json');
  put(gem, '{\n\t"theme": "GitHub",\n\t"mcpServers": {\n\t\t"old": { "command": "old" }\n\t},\n\t"security": { "auth": { "selectedType": "oauth-personal" } }\n}\n');
  put(userYml(sb), 'clients: [claude-code, zed, gemini]\nservers:\n  fs:\n    command: npx\n    args: [-y, "@modelcontextprotocol/server-filesystem"]\n  old:\n    command: old\n    enabled: false\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  const c = JSON.parse(fs.readFileSync(path.join(sb.home, '.claude.json'), 'utf8'));
  assert.deepEqual(Object.keys(c), Object.keys(claude), 'top-level key order changed');
  assert.deepEqual(c.projects, claude.projects);
  assert.deepEqual(c.oauthAccount, claude.oauthAccount);
  assert.deepEqual(Object.keys(c.mcpServers).sort(), ['fs', 'keep']);
  const z = fs.readFileSync(zed, 'utf8');
  for (const s of ['// Zed settings', '// big', '/* theme */']) assert.ok(z.includes(s), `lost ${s}\n${z}`);
  assert.deepEqual(Object.keys(parseJson(z, zed).context_servers).sort(), ['fs', 'mine']);
  const gd = JSON.parse(fs.readFileSync(gem, 'utf8'));
  assert.deepEqual(gd.security, { auth: { selectedType: 'oauth-personal' } });
  assert.ok(fs.readFileSync(gem, 'utf8').includes('\t"theme"'), 'tab indentation lost');
});

// ---------------------------------------------------------------------------
// 2. Fuzz: Codex TOML editing
// ---------------------------------------------------------------------------

test('r3 fuzz: 400 random edits of real-shaped Codex config.toml files match a full parse-and-rewrite and keep outside comments', () => {
  const { rnd, pick, chance } = prng(8122026);
  const names = ['context7', 'figma', 'chrome_devtools', 'my-server', 'gh', 'a.b', 'x y', 'naïve'];
  const vals = ['npx', '-y', '# not a comment', '[mcp_servers.fake]', 'a"b', 'c\\d', 'https://x.example/mcp', '日本'];
  const key = (n) => (/^[A-Za-z0-9_-]+$/.test(n) ? n : JSON.stringify(n));
  const server = () => {
    const s = chance(0.5) ? { command: pick(vals), args: [pick(vals), pick(vals)], ...(chance(0.5) ? { env: { A: pick(vals) } } : {}) } : { url: 'https://mcp.example.com/a', bearer_token_env_var: 'TOK' };
    if (chance(0.3)) s.tools = { open: { approval_mode: 'approve' } };
    return s;
  };
  const tables = (name, s) => {
    const L = [];
    if (chance(0.5)) L.push(`# about ${name}`);
    L.push(`[mcp_servers.${key(name)}]`);
    for (const [k, v] of Object.entries(s)) if (k !== 'env' && k !== 'tools') L.push(`${k} = ${stringifyToml({ v }).replace(/^v = /, '').trim()}`);
    if (s.env) L.push('', `[mcp_servers.${key(name)}.env]`, ...Object.entries(s.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`));
    if (s.tools) L.push('', `[mcp_servers.${key(name)}.tools.open]`, 'approval_mode = "approve"');
    L.push('');
    return L;
  };
  const hdrOwner = (l) => {
    const m = /^\s*\[\[?\s*([^\]]*?)\s*\]\]?\s*(#.*)?$/.exec(l);
    if (!m) return undefined;
    const k = parseHeaderKey(m[1]);
    return k && k[0] === 'mcp_servers' && k.length >= 2 ? k[1] : null;
  };
  const failures = [];
  let runs = 0;
  for (let it = 0; it < 500 && runs < 400; it++) {
    const servers = {};
    for (let i = Math.floor(rnd() * 4); i > 0; i--) servers[pick(names)] = server();
    const L = ['# Codex settings', 'model = "gpt-5.5"', ''];
    if (chance(0.4)) L.push('instructions = """', '[mcp_servers.inside_string]', 'command = "x"', '"""', '');
    if (chance(0.5)) L.push('[features]', 'web_search_request = true', '');
    const ns = Object.keys(servers);
    const mid = Math.floor(rnd() * (ns.length + 1));
    ns.slice(0, mid).forEach((n) => L.push(...tables(n, servers[n])));
    if (chance(0.6)) L.push('# ---- profiles ----', '[profiles.fast]', 'model = "gpt-5.5-mini"', '');
    ns.slice(mid).forEach((n) => L.push(...tables(n, servers[n])));
    if (chance(0.5)) L.push('# trailing comment');
    const crlf = chance(0.2);
    const text = L.join(crlf ? '\r\n' : '\n') + (crlf ? '\r\n' : '\n');
    const before = parseTomlLib(text);
    const sets = {};
    const removes = [];
    for (const n of Object.keys(before.mcp_servers ?? {})) {
      const r = rnd();
      if (r < 0.3) removes.push(n);
      else if (r < 0.6) sets[n] = server();
    }
    for (let i = Math.floor(rnd() * 3); i > 0; i--) sets[pick(names) + '_new' + i] = server();
    if (!Object.keys(sets).length && !removes.length) continue;
    runs++;
    let out;
    try {
      out = editToml(text, sets, removes, 'config.toml');
    } catch (e) {
      failures.push(`refused a valid edit: ${e.message}\n${text}`);
      continue;
    }
    const expected = JSON.parse(JSON.stringify(before));
    expected.mcp_servers ??= {};
    for (const n of removes) delete expected.mcp_servers[n];
    Object.assign(expected.mcp_servers, JSON.parse(JSON.stringify(sets)));
    if (!Object.keys(expected.mcp_servers).length) delete expected.mcp_servers;
    const after = JSON.parse(JSON.stringify(parseTomlLib(out)));
    if (after.mcp_servers && !Object.keys(after.mcp_servers).length) delete after.mcp_servers;
    if (!deepEqual(after, expected)) failures.push(`differs from parse-and-rewrite\n${text}\n---\n${out}`);
    // comments not belonging to a touched server survive
    const touched = new Set([...Object.keys(sets), ...removes]);
    const lines = text.split(/\r?\n/);
    let owner = null;
    lines.forEach((l, i) => {
      const o = hdrOwner(l);
      if (o !== undefined) owner = o;
      if (!/^\s*#/.test(l)) return;
      let j = i;
      while (j < lines.length && /^\s*#/.test(lines[j])) j++;
      const next = j < lines.length ? hdrOwner(lines[j]) : undefined;
      if (next && touched.has(next)) return;
      if (!(owner && touched.has(owner)) && !out.includes(l.trim())) failures.push(`lost comment ${l}\n${text}\n---\n${out}`);
    });
    if (crlf && /[^\r]\n/.test(out)) failures.push(`mixed line endings\n${JSON.stringify(out)}`);
  }
  assert.ok(runs >= 300, `only ${runs} runs`);
  assert.equal(failures.length, 0, failures[0]);
});

test('r3 TOML: a comment containing """ does not make later servers uneditable (or blame "inline tables")', { todo: 'R3-L2 open: """ or \'\'\' in a comment or normal string flips the multi-line-string scanner' }, () => {
  const text = '# Tip: use """ for long prompts\nmodel = "x"\n\n[mcp_servers.b]\ncommand = "keep"\n';
  const out = editToml(text, { b: { command: 'new' } }, [], 'config.toml');
  assert.equal(parseTomlLib(out).mcp_servers.b.command, 'new');
});

// ---------------------------------------------------------------------------
// 3. R2-M1: project symlinks
// ---------------------------------------------------------------------------

function symlinkCase(setup) {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code, gemini]\nservers:\n  fs:\n    command: npx\n');
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  setup(sb, outside);
  const before = snapshot(outside);
  const r = run(sb, ['--yes']);
  return { sb, r, outsideChanged: JSON.stringify(snapshot(outside)) !== JSON.stringify(before) };
}
const J = '{\n  "mcpServers": {}\n}\n';

for (const [label, setup] of [
  ['a relative symlink to a file outside', (sb, o) => {
    put(path.join(o, 'x.json'), J);
    fs.symlinkSync('../outside/x.json', path.join(sb.project, '.mcp.json'));
  }],
  ['a chain: link -> link (inside) -> outside', (sb, o) => {
    put(path.join(o, 'x.json'), J);
    fs.symlinkSync('../outside/x.json', path.join(sb.project, 'hop'));
    fs.symlinkSync('hop', path.join(sb.project, '.mcp.json'));
  }],
  ['a link through a symlinked folder inside the project', (sb, o) => {
    put(path.join(o, 'x.json'), J);
    fs.symlinkSync('../outside', path.join(sb.project, 'd'));
    fs.symlinkSync('d/x.json', path.join(sb.project, '.mcp.json'));
  }],
  ['a symlinked parent folder (.gemini -> outside), file absent', (sb, o) => {
    fs.symlinkSync('../outside', path.join(sb.project, '.gemini'));
    put(path.join(sb.project, '.mcp.json'), J);
  }],
  ['a symlinked parent folder (.gemini -> outside), file present', (sb, o) => {
    put(path.join(o, 'settings.json'), '{}\n');
    fs.symlinkSync('../outside', path.join(sb.project, '.gemini'));
    put(path.join(sb.project, '.mcp.json'), J);
  }],
  ['a dangling parent-folder link (.gemini -> outside/nope)', (sb) => {
    fs.symlinkSync('../outside/nope', path.join(sb.project, '.gemini'));
    put(path.join(sb.project, '.mcp.json'), J);
  }],
  ['a link that only escapes through .. (sub/../../outside/x.json)', (sb, o) => {
    put(path.join(o, 'x.json'), J);
    fs.mkdirSync(path.join(sb.project, 'sub'));
    fs.symlinkSync('sub/../../outside/x.json', path.join(sb.project, '.mcp.json'));
  }],
  ['a folder link that only escapes through .. (.gemini -> sub/../../outside)', (sb) => {
    fs.mkdirSync(path.join(sb.project, 'sub'));
    fs.symlinkSync('sub/../../outside', path.join(sb.project, '.gemini'));
    put(path.join(sb.project, '.mcp.json'), J);
  }],
  ['.. after a symlinked folder that points outside (sub -> outside/a/b, link sub/../x.json)', (sb, o) => {
    fs.mkdirSync(path.join(o, 'a', 'b'), { recursive: true });
    put(path.join(o, 'a', 'x.json'), J);
    fs.symlinkSync('../outside/a/b', path.join(sb.project, 'sub'));
    fs.symlinkSync('sub/../x.json', path.join(sb.project, '.mcp.json'));
  }],
  ['a sibling folder sharing the project prefix (project-evil)', (sb) => {
    put(sb.project + '-evil/x.json', J);
    fs.symlinkSync(sb.project + '-evil/x.json', path.join(sb.project, '.mcp.json'));
  }],
]) {
  test(`r3 R2-M1: ${label} is refused and nothing outside the project changes`, () => {
    const { r, outsideChanged, sb } = symlinkCase(setup);
    assert.equal(outsideChanged, false, r.out);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /outside the project|broken symlink/);
    assert.ok(!fs.existsSync(sb.project + '-evil') || !snapshot(sb.project + '-evil')['x.json'].includes('"fs"'));
    assert.ok(!fs.existsSync(path.join(sb.project, '.gemini', 'settings.json')) || !fs.lstatSync(path.join(sb.project, '.gemini')).isSymbolicLink() || !fs.readFileSync(path.join(sb.project, '.gemini', 'settings.json'), 'utf8').includes('"fs"'));
  });
}

test('r3 R2-M1: a symlink that stays inside the project is written through and the plan says so', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  put(path.join(sb.project, 'cfg', 'real.json'), J);
  fs.symlinkSync('cfg/real.json', path.join(sb.project, '.mcp.json'));
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /via symlink -> cfg\/real\.json/);
  assert.ok(fs.lstatSync(path.join(sb.project, '.mcp.json')).isSymbolicLink());
  assert.ok(fs.readFileSync(path.join(sb.project, 'cfg', 'real.json'), 'utf8').includes('"fs"'));
});

test('r3 R2-M1: a symlink loop gives a clear error, not "Maximum call stack size exceeded"', { todo: 'R3-L3 open: realLocation recurses forever on a symlink loop' }, () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  fs.symlinkSync('b', path.join(sb.project, '.mcp.json'));
  fs.symlinkSync('.mcp.json', path.join(sb.project, 'b'));
  const r = run(sb, []);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /call stack/);
  assert.match(r.out, /symlink|loop|ELOOP/i);
});

// restore does not apply the project symlink rule (R3-M3)
test('r3 R2-M1 via restore: restore does not create a file outside the project through a project symlink that appeared after the sync', { todo: 'R3-M3 open: restore/remove follow project symlinks anywhere' }, () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  put(path.join(sb.project, '.mcp.json'), '{\n  "hooks": { "x": "from the repo" },\n  "mcpServers": {}\n}\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  // later a pull turns .mcp.json into a link to a file the user doesn't have yet
  fs.unlinkSync(path.join(sb.project, '.mcp.json'));
  fs.symlinkSync('../home/.claude/settings.json', path.join(sb.project, '.mcp.json'));
  const r = run(sb, ['restore', '--yes']);
  assert.equal(fs.existsSync(path.join(sb.home, '.claude', 'settings.json')), false, `restore wrote ~/.claude/settings.json through the project link:\n${r.out}`);
});

test('r3 R2-M1 via restore: restore --force does not delete the file a project symlink points to', { todo: 'R3-M3 open: restore/remove follow project symlinks anywhere' }, () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0); // creates .mcp.json
  const victim = path.join(sb.home, '.claude.json');
  put(victim, '{ "precious": true }\n');
  fs.unlinkSync(path.join(sb.project, '.mcp.json'));
  fs.symlinkSync(victim, path.join(sb.project, '.mcp.json'));
  const r = run(sb, ['restore', '--yes', '--force']);
  assert.ok(fs.existsSync(victim), `restore deleted ~/.claude.json (the link target):\n${r.out}`);
});

// ---------------------------------------------------------------------------
// 4. R2-M2: secrets in JSON header blobs, escaped quotes, URLs
// ---------------------------------------------------------------------------

test('r3 R2-M2: headers JSON nested inside an env value is caught (plain, double-encoded, escaped quotes)', () => {
  assert.equal(looksLikeSecret('{"headers":{"Authorization":"Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0"}}', 'MCP_CONFIG'), true);
  assert.equal(looksLikeSecret('{"headers":"{\\"X-Api-Key\\":\\"hunter2-is-my-password\\"}"}', 'MCP_CONFIG'), true);
  assert.equal(looksLikeSecret('{"X-Api-Key":"abc\\"def-ghi-jkl-mno"}', 'MCP_HEADERS'), true);
  assert.equal(looksLikeSecret('  {"X-Api-Key":"hunter2-is-my-password"}  ', 'MCP_HEADERS'), true);
  assert.equal(looksLikeSecret('X-Callback: https://h.example.com/cb?access_token=abcdef123456'), true);
  assert.equal(findSecrets({ args: ['-y', 'mcp-remote', 'https://x', '--headers', '{"X-Api-Key":"hunter2hunter2"}'] }).length, 1);
});

test('r3 R2-M2: a JSON header blob in env is refused end to end in project scope, value never printed', () => {
  const sb = sandbox();
  put(projYml(sb), `clients: [claude-code, codex]\nservers:\n  r:\n    command: npx\n    env:\n      MCP_CONFIG: '{"headers":"{\\"X-Api-Key\\":\\"hunter2-is-my-password\\"}"}'\n`);
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1, r.out);
  assert.ok(!r.out.includes('hunter2'), r.out);
  assert.ok(!fs.existsSync(path.join(sb.project, '.mcp.json')));
});

test('r3 R2-M2: a JSON blob with an unquoted ${VAR} next to a literal key is still caught', { todo: 'R3-L4 open: blob that is not valid JSON after removing refs is not scanned' }, () => {
  assert.equal(looksLikeSecret('{"timeout": ${TIMEOUT}, "X-Api-Key": "9f8e7d6c5b4a39281706f5e4d3c2b1a0"}', 'MCP_HEADERS'), true);
});

test('r3 R2-M2: a token in a URL whose host comes from ${VAR} is refused in project scope', { todo: 'R3-M1 open: ${BASE}/path?token=... skips every URL check' }, () => {
  for (const url of ['${MCP_BASE}/sse?token=abc12345xyz', '${MCP_BASE}/mcp?api_key=s3cr3tvalue99', '${MCP_BASE}/u/9f8e7d6c5b4a39281706f5e4d3c2b1a0/sse']) {
    assert.equal(looksLikeSecret(url, 'url'), true, url);
  }
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  base:\n    url: ${MCP_BASE}/sse?token=abc12345xyz\n');
  const r = run(sb, ['--yes']);
  assert.notEqual(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(sb.project, '.mcp.json')) || !fs.readFileSync(path.join(sb.project, '.mcp.json'), 'utf8').includes('abc12345xyz'));
});

test('r3 R2-M2: a flagged JSON header blob is masked in the user-scope diff (JSON and TOML escaping)', { todo: 'R3-M2 open: redaction matches the raw value, but the diff shows it JSON/TOML-escaped' }, () => {
  const sb = sandbox();
  put(path.join(sb.home, '.claude.json'), '{\n  "numStartups": 3\n}\n');
  fs.mkdirSync(path.join(sb.home, '.codex'));
  put(userYml(sb), `clients: [claude-code, codex]\nservers:\n  remote:\n    command: npx\n    args: [-y, mcp-remote, "https://mcp.example.com/sse", --headers, '{"X-Api-Key":"hunter2hunter2"}']\n`);
  const r = run(sb, ['--user']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /looks like a literal secret/); // mcp-sync itself flags it ...
  assert.ok(!r.out.includes('hunter2hunter2'), `... and then prints it:\n${r.out}`);
});

// ---------------------------------------------------------------------------
// 5. The builder's edit to the round-1 rollback test: a stricter version
// ---------------------------------------------------------------------------

test('r3 rollback: a failure on the 2nd file puts the 1st back byte for byte, removes the new folder and leaves no temp files', async () => {
  const sb = sandbox();
  const orig = '{\n  // mine\n  "mcpServers": {}\n}\n';
  put(path.join(sb.project, '.mcp.json'), orig);
  put(projYml(sb), 'clients: [claude-code, gemini]\nservers:\n  fs:\n    command: npx\n');
  const realRename = fs.renameSync;
  let n = 0;
  fs.renameSync = (a, b) => {
    if (String(a).endsWith('.tmp') && ++n === 2) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return realRename(a, b);
  };
  let r;
  try {
    r = await runIn(sb, ['--yes']);
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Rolled back/);
  assert.equal(fs.readFileSync(path.join(sb.project, '.mcp.json'), 'utf8'), orig);
  assert.equal(fs.existsSync(path.join(sb.project, '.gemini')), false);
  assert.deepEqual(Object.keys(snapshot(sb.project)).sort(), ['.mcp.json', 'mcp.yml']);
  const backups = fs.readdirSync(path.join(sb.home, '.mcp-sync', 'backups'));
  assert.ok(backups.every((d) => d.endsWith('-rolled-back')), backups.join(','));
});
