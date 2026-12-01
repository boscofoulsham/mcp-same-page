// Work out, for each client, what its config file should contain and what
// would change. Nothing here writes to disk.
import fs from 'node:fs';
import { CLIENTS, getClient } from './clients/index.js';
import { serverForClient, sameServer, Skip, ConfigError } from './model.js';
import { findSecrets, formatPath, secretFragments } from './secrets.js';
import { isReadOnly, realTarget, realLocation, isInside } from './backup.js';
import path from 'node:path';
import { parseJson, editJson, getPath } from './jsonfile.js';
import { parseToml, editToml } from './tomlfile.js';

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export function readClientServers(client, file) {
  const text = readText(file);
  if (text === null) return { text: null, doc: {}, servers: {} };
  const doc = client.format === 'toml' ? parseToml(text, file) : parseJson(text, file);
  const servers = client.readServers ? client.readServers(doc) : getPath(doc, client.container) ?? {};
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`${file}: "${client.container.join('.')}" should be an object but isn't; fix it by hand before syncing`);
  }
  return { text, doc, servers };
}

/** Which clients to sync: --only, else mcp.yml `clients:`, else the ones installed here. */
export function selectClients(cfg, opts, ctx) {
  if (opts.only) return opts.only.map(getClient);
  if (cfg.clients) return cfg.clients.map(getClient);
  return CLIENTS.filter((c) => c.paths[cfg.scope] && c.detect(ctx));
}

/**
 * Returns { scope, clients: [ClientPlan], secretIssues, errors }
 * ClientPlan: { client, file, exists, status, before, after, changes[], skipped[], warnings[], extras[], error }
 */
