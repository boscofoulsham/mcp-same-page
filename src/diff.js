// Small unified line diff. Config edits are local, so the common prefix and
// suffix are trimmed before running LCS on what's left.

export function lineDiff(a, b) {
  const A = a === '' ? [] : a.replace(/\n$/, '').split('\n');
  const B = b === '' ? [] : b.replace(/\n$/, '').split('\n');
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf);
  const b2 = B.slice(pre, B.length - suf);
  const n = a2.length;
  const m = b2.length;
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push([' ', A[i]]);
  if (n * m > 4_000_000) {
    // too big to diff line by line; show it as a replacement
    for (const l of a2) ops.push(['-', l]);
    for (const l of b2) ops.push(['+', l]);
  } else {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a2[i] === b2[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) {
        ops.push([' ', a2[i++]]);
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(['-', a2[i++]]);
      else ops.push(['+', b2[j++]]);
    }
    while (i < n) ops.push(['-', a2[i++]]);
    while (j < m) ops.push(['+', b2[j++]]);
  }
  for (let i = A.length - suf; i < A.length; i++) ops.push([' ', A[i]]);
  return ops;
}

/** Render hunks with `context` lines around each change. */
export function unifiedDiff(a, b, { context = 3, color = false } = {}) {
  const ops = lineDiff(a, b);
  const keep = new Array(ops.length).fill(false);
  ops.forEach((op, i) => {
    if (op[0] !== ' ') for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) keep[k] = true;
  });
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const out = [];
  let aLine = 1;
  let bLine = 1;
  let i = 0;
  while (i < ops.length) {
    if (!keep[i]) {
      if (ops[i][0] !== '+') aLine++;
      if (ops[i][0] !== '-') bLine++;
      i++;
      continue;
    }
    let j = i;
    while (j < ops.length && keep[j]) j++;
    const hunk = ops.slice(i, j);
    const aCount = hunk.filter((o) => o[0] !== '+').length;
    const bCount = hunk.filter((o) => o[0] !== '-').length;
    out.push(c('36', `@@ -${aCount ? aLine : aLine - 1},${aCount} +${bCount ? bLine : bLine - 1},${bCount} @@`));
    for (const [t, l] of hunk) {
      if (t === '+') out.push(c('32', `+${l}`));
      else if (t === '-') out.push(c('31', `-${l}`));
      else out.push(` ${l}`);
    }
    aLine += aCount;
    bLine += bCount;
    i = j;
  }
  return out.join('\n');
}
