// Edit Codex's config.toml without rewriting the whole file.
//
// TOML libraries drop comments when they re-serialise, and config.toml holds
// plenty of settings that have nothing to do with MCP. So instead of
// parse -> modify -> stringify, this cuts out the [mcp_servers.<name>] tables
// being changed, drops freshly generated tables into the same spot, then
// parses the result and checks that only those servers changed. If the check
// fails the edit is refused and nothing is written.
import { parse, stringify } from 'smol-toml';
import { deepEqual } from './model.js';

export function parseToml(text, file) {
  if (!text.trim()) return {};
  try {
    return parse(text);
  } catch (e) {
    throw new Error(`${file}: invalid TOML (${e.message.split('\n')[0]}); fix it by hand before syncing`);
  }
}

/** Parse the key inside a [table] header into its segments. */
export function parseHeaderKey(s) {
  const out = [];
  let i = 0;
  const skipWs = () => {
    while (s[i] === ' ' || s[i] === '\t') i++;
  };
  while (i < s.length) {
    skipWs();
    if (s[i] === '"') {
      let j = i + 1;
      let val = '';
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\') {
          const esc = s[j + 1];
          const map = { n: '\n', t: '\t', '"': '"', '\\': '\\', r: '\r', b: '\b', f: '\f' };
          if (esc === 'u' || esc === 'U') {
            const len = esc === 'u' ? 4 : 8;
            val += String.fromCodePoint(parseInt(s.slice(j + 2, j + 2 + len), 16));
            j += 2 + len;
            continue;
          }
          val += map[esc] ?? esc;
          j += 2;
          continue;
        }
        val += s[j++];
      }
      if (s[j] !== '"') return null;
      out.push(val);
      i = j + 1;
    } else if (s[i] === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return null;
      out.push(s.slice(i + 1, j));
      i = j + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!m) return null;
      out.push(m[0]);
      i += m[0].length;
    }
    skipWs();
    if (i >= s.length) break;
    if (s[i] !== '.') return null;
    i++;
  }
  return out;
}

const HEADER_RE = /^\s*(\[\[?)\s*([^\]]*?)\s*(\]\]?)\s*(#.*)?$/;

/** Index just past the closing delimiter `q` at or after i, or -1. Basic strings honour \\ escapes. */
function closeAt(line, i, q) {
  for (let j = i; j < line.length; j++) {
    if (q[0] === '"' && line[j] === '\\') {
      j++;
      continue;
    }
    if (line.startsWith(q, j)) {
      // """" or """"" at the end: up to two quotes belong to the string
      let k = j + q.length;
      while (q.length === 3 && k < line.length && line[k] === q[0] && k < j + 5) k++;
      return k;
    }
  }
  return -1;
}

/**
 * Is a multi-line string still open after this line? Walks the line as TOML
 * does: stops at a # comment, skips one-line strings, and opens or closes
 * """ / ''' strings. (Counting """ anywhere on the line got fooled by a
 * comment like `# use """ for prompts`.)
 */
export function multilineAfter(line, open) {
  let i = 0;
  let inML = open;
  while (i <= line.length) {
    if (inML) {
      const k = closeAt(line, i, inML);
      if (k < 0) return inML;
      inML = null;
      i = k;
      continue;
    }
    if (i >= line.length) return null;
    const ch = line[i];
    if (ch === '#') return null;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      inML = line.slice(i, i + 3);
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const k = closeAt(line, i + 1, ch);
      if (k < 0) return null; // unterminated one-line string: invalid TOML, the parser reports it
      i = k;
      continue;
    }
    i++;
  }
  return inML;
}

/** Find table headers, skipping lines inside multi-line strings. */
export function scanHeaders(lines) {
  const headers = [];
  let inML = null; // '"""' or "'''"
  lines.forEach((line, idx) => {
    if (inML) {
      inML = multilineAfter(line, inML);
      return;
    }
    const m = HEADER_RE.exec(line);
    if (m && m[1].length === m[3].length) {
      const key = parseHeaderKey(m[2]);
      if (key) headers.push({ line: idx, path: key, array: m[1] === '[[' });
      return;
    }
    inML = multilineAfter(line, null);
  });
  return headers;
}

function renderServer(name, obj) {
  return stringify({ mcp_servers: { [name]: obj } }).trim();
}

