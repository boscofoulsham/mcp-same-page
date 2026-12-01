import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ConfigError, isPlainObject } from './model.js';
import { getClient } from './clients/index.js';

export const CONFIG_NAMES = ['mcp.yml', 'mcp.yaml'];

export function userConfigPath(ctx) {
  return path.join(ctx.home, '.config', 'mcp-same-page', 'mcp.yml');
}

/** Work out which mcp.yml to use. */
export function findConfig(opts, ctx) {
  if (opts.config) return path.resolve(ctx.cwd, opts.config);
  if (opts.user) return userConfigPath(ctx);
  for (const n of CONFIG_NAMES) {
    const p = path.join(ctx.cwd, n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function loadConfig(file, ctx) {
  let text;
  try {
    if (!fs.statSync(file).isFile()) throw new Error('not a regular file');
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new ConfigError(`can't read ${file}`);
  }
  let doc;
  try {
    doc = YAML.parse(text) ?? {};
  } catch (e) {
    throw new ConfigError(`${file}: ${e.message.split('\n')[0]}`);
  }
  if (!isPlainObject(doc)) throw new ConfigError(`${file}: expected a map at the top level`);
  for (const k of Object.keys(doc)) {
    if (!['scope', 'clients', 'servers'].includes(k)) throw new ConfigError(`${file}: unknown top-level key "${k}" (expected scope, clients, servers)`);
  }
  const isUserFile = path.resolve(file) === path.resolve(userConfigPath(ctx));
  const scope = doc.scope ?? (isUserFile ? 'user' : 'project');
  if (!['project', 'user'].includes(scope)) throw new ConfigError(`${file}: scope must be "project" or "user"`);
  let clients = null;
  if (doc.clients !== undefined) {
    if (!Array.isArray(doc.clients)) throw new ConfigError(`${file}: clients must be a list`);
    for (const c of doc.clients) {
      if (!getClient(c)) throw new ConfigError(`${file}: unknown client "${c}"`);
    }
    clients = doc.clients;
  }
  const servers = doc.servers ?? {};
  if (!isPlainObject(servers)) throw new ConfigError(`${file}: servers must be a map of name -> server`);
  for (const [name, def] of Object.entries(servers)) {
    if (!name.trim() || ['__proto__', 'constructor', 'prototype'].includes(name)) {
      throw new ConfigError(`${file}: "${name}" can't be used as a server name`);
    }
    if (!isPlainObject(def)) throw new ConfigError(`${file}: servers.${name} must be a map`);
    for (const id of Object.keys(def.overrides ?? {})) {
      if (!getClient(id)) throw new ConfigError(`${file}: servers.${name}.overrides: unknown client "${id}"`);
    }
  }
  return { file, projectDir: path.dirname(path.resolve(file)), scope, clients, servers };
}
