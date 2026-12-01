import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { CLIENTS, PLANNED, parseClientList, getClient } from './clients/index.js';
import { findConfig, loadConfig, userConfigPath } from './config.js';
import { buildPlan } from './plan.js';
import { unifiedDiff } from './diff.js';
import { startBackup, backupFile, writeFileAtomic, latestBackup } from './backup.js';
import { importFrom, renderYaml } from './import.js';
import { ConfigError } from './model.js';

const require = createRequire(import.meta.url);
const VERSION = require('../package.json').version;

const HELP = `mcp-sync ${VERSION}
Define MCP servers once in mcp.yml and write them to every agent client.

Usage:
  npx mcp-sync                      show what would change in each client (dry run)
  npx mcp-sync --yes                write the changes (each file is backed up first)
  npx mcp-sync status               which clients are out of sync (exit 1 if any)
  npx mcp-sync import --from <id>   create mcp.yml from a client's existing config
  npx mcp-sync clients              list supported clients and their config paths
  npx mcp-sync restore [--yes]      put back the files from the last write

Options:
  --only <ids>        comma-separated clients, e.g. --only codex,cursor
  --config <file>     use this mcp.yml (default: ./mcp.yml)
  --user              use ~/.config/mcp-sync/mcp.yml and user-level client files
  --scope <s>         project or user (overrides mcp.yml)
  --prune             also remove servers that are not in mcp.yml
  --allow-secrets     write literal secrets into project files anyway
  --yes, -y           actually write files
  --no-color          plain output

Import options:
  --from <id>         client to read from
  --out <file>        where to write (default ./mcp.yml, or the --user path)
  --force             overwrite an existing mcp.yml (it is backed up first)
  --keep-secrets      keep literal secrets instead of swapping in \${VAR} references

Clients: ${CLIENTS.map((c) => c.id).join(', ')}
`;

const BOOL = new Set(['yes', 'y', 'prune', 'allow-secrets', 'user', 'force', 'keep-secrets', 'no-color', 'help', 'h', 'version', 'v']);
const VALUE = new Set(['only', 'config', 'scope', 'from', 'out']);

export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('-')) {
      let [k, v] = a.replace(/^--?/, '').split(/=(.*)/s);
      if (BOOL.has(k)) {
        opts[k] = true;
      } else if (VALUE.has(k)) {
        if (v === undefined) {
          v = argv[++i];
          if (v === undefined || v.startsWith('-')) throw new UsageError(`--${k} needs a value`);
        }
        opts[k] = v;
      } else {
        throw new UsageError(`unknown option ${a}`);
      }
    } else {
      opts._.push(a);
    }
  }
  if (opts.y) opts.yes = true;
  if (opts.h) opts.help = true;
  if (opts.v) opts.version = true;
  if (opts['allow-secrets']) opts.allowSecrets = true;
  return opts;
}

class UsageError extends Error {}

function makeCtx(io) {
  return {
    cwd: io.cwd ?? process.cwd(),
    home: io.home ?? os.homedir(),
    env: io.env ?? process.env,
    platform: io.platform ?? process.platform,
  };
}

function display(file, ctx, projectDir) {
  if (!file) return '';
  if (projectDir && file.startsWith(projectDir + path.sep)) return path.relative(ctx.cwd, file) || file;
  if (file.startsWith(ctx.home + path.sep)) return '~' + path.sep + path.relative(ctx.home, file);
  return file;
}

export async function main(argv, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s + '\n'));
  const err = io.stderr ?? ((s) => process.stderr.write(s + '\n'));
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`mcp-sync: ${e.message}\nRun npx mcp-sync --help for usage.`);
    return 2;
  }
  const ctx = makeCtx(io);
  const tty = io.isTTY ?? process.stdout.isTTY;
  const color = !opts['no-color'] && !ctx.env.NO_COLOR && !!tty;
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const ui = { out, err, c, color };

  if (opts.help) {
    out(HELP);
    return 0;
  }
  if (opts.version) {
    out(VERSION);
    return 0;
  }
  try {
    if (opts.only) opts.only = parseClientList(opts.only);
    if (opts.scope && !['project', 'user'].includes(opts.scope)) throw new UsageError('--scope must be project or user');
    const cmd = opts._[0] ?? 'sync';
    if (opts._.length > 1) throw new UsageError(`unexpected argument "${opts._[1]}"`);
    switch (cmd) {
      case 'sync':
        return runSync(opts, ctx, ui, false);
      case 'status':
        return runSync(opts, ctx, ui, true);
      case 'import':
        return runImport(opts, ctx, ui);
      case 'clients':
        return runClients(opts, ctx, ui);
      case 'restore':
        return runRestore(opts, ctx, ui);
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      err(`mcp-sync: ${e.message}\nRun npx mcp-sync --help for usage.`);
      return 2;
    }
    if (e instanceof ConfigError || e.code === undefined) {
      err(`mcp-sync: ${e.message}`);
      if (ctx.env.MCP_SYNC_DEBUG) err(e.stack);
      return 1;
    }
    throw e;
  }
}

