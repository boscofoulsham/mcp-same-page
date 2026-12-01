// Build an mcp.yml from a client's existing config file.
import YAML from 'yaml';
import { getClient, CLIENTS } from './clients/index.js';
import { readClientServers } from './plan.js';
import { findSecrets } from './secrets.js';
import { isPlainObject } from './model.js';

function envName(server, key) {
  return `${server}_${key}`
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function getAt(obj, p) {
  return p.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setAt(obj, p, v) {
  const parent = getAt(obj, p.slice(0, -1));
  parent[p[p.length - 1]] = v;
}

/** Replace literal secrets with ${VAR} references. Returns [{ server, variable, where }]. */
export function extractSecrets(name, server, used) {
  const moved = [];
  const pickVar = (base) => {
    let v = base;
    for (let n = 2; used.has(v); n++) v = `${base}_${n}`;
    used.add(v);
    return v;
  };
  for (const hit of findSecrets(server)) {
    const p = hit.path;
    const value = getAt(server, p);
    const parentKey = p[p.length - 2];
    const key = p[p.length - 1];
    let replacement;
    let variable;
    if (parentKey === 'env' && typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      variable = used.has(key) ? pickVar(envName(name, key)) : (used.add(key), key);
      replacement = `\${${variable}}`;
    } else if (parentKey === 'args' || typeof key === 'number') {
      const eq = /^(--?[A-Za-z0-9_-]+=)(.*)$/.exec(value);
      variable = pickVar(envName(name, hit.key || 'secret'));
      replacement = eq ? `${eq[1]}\${${variable}}` : `\${${variable}}`;
    } else if (/^[a-z]+:\/\//i.test(value)) {
      const u = new URL(value);
      let out = value;
      for (const [k, v] of u.searchParams) {
        if (v.length >= 8) {
          variable = pickVar(envName(name, k));
          out = out.replace(`${k}=${encodeURIComponent(v)}`, `${k}=\${${variable}}`).replace(`${k}=${v}`, `${k}=\${${variable}}`);
        }
      }
      replacement = out;
    } else {
      const pre = /^((?:bearer|token|basic)\s+)(.*)$/i.exec(value);
      const base = String(key).toLowerCase() === 'authorization' ? 'TOKEN' : String(key);
      variable = pickVar(envName(name, base));
      replacement = pre ? `${pre[1]}\${${variable}}` : `\${${variable}}`;
    }
    setAt(server, p, replacement);
    moved.push({ server: name, variable, where: p.join('.') });
  }
  return moved;
}

/** Turn a canonical server (from fromNative) into the shape written to mcp.yml. */
function toYamlServer(c, clientId) {
  const out = {};
  if (c.type === 'sse') out.type = 'sse';
  for (const k of ['command', 'args', 'env', 'cwd', 'url', 'headers']) {
    const v = c[k];
    if (v === undefined) continue;
    if (Array.isArray(v) && !v.length) continue;
    if (isPlainObject(v) && !Object.keys(v).length) continue;
    out[k] = v;
  }
  if (c.enabled === false) out.enabled = false;
  if (c.native && Object.keys(c.native).length) out.overrides = { [clientId]: { native: c.native } };
  return out;
}

export function importFrom(clientId, { scope, ctx, keepSecrets = false, projectDir }) {
  const client = getClient(clientId);
  if (!client) throw new Error(`unknown client "${clientId}". Supported: ${CLIENTS.map((c) => c.id).join(', ')}`);
  const pathFn = client.paths[scope];
  if (!pathFn) throw new Error(`${client.name} has no ${scope}-level config file`);
  const file = pathFn({ ...ctx, projectDir });
  const { text, servers } = readClientServers(client, file);
  if (text === null) throw new Error(`${file} does not exist`);
  const out = {};
  const warnings = [];
  const moved = [];
  const used = new Set();
  for (const [name, native] of Object.entries(servers)) {
    if (!isPlainObject(native)) continue;
    const c = client.fromNative(native);
    if (!c) {
      warnings.push(`${name}: no command or url (an extension-provided server?); skipped`);
      continue;
    }
    const y = toYamlServer(c, client.id);
    if (!keepSecrets) moved.push(...extractSecrets(name, y, used));
    out[name] = y;
  }
  if (keepSecrets) {
    for (const [name, y] of Object.entries(out)) {
      for (const hit of findSecrets(y)) warnings.push(`${name}: ${hit.path.join('.')} looks like a secret and was kept as-is (--keep-secrets)`);
    }
  }
  const detected = CLIENTS.filter((c) => c.paths[scope] && c.detect({ ...ctx, projectDir })).map((c) => c.id);
  const clients = [...new Set([client.id, ...detected])];
  return { file, servers: out, clients, moved, warnings };
}

export function renderYaml({ scope, clients, servers }, sourceFile) {
  const doc = new YAML.Document({ scope, clients, servers });
  doc.commentBefore =
    ' MCP servers, defined once. Run `npx mcp-sync` to see the changes for each client,\n' +
    ' then `npx mcp-sync --yes` to write them.\n' +
    (sourceFile ? ` Imported from ${sourceFile}\n` : '') +
    ' Reference secrets as ${ENV_VAR}; never paste tokens into this file.';
  const clientsNode = doc.get('clients', true);
  if (clientsNode) clientsNode.flow = true;
  const serversNode = doc.get('servers', true);
  for (const item of serversNode?.items ?? []) {
    const args = item.value?.get?.('args', true);
    if (args) args.flow = true;
  }
  return doc.toString({ lineWidth: 0 });
}
