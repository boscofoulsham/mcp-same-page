import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { CLIENTS, PLANNED, parseClientList, getClient } from './clients/index.js';
import { findConfig, loadConfig, userConfigPath } from './config.js';
import { buildPlan } from './plan.js';
import { unifiedDiff } from './diff.js';
import { startBackup, backupFile, recordWrite, writeFileAtomic, latestBackup, removeCreated, markBackup, readOrNull, hash, realTarget, symlinkRule } from './backup.js';
import { importFrom, renderYaml } from './import.js';
import { ConfigError } from './model.js';
import { maskLine, maskForms } from './secrets.js';

const require = createRequire(import.meta.url);
const VERSION = require('../package.json').version;

const HELP = `mcp-same-page ${VERSION}
Define MCP servers once in mcp.yml and write them to every agent client.

Usage:
  npx mcp-same-page                      show what would change in each client (dry run)
  npx mcp-same-page --yes                write the changes (each file is backed up first)
  npx mcp-same-page status               which clients are out of sync (exit 1 if any)
  npx mcp-same-page import --from <id>   create mcp.yml from a client's existing config
  npx mcp-same-page clients              list supported clients and their config paths
  npx mcp-same-page restore [--yes]      put back the files from the last write
                                         (files changed since are skipped unless --force)

Options:
  --only <ids>        comma-separated clients, e.g. --only codex,cursor
  --config <file>     use this mcp.yml (default: ./mcp.yml)
  --user              use ~/.config/mcp-same-page/mcp.yml and user-level client files
  --scope <s>         project or user (overrides mcp.yml)
  --prune             also remove servers that are not in mcp.yml
  --allow-secrets     write literal secrets into project files anyway
  --yes, -y           actually write files
  --force             write read-only files; restore files changed since the write
  --no-color          plain output

Import options:
  --from <id>         client to read from
  --out <file>        where to write (default ./mcp.yml, or the --user path)
  --force             replace an existing mcp.yml (it is backed up first)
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

/** Show a resolved path relative to the real cwd / home when it's under them. */
function showReal(real, ctx) {
  let cwd = ctx.cwd;
  let home = ctx.home;
  try {
    cwd = fs.realpathSync(ctx.cwd);
    home = fs.realpathSync(ctx.home);
  } catch {
    /* keep as given */
  }
  if (real.startsWith(cwd + path.sep)) return path.relative(cwd, real);
  if (real.startsWith(home + path.sep)) return '~' + path.sep + path.relative(home, real);
  return real;
}

export async function main(argv, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s + '\n'));
  const err = io.stderr ?? ((s) => process.stderr.write(s + '\n'));
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`mcp-same-page: ${e.message}\nRun npx mcp-same-page --help for usage.`);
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
      err(`mcp-same-page: ${e.message}\nRun npx mcp-same-page --help for usage.`);
      return 2;
    }
    // file-system trouble (a folder that can't be read, a full disk...) is reported in one line
    if (e instanceof ConfigError || e.code === undefined || /^E[A-Z]+$/.test(e.code)) {
      err(`mcp-same-page: ${e.message}`);
      if (ctx.env.MCP_SAME_PAGE_DEBUG) err(e.stack);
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
        `  npx mcp-same-page import --from claude-code${opts.user ? ' --user' : ''}`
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

  if (plan.configErrors) {
    for (const e of plan.configErrors) err(c('31', `error: ${e}`));
    err('Nothing written: fix mcp.yml first.');
    return 1;
  }
  if (!plan.clients.length) {
    out('No clients selected. None were detected on this machine for this scope.');
    out('Add a `clients:` list to mcp.yml or pass --only <ids>. See `npx mcp-same-page clients`.');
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
        line = `${c('33', verb.padEnd(8))} ${id}  ${file}  ${summary}${p.via ? `  (via symlink -> ${showReal(p.via, ctx)})` : ''}`;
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
    if (pending.length) out(`${pending.length} client${pending.length === 1 ? '' : 's'} out of sync. Run \`npx mcp-same-page\` to see the diff.`);
    else if (!plan.errors.length) out('Everything is in sync.');
    return pending.length || plan.errors.length ? 1 : 0;
  }

  if (plan.errors.length) {
    out('');
    err('Nothing written: fix the errors above first.');
    return 1;
  }
  // each value in every form it can appear in a diff (a JSON blob in "args" shows up escaped)
  const masks = [...new Set([...plan.redact].flatMap(maskForms))].sort((a, b) => b.length - a.length);
  const maskText = (text) => {
    let t = text;
    for (const v of masks) t = t.split(v).join('***');
    return t;
  };
  const redact = (text) =>
    maskText(text)
      .split('\n')
      .map((line) => {
        const masked = maskLine(line);
        // a value written with \u escapes ("\u0067hp_...") only matches once decoded;
        // if decoding reveals something to mask, show the decoded, masked line
        if (!/\\u[0-9a-fA-F]{4}/.test(line)) return masked;
        const decoded = decodeUnicodeEscapes(line);
        const dm = maskLine(maskText(decoded));
        return dm !== decoded ? dm : masked;
      })
      .join('\n');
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
    out(`Dry run: nothing written. Run \`npx mcp-same-page --yes\` to write ${pending.length} file${pending.length === 1 ? '' : 's'}.`);
    return 0;
  }
  // All or nothing: if any file fails, the ones already written are put back.
  let backup = null;
  const written = [];
  try {
    backup = startBackup(ctx);
    for (const p of pending) {
      const entry = backupFile(backup, p.file);
      // a new file that holds values resolved from the environment is private
      const mode = !p.exists && p.resolved.length ? 0o600 : undefined;
      const real = realTarget(p.file);
      const createdDir = writeFileAtomic(p.file, p.after, { expected: p.exists ? p.before : null, mode });
      recordWrite(backup, entry, p.after, createdDir, { scope: plan.scope, ...(plan.scope === 'project' ? { projectDir: cfg.projectDir } : {}), real });
      written.push({ p, entry, createdDir });
    }
  } catch (e) {
    err(c('31', `error: ${backup ? '' : 'could not create the backup folder, so nothing was written: '}${e.message}`));
    const stuck = [];
    for (const { p, entry, createdDir } of written.reverse()) {
      try {
        if (entry.existed) writeFileAtomic(p.file, fs.readFileSync(entry.backup, 'utf8'));
        else removeCreated(p.file, createdDir);
      } catch {
        stuck.push(p.file);
      }
    }
    if (!backup) return 1;
    if (stuck.length) {
      err(`Could not undo ${stuck.map((f) => display(f, ctx, cfg.projectDir)).join(', ')}. Run \`npx mcp-same-page restore --yes\` to put the backups back.`);
    } else {
      try {
        markBackup(backup, 'rolled-back');
      } catch {
        /* leave it */
      }
      err(
        written.length
          ? `Rolled back: restored the ${written.length} file${written.length === 1 ? '' : 's'} already written from the backup. Nothing was changed. Run mcp-same-page again.`
          : 'Nothing was changed. Run mcp-same-page again.'
      );
    }
    return 1;
  }
  for (const { p } of written) out(`${c('32', 'wrote')} ${display(p.file, ctx, cfg.projectDir)}`);
  out(`Backups in ${display(backup.dir, ctx)} (undo with \`npx mcp-same-page restore --yes\`).`);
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
          `import those with:\n  npx mcp-same-page import --from ${from} --user`
      );
    }
    throw new ConfigError(e.message);
  }
  const yamlScope = useScope;
  const text = renderYaml({ scope: yamlScope, clients: res.clients, servers: res.servers }, display(res.file, ctx, projectDir));

  if (fs.existsSync(target) && !opts.force) {
    err(`mcp-same-page: ${display(target, ctx, ctx.cwd)} already exists. Pass --force to replace it (it will be backed up).`);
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
    out('export these in your shell profile so clients (and mcp-same-page) can read them:');
    for (const m of res.moved) out(`  ${m.variable}   (${m.server}: ${m.where})`);
  }
  out('');
  const next = opts.out ? ` --config ${display(target, ctx, ctx.cwd)}` : yamlScope === 'user' ? ' --user' : '';
  out(`Clients: ${res.clients.join(', ')}. Next: \`npx mcp-same-page${next}\` to preview the changes.`);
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
  const { out, err, c } = ui;
  const last = latestBackup(ctx);
  if (!last) {
    out('No backups found.');
    return 1;
  }
  out(`Latest backup: ${display(last.dir, ctx)}`);
  // a file that changed after mcp-same-page wrote it (Claude Code rewrites ~/.claude.json
  // all the time) would lose those changes, so it's skipped unless --force
  const plan = last.entries.map((e) => {
    // the symlink rule first: a loop can't even be read
    const rule = restoreRule(e, ctx);
    if (rule.refused) return { ...e, ...rule, changed: false, gone: false };
    let now;
    try {
      now = readOrNull(e.file);
    } catch (x) {
      const why =
        x.code === 'EISDIR' ? 'is now a folder, not a file'
        : x.code === 'ENOTREG' ? 'is now a named pipe, socket or device, not a file'
        : `can't be read (${x.code ?? x.message})`;
      return { ...e, ...rule, refused: why, changed: false, gone: false };
    }
    const changed = e.afterHash !== undefined && now !== null && hash(now) !== e.afterHash;
    return { ...e, changed, gone: now === null, ...rule };
  });
  for (const e of plan) {
    const what = e.refused ? 'skip   ' : e.existed ? 'restore' : 'remove ';
    let note = e.existed ? '' : '  (mcp-same-page created it)';
    if (e.changed) note = opts.force ? '  (changed since mcp-same-page wrote it; --force: overwriting)' : '  (changed since mcp-same-page wrote it; skipped, --force to overwrite)';
    if (e.via) note += `  (via symlink -> ${showReal(e.via, ctx)})`;
    if (e.refused) note = `  (refused: it ${e.refused})`;
    out(`  ${what} ${display(e.file, ctx, ctx.cwd)}${note}`);
  }
  if (!opts.yes) {
    out('Dry run: nothing changed. Run `npx mcp-same-page restore --yes` to put these back.');
    return 0;
  }
  let skipped = 0;
  const done = [];
  let refused = 0;
  for (const e of plan) {
    if (e.refused) {
      refused++;
      continue;
    }
    if (e.changed && !opts.force) {
      skipped++;
      continue;
    }
    try {
      if (e.existed) writeFileAtomic(e.file, fs.readFileSync(e.backup, 'utf8'));
      else removeCreated(e.file, e.createdDir);
      done.push(e.file);
    } catch (x) {
      err(c('31', `error: ${x.message}`));
      const left = plan.filter((p) => !done.includes(p.file) && !p.refused && !(p.changed && !opts.force));
      err(
        `Restore stopped part-way. ${done.length ? `Put back: ${done.map((f) => display(f, ctx, ctx.cwd)).join(', ')}. ` : ''}` +
          `Not yet: ${left.map((p) => display(p.file, ctx, ctx.cwd)).join(', ')}. The backup copies are still in ${display(last.dir, ctx)}; fix the problem and run \`npx mcp-same-page restore --yes\` again.`
      );
      return 1;
    }
  }
  markBackup(last, 'restored');
  if (refused) {
    err(
      `Restored, except ${refused} file${refused === 1 ? '' : 's'} that mcp-same-page won't touch any more (see above). ` +
        `The backup copies are in ${display(last.dir + '-restored', ctx)}.`
    );
    return 1;
  }
  if (skipped) {
    err(`Restored, except ${skipped} file${skipped === 1 ? '' : 's'} changed since mcp-same-page wrote ${skipped === 1 ? 'it' : 'them'}. The backup copies are in ${display(last.dir + '-restored', ctx)}.`);
    return 1;
  }
  out('Restored.');
  return 0;
}

