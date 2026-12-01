// End-to-end: run the real CLI in a child process with HOME pointed at a temp
// folder that holds real-shaped config files for each client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, put, run, snapshot, fixture, BIN } from './helpers.js';
import { getClient } from '../src/clients/index.js';
import { parseJson } from '../src/jsonfile.js';
import { parseToml } from '../src/tomlfile.js';

const platform = process.platform;
const userPath = (sb, id) => getClient(id).paths.user({ home: sb.home, env: {}, platform, projectDir: sb.project });
const projectPath = (sb, id) => getClient(id).paths.project({ home: sb.home, env: {}, platform, projectDir: sb.project });

const SAMPLE = `clients: [claude-code, codex, gemini, cursor, vscode, opencode]
servers:
  github:
    url: https://api.githubcopilot.com/mcp/
    headers:
      Authorization: Bearer \${GITHUB_TOKEN}
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
  docs:
    command: npx
    args: ["-y", "@upstash/context7-mcp"]
    env:
      CONTEXT7_API_KEY: \${CONTEXT7_API_KEY}
    overrides:
      gemini:
        native: { trust: true }
      codex:
        native: { startup_timeout_sec: 30 }
`;

// --- import -> status round trip, one per client --------------------------------

const IMPORTS = [
  { id: 'claude-code', fixture: 'claude-code/claude.json', scope: 'user' },
  { id: 'claude-code', fixture: 'claude-code/mcp.json', scope: 'project' },
  { id: 'claude-desktop', fixture: 'claude-desktop/claude_desktop_config.json', scope: 'user', env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_notarealtoken00000000000' } },
  { id: 'codex', fixture: 'codex/config.toml', scope: 'user' },
  { id: 'gemini', fixture: 'gemini/settings.json', scope: 'project', expectChanged: ['serverName'] },
  { id: 'cursor', fixture: 'cursor/mcp.json', scope: 'project' },
  { id: 'vscode', fixture: 'vscode/mcp.json', scope: 'project' },
  { id: 'copilot', fixture: 'copilot/mcp-config.json', scope: 'user' },
  { id: 'opencode', fixture: 'opencode/opencode.jsonc', scope: 'user', file: 'opencode.jsonc' },
  { id: 'zed', fixture: 'zed/settings.json', scope: 'user' },
];

for (const c of IMPORTS) {
  test(`e2e: import --from ${c.id} (${c.scope}) then status reports it in sync`, () => {
    const sb = sandbox();
    let target = c.scope === 'user' ? userPath(sb, c.id) : projectPath(sb, c.id);
    if (c.file) target = path.join(path.dirname(target), c.file);
    put(target, fixture(c.fixture));
    const before = fs.readFileSync(target, 'utf8');
    const flags = c.scope === 'user' ? ['--user'] : [];
    const imp = run(sb, ['import', '--from', c.id, ...flags], c.env);
    assert.equal(imp.code, 0, imp.out);
    const yml = c.scope === 'user' ? path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml') : path.join(sb.project, 'mcp.yml');
    assert.ok(fs.existsSync(yml), 'mcp.yml written');
    assert.equal(fs.readFileSync(target, 'utf8'), before, 'import must not touch the source file');

    const st = run(sb, ['status', '--only', c.id, ...flags], c.env);
    if (c.expectChanged) {
      assert.equal(st.code, 1, st.out);
      assert.match(st.out, new RegExp(`update\\s+${c.id}.*${c.expectChanged.map((n) => `~${n}`).join(' ')}\\s*$`, 'm'));
    } else {
      assert.equal(st.code, 0, st.out);
      assert.match(st.out, /Everything is in sync/);
    }
  });
}

test('e2e: import moves literal secrets out of mcp.yml', () => {
  const sb = sandbox();
  put(userPath(sb, 'claude-desktop'), fixture('claude-desktop/claude_desktop_config.json'));
  const r = run(sb, ['import', '--from', 'claude-desktop', '--user']);
  assert.equal(r.code, 0, r.out);
  const yml = fs.readFileSync(path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml'), 'utf8');
  assert.doesNotMatch(yml, /ghp_/);
  assert.match(yml, /GITHUB_PERSONAL_ACCESS_TOKEN: \$\{GITHUB_PERSONAL_ACCESS_TOKEN\}/);
  assert.match(r.out, /Moved 1 secret/);
  assert.doesNotMatch(r.out, /ghp_/, 'secret values are never printed');
});

test('e2e: import will not overwrite an existing mcp.yml without --force', () => {
  const sb = sandbox();
  put(projectPath(sb, 'cursor'), fixture('cursor/mcp.json'));
  put(path.join(sb.project, 'mcp.yml'), 'servers: {}\n');
  const r = run(sb, ['import', '--from', 'cursor']);
  assert.equal(r.code, 1);
  assert.match(r.out, /already exists/);
  assert.equal(fs.readFileSync(path.join(sb.project, 'mcp.yml'), 'utf8'), 'servers: {}\n');
  const f = run(sb, ['import', '--from', 'cursor', '--force']);
  assert.equal(f.code, 0, f.out);
  assert.match(f.out, /Backed up the old mcp.yml/);
});

test('e2e: import without --user points at the user file when the project has none', () => {
  const sb = sandbox();
  put(path.join(sb.home, '.claude.json'), fixture('claude-code/claude.json'));
  const r = run(sb, ['import', '--from', 'claude-code']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /\.mcp\.json does not exist/);
  assert.match(r.stderr, /npx mcp-same-page import --from claude-code --user/);
  assert.ok(!fs.existsSync(path.join(sb.project, 'mcp.yml')));
});

test('e2e: piping into head does not crash', () => {
  const sb = projectWithClients();
  const r = spawnSync('sh', ['-c', `"${process.execPath}" "${BIN}" | head -1`], { cwd: sb.project, env: { PATH: process.env.PATH, HOME: sb.home, NO_COLOR: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /EPIPE/);
});

// --- sync ------------------------------------------------------------------------

function projectWithClients() {
  const sb = sandbox();
  put(path.join(sb.project, 'mcp.yml'), SAMPLE);
  put(projectPath(sb, 'gemini'), fixture('gemini/settings.json'));
  put(projectPath(sb, 'codex'), fixture('codex/config.toml'));
  put(projectPath(sb, 'vscode'), fixture('vscode/mcp.json'));
  return sb;
}

test('e2e: dry run shows a per-client diff and writes nothing', () => {
  const sb = projectWithClients();
  const before = snapshot(sb.root);
  const r = run(sb, []);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /--- \.gemini\/settings\.json \(Gemini CLI\)/);
  assert.match(r.out, /--- \.codex\/config\.toml \(Codex\)/);
  assert.match(r.out, /--- \.mcp\.json \(Claude Code\) new file/);
  assert.match(r.out, /\+\s+"httpUrl": "https:\/\/api\.githubcopilot\.com\/mcp\/"/);
  assert.match(r.out, /Dry run: nothing written/);
  assert.deepEqual(snapshot(sb.root), before, 'dry run must not change any file');
});

test('e2e: --yes writes every client, merges into shared files, and is idempotent', () => {
  const sb = projectWithClients();
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 0, r.out);

  // Gemini: servers added, everything else in settings.json kept
  const gem = parseJson(fs.readFileSync(projectPath(sb, 'gemini'), 'utf8'));
  assert.equal(gem.general.preferredEditor, 'code');
  assert.equal(gem.security.auth.selectedType, 'oauth-personal');
  assert.ok(gem.mcpServers.serverName, 'unrelated server left alone');
  assert.deepEqual(gem.mcpServers.github, { httpUrl: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' } });
  assert.equal(gem.mcpServers.docs.trust, true, 'per-client override applied');

  // Codex: comments, profiles and other servers kept; refs mapped to Codex fields
  const tomlText = fs.readFileSync(projectPath(sb, 'codex'), 'utf8');
  assert.match(tomlText, /^# Codex settings$/m);
  assert.match(tomlText, /# applied after enabled_tools/);
  const toml = parseToml(tomlText);
  assert.equal(toml.profiles.fast.model, 'gpt-5.5-mini');
  assert.ok(toml.mcp_servers.figma);
  assert.equal(toml.mcp_servers.github.bearer_token_env_var, 'GITHUB_TOKEN');
  assert.deepEqual([...toml.mcp_servers.docs.env_vars], ['CONTEXT7_API_KEY']);
  assert.equal(toml.mcp_servers.docs.startup_timeout_sec, 30);

  // VS Code: "servers" key, ${env:} syntax, inputs kept
  const vs = parseJson(fs.readFileSync(projectPath(sb, 'vscode'), 'utf8'));
  assert.equal(vs.inputs[0].id, 'api-token');
  assert.equal(vs.servers.github.headers.Authorization, 'Bearer ${env:GITHUB_TOKEN}');
  assert.equal(vs.servers.docs.env.CONTEXT7_API_KEY, '${env:CONTEXT7_API_KEY}');

  // new files for clients that had none
  const claude = JSON.parse(fs.readFileSync(path.join(sb.project, '.mcp.json'), 'utf8'));
  assert.deepEqual(Object.keys(claude.mcpServers), ['github', 'filesystem', 'docs']);
  const oc = parseJson(fs.readFileSync(path.join(sb.project, 'opencode.json'), 'utf8'));
  assert.deepEqual(oc.mcp.servers.filesystem.command, ['npx', '-y', '@modelcontextprotocol/server-filesystem', '.']);
  assert.equal(oc.mcp.servers.docs.environment.CONTEXT7_API_KEY, '{env:CONTEXT7_API_KEY}');
  assert.equal(oc.$schema, 'https://opencode.ai/config.json');

  // second run: nothing to do
  const snap = snapshot(sb.project);
  const again = run(sb, ['--yes']);
  assert.equal(again.code, 0);
  assert.match(again.out, /Everything is in sync/);
  assert.deepEqual(snapshot(sb.project), snap);
  assert.equal(run(sb, ['status']).code, 0);
});

test('e2e: every changed file is backed up, and restore puts it back', () => {
  const sb = projectWithClients();
  const before = snapshot(sb.project);
  assert.equal(run(sb, ['--yes']).code, 0);
  const root = path.join(sb.home, '.mcp-same-page', 'backups');
  const [dir] = fs.readdirSync(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, dir, 'manifest.json'), 'utf8'));
  const gemEntry = manifest.find((e) => e.file === projectPath(sb, 'gemini'));
  assert.ok(gemEntry.existed);
  assert.equal(fs.readFileSync(gemEntry.backup, 'utf8'), before['.gemini/settings.json']);

  const dry = run(sb, ['restore']);
  assert.match(dry.out, /Dry run/);
  const r = run(sb, ['restore', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(snapshot(sb.project), before, 'restore returns the project to how it was');
});

test('e2e: status exits 1 and names out-of-sync clients', () => {
  const sb = projectWithClients();
  const r = run(sb, ['status']);
  assert.equal(r.code, 1);
  assert.match(r.out, /update\s+gemini\s+\.gemini\/settings\.json\s+\+github \+filesystem \+docs/);
  assert.match(r.out, /create\s+claude-code/);
  assert.match(r.out, /out of sync/);
});

test('e2e: --only limits the run to the named clients', () => {
  const sb = projectWithClients();
  const r = run(sb, ['--only', 'codex,cursor', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.project, '.cursor', 'mcp.json')));
  assert.ok(!fs.existsSync(path.join(sb.project, '.mcp.json')));
  assert.doesNotMatch(r.out, /gemini/);
  assert.equal(run(sb, ['--only', 'windsurf']).code, 1);
});

test('e2e: --prune removes servers that are not in mcp.yml', () => {
  const sb = projectWithClients();
  const r = run(sb, ['--only', 'gemini']);
  assert.match(r.out, /not in mcp.yml \(left alone, --prune removes\): serverName, httpServerWithAuth, sseServer/);
  run(sb, ['--only', 'gemini', '--prune', '--yes']);
  const gem = parseJson(fs.readFileSync(projectPath(sb, 'gemini'), 'utf8'));
  assert.deepEqual(Object.keys(gem.mcpServers), ['github', 'filesystem', 'docs']);
  assert.equal(gem.ui.theme, 'GitHub');
});

test('e2e: literal secrets block writes to project files', () => {
  const sb = sandbox();
  put(
    path.join(sb.project, 'mcp.yml'),
    'clients: [claude-code]\nservers:\n  github:\n    command: npx\n    env:\n      GITHUB_TOKEN: ghp_notarealtoken00000000000\n'
  );
  const before = snapshot(sb.root);
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /literal secret in .*mcp\.yml: servers\.github\.env\.GITHUB_TOKEN/);
  assert.match(r.stderr, /Nothing written/);
  assert.doesNotMatch(r.out, /ghp_/);
  assert.deepEqual(snapshot(sb.root), before);
  // explicit opt-out still warns
  const forced = run(sb, ['--yes', '--allow-secrets']);
  assert.equal(forced.code, 0, forced.out);
  assert.doesNotMatch(forced.out, /ghp_/, 'secrets are masked in the diff');
  assert.match(forced.stderr, /looks like a literal secret/);
});

test('e2e: user scope warns about literal secrets but writes', () => {
  const sb = sandbox();
  put(
    path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml'),
    'clients: [cursor]\nservers:\n  linear:\n    url: https://mcp.linear.app/mcp\n    headers:\n      Authorization: Bearer lin_api_notarealtoken0000000000\n'
  );
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.stderr, /warning: servers\.linear\.headers\.Authorization .* looks like a literal secret/);
  assert.ok(fs.existsSync(path.join(sb.home, '.cursor', 'mcp.json')));
});

test('e2e: clients without ${VAR} support get the value from your environment (user scope)', () => {
  const sb = sandbox();
  put(
    path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml'),
    'clients: [claude-desktop, zed, claude-code]\nservers:\n  github:\n    command: npx\n    args: [-y, "@modelcontextprotocol/server-github"]\n    env:\n      GITHUB_PERSONAL_ACCESS_TOKEN: ${GITHUB_TOKEN}\n  remote:\n    url: https://mcp.example.com/mcp\n'
  );
  const missing = run(sb, ['--user']);
  assert.match(missing.out, /skipped github: env\.GITHUB_PERSONAL_ACCESS_TOKEN: \$\{GITHUB_TOKEN\} is not set/);
  assert.match(missing.out, /skipped remote: Claude Desktop only reads local \(stdio\) servers/);

  const dry = run(sb, ['--user'], { GITHUB_TOKEN: 'value-from-env' });
  assert.doesNotMatch(dry.out, /value-from-env/, 'resolved values are masked in the diff');
  assert.match(dry.out, /"GITHUB_PERSONAL_ACCESS_TOKEN": "\*\*\*"/);
  const r = run(sb, ['--user', '--yes'], { GITHUB_TOKEN: 'value-from-env' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /can't read \$\{\.\.\.\} here, so the value of GITHUB_TOKEN is written into the file/);
  const desktop = JSON.parse(fs.readFileSync(userPath(sb, 'claude-desktop'), 'utf8'));
  assert.equal(desktop.mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN, 'value-from-env');
  assert.equal(desktop.mcpServers.remote, undefined);
  const claude = JSON.parse(fs.readFileSync(path.join(sb.home, '.claude.json'), 'utf8'));
  assert.equal(claude.mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN, '${GITHUB_TOKEN}', 'Claude Code keeps the reference');
});

test('e2e: Claude Code user scope edits ~/.claude.json without touching other state', () => {
  const sb = sandbox();
  put(path.join(sb.home, '.claude.json'), fixture('claude-code/claude.json'));
  put(path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml'), 'clients: [claude-code]\nservers:\n  sentry:\n    url: https://mcp.sentry.dev/mcp\n');
  assert.equal(run(sb, ['--user', '--yes']).code, 0);
  const doc = JSON.parse(fs.readFileSync(path.join(sb.home, '.claude.json'), 'utf8'));
  assert.equal(doc.numStartups, 42);
  assert.equal(doc.projects['/home/dev/code/webapp'].mcpServers.stripe.url, 'https://mcp.stripe.com');
  assert.deepEqual(Object.keys(doc.mcpServers), ['context7', 'sentry']);
});

test('e2e: Codex servers written inline are refused, not mangled', () => {
  const sb = sandbox();
  put(path.join(sb.project, 'mcp.yml'), 'clients: [codex]\nservers:\n  docs:\n    command: uvx\n');
  const inline = 'model = "gpt-5.5"\n\n[mcp_servers]\ndocs = { command = "npx" }\n';
  put(projectPath(sb, 'codex'), inline);
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1);
  assert.match(r.out, /defined inline/);
  assert.equal(fs.readFileSync(projectPath(sb, 'codex'), 'utf8'), inline);
});

test('e2e: helpful errors for a missing or broken mcp.yml', () => {
  const sb = sandbox();
  const none = run(sb, []);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /import --from claude-code/);
  put(path.join(sb.project, 'mcp.yml'), 'servers:\n  x:\n    comand: npx\n');
  const typo = run(sb, ['--only', 'cursor']);
  assert.equal(typo.code, 1);
  assert.match(typo.out, /unknown key "comand"/);
  assert.equal(run(sb, ['--bogus']).code, 2);
});

// --- review follow-ups ---------------------------------------------------------

test('e2e: restore writes through a symlink instead of replacing it', () => {
  const sb = sandbox();
  const real = path.join(sb.home, 'dotfiles', 'claude.json');
  put(real, '{\n  "mcpServers": {}\n}\n');
  fs.symlinkSync(real, path.join(sb.home, '.claude.json'));
  put(path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.equal(run(sb, ['--user', '--yes']).code, 0);
  assert.equal(run(sb, ['restore', '--yes']).code, 0);
  assert.ok(fs.lstatSync(path.join(sb.home, '.claude.json')).isSymbolicLink());
  assert.equal(fs.readFileSync(real, 'utf8'), '{\n  "mcpServers": {}\n}\n');
});

test('e2e: restore skips files changed since the write unless --force', () => {
  const sb = projectWithClients();
  const gem = projectPath(sb, 'gemini');
  const original = fs.readFileSync(gem, 'utf8');
  assert.equal(run(sb, ['--yes']).code, 0);
  fs.appendFileSync(gem, '\n');
  const r = run(sb, ['restore', '--yes']);
  assert.equal(r.code, 1);
  assert.match(r.out, /changed since mcp-same-page wrote it; skipped/);
  assert.notEqual(fs.readFileSync(gem, 'utf8'), original);
  assert.ok(!fs.existsSync(path.join(sb.project, '.cursor')), 'folders mcp-same-page created are removed again');
});

test('e2e: restore --force puts back a file that changed since', () => {
  const sb = projectWithClients();
  const gem = projectPath(sb, 'gemini');
  const original = fs.readFileSync(gem, 'utf8');
  assert.equal(run(sb, ['--yes']).code, 0);
  fs.appendFileSync(gem, '\n');
  assert.equal(run(sb, ['restore', '--yes', '--force']).code, 0);
  assert.equal(fs.readFileSync(gem, 'utf8'), original);
});

test('e2e: a hand-added key in a client entry is called out before it is dropped', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '{ "mcpServers": { "fs": { "command": "old", "timeout": 5 } } }\n');
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  assert.match(run(sb, []).out, /fs: drops timeout \(not in mcp\.yml; keep them with overrides\.claude-code\.native\)/);
});

test('e2e: an entry without "type" in .mcp.json counts as stdio (no rewrite after import)', () => {
  const sb = sandbox();
  put(path.join(sb.project, '.mcp.json'), '{ "mcpServers": { "fs": { "command": "npx", "args": ["-y", "x"] } } }\n');
  assert.equal(run(sb, ['import', '--from', 'claude-code']).code, 0);
  assert.equal(run(sb, ['status', '--only', 'claude-code']).code, 0);
});

test('e2e: enabled must be a real boolean', () => {
  const sb = sandbox();
  put(path.join(sb.project, 'mcp.yml'), 'clients: [cursor]\nservers:\n  fs:\n    command: npx\n    enabled: "false"\n');
  const r = run(sb, []);
  assert.equal(r.code, 1);
  assert.match(r.out, /enabled must be true or false/);
});

test('e2e: a project symlink that stays inside the project is written through and shown', () => {
  const sb = sandbox();
  put(path.join(sb.project, 'shared', 'mcp.json'), '{\n  "mcpServers": {}\n}\n');
  fs.symlinkSync(path.join('shared', 'mcp.json'), path.join(sb.project, '.mcp.json'));
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\(via symlink -> shared\/mcp\.json\)/);
  assert.ok(fs.lstatSync(path.join(sb.project, '.mcp.json')).isSymbolicLink());
  assert.match(fs.readFileSync(path.join(sb.project, 'shared', 'mcp.json'), 'utf8'), /"fs"/);
});

test('e2e: project files under a symlinked folder that leaves the project are refused', () => {
  const sb = sandbox();
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(sb.project, '.gemini'));
  put(path.join(sb.project, 'mcp.yml'), 'clients: [gemini, claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1);
  assert.match(r.out, /outside the project; mcp-same-page won't write through it/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.ok(!fs.existsSync(path.join(sb.project, '.mcp.json')), 'nothing else written either');
});

test('e2e: a dangling project symlink is refused, nothing is created at its target', () => {
  const sb = sandbox();
  const target = path.join(sb.project, 'not-there.json');
  fs.symlinkSync(target, path.join(sb.project, '.mcp.json'));
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--yes']);
  assert.equal(r.code, 1);
  assert.match(r.out, /broken symlink/);
  assert.ok(!fs.existsSync(target));
});

test('e2e: user scope keeps writing through symlinks that leave the folder (dotfiles)', () => {
  const sb = sandbox();
  const real = path.join(sb.root, 'dotfiles', 'gemini-settings.json');
  put(real, '{}\n');
  fs.mkdirSync(path.join(sb.home, '.gemini'));
  fs.symlinkSync(real, path.join(sb.home, '.gemini', 'settings.json'));
  put(path.join(sb.home, '.config', 'mcp-same-page', 'mcp.yml'), 'clients: [gemini]\nservers:\n  fs:\n    command: npx\n');
  const r = run(sb, ['--user', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(fs.readFileSync(real, 'utf8'), /"fs"/);
});

test('e2e: config mistakes are reported without a misleading client table', () => {
  const sb = sandbox();
  put(path.join(sb.project, 'mcp.yml'), 'clients: [claude-code]\nservers:\n  fs:\n    command: npx\n    enabled: "false"\n');
  const r = run(sb, []);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /in sync/);
});
