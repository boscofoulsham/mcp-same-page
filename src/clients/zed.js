// Zed
// Docs: https://zed.dev/docs/ai/mcp
//       https://zed.dev/docs/configuring-zed (settings file locations)
//   - user settings: ~/.config/zed/settings.json on macOS and Linux
//     ($XDG_CONFIG_HOME/zed/settings.json on Linux when set), %APPDATA%\Zed\settings.json on Windows
//   - "context_servers": { name: { command, args, env } }  local
//                        { name: { url, headers } }       remote
//   - settings.json is JSON with comments; only context_servers.<name> is edited
//   - Project .zed/settings.json exists, but the docs don't say context_servers
//     is honoured there, so mcp-same-page only writes the user file.
//   - No ${VAR} expansion is documented: references are resolved at write time.
import path from 'node:path';
import { renderValue, canonValue, pick, rest, exists, xdgConfig, appData, warnDropped } from './common.js';
import { compact, Skip, isPlainObject } from '../model.js';

const KEYS = ['command', 'args', 'env', 'url', 'headers'];

function settingsPath(ctx) {
  if (ctx.platform === 'win32') return path.join(appData(ctx), 'Zed', 'settings.json');
  return path.join(xdgConfig(ctx), 'zed', 'settings.json');
}

export default {
  id: 'zed',
  name: 'Zed',
  docs: 'https://zed.dev/docs/ai/mcp',
  format: 'json',
  container: ['context_servers'],
  refStyle: 'none',
  transports: ['stdio', 'http'],
  paths: {
    project: null,
    user: settingsPath,
  },
  detect: (ctx) => exists(path.dirname(settingsPath(ctx))),

  toNative(s, ctx) {
    const r = (v, f) => renderValue(v, 'none', ctx, f);
    if (s.type === 'sse') throw new Skip("Zed's docs only describe Streamable HTTP remote servers, not SSE");
    warnDropped(s, ['cwd'], 'Zed', ctx);
    if (s.type === 'stdio') {
      return compact({ command: r(s.command, 'command'), args: r(s.args ?? [], 'args'), env: r(s.env, 'env'), ...s.native });
    }
    return compact({ url: r(s.url, 'url'), headers: r(s.headers, 'headers'), ...s.native });
  },

  fromNative(n) {
    // older Zed releases nested the command: { source: "custom", command: { path, args, env } }
    if (isPlainObject(n.command)) {
      const { path: p, args, env } = n.command;
      return { type: 'stdio', command: p, args, env, native: rest(n, ['command', 'source']) };
    }
    if (n.command === undefined && n.url === undefined) return null; // extension-provided server
    const c = canonValue(pick(n, KEYS), 'none');
    c.type = c.url ? 'http' : 'stdio';
    if (Array.isArray(c.args) && c.args.length === 0) delete c.args;
    return { ...c, native: rest(n, [...KEYS, 'source']) };
  },
};
