// Round trip for every client: read the real-shaped fixture, convert each
// server to mcp.yml form (fromNative), then back (toNative). The result must
// equal what was in the file, otherwise import + sync would rewrite configs
// people never asked us to touch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getClient } from '../src/clients/index.js';
import { parseJson, getPath } from '../src/jsonfile.js';
import { parseToml } from '../src/tomlfile.js';
import { normalizeServer } from '../src/model.js';
import { fixture } from './helpers.js';

const CASES = [
  ['claude-code', 'claude-code/mcp.json'],
  ['claude-code', 'claude-code/claude.json'],
  ['claude-desktop', 'claude-desktop/claude_desktop_config.json'],
  ['codex', 'codex/config.toml'],
  ['gemini', 'gemini/settings.json'],
  ['cursor', 'cursor/mcp.json'],
  ['vscode', 'vscode/mcp.json'],
  ['copilot', 'copilot/mcp-config.json'],
  ['opencode', 'opencode/opencode.jsonc'],
  ['zed', 'zed/settings.json'],
];

function readServers(client, rel) {
  const text = fixture(rel);
  const doc = client.format === 'toml' ? parseToml(text) : parseJson(text, rel);
  return client.readServers ? client.readServers(doc) : getPath(doc, client.container);
}

for (const [id, rel] of CASES) {
  test(`${id}: ${rel} round-trips through mcp.yml form unchanged`, () => {
    const client = getClient(id);
    const servers = readServers(client, rel);
    assert.ok(Object.keys(servers).length > 0, 'fixture has servers');
    let checked = 0;
    for (const [name, native] of Object.entries(servers)) {
      const canon = client.fromNative(native);
      if (canon === null) continue; // e.g. Zed extension-provided server
      const { native: extra, ...fields } = canon;
      const s = normalizeServer(name, { ...fields, native: extra });
      const back = client.toNative(s, { allowResolve: false, env: {}, resolved: new Set(), warn: () => {} });
      // empty env maps are dropped on purpose; compare without them
      const expected = JSON.parse(JSON.stringify(native));
      if (expected.env && !Object.keys(expected.env).length) delete expected.env;
      if (id === 'claude-desktop' || id === 'gemini') delete expected.type;
      // Gemini's bare $VAR is rewritten to the equivalent ${VAR}
      if (id === 'gemini' && expected.env) for (const k in expected.env) expected.env[k] = expected.env[k].replace(/^\$([A-Z_]+)$/, '\${$1}');
      assert.deepEqual(JSON.parse(JSON.stringify(back)), expected, `${name} changed on round trip`);
      checked++;
    }
    assert.ok(checked > 0);
  });
}

test('codex: ${VAR} references map onto env_vars, bearer_token_env_var and env_http_headers', () => {
  const codex = getClient('codex');
  const ctx = { allowResolve: false, env: {}, resolved: new Set(), warn: () => {} };
  const stdio = codex.toNative(normalizeServer('a', { command: 'npx', env: { TOKEN: '${TOKEN}', LEVEL: 'debug' } }), ctx);
  assert.deepEqual(stdio, { command: 'npx', env_vars: ['TOKEN'], env: { LEVEL: 'debug' } });
  const http = codex.toNative(
    normalizeServer('b', { url: 'https://x/mcp', headers: { Authorization: 'Bearer ${T}', 'X-Key': '${K}', 'X-Region': 'eu' } }),
    ctx
  );
  assert.deepEqual(http, { url: 'https://x/mcp', bearer_token_env_var: 'T', env_http_headers: { 'X-Key': 'K' }, http_headers: { 'X-Region': 'eu' } });
  assert.throws(() => codex.toNative(normalizeServer('c', { url: 'https://x/sse', type: 'sse' }), ctx), /not SSE/);
  // a renamed variable can't be expressed, and in project scope it can't be resolved either
  assert.throws(() => codex.toNative(normalizeServer('d', { command: 'x', env: { GH: '${GITHUB_TOKEN}' } }), ctx), /resolving/);
});

test('gemini: http uses httpUrl, sse uses url', () => {
  const g = getClient('gemini');
  const ctx = { allowResolve: false, env: {}, resolved: new Set(), warn: () => {} };
  assert.deepEqual(g.toNative(normalizeServer('a', { url: 'https://x/mcp' }), ctx), { httpUrl: 'https://x/mcp' });
  assert.deepEqual(g.toNative(normalizeServer('a', { url: 'https://x/sse', type: 'sse' }), ctx), { url: 'https://x/sse' });
});

test('opencode: reads the older mcp.<name> shape too', () => {
  const o = getClient('opencode');
  const servers = o.readServers(parseJson(fixture('opencode/legacy.json')));
  assert.deepEqual(Object.keys(servers), ['sentry']);
  assert.equal(o.fromNative(servers.sentry).url, 'https://mcp.sentry.dev/mcp');
});

test('claude desktop: remote servers are skipped with a reason', () => {
  const d = getClient('claude-desktop');
  assert.throws(() => d.toNative(normalizeServer('a', { url: 'https://x/mcp' }), {}), /Connectors/);
});
