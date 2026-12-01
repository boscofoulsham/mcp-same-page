// The canonical server shape used inside mcp-same-page:
//
//   { type: 'stdio' | 'http' | 'sse',
//     command, args[], env{}, cwd,        // stdio
//     url, headers{},                     // http / sse
//     enabled: boolean,
//     native: {} }                        // extra client-specific keys, copied as-is
//
// mcp.yml may also carry `clients: [...]` (which clients get the server) and
// `overrides: { <client>: {...} | false }` per server.

export class Skip extends Error {}

export class ConfigError extends Error {}

const STDIO_KEYS = ['command', 'args', 'env', 'cwd'];
const REMOTE_KEYS = ['url', 'headers'];
const KNOWN = new Set(['type', 'transport', ...STDIO_KEYS, ...REMOTE_KEYS, 'enabled', 'native', 'clients', 'overrides']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function stringMap(v, where) {
  if (v === undefined || v === null) return undefined;
  if (!isPlainObject(v)) throw new ConfigError(`${where} must be a map of strings`);
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (val === null || val === undefined) continue;
    if (typeof val === 'object') throw new ConfigError(`${where}.${k} must be a string`);
    out[k] = String(val);
  }
  return out;
}

/** Validate and normalise one server definition (already merged with any override). */
export function normalizeServer(name, def, where = `servers.${name}`) {
  if (!isPlainObject(def)) throw new ConfigError(`${where} must be a map`);
  for (const k of Object.keys(def)) {
    if (!KNOWN.has(k)) {
      throw new ConfigError(
        `${where}: unknown key "${k}". Put client-specific keys under overrides.<client>.native`
      );
    }
  }
  let type = def.type ?? def.transport;
  if (type === 'streamable-http' || type === 'streamableHttp' || type === 'remote') type = 'http';
  if (type === 'local') type = 'stdio';
  if (!type) type = def.command ? 'stdio' : def.url ? 'http' : undefined;
  if (!['stdio', 'http', 'sse'].includes(type)) {
    throw new ConfigError(`${where}: needs either "command" (stdio) or "url" (http/sse); type must be stdio, http or sse`);
  }
  if (def.enabled !== undefined && typeof def.enabled !== 'boolean') {
    throw new ConfigError(`${where}.enabled must be true or false (without quotes)`);
  }
  const s = { type, enabled: def.enabled !== false };
  if (type === 'stdio') {
    if (typeof def.command !== 'string' || !def.command) throw new ConfigError(`${where}: stdio server needs a "command"`);
    s.command = def.command;
    if (def.args !== undefined) {
      if (!Array.isArray(def.args)) throw new ConfigError(`${where}.args must be a list`);
      s.args = def.args.map(String);
    }
    const env = stringMap(def.env, `${where}.env`);
    if (env && Object.keys(env).length) s.env = env;
    if (def.cwd !== undefined) s.cwd = String(def.cwd);
    for (const k of REMOTE_KEYS) {
      if (def[k] !== undefined) throw new ConfigError(`${where}: "${k}" is only for http/sse servers`);
    }
  } else {
    if (typeof def.url !== 'string' || !def.url) throw new ConfigError(`${where}: ${type} server needs a "url"`);
    s.url = def.url;
    const headers = stringMap(def.headers, `${where}.headers`);
    if (headers && Object.keys(headers).length) s.headers = headers;
    for (const k of STDIO_KEYS) {
      if (def[k] !== undefined) throw new ConfigError(`${where}: "${k}" is only for stdio servers`);
    }
  }
  if (def.native !== undefined) {
    if (!isPlainObject(def.native)) throw new ConfigError(`${where}.native must be a map`);
    if (Object.keys(def.native).length) s.native = def.native;
  }
  return s;
}

/**
 * Resolve the definition a given client should see: base + overrides[client].
 * Returns null when the server does not apply to that client.
 */
export function serverForClient(name, raw, clientId) {
  if (raw.clients !== undefined) {
    if (!Array.isArray(raw.clients)) throw new ConfigError(`servers.${name}.clients must be a list`);
    if (!raw.clients.includes(clientId)) return null;
  }
  const ov = raw.overrides?.[clientId];
  if (ov === false) return null;
  const { overrides, clients, ...base } = raw;
  let merged = base;
  if (ov !== undefined) {
    if (!isPlainObject(ov)) throw new ConfigError(`servers.${name}.overrides.${clientId} must be a map or false`);
    merged = { ...base };
    for (const [k, v] of Object.entries(ov)) {
      if (isPlainObject(v) && isPlainObject(merged[k])) merged[k] = { ...merged[k], ...v };
      else merged[k] = v;
    }
    // switching transport in an override drops the other transport's keys
    if (ov.url && !ov.command) {
      delete merged.command; delete merged.args; delete merged.env; delete merged.cwd;
      if (!ov.type && !ov.transport) { delete merged.type; delete merged.transport; }
    } else if (ov.command && !ov.url) {
      delete merged.url; delete merged.headers;
      if (!ov.type && !ov.transport) { delete merged.type; delete merged.transport; }
    }
  }
  return normalizeServer(name, merged, `servers.${name}${ov ? ` (with overrides.${clientId})` : ''}`);
}

export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
}

/** Compare two server entries, treating empty maps (e.g. "env": {}) as absent. */
export function sameServer(a, b) {
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (isPlainObject(v) || (v && typeof v === 'object' && Object.getPrototypeOf(v) === null)) {
      const out = {};
      for (const [k, x] of Object.entries(v)) {
        const y = strip(x);
        if (y === undefined) continue;
        if (y && typeof y === 'object' && !Array.isArray(y) && !Object.keys(y).length) continue;
        out[k] = y;
      }
      return out;
    }
    return v;
  };
  return deepEqual(strip(a), strip(b));
}

/** Drop undefined values and empty maps so written configs stay tidy. */
export function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && Object.keys(v).length === 0) continue;
    out[k] = v;
  }
  return out;
}

export { isPlainObject };