function loadOrExplain(opts, ctx) {
  const file = findConfig(opts, ctx);
  if (!file || !fs.existsSync(file)) {
    const where = file ? display(file, ctx) : 'mcp.yml in this folder';
    throw new ConfigError(
      `no ${where}. Create one, or start from a client you already use:\n` +
        `  npx mcp-sync import --from claude-code${opts.user ? ' --user' : ''}`
    );
  }
  return loadConfig(file, ctx);
}

function runSync(opts, ctx, ui, statusOnly) {
  const { out, err, c } = ui;
  const cfg = loadOrExplain(opts, ctx);
  if (opts.user && !opts.scope) opts.scope = 'user';
  const plan = buildPlan(cfg, opts, ctx);
  const n = Object.keys(cfg.servers).length;
  out(`${display(cfg.file, ctx, ctx.cwd)} · ${n} server${n === 1 ? '' : 's'} · ${plan.scope} scope`);
  out('');

  if (!plan.clients.length) {
    out('No clients selected. None were detected on this machine for this scope.');
    out('Add a `clients:` list to mcp.yml or pass --only <ids>. See `npx mcp-sync clients`.');
    return 1;
  }

  const width = Math.max(...plan.clients.map((p) => p.client.id.length));
  const fileWidth = Math.max(...plan.clients.map((p) => display(p.file, ctx, cfg.projectDir).length));
  const pending = [];
  for (const p of plan.clients) {
    const id = p.client.id.padEnd(width);
    const file = display(p.file, ctx, cfg.projectDir).padEnd(fileWidth);
    let line;
    switch (p.status) {
      case 'in-sync':
        line = `${c('32', 'ok')}       ${id}  ${file}  in sync (${p.count} server${p.count === 1 ? '' : 's'})`;
        break;
      case 'changed':
      case 'create': {
        const summary = p.changes.map((ch) => (ch.kind === 'added' ? '+' : ch.kind === 'removed' ? '-' : '~') + ch.name).join(' ');
        const verb = p.status === 'create' ? 'create' : 'update';
        line = `${c('33', verb.padEnd(8))} ${id}  ${file}  ${summary}`;
        pending.push(p);
        break;
      }
      case 'no-scope':
        line = `${c('2', 'n/a')}      ${id}  ${p.note}`;
        break;
      case 'error':
        line = `${c('31', 'error')}    ${id}  ${file.trim()}  ${p.error}`;
        break;
    }
    out(line);
    for (const s of p.skipped) out(`         ${' '.repeat(width)}  skipped ${s.name}: ${s.reason}`);
    if (p.extras.length) out(`         ${' '.repeat(width)}  not in mcp.yml (left alone, --prune removes): ${p.extras.join(', ')}`);
    for (const w of p.warnings) out(`         ${' '.repeat(width)}  note: ${w}`);
    for (const r of p.resolved) {
      out(`         ${' '.repeat(width)}  note: ${r.name}: ${p.client.name} can't read \${...} here, so the value of ${r.vars.join(', ')} is written into the file`);
    }
  }

  for (const s of plan.secretIssues) {
    if (plan.scope === 'user' || opts['allow-secrets']) {
      err(c('33', `warning: ${s.where} in ${display(cfg.file, ctx)} looks like a literal secret. Use a \${ENV_VAR} reference so mcp.yml is safe to commit.`));
    }
  }
  if (plan.errors.length) {
    out('');
    for (const e of plan.errors) err(c('31', `error: ${e}`));
  }

  if (statusOnly) {
    out('');
    if (pending.length) out(`${pending.length} client${pending.length === 1 ? '' : 's'} out of sync. Run \`npx mcp-sync\` to see the diff.`);
    else if (!plan.errors.length) out('Everything is in sync.');
    return pending.length || plan.errors.length ? 1 : 0;
  }

  if (plan.errors.length) {
    out('');
    err('Nothing written: fix the errors above first.');
    return 1;
  }
  const redact = (text) => {
    let t = text;
    for (const v of [...plan.redact].sort((a, b) => b.length - a.length)) t = t.split(v).join('***');
    return t;
  };
  for (const p of pending) {
    out('');
    out(c('1', `--- ${display(p.file, ctx, cfg.projectDir)} (${p.client.name})${p.status === 'create' ? ' new file' : ''}`));
    out(redact(unifiedDiff(p.before, p.after, { color: ui.color })));
  }
  out('');
  if (!pending.length) {
    out('Everything is in sync. Nothing to write.');
    return 0;
  }
  if (!opts.yes) {
    out(`Dry run: nothing written. Run \`npx mcp-sync --yes\` to write ${pending.length} file${pending.length === 1 ? '' : 's'}.`);
    return 0;
  }
  const backup = startBackup(ctx);
  for (const p of pending) {
    backupFile(backup, p.file);
    writeFileAtomic(p.file, p.after);
    out(`${c('32', 'wrote')} ${display(p.file, ctx, cfg.projectDir)}`);
  }
  out(`Backups in ${display(backup.dir, ctx)} (undo with \`npx mcp-sync restore --yes\`).`);
  return 0;
}

