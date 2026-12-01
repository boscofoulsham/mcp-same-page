// Edit JSON / JSONC config files in place. Only the server entries mcp-same-page
// manages are touched; comments, key order and unrelated settings stay put.
//
// Every edit is re-parsed and compared with the document we meant to produce
// (the same idea as the TOML path). If they differ, the edit is refused and
// nothing is written.
import jsonc from 'jsonc-parser';
import { deepEqual } from './model.js';

const { parse, parseTree, findNodeAtLocation, modify, applyEdits, printParseErrorCode, createScanner, SyntaxKind } = jsonc;

const BOM = '﻿';

export function parseJson(text, file) {
  const body = text.startsWith(BOM) ? text.slice(1) : text;
  if (!body.trim()) return {};
  const errors = [];
  const doc = parse(body, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length) {
    const e = errors[0];
    const line = body.slice(0, e.offset).split('\n').length;
    throw new Error(`${file}: invalid JSON (${printParseErrorCode(e.error)} at line ${line}); fix it by hand before syncing`);
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`${file}: expected a JSON object at the top level`);
  }
  return doc;
}

function detectFormatting(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const m = /^( +|\t+)\S/m.exec(text);
  if (m && m[1][0] === '\t') return { insertSpaces: false, tabSize: 1, eol };
  return { insertSpaces: true, tabSize: m ? Math.min(m[1].length, 8) : 2, eol };
}

function parseErrors(text) {
  const errors = [];
  parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  return errors;
}