/**
 * The sync symlink rule, applied again at restore time: the file may have been
 * swapped for a symlink since mcp-same-page wrote it (a git pull can do that). A
 * project file that now leads outside the project or to nothing is refused, and
 * so is any file that now leads somewhere other than where mcp-same-page wrote, so
 * restore never writes, or deletes, the target of a link it didn't write through.
 */
function restoreRule(e, ctx) {
  const scope = e.scope ?? 'user';
  const rule = symlinkRule(e.file, scope, e.projectDir ?? path.dirname(e.file), ctx.home);
  if (rule.error) return { refused: rule.error, via: rule.via };
  if (e.real && rule.real !== e.real) {
    return { refused: `now leads to ${showReal(rule.real, ctx)}, not to ${showReal(e.real, ctx)} where mcp-same-page wrote it`, via: rule.via };
  }
  // no record of where it was written (an older backup): at least never remove through a link
  if (!e.real && !e.existed && rule.via) return { refused: 'is now a symlink, and mcp-same-page only removes files it created', via: rule.via };
  return { via: rule.via };
}

/** "\u0067hp_" -> "ghp_", leaving escaped quotes, backslashes and control characters as they are. */
function decodeUnicodeEscapes(line) {
  return line.replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => {
    const c = parseInt(h, 16);
    return c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0x7f && c < 0xa0) ? m : String.fromCharCode(c);
  });
}
