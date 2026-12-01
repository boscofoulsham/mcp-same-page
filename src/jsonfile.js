// Edit JSON / JSONC config files in place. Only the server entries mcp-sync
// manages are touched; comments, key order and unrelated settings stay put.
//
// Every edit is re-parsed and compared with the document we meant to produce
// (the same idea as the TOML path). If they differ, the edit is refused and
// nothing is written.
import jsonc from 'jsonc-parser';
import { deepEqual } from './model.js';

const { parse, parseTree, findNodeAtLocation, modify, applyEdits, printParseErrorCode } = jsonc;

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

/**
 * Edit the keys of one object, working on that object's own text so that
 * jsonc-parser doesn't re-scan a 10 MB ~/.claude.json once per server.
 * `indent` is the leading whitespace of the line the object starts on, so
 * the formatter indents exactly as it would in the whole file.
 */
function editObjectText(objText, indent, removeKeys, setPairs, fo) {
  let t = indent + objText;
  const tree = parseTree(t, [], { allowTrailingComma: true });
  const counts = {};
  for (const c of tree?.children ?? []) {
    const k = c.children?.[0]?.value;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  const removeSet = new Set(removeKeys);
  for (const k of new Set([...removeKeys, ...setPairs.map(([key]) => key)])) {
    // a key repeated in the file: parsers (and the client) use the last copy, jsonc-parser
    // edits the first, so drop the extra copies first
    const keep = removeSet.has(k) ? 0 : 1;
    for (let n = Object.hasOwn(counts, k) ? counts[k] : 0; n > keep; n--) t = removeKey(t, [k], fo);
  }
  for (const [k, v] of setPairs) t = applyEdits(t, modify(t, [k], v, { formattingOptions: fo }));
  return t.slice(indent.length);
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
      fo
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