function withoutManaged(doc, names) {
  const copy = { ...doc };
  if (copy.mcp_servers && typeof copy.mcp_servers === 'object') {
    const servers = { ...copy.mcp_servers };
    for (const n of names) delete servers[n];
    if (Object.keys(servers).length) copy.mcp_servers = servers;
    else delete copy.mcp_servers;
  }
  return copy;
}

/**
 * sets:    { name: nativeObject }   servers to write
 * removes: [name]                   servers to delete
 */
export function editToml(text, sets, removes, file = 'config.toml') {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const before = parseToml(text, file);
  const managed = new Set([...Object.keys(sets), ...removes]);
  const lines = text.length ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
  const headers = scanHeaders(lines);

  // which header blocks belong to a managed server?
  const blockOwner = headers.map((h) =>
    h.path[0] === 'mcp_servers' && h.path.length >= 2 && managed.has(h.path[1]) ? h.path[1] : null
  );
  for (const name of managed) {
    const inDoc = before.mcp_servers && Object.prototype.hasOwnProperty.call(before.mcp_servers, name);
    if (inDoc && !blockOwner.includes(name)) {
      throw new Error(
        `${file}: server "${name}" is defined inline or with dotted keys, not as a [mcp_servers.${name}] table. ` +
          'Move it into its own table (or delete it) and run mcp-same-page again. Nothing was written.'
      );
    }
  }

  // a comment block sitting directly on top of a header belongs to that header
  const starts = headers.map((h, i) => {
    const floor = i > 0 ? headers[i - 1].line + 1 : 0;
    let st = h.line;
    while (st - 1 >= floor && /^\s*#/.test(lines[st - 1])) st--;
    return st;
  });

  const out = [];
  const placed = new Set();
  out.push(...lines.slice(0, headers.length ? starts[0] : lines.length));
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const isComment = (l) => /^\s*#/.test(l);
  headers.forEach((h, i) => {
    const end = i + 1 < headers.length ? starts[i + 1] : lines.length;
    const owner = blockOwner[i];
    if (owner === null) {
      out.push(...lines.slice(starts[i], end));
      return;
    }
    // Comments are not data, so the verify step can't see them. Keep every
    // standalone comment in a replaced table, and anything after its last key
    // (a banner for the next section, blank lines) stays where it was.
    const body = lines.slice(h.line + 1, end);
    let last = body.length - 1;
    while (last >= 0 && (body[last].trim() === '' || isComment(body[last]))) last--;
    const inner = body.slice(0, last + 1).filter(isComment);
    const tail = body.slice(last + 1);
    const first = !placed.has(owner);
    placed.add(owner);
    // the comment block above a server's table stays, also when the server is removed (as in JSON)
    if (first) out.push(...lines.slice(starts[i], h.line));
    if (first && has(sets, owner)) {
      out.push(...renderServer(owner, sets[owner]).split('\n'));
      out.push(...inner);
    }
    // a removed server (or a later sub-table of one already written) keeps only
    // the trailing comments, which belong to what follows
    if (tail.length) out.push(...tail);
    else if (first && has(sets, owner) && end < lines.length) out.push('');
  });
  const toAppend = Object.keys(sets).filter((n) => !placed.has(n));
  if (toAppend.length) {
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    for (const n of toAppend) {
      if (out.length) out.push('');
      out.push(...renderServer(n, sets[n]).split('\n'));
    }
  }
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  const result = out.length ? out.join(eol) + eol : '';

  // verify: managed servers are exactly what we asked for, everything else is untouched
  const after = parseToml(result, file);
  for (const [n, v] of Object.entries(sets)) {
    if (!deepEqual(after.mcp_servers?.[n], v)) {
      throw new Error(`${file}: could not write [mcp_servers.${n}] safely (re-reading it gave a different value). Nothing was written.`);
    }
  }
  for (const n of removes) {
    if (after.mcp_servers?.[n] !== undefined) {
      throw new Error(`${file}: could not remove [mcp_servers.${n}] safely. Nothing was written.`);
    }
  }
  if (!deepEqual(withoutManaged(before, managed), withoutManaged(after, managed))) {
    throw new Error(`${file}: editing the MCP tables would have changed other settings. Nothing was written.`);
  }
  return result;
}
