// Build an mcp.yml from a client's existing config file.
import YAML from 'yaml';
import { getClient, CLIENTS } from './clients/index.js';
import { readClientServers } from './plan.js';
import { findSecrets, looksLikeSecret } from './secrets.js';
import { parseRefs } from './refs.js';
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

/**
 * Replace one secret-looking string with a version that uses ${VAR}
 * references. Returns { value, vars }. Falls back to swapping the whole
 * string for one variable when the secret can't be cut out cleanly.
 */
function replaceSecret(value, name, key, parentKey, pickVar) {
  const whole = (base) => {
    const v = pickVar(envName(name, base));
    return { value: `\${${v}}`, vars: [v] };
  };
  // ${TOKEN:-<secret>}: drop the default, keep the reference
  const parts = parseRefs(value);
  if (parts.some((p) => p.ref && p.def && looksLikeSecret(p.def, key))) {
    const out = parts.map((p) => (p.text !== undefined ? p.text : `\${${p.ref}}`)).join('');
    return { value: out, vars: parts.filter((p) => p.ref).map((p) => p.ref) };
  }
  if (parentKey === 'env' && typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    const v = pickVar(key, true);
    return { value: `\${${v}}`, vars: [v] };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    // query-string secrets can be cut out one by one; tokens in the path or a
    // user:password@ part can't, so the whole URL becomes ${NAME_URL}
    try {
      const u = new URL(value);
      if (!u.password && !u.username) {
        let out = value;
        const vars = [];
        for (const [k, v] of u.searchParams) {
          if (!looksLikeSecret(`${k}=${v}`) && !looksLikeSecret(v, k)) continue;
          const variable = pickVar(envName(name, k));
          const before = out;
          out = out.replace(`${k}=${encodeURIComponent(v)}`, `${k}=\${${variable}}`);
          if (out === before) out = out.replace(`${k}=${v}`, `${k}=\${${variable}}`);
          vars.push(variable);
        }
        if (vars.length && !looksLikeSecret(out, key)) return { value: out, vars };
      }
    } catch {
      /* fall through */
    }
    return whole('URL');
  }
  const eq = /^(--?[A-Za-z0-9_-]+=)(.*)$/.exec(value);
  if (eq) {
    const v = pickVar(envName(name, eq[1].replace(/^-+|=$/g, '')));
    return { value: `${eq[1]}\${${v}}`, vars: [v] };
  }
  // "Authorization: Bearer x", "X-Api-Key: x", "Bearer x"
  const pre = /^((?:[A-Za-z][A-Za-z0-9_-]+\s*:\s*)?(?:(?:bearer|token|basic)\s+)?)(\S+)$/i.exec(value);
  if (pre && pre[1]) {
    const header = /^([A-Za-z][A-Za-z0-9_-]+)\s*:/.exec(pre[1]);
    const base = header && header[1].toLowerCase() !== 'authorization' ? header[1] : 'TOKEN';
    const v = pickVar(envName(name, String(key).toLowerCase() === 'authorization' ? 'TOKEN' : base));
    return { value: `${pre[1]}\${${v}}`, vars: [v] };
  }
  const base = typeof key === 'number' || key === undefined ? 'SECRET' : String(key).toLowerCase() === 'authorization' ? 'TOKEN' : String(key);
  return whole(base);
}

/** Replace literal secrets with ${VAR} references. Returns [{ server, variable, where }]. */
export function extractSecrets(name, server, used) {
  const moved = [];
  // a free variable name; an env key keeps its own name when it can
  const pickVar = (base, exact = false) => {
    let v = base;
    if (used.has(v)) {
      const stem = exact ? envName(name, base) : base;
      v = stem;
      for (let n = 2; used.has(v); n++) v = `${stem}_${n}`;
    }
    used.add(v);
    return v;
  };
  for (let pass = 0; pass < 3; pass++) {
    const hits = findSecrets(server);
    if (!hits.length) break;
    for (const hit of hits) {
      const p = hit.path;
      const value = getAt(server, p);
      const parentKey = p[p.length - 2];
      const key = typeof p[p.length - 1] === 'number' ? hit.key : p[p.length - 1];
      let r;
      if (pass === 0) r = replaceSecret(value, name, key, parentKey, pickVar);
      else {
        // still flagged after the first pass: replace the whole value
        const v = pickVar(envName(name, 'SECRET'));
        r = { value: `\${${v}}`, vars: [v] };
      }
      setAt(server, p, r.value);
      for (const variable of r.vars) moved.push({ server: name, variable, where: p.join('.') });
    }
  }
  if (findSecrets(server).length) {
    throw new Error(`couldn't move every secret out of server "${name}"; edit the source config by hand first. mcp.yml was not written.`);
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
    ' MCP servers, defined once. Run `npx mcp-same-page` to see the changes for each client,\n' +
    ' then `npx mcp-same-page --yes` to write them.\n' +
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
