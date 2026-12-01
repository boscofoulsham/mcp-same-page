// Environment variable references.
//
// mcp.yml uses one syntax: ${NAME} or ${NAME:-default}. Each client spells
// references differently (or not at all), so writers translate them here.
//
//   posix   -> ${NAME} / ${NAME:-default}   Claude Code, Gemini CLI, Copilot
//   vscode  -> ${env:NAME}                  Cursor, VS Code (no defaults)
//   opencode-> {env:NAME}                   opencode (no defaults)
//   none    -> no expansion                 Claude Desktop, Zed, Codex (Codex
//                                           has its own fields, see codex.js)

const REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

// Predefined variables that Cursor and VS Code expand themselves
// (https://cursor.com/docs/mcp "Config interpolation"). For those two clients
// they are passed through untouched instead of being treated as env vars.
export const EDITOR_VARS = new Set(['workspaceFolder', 'workspaceFolderBasename', 'userHome', 'pathSeparator']);

/** Split a string into literal text and env references. */
export function parseRefs(str) {
  const parts = [];
  let last = 0;
  for (const m of str.matchAll(REF_RE)) {
    if (m.index > last) parts.push({ text: str.slice(last, m.index) });
    parts.push({ ref: m[1], def: m[2] });
    last = m.index + m[0].length;
  }
  if (last < str.length) parts.push({ text: str.slice(last) });
  return parts;
}

export function hasRefs(str) {
  return typeof str === 'string' && parseRefs(str).some((p) => p.ref);
}

/** If the whole string is exactly one ${NAME} reference (no default), return NAME. */
export function soleRef(str) {
  if (typeof str !== 'string') return null;
  const parts = parseRefs(str);
  if (parts.length === 1 && parts[0].ref && parts[0].def === undefined) return parts[0].ref;
  return null;
}

/** Literal (non-reference) text of a string, for secret scanning. */
export function literalText(str) {
  return parseRefs(str)
    .filter((p) => p.text)
    .map((p) => p.text)
    .join('');
}

export class RefError extends Error {}

/**
 * Render a canonical string for a client.
 * style: 'posix' | 'vscode' | 'opencode' | 'none'
 * Returns { value, resolved: [names] } or throws RefError when it can't be
 * expressed and fallback is not allowed / the variable is unset.
 */
export function renderRefs(str, style, ctx) {
  if (typeof str !== 'string' || !hasRefs(str)) return { value: str, resolved: [] };
  let parts = parseRefs(str);
  if (style === 'vscode') {
    parts = parts.map((p) => (p.ref && EDITOR_VARS.has(p.ref) && p.def === undefined ? { text: `\${${p.ref}}` } : p));
    if (!parts.some((p) => p.ref)) return { value: parts.map((p) => p.text).join(''), resolved: [] };
  }
  const native = style !== 'none' && (style === 'posix' || parts.every((p) => !p.ref || p.def === undefined));
  if (native) {
    const value = parts
      .map((p) => {
        if (p.text !== undefined) return p.text;
        if (style === 'posix') return p.def === undefined ? `\${${p.ref}}` : `\${${p.ref}:-${p.def}}`;
        if (style === 'vscode') return `\${env:${p.ref}}`;
        return `{env:${p.ref}}`;
      })
      .join('');
    return { value, resolved: [] };
  }
  return resolveRefs(str, ctx);
}

/** Replace references with values from the environment (fallback path). */
export function resolveRefs(str, ctx) {
  if (!ctx.allowResolve) {
    throw new RefError(
      `can't express ${describe(str)} in this client's format, and resolving it would write the value into a project file`
    );
  }
  const env = ctx.env || process.env;
  const resolved = [];
  const value = parseRefs(str)
    .map((p) => {
      if (p.text !== undefined) return p.text;
      const v = env[p.ref];
      if (v === undefined || v === '') {
        if (p.def !== undefined) return p.def;
        throw new RefError(`\${${p.ref}} is not set in your environment`);
      }
      resolved.push(p.ref);
      return v;
    })
    .join('');
  return { value, resolved };
}

function describe(str) {
  return parseRefs(str)
    .filter((p) => p.ref)
    .map((p) => (p.def === undefined ? `\${${p.ref}}` : `\${${p.ref}:-...}`))
    .join(', ');
}

/** Convert a client's reference syntax back to canonical ${NAME}. */
export function toCanonical(str, style) {
  if (typeof str !== 'string') return str;
  if (style === 'vscode') return str.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}');
  if (style === 'opencode') return str.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}');
  if (style === 'gemini') {
    // Gemini also accepts bare $NAME (https://geminicli.com/docs/reference/configuration/)
    return str.replace(/(^|[^$\\{])\$([A-Za-z_][A-Za-z0-9_]*)/g, '$1${$2}');
  }
  return str;
}
