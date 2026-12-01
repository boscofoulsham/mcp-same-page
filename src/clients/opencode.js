// opencode
// Docs: https://opencode.ai/docs/mcp-servers/
//       https://opencode.ai/docs/config/
//   - user scope:    ~/.config/opencode/opencode.json(c)
//   - project scope: opencode.json(c) in the project root (or .opencode/opencode.json(c))
//   - servers live under "mcp": { "servers": { ... } } ("V2 does not place server
//     names directly under mcp"; the older mcp.<name> shape is still read on import)
//   - local:  { type: "local", command: [cmd, ...args], environment, cwd, disabled }
//   - remote: { type: "remote", url, headers, disabled }  (Streamable HTTP only)
//   - substitution: {env:NAME}
import path from 'node:path';
import { renderValue, canonValue, rest, exists, firstExisting, xdgConfig } from './common.js';
import { compact, Skip, isPlainObject } from '../model.js';

const KEYS = ['type', 'command', 'environment', 'cwd', 'url', 'headers', 'disabled', 'enabled'];

function userDir(ctx) {
  return path.join(xdgConfig(ctx), 'opencode');
}

export default {
  id: 'opencode',
  name: 'opencode',
  docs: 'https://opencode.ai/docs/mcp-servers/',
  format: 'json',
  container: ['mcp', 'servers'],
  refStyle: 'opencode',
  transports: ['stdio', 'http'],
  newFile: () => ({ $schema: 'https://opencode.ai/config.json' }),
  paths: {
    project: (ctx) =>
      firstExisting([
        path.join(ctx.projectDir, 'opencode.json'),
        path.join(ctx.projectDir, 'opencode.jsonc'),
        path.join(ctx.projectDir, '.opencode', 'opencode.json'),
        path.join(ctx.projectDir, '.opencode', 'opencode.jsonc'),
      ]),
    user: (ctx) => firstExisting([path.join(userDir(ctx), 'opencode.json'), path.join(userDir(ctx), 'opencode.jsonc')]),
  },
  detect: (ctx) => exists(userDir(ctx)),

  /** Read servers from both the V2 (mcp.servers) and older (mcp.<name>) shapes. */
  readServers(doc) {
    const mcp = doc?.mcp;
    if (!isPlainObject(mcp)) return {};
    const out = {};
    for (const [k, v] of Object.entries(mcp)) {
      if (k !== 'servers' && isPlainObject(v) && (v.type === 'local' || v.type === 'remote')) out[k] = v;
    }
    return { ...out, ...(isPlainObject(mcp.servers) ? mcp.servers : {}) };
  },

  /** When writing a server, also drop an old-style mcp.<name> entry so it isn't defined twice. */
  extraRemovals(doc, name) {
    const v = doc?.mcp?.[name];
    return name !== 'servers' && isPlainObject(v) && (v.type === 'local' || v.type === 'remote') ? [['mcp', name]] : [];
  },

  toNative(s, ctx) {
    const r = (v, f) => renderValue(v, 'opencode', ctx, f);
    let out;
    if (s.type === 'sse') throw new Skip('opencode remote servers use Streamable HTTP; SSE is not supported');
    if (s.type === 'stdio') {
      out = { type: 'local', command: r([s.command, ...(s.args || [])], 'command'), environment: r(s.env, 'env'), cwd: r(s.cwd, 'cwd') };
    } else {
      out = { type: 'remote', url: r(s.url, 'url'), headers: r(s.headers, 'headers') };
    }
    if (!s.enabled) out.disabled = true;
    return compact({ ...out, ...s.native });
  },

  fromNative(n) {
    const c = {};
    if (n.type === 'remote' || (n.url && !n.command)) {
      Object.assign(c, { type: 'http', url: n.url, headers: n.headers });
    } else {
      const cmd = Array.isArray(n.command) ? n.command : [n.command];
      Object.assign(c, { type: 'stdio', command: cmd[0], args: cmd.length > 1 ? cmd.slice(1) : undefined, env: n.environment, cwd: n.cwd });
    }
    if (n.disabled === true || n.enabled === false) c.enabled = false;
    return { ...canonValue(compact(c), 'opencode'), native: rest(n, KEYS) };
  },
};