function runImport(opts, ctx, ui) {
  const { out, err } = ui;
  if (!opts.from) throw new UsageError('import needs --from <client>, e.g. --from claude-code');
  const [from] = parseClientList(opts.from);
  const scope = opts.scope ?? (opts.user ? 'user' : null);
  const target = opts.out ? path.resolve(ctx.cwd, opts.out) : scope === 'user' ? userConfigPath(ctx) : path.join(ctx.cwd, 'mcp.yml');
  const projectDir = scope === 'user' ? ctx.cwd : path.dirname(target);

  // default: the project file. If there isn't one, say how to import the user file instead.
  const useScope = scope ?? 'project';
  let res;
  try {
    res = importFrom(from, { scope: useScope, ctx, keepSecrets: opts['keep-secrets'], projectDir });
  } catch (e) {
    const client = getClient(from);
    const userFile = client.paths.user?.({ ...ctx, projectDir });
    if (!scope && userFile && fs.existsSync(userFile)) {
      throw new ConfigError(
        `${e.message.replace(ctx.cwd + path.sep, '')}. Your user-level ${client.name} servers are in ${display(userFile, ctx)}; ` +
          `import those with:\n  npx mcp-sync import --from ${from} --user`
      );
    }
    throw new ConfigError(e.message);
  }
  const yamlScope = useScope;
  const text = renderYaml({ scope: yamlScope, clients: res.clients, servers: res.servers }, display(res.file, ctx, projectDir));

  if (fs.existsSync(target) && !opts.force) {
    err(`mcp-sync: ${display(target, ctx, ctx.cwd)} already exists. Pass --force to replace it (it will be backed up).`);
    return 1;
  }
  if (fs.existsSync(target)) {
    const b = startBackup(ctx);
    backupFile(b, target);
    out(`Backed up the old ${path.basename(target)} to ${display(b.dir, ctx)}`);
  }
  writeFileAtomic(target, text);
  const n = Object.keys(res.servers).length;
  out(`Imported ${n} server${n === 1 ? '' : 's'} from ${display(res.file, ctx, projectDir)} into ${display(target, ctx, ctx.cwd)} (${yamlScope} scope).`);
  for (const w of res.warnings) out(`note: ${w}`);
  if (res.moved.length) {
    out('');
    out(`Moved ${res.moved.length} secret${res.moved.length === 1 ? '' : 's'} out of mcp.yml. The values are still in ${display(res.file, ctx, projectDir)};`);
    out('export these in your shell profile so clients (and mcp-sync) can read them:');
    for (const m of res.moved) out(`  ${m.variable}   (${m.server}: ${m.where})`);
  }
  out('');
  const next = opts.out ? ` --config ${display(target, ctx, ctx.cwd)}` : yamlScope === 'user' ? ' --user' : '';
  out(`Clients: ${res.clients.join(', ')}. Next: \`npx mcp-sync${next}\` to preview the changes.`);
  return 0;
}

function runClients(opts, ctx, ui) {
  const { out, c } = ui;
  const pctx = { ...ctx, projectDir: ctx.cwd };
  for (const cl of CLIENTS) {
    const det = cl.detect(pctx) ? c('32', 'detected') : c('2', 'not found');
    out(`${c('1', cl.id)}  ${cl.name}  ${det}`);
    out(`  project: ${cl.paths.project ? display(cl.paths.project(pctx), ctx, ctx.cwd) : '-'}`);
    out(`  user:    ${cl.paths.user ? display(cl.paths.user(pctx), ctx) : '-'}`);
    out(`  transports: ${cl.transports.join(', ')}   docs: ${cl.docs}`);
  }
  out('');
  out('Planned (format not confirmed from official docs yet):');
  for (const p of PLANNED) out(`  ${p.id}: ${p.reason}`);
  return 0;
}

function runRestore(opts, ctx, ui) {
  const { out } = ui;
  const last = latestBackup(ctx);
  if (!last) {
    out('No backups found.');
    return 1;
  }
  out(`Latest backup: ${display(last.dir, ctx)}`);
  for (const e of last.entries) {
    out(`  ${e.existed ? 'restore' : 'remove '} ${display(e.file, ctx)}${e.existed ? '' : '  (mcp-sync created it)'}`);
  }
  if (!opts.yes) {
    out('Dry run: nothing changed. Run `npx mcp-sync restore --yes` to put these back.');
    return 0;
  }
  for (const e of last.entries) {
    if (e.existed) writeFileAtomic(e.file, fs.readFileSync(e.backup));
    else if (fs.existsSync(e.file)) fs.unlinkSync(e.file);
  }
  fs.renameSync(last.dir, `${last.dir}-restored`);
  out('Restored.');
  return 0;
}
