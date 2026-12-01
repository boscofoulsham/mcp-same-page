// Codex (CLI, IDE extension and desktop app share this file)
// Docs: https://learn.chatgpt.com/docs/extend/mcp   (developers.openai.com/codex/mcp redirects here)
//       https://learn.chatgpt.com/docs/config-file/config-basic
//   - user scope:    $CODEX_HOME/config.toml (default ~/.codex/config.toml)
//   - project scope: .codex/config.toml (loaded for trusted projects only)
//   - one [mcp_servers.<name>] table per server
//   - stdio: command, args, env (table), env_vars (names to forward), cwd
//   - Streamable HTTP: url, bearer_token_env_var, http_headers, env_http_headers
//   - enabled = false disables a server without deleting it
//   - No SSE transport and no ${VAR} interpolation. References are mapped onto
//     env_vars / bearer_token_env_var / env_http_headers where they fit, and
//     resolved from your environment otherwise (user scope only).
import path from 'node:path';
import { renderValue, pick, rest, exists } from './common.js';
import { compact, Skip } from '../model.js';
import { soleRef, hasRefs } from '../refs.js';

const STDIO = ['command', 'args', 'env', 'env_vars', 'cwd'];
const HTTP = ['url', 'bearer_token_env_var', 'http_headers', 'env_http_headers'];

function codexHome(ctx) {
  return ctx.env.CODEX_HOME || path.join(ctx.home, '.codex');
}

export default {
  id: 'codex',
  name: 'Codex',
  docs: 'https://learn.chatgpt.com/docs/extend/mcp',
  format: 'toml',
  container: ['mcp_servers'],
  refStyle: 'codex',
  transports: ['stdio', 'http'],
  paths: {
    project: (ctx) => path.join(ctx.projectDir, '.codex', 'config.toml'),
    user: (ctx) => path.join(codexHome(ctx), 'config.toml'),
  },
  detect: (ctx) => exists(codexHome(ctx)),

  toNative(s, ctx) {
    const r = (v, f) => renderValue(v, 'none', ctx, f);
    const out = {};
    if (s.type === 'sse') throw new Skip('Codex supports stdio and Streamable HTTP servers, not SSE');
    if (s.type === 'stdio') {
      out.command = r(s.command, 'command');
      if (s.args) out.args = r(s.args, 'args');
      const env = {};
      const envVars = [];
      for (const [k, v] of Object.entries(s.env || {})) {
        if (soleRef(v) === k) envVars.push(k); // FOO: ${FOO} -> forward FOO
        else env[k] = r(v, `env.${k}`);
      }
      if (envVars.length) out.env_vars = envVars;
      if (s.cwd !== undefined) out.cwd = r(s.cwd, 'cwd');
      if (Object.keys(env).length) out.env = env;
    } else {
      out.url = r(s.url, 'url');
      const literal = {};
      const fromEnv = {};
      for (const [h, v] of Object.entries(s.headers || {})) {
        const bearer = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(v);
        if (h.toLowerCase() === 'authorization' && bearer && !out.bearer_token_env_var) out.bearer_token_env_var = bearer[1];
        else if (soleRef(v)) fromEnv[h] = soleRef(v);
        else if (!hasRefs(v)) literal[h] = v;
        else literal[h] = r(v, `headers.${h}`);
      }
      if (Object.keys(literal).length) out.http_headers = literal;
      if (Object.keys(fromEnv).length) out.env_http_headers = fromEnv;
    }
    const res = compact({ ...out, ...s.native });
    if (!s.enabled) res.enabled = false;
    return res;
  },

  fromNative(n) {
    const known = [...STDIO, ...HTTP, 'enabled'];
    const native = rest(n, known);
    const c = {};
    if (n.command !== undefined) {
      Object.assign(c, pick(n, ['command', 'args', 'cwd']));
      c.type = 'stdio';
      const env = { ...(n.env || {}) };
      const extraVars = [];
      for (const v of n.env_vars || []) {
        if (typeof v === 'string') env[v] = `\${${v}}`;
        else extraVars.push(v); // { name, source } entries stay Codex-only
      }
      if (extraVars.length) native.env_vars = extraVars;
      if (Object.keys(env).length) c.env = env;
    } else if (n.url !== undefined) {
      c.type = 'http';
      c.url = n.url;
      const headers = { ...(n.http_headers || {}) };
      for (const [h, v] of Object.entries(n.env_http_headers || {})) headers[h] = `\${${v}}`;
      if (n.bearer_token_env_var) headers.Authorization = `Bearer \${${n.bearer_token_env_var}}`;
      if (Object.keys(headers).length) c.headers = headers;
    }
    if (n.enabled === false) c.enabled = false;
    if (n.enabled === true) native.enabled = true; // keep an explicit `enabled = true` as written
    return { ...c, native };
  },
};