export function buildPlan(cfg, opts, baseCtx) {
  const ctx = { ...baseCtx, projectDir: cfg.projectDir };
  const scope = opts.scope ?? cfg.scope;
  const scfg = { ...cfg, scope };
  // values never echoed to the terminal: literal secrets and resolved env values
  const result = { scope, clients: [], secretIssues: [], errors: [], redact: new Set() };
  for (const v of secretFragments(cfg.servers)) result.redact.add(v);

  // secrets: checked once per server, against everything that could be written
  const secretServers = new Set();
  for (const [name, raw] of Object.entries(cfg.servers)) {
    for (const hit of findSecrets(raw)) {
      const where = `servers.${name}.${formatPath(hit.path)}`;
      result.secretIssues.push({ server: name, where });
      secretServers.add(name);
    }
  }
  const blockSecrets = scope === 'project' && !opts.allowSecrets;
  if (blockSecrets && secretServers.size) {
    result.errors.push(
      `literal secret${result.secretIssues.length > 1 ? 's' : ''} in ${cfg.file}: ` +
        result.secretIssues.map((s) => s.where).join(', ') +
        '. Project files are often committed, so mcp-sync will not write these. Use ${ENV_VAR} references instead (or pass --allow-secrets).'
    );
  }

  // config mistakes (typos, enabled: "false") stop everything before any client is looked at
  const selected = selectClients(scfg, opts, ctx);
  const configErrors = new Set();
  for (const client of selected) {
    for (const [name, raw] of Object.entries(cfg.servers)) {
      try {
        serverForClient(name, raw, client.id);
      } catch (e) {
        if (e instanceof ConfigError) configErrors.add(e.message);
        else throw e;
      }
    }
  }
  if (configErrors.size) {
    result.configErrors = [...configErrors];
    result.errors.push(...configErrors);
    return result;
  }

  for (const client of selected) {
    const cp = { client, changes: [], skipped: [], warnings: [], extras: [], resolved: [] };
    result.clients.push(cp);
    const pathFn = client.paths[scope];
    if (!pathFn) {
      cp.status = 'no-scope';
      cp.note = `${client.name} has no ${scope}-level config file`;
      continue;
    }
    cp.file = pathFn(ctx);
    // symlinks: user files often point into a dotfiles repo (fine, written through);
    // a project file pointing outside the project, or at nothing, is refused
    // (compared against the real path of the project / home folder, since that folder
    // itself may sit behind a symlink, like /var -> /private/var on macOS)
    const loc = realLocation(cp.file);
    const base = scope === 'project' ? cfg.projectDir : ctx.home;
    const rel = path.relative(base, cp.file);
    const plain = rel.startsWith('..') || path.isAbsolute(rel)
      ? path.join(realLocation(path.dirname(cp.file)).real, path.basename(cp.file))
      : path.join(realLocation(base).real, rel);
    if (loc.real !== plain || loc.dangling) cp.via = loc.real;
    if (scope === 'project' && cp.via) {
      const root = realLocation(cfg.projectDir).real;
      let why = null;
      if (loc.dangling) why = `is a broken symlink to ${loc.real}; mcp-sync won't create a file through it`;
      else if (!isInside(loc.real, root)) why = `is a symlink to ${loc.real}, outside the project; mcp-sync won't write through it in project scope`;
      if (why) {
        cp.status = 'error';
        cp.error = why;
        result.errors.push(`${client.id}: ${cp.file} ${why}`);
        continue;
      }
    }
    let current;
    try {
      current = readClientServers(client, cp.file);
    } catch (e) {
      cp.status = 'error';
      cp.error = e.message;
      result.errors.push(`${client.id}: ${e.message}`);
      continue;
    }
    cp.exists = current.text !== null;
    cp.before = current.text ?? '';
    // never echo secrets that are already sitting in the client file
    for (const v of secretFragments(current.servers)) result.redact.add(v);
    // (every diff line is also masked on output, so the rest of a big file is covered too)

    const sets = {};
    const removes = [];
    const managed = new Set();
    for (const [name, raw] of Object.entries(cfg.servers)) {
      let s;
      try {
        s = serverForClient(name, raw, client.id);
      } catch (e) {
        if (e instanceof ConfigError) {
          result.errors.push(e.message);
          continue;
        }
        throw e;
      }
      if (!s) continue;
      managed.add(name);
      if (!s.enabled && !client.canDisable) {
        if (Object.hasOwn(current.servers, name)) {
          removes.push(name);
          cp.changes.push({ name, kind: 'removed', why: 'disabled in mcp.yml' });
        }
        continue;
      }
      const sctx = {
        ...ctx,
        scope,
        allowResolve: scope === 'user',
        resolved: new Set(),
        warn: (m) => cp.warnings.push(`${name}: ${m}`),
      };
      let native;
      try {
        native = client.toNative(s, sctx);
      } catch (e) {
        if (e instanceof Skip) {
          cp.skipped.push({ name, reason: e.message });
          continue;
        }
        throw e;
      }
      if (sctx.resolved.size) {
        cp.resolved.push({ name, vars: [...sctx.resolved] });
        for (const v of sctx.resolved) if ((ctx.env[v] ?? '').length >= 4) result.redact.add(ctx.env[v]);
      }
      sets[name] = native;
      const raw0 = Object.hasOwn(current.servers, name) ? current.servers[name] : undefined;
      const cur = raw0 !== undefined && client.normalizeCurrent ? client.normalizeCurrent(raw0) : raw0;
      if (cur === undefined) cp.changes.push({ name, kind: 'added' });
      else if (!sameServer(cur, native)) {
        cp.changes.push({ name, kind: 'changed' });
        const dropped = cur && typeof cur === 'object' ? Object.keys(cur).filter((k) => native[k] === undefined) : [];
        if (dropped.length) {
          cp.warnings.push(`${name}: drops ${dropped.join(', ')} (not in mcp.yml; keep them with overrides.${client.id}.native)`);
        }
      }
      else if (client.extraRemovals?.(current.doc, name).length) cp.changes.push({ name, kind: 'changed', why: 'moved to the current format' });
    }
    for (const name of Object.keys(current.servers)) {
      if (managed.has(name)) continue;
      if (Object.hasOwn(cfg.servers, name)) continue; // in mcp.yml but not for this client: leave it
      if (opts.prune) {
        removes.push(name);
        cp.changes.push({ name, kind: 'removed', why: '--prune' });
      } else {
        cp.extras.push(name);
      }
    }

    if (!cp.changes.length) {
      cp.status = 'in-sync';
      cp.after = cp.before;
      cp.count = Object.keys(sets).length;
      continue;
    }
    try {
      if (client.format === 'toml') {
        const changedSets = Object.fromEntries(cp.changes.filter((c) => c.kind !== 'removed').map((c) => [c.name, sets[c.name]]));
        cp.after = editToml(cp.before, changedSets, removes, cp.file);
      } else {
        const setOps = cp.changes.filter((c) => c.kind !== 'removed').map((c) => [[...client.container, c.name], sets[c.name]]);
        const removeOps = removes.map((n) => [...client.container, n]);
        for (const c of cp.changes) if (c.kind !== 'removed') removeOps.push(...(client.extraRemovals?.(current.doc, c.name) ?? []));
        // opencode keeps old-style entries directly under "mcp"
        if (client.id === 'opencode') {
          for (const n of removes) if (current.doc?.mcp?.[n] && !current.doc?.mcp?.servers?.[n]) removeOps.push(['mcp', n]);
        }
        cp.after = editJson(cp.before, setOps, removeOps, client.newFile ? client.newFile() : {}, cp.file);
      }
      cp.status = cp.exists ? 'changed' : 'create';
      cp.count = Object.keys(sets).length;
      if (cp.exists && isReadOnly(realTarget(cp.file)) && !opts.force) {
        cp.status = 'error';
        cp.error = 'file is read-only, so it was left alone (chmod u+w to allow it, or pass --force)';
        result.errors.push(`${client.id}: ${cp.file} is read-only. chmod u+w it or pass --force.`);
      }
    } catch (e) {
      cp.status = 'error';
      cp.error = e.message;
      result.errors.push(`${client.id}: ${e.message}`);
    }
  }
  return result;
}
