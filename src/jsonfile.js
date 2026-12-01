// Edit JSON / JSONC config files in place. Only the server entries mcp-sync
// manages are touched; comments, key order and unrelated settings stay put.
import jsonc from 'jsonc-parser';

const { parse, modify, applyEdits, printParseErrorCode } = jsonc;

export function parseJson(text, file) {
  if (!text.trim()) return {};
  const errors = [];
  const doc = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length) {
    const e = errors[0];
    const line = text.slice(0, e.offset).split('\n').length;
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

/**
 * Apply server changes to a JSON document's text.
 * sets:     [[pathArray, value]]   values to write
 * removes:  [pathArray]            entries to delete
 */
export function editJson(text, sets, removes, initial = {}) {
  let out = text.trim() ? text : JSON.stringify(initial, null, 2) + '\n';
  const formattingOptions = detectFormatting(out);
  for (const p of removes) out = applyEdits(out, modify(out, p, undefined, { formattingOptions }));
  for (const [p, value] of sets) out = applyEdits(out, modify(out, p, value, { formattingOptions }));
  if (!out.endsWith('\n')) out += formattingOptions.eol;
  return out;
}

export function getPath(doc, p) {
  let cur = doc;
  for (const k of p) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}
