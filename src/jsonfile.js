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

/** How many times does the last key of path appear in its parent object? (duplicate keys) */
function keyCount(text, p) {
  const tree = parseTree(text, [], { allowTrailingComma: true });
  const parent = tree && findNodeAtLocation(tree, p.slice(0, -1));
  if (!parent || parent.type !== 'object') return 0;
  return (parent.children || []).filter((c) => c.children?.[0]?.value === p[p.length - 1]).length;
}

function parses(text) {
  const errors = [];
  parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  return errors.length === 0;
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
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

/** Remove one property; if jsonc-parser leaves an orphan comma, rewrite the parent object instead. */
function removeOne(text, p, formattingOptions) {
  const out = applyEdits(text, modify(text, p, undefined, { formattingOptions }));
  if (parses(out)) return out;
  // e.g. `{ "a": {...}, }` -> `{ , }`: rewrite the parent object without that key
  const parentPath = p.slice(0, -1);
  const parent = clone(getPath(parse(text, [], { allowTrailingComma: true }), parentPath)) ?? {};
  delete parent[p[p.length - 1]];
  return applyEdits(text, modify(text, parentPath, parent, { formattingOptions }));
}

/**
 * Apply server changes to a JSON document's text.
 * sets:     [[pathArray, value]]   values to write
 * removes:  [pathArray]            entries to delete
 * Throws if the result doesn't parse or doesn't match what was asked for.
 */
export function editJson(text, sets, removes, initial = {}, file = 'config') {
  const bom = text.startsWith(BOM) ? BOM : '';
  let out = bom ? text.slice(1) : text;
  if (!out.trim()) out = JSON.stringify(initial, null, 2) + '\n';
  const expected = clone(parseJson(out, file));
  const formattingOptions = detectFormatting(out);

  // a key repeated in the file: parsers (and the client) use the last one, jsonc-parser
  // edits the first, so drop every copy before writing
  for (const p of [...removes, ...sets.map(([sp]) => sp)]) {
    for (let n = keyCount(out, p); n > (removes.includes(p) ? 0 : 1); n--) out = removeOne(out, p, formattingOptions);
  }
  for (const p of removes) {
    while (keyCount(out, p) > 0) out = removeOne(out, p, formattingOptions);
    setIn(expected, p, undefined);
  }
  for (const [p, value] of sets) {
    out = applyEdits(out, modify(out, p, value, { formattingOptions }));
    setIn(expected, p, clone(value));
  }
  if (!out.endsWith('\n')) out += formattingOptions.eol;

  let after;
  try {
    after = parseJson(out, file);
  } catch {
    throw new Error(`${file}: editing it would have produced invalid JSON. Nothing was written.`);
  }
  if (!deepEqual(after, expected)) {
    throw new Error(`${file}: the edit didn't produce the expected result, so it was refused. Nothing was written.`);
  }
  return bom + out;
}
