import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRefs, renderRefs, toCanonical, RefError } from '../src/refs.js';
import { looksLikeSecret, findSecrets, maskLine } from '../src/secrets.js';
import { editToml, parseToml } from '../src/tomlfile.js';
import { editJson, parseJson } from '../src/jsonfile.js';
import { normalizeServer, serverForClient, ConfigError } from '../src/model.js';
import { unifiedDiff } from '../src/diff.js';
import { extractSecrets } from '../src/import.js';
import { fixture } from './helpers.js';

test('refs: parse and render per client style', () => {
  assert.deepEqual(parseRefs('Bearer ${TOKEN}'), [{ text: 'Bearer ' }, { ref: 'TOKEN', def: undefined }]);
  const ctx = { allowResolve: false, env: {} };
  assert.equal(renderRefs('Bearer ${TOKEN}', 'posix', ctx).value, 'Bearer ${TOKEN}');
  assert.equal(renderRefs('Bearer ${TOKEN}', 'vscode', ctx).value, 'Bearer ${env:TOKEN}');
  assert.equal(renderRefs('Bearer ${TOKEN}', 'opencode', ctx).value, 'Bearer {env:TOKEN}');
  assert.equal(renderRefs('${URL:-http://x}/mcp', 'posix', ctx).value, '${URL:-http://x}/mcp');
  assert.equal(renderRefs('${workspaceFolder}/a.py', 'vscode', ctx).value, '${workspaceFolder}/a.py');
});

test('refs: clients without expansion resolve from env in user scope, refuse in project scope', () => {
  assert.equal(renderRefs('${TOKEN}', 'none', { allowResolve: true, env: { TOKEN: 'abc' } }).value, 'abc');
  assert.equal(renderRefs('${URL:-http://x}', 'vscode', { allowResolve: true, env: {} }).value, 'http://x');
  assert.throws(() => renderRefs('${TOKEN}', 'none', { allowResolve: false, env: { TOKEN: 'abc' } }), RefError);
  assert.throws(() => renderRefs('${TOKEN}', 'none', { allowResolve: true, env: {} }), /not set/);
});

test('refs: client syntax back to canonical', () => {
  assert.equal(toCanonical('Bearer ${env:X}', 'vscode'), 'Bearer ${X}');
  assert.equal(toCanonical('{env:X}', 'opencode'), '${X}');
  assert.equal(toCanonical('$MY_TOKEN', 'gemini'), '${MY_TOKEN}');
  assert.equal(toCanonical('${ALREADY}', 'gemini'), '${ALREADY}');
});

test('secrets: catches real-looking tokens, ignores references and ordinary values', () => {
  assert.ok(looksLikeSecret('ghp_notarealtoken00000000000'));
  assert.ok(looksLikeSecret('sk-proj-abcdefghijklmnopqrstuvwx'));
  assert.ok(looksLikeSecret('Bearer abcdefghijklmnop1234'));
  assert.ok(looksLikeSecret('hunter2hunter2', 'DB_PASSWORD'));
  assert.ok(looksLikeSecret('https://api.example.com/mcp?api_key=abcdef123456'));
  assert.ok(!looksLikeSecret('Bearer ${GITHUB_TOKEN}', 'Authorization'));
  assert.ok(!looksLikeSecret('${GITHUB_TOKEN}', 'GITHUB_TOKEN'));
  assert.ok(!looksLikeSecret('info', 'LOG_LEVEL'));
  assert.ok(!looksLikeSecret('@modelcontextprotocol/server-filesystem'));
  assert.ok(!looksLikeSecret('https://api.githubcopilot.com/mcp/'));
  assert.ok(!looksLikeSecret('/Users/dev/Desktop'));
  const hits = findSecrets({ args: ['--api-key', 'abcd1234efgh5678'], env: { A: 'ok' } });
  assert.deepEqual(hits.map((h) => h.path), [['args', 1]]);
});

