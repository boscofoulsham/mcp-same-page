// Heuristics for spotting literal secrets. False positives are possible; the
// goal is to stop tokens landing in files that get committed.

import { literalText, parseRefs } from './refs.js';

const TOKEN_PATTERNS = [
  /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{16,}/, // OpenAI / Anthropic style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/, // GitLab
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API key
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/, // Stripe
  /\bntn_[A-Za-z0-9]{20,}/, // Notion
  /\blin_api_[A-Za-z0-9]{20,}/, // Linear
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
];

// `key` on its own or as a suffix (?key=, MY_SERVICE_KEY) counts too
const SECRET_NAME = /(token|secret|passw(or)?d|api[_-]?key|apikey|auth|credential|private[_-]?key|access[_-]?key|bearer|session|(^|[_-])key$)/i;
const NOT_SECRET_NAME = /(url|uri|endpoint|host|path|dir|file|mode|type|region|scope|header|enabled|timeout|_vars?)$/i;

function entropy(s) {
  const counts = {};
  for (const c of s) counts[c] = (counts[c] || 0) + 1;
  let h = 0;
  for (const n of Object.values(counts)) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function looksRandom(s) {
  return (
    s.length >= 24 &&
    /^[A-Za-z0-9+/=_.-]+$/.test(s) &&
    /[0-9]/.test(s) &&
    /[A-Za-z]/.test(s) &&
    entropy(s) >= 3.5
  );
}

function urlHasSecret(lit) {
  let u;
  try {
    u = new URL(lit);
  } catch {
    return false;
  }
  if (u.password) return true;
  if (u.username && looksRandom(decodeURIComponent(u.username))) return true;
  for (const [k, v] of u.searchParams) {
    if ((SECRET_NAME.test(k) && v.length >= 8) || looksRandom(v)) return true;
  }
  // #access_token=... in the fragment
  for (const [k, v] of new URLSearchParams(u.hash.replace(/^#/, ''))) {
    if ((SECRET_NAME.test(k) && v.length >= 8) || looksRandom(v)) return true;
  }
  // opaque tokens in the path, e.g. https://host/u/3f9a.../sse
  return u.pathname.split('/').some((seg) => looksRandom(decodeURIComponent(seg)));
}

/**
 * Does this value look like a literal secret?
 * key: the env var / header / field name it sits under (may be undefined).
 */
export function looksLikeSecret(value, key) {
  if (typeof value !== 'string') return false;
  // defaults are written out literally: ${TOKEN:-ghp_...}
  for (const p of parseRefs(value)) {
    if (p.ref && p.def && looksLikeSecret(p.def, key)) return true;
  }
  if (value.length < 8) return false;
  // drop references of any flavour: ${VAR}, ${env:VAR}, ${input:id}, {env:VAR}
  const lit = literalText(value)
    .replace(/\$\{[^}]*\}/g, '')
    .replace(/\{env:[^}]*\}/g, '')
    .trim();
  if (!lit) return false;
  if (TOKEN_PATTERNS.some((re) => re.test(lit))) return true;
  // "Bearer abc..." with a literal token, anywhere in the string (also after a quote)
  if (/(?:^|[\s:="'])(bearer|token|basic)\s+([^\s$"']{12,})/i.test(lit)) return true;
  // a JSON-encoded blob, e.g. --headers '{"X-Api-Key": "..."}' or MCP_HEADERS={...}
  if (/^[[{]/.test(lit)) {
    try {
      const parsed = JSON.parse(lit);
      if (parsed && typeof parsed === 'object') return findSecrets(parsed).length > 0;
    } catch {
      /* not JSON */
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(lit)) return urlHasSecret(lit);
  // "Name: value" header strings, e.g. mcp-remote's --header "X-Api-Key: abc..."
  const header = /^([A-Za-z][A-Za-z0-9_-]+)\s*:\s*(\S.*)$/.exec(lit);
  if (header && lit === value.trim()) return looksLikeSecret(header[2], header[1]);
  if (lit.startsWith('/') || lit.startsWith('./') || lit.startsWith('~')) return false;
  // a relative file path like certs/server.key
  if (/^[\w.-]+(\/[\w.-]+)+$/.test(lit) && /\.[A-Za-z0-9]{1,5}$/.test(lit)) return false;
  // whole value is literal and the name says secret
  const wholeLiteral = lit === value.trim();
  if (key && SECRET_NAME.test(key) && !NOT_SECRET_NAME.test(key) && wholeLiteral) {
    if (/^(true|false|\d+)$/i.test(lit)) return false;
    // the name of an env var (Codex bearer_token_env_var = "GITHUB_TOKEN"), not its value
    if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(lit)) return false;
    // a bare *_KEY name is weaker evidence: PARTITION_KEY: tenant_id_v2 isn't a secret
    if (/(^|[_-])key$/i.test(key) && !/(api|access|private|secret)[_-]?key$/i.test(key)) {
      return lit.length >= 12 && !/^[a-z]+(_[a-z0-9]+)+$/i.test(lit) && /[0-9]/.test(lit) && /[A-Za-z]/.test(lit);
    }
    return true;
  }
  return looksRandom(lit);
}

/**
 * Walk a server definition and return [{ path, key }] for each string that
 * looks like a literal secret. Args are checked with the preceding flag as
 * context (`--api-key xxx` and `--api-key=xxx`).
 */
export function findSecrets(obj, path = []) {
  const hits = [];
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => {
      if (typeof v === 'string') {
        const eq = /^--?([A-Za-z0-9_-]+)=(.*)$/.exec(v);
        const prev = i > 0 && typeof obj[i - 1] === 'string' ? /^--?([A-Za-z0-9_-]+)$/.exec(obj[i - 1]) : null;
        const key = eq ? eq[1] : prev ? prev[1] : undefined;
        const val = eq ? eq[2] : v;
        if (looksLikeSecret(val, key)) hits.push({ path: [...path, i], key });
      } else if (v && typeof v === 'object') {
        hits.push(...findSecrets(v, [...path, i]));
      }
    });
    return hits;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string') {
        if (looksLikeSecret(v, k)) hits.push({ path: [...path, k], key: k });
      } else if (v && typeof v === 'object') {
        hits.push(...findSecrets(v, [...path, k]));
      }
    }
  }
  return hits;
}

export function formatPath(path) {
  return path.map((p) => (typeof p === 'number' ? `[${p}]` : /^[A-Za-z0-9_-]+$/.test(p) ? `.${p}` : `["${p}"]`)).join('').replace(/^\./, '');
}

/**
 * Strings to mask in terminal output: each secret-looking value, plus the
 * token-like pieces inside it ("Bearer abc" -> "abc", URL parts, defaults).
 */
export function secretFragments(obj) {
  const out = new Set();
  let hits;
  try {
    hits = findSecrets(obj);
  } catch {
    return out;
  }
  for (const h of hits) {
    const v = h.path.reduce((o, k) => o?.[k], obj);
    if (typeof v !== 'string') continue;
    out.add(v);
    for (const piece of v.split(/[\s:=/@?&,"'{}]+|\$\{|:-/)) {
      if (piece.length >= 8 && (looksLikeSecret(piece) || looksRandom(piece) || TOKEN_PATTERNS.some((re) => re.test(piece)))) out.add(piece);
    }
    if (h.key && looksLikeSecret(v, h.key) && !/\s/.test(v)) out.add(v);
  }
  return out;
}

/**
 * Mask secret-looking values in one line of output (a diff line), whatever
 * file it came from: "key": "value" and key = "value" pairs, known token
 * prefixes, and Bearer tokens.
 */
export function maskLine(line) {
  let out = line.replace(/("([^"\\]+)"\s*[:=]\s*|\b([A-Za-z0-9_.-]+)\s*=\s*)"((?:[^"\\]|\\.)*)"/g, (m, pre, jk, tk, v) =>
    looksLikeSecret(v, jk ?? tk) ? `${pre}"***"` : m
  );
  for (const re of TOKEN_PATTERNS) out = out.replace(new RegExp(re.source, 'g'), '***');
  out = out.replace(/\b(bearer|token|basic)(\s+)([^\s$"'*]{12,})/gi, '$1$2***');
  return out;
}
