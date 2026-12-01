// Claude Desktop
// Docs: https://modelcontextprotocol.io/docs/develop/connect-local-servers
//   - macOS:   ~/Library/Application Support/Claude/claude_desktop_config.json
//   - Windows: %APPDATA%\Claude\claude_desktop_config.json
//   - Linux:   ~/.config/Claude/claude_desktop_config.json
//   - "mcpServers": { name: { command, args, env } }  (local stdio servers only;
//     remote servers are added in the app as connectors, not in this file)
//   - No ${VAR} expansion is documented, so references are resolved from your
//     environment when mcp-same-page writes the file (user scope only).
import path from 'node:path';
import { renderValue, canonValue, pick, rest, exists, appData, warnDropped } from './common.js';
import { compact, Skip } from '../model.js';

const KEYS = ['command', 'args', 'env'];

function configPath(ctx) {
  if (ctx.platform === 'darwin') return path.join(ctx.home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (ctx.platform === 'win32') return path.join(appData(ctx), 'Claude', 'claude_desktop_config.json');
  return path.join(ctx.home, '.config', 'Claude', 'claude_desktop_config.json');
}

export default {
  id: 'claude-desktop',
  name: 'Claude Desktop',
  docs: 'https://modelcontextprotocol.io/docs/develop/connect-local-servers',
  format: 'json',
  container: ['mcpServers'],
  refStyle: 'none',
  transports: ['stdio'],
  paths: {
    project: null,
    user: configPath,
  },
  detect: (ctx) => exists(path.dirname(configPath(ctx))),

  toNative(s, ctx) {
    if (s.type !== 'stdio') {
      throw new Skip('Claude Desktop only reads local (stdio) servers from its config file; add remote servers in the app under Connectors');
    }
    warnDropped(s, ['cwd'], 'Claude Desktop', ctx);
    const r = (v, f) => renderValue(v, 'none', ctx, f);
    return compact({ command: r(s.command, 'command'), args: r(s.args, 'args'), env: r(s.env, 'env'), ...s.native });
  },

  fromNative(n) {
    return { ...canonValue(pick(n, KEYS), 'none'), type: 'stdio', native: rest(n, [...KEYS, 'type']) };
  },
};