function setIn(doc, p, value) {
  let cur = doc;
  for (const k of p.slice(0, -1)) {
    if (cur[k] === null || typeof cur[k] !== 'object' || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  if (value === undefined) delete cur[p[p.length - 1]];
  else cur[p[p.length - 1]] = value;
}

export function getPath(doc, p) {
  let cur = doc;
  for (const k of p) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Is everything in b outside path p the same as in a? (no deep clone of big files) */
function sameOutside(a, b, p) {
  if (!p.length) return true;
  const [k, ...restPath] = p;
  const ka = Object.keys(a).filter((x) => x !== k);
  const kb = Object.keys(b).filter((x) => x !== k);
  if (ka.length !== kb.length || !ka.every((x) => Object.hasOwn(b, x) && deepEqual(a[x], b[x]))) return false;
  return sameOutside(isObj(a[k]) ? a[k] : {}, isObj(b[k]) ? b[k] : {}, restPath);
}

/** Remove one key. If jsonc-parser leaves an orphan comma (`{ , }`), delete that comma. */
function removeKey(text, p, fo) {
  let out = applyEdits(text, modify(text, p, undefined, { formattingOptions: fo }));
  for (let i = 0; i < 3; i++) {
    const errs = parseErrors(out);
    if (!errs.length) return out;
    const at = errs[0].offset;
    if (out[at] !== ',') break;
    out = out.slice(0, at) + out.slice(at + 1);
  }
  return out; // still broken: the final verification refuses it
}

const TRIVIA = new Set([SyntaxKind.Trivia, SyntaxKind.LineBreakTrivia, SyntaxKind.LineCommentTrivia, SyntaxKind.BlockCommentTrivia]);

/** Offset of the first token after `from` that isn't whitespace or a comment, and its kind. */
function nextToken(text, from) {
  const sc = createScanner(text.slice(from), false);
  let k = sc.scan();
  while (TRIVIA.has(k)) k = sc.scan();
  return { kind: k, offset: from + sc.getTokenOffset() };
}

/** Offset of the last comma between from and to (comments skipped), or -1. */
function lastComma(text, from, to) {
  const sc = createScanner(text.slice(from, to), false);
  let at = -1;
  for (let k = sc.scan(); k !== SyntaxKind.EOF; k = sc.scan()) if (k === SyntaxKind.CommaToken) at = from + sc.getTokenOffset();
  return at;
}

/** End of the line holding `at` (before its \r\n / \n), and the offset just past the line break. */
function lineEnd(text, at) {
  const nl = text.indexOf('\n', at);
  if (nl < 0) return { end: text.length, next: text.length };
  return { end: text[nl - 1] === '\r' ? nl - 1 : nl, next: nl + 1 };
}

// what may follow a property on its line: nothing, a // comment or a one-line /* */ comment
const TRIVIA_REST = /^[ \t]*(\/\/.*|\/\*.*?\*\/[ \t]*)?$/;

/**
 * Cut one property out of the object that starts the text: the key, its value,
 * its comma and a comment at the end of its line. Comments above it and every
 * other entry stay exactly as written (jsonc-parser's own removal can delete
 * the comment above the next entry and reflow that entry). Returns null if the
 * layout is unusual; the caller then falls back to jsonc-parser.
 */
function cutProperty(t, key) {
  const tree = parseTree(t, [], { allowTrailingComma: true });
  const props = tree?.type === 'object' ? tree.children ?? [] : [];
  const idx = props.findIndex((p) => p.children?.[0]?.value === key);
  if (idx < 0) return null;
  const P = props[idx];
  const s = P.offset;
  const e = P.offset + P.length;
  const prevEnd = idx > 0 ? props[idx - 1].offset + props[idx - 1].length : tree.offset + 1;
  const after = nextToken(t, e);
  const comma = after.kind === SyntaxKind.CommaToken ? after.offset : -1;
  let end = comma >= 0 ? comma + 1 : e;
  let start = s;
  const ls = t.lastIndexOf('\n', s - 1) + 1;
  const { end: le, next } = lineEnd(t, end);
  if (ls >= prevEnd && /^[ \t]*$/.test(t.slice(ls, s)) && TRIVIA_REST.test(t.slice(end, le)) && next <= tree.offset + tree.length) {
    // the property has its line(s) to itself: drop those lines whole
    start = ls;
    end = next;
  } else {
    while (t[end] === ' ' || t[end] === '\t') end++;
  }
  let out = t.slice(0, start) + t.slice(end);
  if (comma < 0 && idx > 0) {
    // it was the last entry: the comma after the one before it would now trail
    const c = lastComma(t, prevEnd, s);
    if (c >= 0) out = out.slice(0, c) + out.slice(c + 1);
  }
  if (props.length === 1) {
    // the object is now empty: {} rather than a brace on each line
    const open = tree.offset;
    const close = open + tree.length - (t.length - out.length) - 1;
    if (/^\s*$/.test(out.slice(open + 1, close))) out = out.slice(0, open + 1) + out.slice(close);
  }
  return out;
}

/**
 * Add a property at the end of the object that starts the text, on a line of
 * its own, without reformatting the entry above it (jsonc-parser reflows that
 * entry onto several lines). Returns null if the object isn't laid out one
 * entry per line; the caller then falls back to jsonc-parser.
 */
function appendProperty(t, key, value, fo, inlineEmpty = false) {
  const tree = parseTree(t, [], { allowTrailingComma: true });
  const props = tree?.type === 'object' ? tree.children ?? [] : [];
  if (!tree || tree.type !== 'object') return null;
  if (!props.length) {
    // an empty object: jsonc-parser is fine for a bare {}, but it would move any comments
    // inside it, so with comments the entry goes just before the closing brace
    const close = tree.offset + tree.length - 1;
    const inner = t.slice(tree.offset + 1, close);
    // a bare {} in a file written on one line: keep it on one line
    if (!/\/[/*]/.test(inner)) return inlineEmpty && !inner.includes('\n') ? t.slice(0, close) + JSON.stringify(key) + ':' + JSON.stringify(value) + t.slice(close) : null;
    const ls = t.lastIndexOf('\n', close - 1) + 1;
    if (ls > tree.offset && /^[ \t]*$/.test(t.slice(ls, close))) {
      const unit = fo.insertSpaces ? ' '.repeat(fo.tabSize) : '\t';
      const indent = t.slice(ls, close) + unit;
      const body = JSON.stringify(value, null, unit).split('\n').join(fo.eol + indent);
      return t.slice(0, ls) + indent + JSON.stringify(key) + ': ' + body + fo.eol + t.slice(ls);
    }
    return t.slice(0, close) + JSON.stringify(key) + ':' + JSON.stringify(value) + t.slice(close);
  }
  const last = props[props.length - 1];
  const e = last.offset + last.length;
  const ls = t.lastIndexOf('\n', last.offset - 1) + 1;
  const indent = t.slice(ls, last.offset);
  const after = nextToken(t, e);
  const trailing = after.kind === SyntaxKind.CommaToken;
  const from = trailing ? after.offset + 1 : e;
  if (!/^[ \t]*$/.test(indent) || ls === 0) {
    // entries share a line (a minified file): add this one the same way, on that line.
    // jsonc-parser would spread the whole object over many lines and move its comments.
    const [k0, v0] = last.children ?? [];
    const sp = k0 && v0 && /\s/.test(t.slice(k0.offset + k0.length, v0.offset)) ? ' ' : '';
    const prop = JSON.stringify(key) + ':' + sp + JSON.stringify(value);
    return trailing ? t.slice(0, from) + sp + prop + ',' + t.slice(from) : t.slice(0, e) + ',' + sp + prop + t.slice(e);
  }
  const { end: le } = lineEnd(t, from);
  if (!TRIVIA_REST.test(t.slice(from, le)) || le >= tree.offset + tree.length) return null;
  const unit = fo.insertSpaces ? ' '.repeat(fo.tabSize) : '\t';
  const body = JSON.stringify(value, null, unit).split('\n').join(fo.eol + indent);
  const line = indent + JSON.stringify(key) + ': ' + body + (trailing ? ',' : '');
  let out = t.slice(0, le) + fo.eol + line + t.slice(le);
  if (!trailing) out = out.slice(0, e) + ',' + out.slice(e);
  return out;
}

/** Parses without errors? */
const parsesClean = (t) => parseErrors(t).length === 0;

/**
 * Edit the keys of one object, working on that object's own text so that
 * jsonc-parser doesn't re-scan a 10 MB ~/.claude.json once per server.
 * `indent` is the leading whitespace of the line the object starts on, so
 * the formatter indents exactly as it would in the whole file.
 */
function editObjectText(objText, indent, removeKeys, setPairs, fo, docOneLine = false) {
  let t = indent + objText;
  const tree = parseTree(t, [], { allowTrailingComma: true });
  const counts = {};
  for (const c of tree?.children ?? []) {
    const k = c.children?.[0]?.value;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  const removeSet = new Set(removeKeys);
  // our own cut and append need the object to start the text, so work on it without the indent
  let body = t.slice(indent.length);
  const strict = (s) => {
    try {
      JSON.parse(s);
      return true;
    } catch {
      return false;
    }
  };
  const wasStrict = strict(body);
  // a cut/append result is used only if it parses (and stays strict JSON if it was)
  const usable = (s) => s !== null && parsesClean(s) && (!wasStrict || strict(s));
  for (const k of new Set([...removeKeys, ...setPairs.map(([key]) => key)])) {
    // a key repeated in the file: parsers (and the client) use the last copy, jsonc-parser
    // edits the first, so drop the extra copies first
    const keep = removeSet.has(k) ? 0 : 1;
    for (let n = Object.hasOwn(counts, k) ? counts[k] : 0; n > keep; n--) {
      const cut = cutProperty(body, k);
      body = usable(cut) ? cut : removeKey(indent + body, [k], fo).slice(indent.length);
    }
  }
  // a container written on one line stays on one line
  const oneLine = !body.includes('\n');
  for (const [k, v] of setPairs) {
    const props = parseTree(body, [], { allowTrailingComma: true })?.children ?? [];
    const prop = props.findLast((c) => c.children?.[0]?.value === k);
    let edited = null;
    if (!prop) edited = appendProperty(body, k, v, fo, docOneLine);
    else if (oneLine && prop.children?.[1]) {
      const val = prop.children[1];
      edited = body.slice(0, val.offset) + JSON.stringify(v) + body.slice(val.offset + val.length);
    }
    if (usable(edited)) body = edited;
    else {
      t = indent + body;
      body = applyEdits(t, modify(t, [k], v, { formattingOptions: fo })).slice(indent.length);
    }
  }
  return body;
}

/**
 * Apply server changes to a JSON document's text.
 * sets:     [[pathArray, value]]   values to write
 * removes:  [pathArray]            entries to delete
 * The result is parsed once and compared with what was asked for; if anything
 * else changed (or it doesn't parse), this throws and nothing is written.
 */
export function editJson(text, sets, removes, initial = {}, file = 'config') {
  const bom = text.startsWith(BOM) ? BOM : '';
  let out = bom ? text.slice(1) : text;
  if (!out.trim()) out = JSON.stringify(initial, null, 2) + '\n';
  const before = parseJson(out, file);
  const fo = detectFormatting(out);
  const paths = [...removes, ...sets.map(([p]) => p)];
  if (!paths.length) return bom + out;

  const parent = paths[0].slice(0, -1);
  const sameParent = paths.every((p) => p.length === parent.length + 1 && parent.every((k, i) => p[i] === k));
  let expectedParent = null;
  if (sameParent) {
    // the usual case: every change is inside one container (mcpServers etc.)
    const existing = getPath(before, parent);
    if (existing !== undefined && !isObj(existing)) {
      throw new Error(`${file}: "${parent.join('.')}" should be an object but isn't; fix it by hand before syncing. Nothing was written.`);
    }
    // a file written on one line (minified) stays that way, even when its server list is
    // an empty {}. A new or empty file ({}) is written out pretty.
    const docOneLine = !out.trimEnd().includes('\n') && /[^{}\s]/.test(out.replace(/^\uFEFF/, ''));
    if (existing === undefined) out = applyEdits(out, modify(out, parent, {}, { formattingOptions: fo }));
    const tree = parseTree(out, [], { allowTrailingComma: true });
    const node = parent.length ? findNodeAtLocation(tree, parent) : tree;
    const lineStart = out.lastIndexOf('\n', node.offset - 1) + 1;
    const indent = /^[ \t]*/.exec(out.slice(lineStart))[0];
    const edited = editObjectText(
      out.slice(node.offset, node.offset + node.length),
      indent,
      removes.map((p) => p[p.length - 1]),
      sets.map(([p, v]) => [p[p.length - 1], v]),
      fo,
      docOneLine
    );
    out = out.slice(0, node.offset) + edited + out.slice(node.offset + node.length);
    expectedParent = { ...(isObj(getPath(before, parent)) ? getPath(before, parent) : {}) };
    for (const p of removes) delete expectedParent[p[p.length - 1]];
    for (const [p, v] of sets) expectedParent[p[p.length - 1]] = v;
  } else {
    // changes in more than one place (opencode moving an old-style entry): small files, plain path
    for (const p of removes) out = removeKey(out, p, fo);
    for (const [p, v] of sets) out = applyEdits(out, modify(out, p, v, { formattingOptions: fo }));
  }
  if (!out.endsWith('\n')) out += fo.eol;

  let after;
  try {
    after = parseJson(out, file);
  } catch {
    throw new Error(`${file}: editing it would have produced invalid JSON. Nothing was written.`);
  }
  let ok;
  if (sameParent) {
    ok = deepEqual(getPath(after, parent), JSON.parse(JSON.stringify(expectedParent))) && sameOutside(before, after, parent);
  } else {
    const expected = JSON.parse(JSON.stringify(before));
    for (const p of removes) setIn(expected, p, undefined);
    for (const [p, v] of sets) setIn(expected, p, JSON.parse(JSON.stringify(v)));
    ok = deepEqual(after, expected);
  }
  if (!ok) throw new Error(`${file}: the edit didn't produce the expected result, so it was refused. Nothing was written.`);
  return bom + out;
}