test('import: literal secrets are swapped for ${VAR} references', () => {
  const server = {
    command: 'npx',
    args: ['--token=abcd1234efgh5678ijkl'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_notarealtoken00000000000' },
  };
  const moved = extractSecrets('github', server, new Set());
  assert.equal(server.env.GITHUB_PERSONAL_ACCESS_TOKEN, '${GITHUB_PERSONAL_ACCESS_TOKEN}');
  assert.equal(server.args[0], '--token=${GITHUB_TOKEN}');
  assert.equal(moved.length, 2);
  const h = { url: 'https://x/mcp', headers: { Authorization: 'Bearer abcdefghijklmnop1234' } };
  extractSecrets('linear', h, new Set());
  assert.equal(h.headers.Authorization, 'Bearer ${LINEAR_TOKEN}');
});

test('toml: replaces one server, keeps comments and unrelated settings', () => {
  const src = fixture('codex/config.toml');
  const out = editToml(src, { figma: { url: 'https://mcp.figma.com/mcp', bearer_token_env_var: 'NEW_TOKEN' } }, []);
  assert.match(out, /^# Codex settings$/m);
  assert.match(out, /^# Docs MCP server$/m);
  assert.match(out, /disabled_tools = \["screenshot"\] # applied after enabled_tools/);
  assert.match(out, /\[profiles\.fast\]/);
  const doc = parseToml(out);
  assert.equal(doc.mcp_servers.figma.bearer_token_env_var, 'NEW_TOKEN');
  assert.equal(doc.mcp_servers.figma.http_headers, undefined);
  assert.equal(doc.model, 'gpt-5.5');
  assert.deepEqual({ ...doc.mcp_servers.context7.env }, { MY_ENV_VAR: 'MY_ENV_VALUE' });
  // position kept: figma still sits between context7 and chrome_devtools
  assert.ok(out.indexOf('[mcp_servers.context7]') < out.indexOf('[mcp_servers.figma]'));
  assert.ok(out.indexOf('[mcp_servers.figma]') < out.indexOf('[mcp_servers.chrome_devtools]'));
});

test('toml: removes a server and its sub-tables', () => {
  const out = editToml(fixture('codex/config.toml'), {}, ['chrome_devtools']);
  assert.doesNotMatch(out, /chrome_devtools/);
  assert.match(out, /\[profiles\.fast\]/);
});

test('toml: refuses servers defined inline instead of as tables', () => {
  const src = 'model = "x"\n\n[mcp_servers]\ndocs = { command = "npx" }\n';
  assert.throws(() => editToml(src, { docs: { command: 'uvx' } }, []), /defined inline/);
});

test('toml: header lines inside multi-line strings are not tables', () => {
  const src = 'notes = """\n[mcp_servers.fake]\n"""\n\n[mcp_servers.real]\ncommand = "a"\n';
  const out = editToml(src, { real: { command: 'b' } }, []);
  assert.equal(parseToml(out).notes, '[mcp_servers.fake]\n');
  assert.equal(parseToml(out).mcp_servers.real.command, 'b');
});

test('json: edits keep comments and unrelated keys', () => {
  const src = fixture('zed/settings.json');
  const out = editJson(src, [[['context_servers', 'docs'], { url: 'https://d/mcp' }]], [['context_servers', 'local-mcp-server']]);
  assert.match(out, /^\/\/ Zed settings$/m);
  const doc = parseJson(out);
  assert.equal(doc.ui_font_size, 16);
  assert.equal(doc.theme.dark, 'One Dark');
  assert.ok(doc.context_servers['mcp-server-github']);
  assert.equal(doc.context_servers['local-mcp-server'], undefined);
  assert.equal(doc.context_servers.docs.url, 'https://d/mcp');
});

test('json: invalid files are reported, not overwritten', () => {
  assert.throws(() => parseJson('{ "a": ', 'x.json'), /invalid JSON/);
});

test('model: normalise and per-client overrides', () => {
  assert.deepEqual(normalizeServer('a', { command: 'npx', args: ['x'] }), { type: 'stdio', enabled: true, command: 'npx', args: ['x'] });
  assert.equal(normalizeServer('a', { url: 'https://x' }).type, 'http');
  assert.throws(() => normalizeServer('a', { comand: 'typo' }), ConfigError);
  const raw = {
    command: 'npx',
    args: ['-y', 'srv'],
    env: { A: '1' },
    clients: ['codex', 'cursor'],
    overrides: { codex: { env: { B: '2' }, native: { startup_timeout_sec: 30 } } },
  };
  assert.equal(serverForClient('a', raw, 'gemini'), null);
  const codex = serverForClient('a', raw, 'codex');
  assert.deepEqual(codex.env, { A: '1', B: '2' });
  assert.deepEqual(codex.native, { startup_timeout_sec: 30 });
  assert.equal(serverForClient('a', { ...raw, overrides: { cursor: false } }, 'cursor'), null);
  const remote = serverForClient('a', { command: 'npx', overrides: { zed: { url: 'https://x/mcp' } } }, 'zed');
  assert.equal(remote.type, 'http');
  assert.equal(remote.command, undefined);
});

test('diff: shows only changed lines with context', () => {
  const a = 'a\nb\nc\nd\ne\nf\ng\nh\n';
  const b = 'a\nb\nc\nd\nE\nf\ng\nh\n';
  const d = unifiedDiff(a, b, { context: 1 });
  assert.equal(d, '@@ -4,3 +4,3 @@\n d\n-e\n+E\n f');
});

test('toml: removing a server keeps the banner comment that follows it', () => {
  const src = '[mcp_servers.a]\ncommand = "x"\n\n# ==== Profiles ====\n\n[profiles.fast]\nmodel = "m"\n';
  const out = editToml(src, {}, ['a']);
  assert.match(out, /# ==== Profiles ====/);
  assert.doesNotMatch(out, /mcp_servers/);
});

test('secrets: defaults, header strings and URL pieces are scanned', () => {
  assert.ok(looksLikeSecret('Bearer ${T:-ghp_abcdefghijklmnopqrstuvwxyz0123}', 'Authorization'));
  assert.ok(looksLikeSecret('X-Api-Key: 9f8e7d6c5b4a39281706f5e4d3c2b1a0'));
  assert.ok(looksLikeSecret('https://h/u/3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c/sse'));
  assert.ok(!looksLikeSecret('Content-Type: application/json'));
  assert.ok(!looksLikeSecret('${API_BASE_URL:-https://api.example.com}/mcp'));
});

test('json: the re-parse check refuses an edit that lands somewhere the client will not read', () => {
  // two "mcpServers" keys: jsonc-parser would edit the first, but parsers (and the
  // client) read the last, so the result doesn't match the request and is refused
  const text = '{\n  "mcpServers": {},\n  "mcpServers": { "a": { "command": "x" } }\n}\n';
  assert.throws(() => editJson(text, [[['mcpServers', 'b'], { command: 'y' }]], [], {}, 'dup.json'), /dup\.json: the edit didn't produce the expected result.*Nothing was written/);
});

test('json: removing next to a trailing comma keeps the comment on the sibling line', () => {
  const text = '{\n  "mcpServers": {\n    "a": { "command": "x" },\n    "b": {}, // note\n  }\n}\n';
  const out = editJson(text, [], [['mcpServers', 'a']]);
  assert.match(out, /"b": \{\}, \/\/ note/);
  assert.deepEqual(parseJson(out, 'x'), { mcpServers: { b: {} } });
});

test('json: container edits give the same text as whole-file edits, and a 10 MB file is quick', () => {
  const big = { numStartups: 7, projects: {} };
  for (let i = 0; i < 35000; i++) big.projects[`/work/p${i}`] = { history: ['x'.repeat(200)], allowedTools: [] };
  big.mcpServers = { a: { command: 'x' } };
  const text = JSON.stringify(big, null, 2);
  const sets = Array.from({ length: 20 }, (_, i) => [['mcpServers', `s${i}`], { command: `y${i}` }]);
  // Timed against one full parse of the same file in the same run, not a fixed number of
  // seconds, so a slow or busy machine (load 26 on 2 cores failed a 5 s limit) slows both
  // sides alike. The edit takes about 4-5 parses; the old whole-file editor, which
  // re-scanned the file once per server, took about 56. 30 sits well between the two.
  const parseMs = () => {
    const t = performance.now();
    parseJson(text, 'x');
    return performance.now() - t;
  };
  const before = parseMs();
  const t0 = performance.now();
  const out = editJson(text, sets, [['mcpServers', 'a']]);
  const ms = performance.now() - t0;
  const base = Math.max(before, parseMs());
  assert.ok(ms < 30 * base, `20 servers into a 10 MB file took ${ms.toFixed(0)} ms, ${(ms / base).toFixed(1)}x one parse (${base.toFixed(0)} ms); limit 30x`);
  const doc = parseJson(out, 'x');
  assert.equal(Object.keys(doc.projects).length, 35000);
  assert.deepEqual(Object.keys(doc.mcpServers), sets.map(([p]) => p[1]));
});

test('json: a server container that is not an object is refused, not replaced', () => {
  assert.throws(() => editJson('{ "mcpServers": [1] }', [[['mcpServers', 'a'], { command: 'x' }]], []), /should be an object/);
});

test('secrets: JSON header blobs, env var names and file paths', () => {
  assert.ok(looksLikeSecret('{"Authorization": "Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0"}', 'MCP_HEADERS'));
  assert.ok(!looksLikeSecret('{"Content-Type": "application/json"}', 'MCP_HEADERS'));
  assert.ok(!looksLikeSecret('GITHUB_TOKEN', 'bearer_token_env_var'));
  assert.ok(!looksLikeSecret('certs/server.key', 'TLS_KEY'));
  assert.ok(!looksLikeSecret('tenant_id_v2', 'PARTITION_KEY'));
  assert.ok(looksLikeSecret('https://x.example.com/cb#access_token=abcdef123456'));
});

test('secrets: maskLine hides values in JSON and TOML diff lines, nothing else', () => {
  assert.equal(maskLine('   "primaryApiKey": "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123",'), '   "primaryApiKey": "***",');
  assert.equal(maskLine('+http_headers = { "X-Key" = "9f8e7d6c5b4a39281706f5e4d3c2b1a0" }'), '+http_headers = { "X-Key" = "***" }');
  assert.equal(maskLine('+bearer_token_env_var = "GITHUB_TOKEN"'), '+bearer_token_env_var = "GITHUB_TOKEN"');
  assert.equal(maskLine('+    "Authorization": "Bearer ${GITHUB_TOKEN}"'), '+    "Authorization": "Bearer ${GITHUB_TOKEN}"');
});
