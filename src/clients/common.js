import path from 'node:path';
import fs from 'node:fs';
import { renderRefs, RefError, toCanonical } from '../refs.js';
import { Skip, isPlainObject } from '../model.js';

/**
 * Render every string in v for a client's reference style. When the client
 * can't express a reference, renderRefs resolves it from the environment
 * (user scope only) or throws; both outcomes are reported through ctx.
 */
export function renderValue(v, style, ctx, field) {
  try {
    if (typeof v === 'string') {
      const r = renderRefs(v, style, ctx);
      for (const n of r.resolved) ctx.resolved.add(n);
      return r.value;
    }
  } catch (e) {
    if (e instanceof RefError) throw new Skip(`${field}: ${e.message}`);
    throw e;
  }
  if (Array.isArray(v)) return v.map((x, i) => renderValue(x, style, ctx, `${field}[${i}]`));
  if (isPlainObject(v)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = renderValue(x, style, ctx, `${field}.${k}`);
    return out;
  }
  return v;
}

/** Inverse of renderValue for import: client syntax -> ${NAME}. */
export function canonValue(v, style) {
  if (typeof v === 'string') return toCanonical(v, style);
  if (Array.isArray(v)) return v.map((x) => canonValue(x, style));
  if (isPlainObject(v)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = canonValue(x, style);
    return out;
  }
  return v;
}

export function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

export function rest(obj, keys) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (!keys.includes(k)) out[k] = v;
  return out;
}

export function xdgConfig(ctx) {
  return ctx.env.XDG_CONFIG_HOME && ctx.platform === 'linux' ? ctx.env.XDG_CONFIG_HOME : path.join(ctx.home, '.config');
}

export function appData(ctx) {
  return ctx.env.APPDATA || path.join(ctx.home, 'AppData', 'Roaming');
}

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/** First path in the list that exists, else the first one. */
export function firstExisting(paths) {
  return paths.find(exists) ?? paths[0];
}

export function warnDropped(server, keys, clientName, ctx) {
  for (const k of keys) {
    if (server[k] !== undefined) ctx.warn(`${clientName} has no "${k}" field; dropped it`);
  }
}
