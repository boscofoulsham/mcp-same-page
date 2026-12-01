// Builder tests for the round-4 fixes (mcp-sync.review4.md), beyond the
// reviewer's own tests in test/review/round4.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox, put, run } from './helpers.js';
import { looksLikeSecret, maskLine, secretFragments } from '../src/secrets.js';
import { editJson, parseJson } from '../src/jsonfile.js';

const projYml = (sb) => path.join(sb.project, 'mcp.yml');

test('fixes4 M1: references in host, port and user name are fine; literals around them are not', () => {
  for (const v of ['https://${HOST}:${PORT}/sse?token=${TOKEN}', 'https://${USER}:${PASS}@${HOST}/x', '${HOST}:8443/sse', 'https://${HOST}:8443/mcp?region=eu']) {
    assert.equal(looksLikeSecret(v, 'url'), false, v);
  }
  for (const v of ['wss://${HOST}:9000/ws#access_token=abc12345xyz', '${HOST}:8443/u/9f8e7d6c5b4a39281706f5e4d3c2b1a0/sse', 'https://user:hunter2hunter2@${HOST}/x']) {
    assert.equal(looksLikeSecret(v, 'url'), true, v);
  }
  const f = secretFragments({ url: 'https://${HOST}:8443/sse?token=abc12345xyz' });
  assert.ok(f.has('abc12345xyz'));
});

test('fixes4 L1: a token next to a reference counts only under a secret-ish name, and not for words or paths', () => {
  assert.equal(looksLikeSecret('${ORG}-abc12345xyz99', 'X-Api-Key'), true);
  assert.equal(looksLikeSecret('Bearer ${PREFIX}9f8e7d6c5b4a', 'Authorization'), true);
  assert.equal(looksLikeSecret('${ORG}-abc12345xyz99', 'X-Org'), false);
  assert.equal(looksLikeSecret('${ORG}_production', 'X-Api-Key'), false);
  assert.equal(looksLikeSecret('${BASE}/v2/abc123def', 'token'), false);
  assert.equal(looksLikeSecret('Bearer ${API_TOKEN}', 'Authorization'), false);
});

test('fixes4 M2: maskLine handles TOML literal strings with bare, "quoted" and \'quoted\' keys, and leaves plain values', () => {
  assert.equal(maskLine("X-Api-Key = 'abc12345xyz02'"), "X-Api-Key = '***'");
  assert.equal(maskLine(`http_headers = { "api-key" = 'abc12345xyz01' }`), `http_headers = { "api-key" = '***' }`);
  assert.equal(maskLine(`'api-key' = 'abc12345xyz01'`), `'api-key' = '***'`);
  assert.equal(maskLine(`'api-key' = "abc12345xyz01"`), `'api-key' = "***"`);
  assert.equal(maskLine("model = 'o3'"), "model = 'o3'");
  assert.equal(maskLine("cwd = '/home/me/project'"), "cwd = '/home/me/project'");
});

test('fixes4 L3: restore says a file that became a folder is left alone, and exits 1 without a stack trace', () => {
  const sb = sandbox();
  put(projYml(sb), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--yes']).code, 0);
  fs.unlinkSync(path.join(sb.project, '.mcp.json'));
  fs.mkdirSync(path.join(sb.project, '.mcp.json'));
  const dry = run(sb, ['restore']);
  assert.match(dry.out, /skip\s+\.mcp\.json\s+\(refused: it is now a folder, not a file\)/);
  const r = run(sb, ['restore', '--yes']);
  assert.equal(r.code, 1, r.out);
  assert.doesNotMatch(r.out, /at .*\.js:\d+/);
  assert.ok(fs.statSync(path.join(sb.project, '.mcp.json')).isDirectory());
});

test('fixes4 L4: a one-line container stays on one line through adds and changes, comments in place', () => {
  let t = '{"a":1,"mcpServers":{/*x*/"x":{"command":"x"},/*y*/"y":{"command":"y"}}}\n';
  t = editJson(t, [[['mcpServers', 'z'], { command: 'z', args: ['1'] }], [['mcpServers', 'x'], { command: 'x2' }]], [], {}, 'f.json');
  assert.equal(t, '{"a":1,"mcpServers":{/*x*/"x":{"command":"x2"},/*y*/"y":{"command":"y"},"z":{"command":"z","args":["1"]}}}\n');
  t = editJson(t, [], [['mcpServers', 'x']], {}, 'f.json');
  assert.ok(t.includes('/*x*/') && t.includes('/*y*/'), t);
  assert.deepEqual(Object.keys(parseJson(t, 'f').mcpServers), ['y', 'z']);
  // spaced one-line objects keep their spacing
  assert.equal(editJson('{ "s": { "a": 1 } }', [[['s', 'b'], 2]], [], {}, 'f'), '{ "s": { "a": 1, "b": 2 } }\n');
});

test('fixes4 L4: adding to an empty container that only holds comments keeps the comments where they were', () => {
  const multi = '{\n  "mcpServers": {\n    // add servers below\n  }\n}\n';
  const out = editJson(multi, [[['mcpServers', 'a'], { command: 'a' }]], [], {}, 'f.json');
  assert.equal(out, '{\n  "mcpServers": {\n    // add servers below\n    "a": {\n      "command": "a"\n    }\n  }\n}\n');
  const one = editJson('{"mcpServers":{/*none yet*/}}', [[['mcpServers', 'a'], { command: 'a' }]], [], {}, 'f.json');
  assert.equal(one, '{"mcpServers":{/*none yet*/"a":{"command":"a"}}}\n');
});
