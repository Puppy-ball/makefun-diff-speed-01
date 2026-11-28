// Fast line diff that produces makefun-diff/1 patches, byte-identical to the
// reference rule: longest common prefix/suffix trimmed, then a Myers greedy
// search over integer line ids with typed-array V tables (furthest-x wins,
// deletions win ties, no edge pruning), rendered with 3 lines of context.
//
// run({ old, new }) -> the patch string.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DEL = 1;
const INS = 2;

// Split a text into lines (each keeps its "\n"; a trailing line may lack one)
// and intern every line to a small integer id shared by both texts.
function internLines(text, map, linesOut) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const ids = new Int32Array(last + (parts[last] !== '' ? 1 : 0));
  let w = 0;
  for (let i = 0; i < last; i++) {
    const line = parts[i] + '\n';
    linesOut.push(line);
    let id = map.get(line);
    if (id === undefined) { id = map.size; map.set(line, id); }
    ids[w++] = id;
  }
  if (parts[last] !== '') {
    const line = parts[last];
    linesOut.push(line);
    let id = map.get(line);
    if (id === undefined) { id = map.size; map.set(line, id); }
    ids[w++] = id;
  }
  return ids;
}

// Myers search over the middle slices A (n ids) and B (m ids).
// Returns the edit ops as two parallel arrays (kinds, positions) in order:
// KEEP/DEL carry an index into A, INS an index into B (both slice-relative).
function myersOps(A, n, B, m) {
  const maxD = n + m;
  const width = 2 * maxD + 3;
  const off = maxD + 1;
  const V = new Int32Array(width).fill(-1);
  const hist = new Array(maxD + 1);
  // d = 0: the opening snake.
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  V[off] = x;
  hist[0] = V.slice(off, off + 1);
  let foundD = -1;
  if (x >= n && x >= m) {
    foundD = 0;
  } else {
    for (let d = 1; d <= maxD && foundD < 0; d++) {
      for (let k = -d; k <= d; k += 2) {
        let cand;
        if (k === -d) {
          const xp = V[off + k + 1];
          if (xp < 0 || xp - k - 1 >= m) { V[off + k] = -1; continue; }
          cand = xp;
        } else if (k === d) {
          const xp = V[off + k - 1];
          if (xp < 0 || xp >= n) { V[off + k] = -1; continue; }
          cand = xp + 1;
        } else {
          const xd = V[off + k - 1];
          const xi = V[off + k + 1];
          const canDel = xd >= 0 && xd < n;
          const canIns = xi >= 0 && xi - k - 1 < m;
          if (!canDel && !canIns) { V[off + k] = -1; continue; }
          cand = canDel && (!canIns || xd + 1 >= xi) ? xd + 1 : xi;
        }
        let cx = cand;
        let cy = cx - k;
        while (cx < n && cy < m && A[cx] === B[cy]) { cx++; cy++; }
        V[off + k] = cx;
        if (cx >= n && cy >= m) { foundD = d; break; }
      }
      if (foundD < 0) hist[d] = V.slice(off - d, off + d + 1);
    }
  }
  if (foundD < 0) throw new Error('myers: no path found');
  hist[foundD] = V.slice(off - foundD, off + foundD + 1);

  // Backtrack from (n, m), collecting ops in reverse.
  const kinds = [];
  const poss = [];
  let bx = n;
  let by = m;
  for (let d = foundD; d >= 1; d--) {
    const Vp = hist[d - 1];
    const po = d - 1;
    const k = bx - by;
    let prevK;
    let isDel;
    if (k === -d) { isDel = false; prevK = k + 1; }
    else if (k === d) { isDel = true; prevK = k - 1; }
    else {
      const xd = Vp[k - 1 + po];
      const xi = Vp[k + 1 + po];
      const canDel = xd >= 0 && xd < n;
      const canIns = xi >= 0 && xi - k - 1 < m;
      isDel = canDel && (!canIns || xd + 1 >= xi);
      prevK = isDel ? k - 1 : k + 1;
    }
    const prevX = Vp[prevK + po];
    const prevY = prevX - prevK;
    const ex = isDel ? prevX + 1 : prevX;
    for (let i = bx - 1; i >= ex; i--) { kinds.push(KEEP); poss.push(i); }
    if (isDel) { kinds.push(DEL); poss.push(prevX); }
    else { kinds.push(INS); poss.push(prevY); }
    bx = prevX;
    by = prevY;
  }
  for (let i = bx - 1; i >= 0; i--) { kinds.push(KEEP); poss.push(i); }
  kinds.reverse();
  poss.reverse();
  return { kinds, poss };
}

function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const aLines = [];
  const bLines = [];
  const aIds = internLines(input.old, map, aLines);
  const bIds = internLines(input.new, map, bLines);
  const n = aIds.length;
  const m = bIds.length;

  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const mn = n - prefix - suffix;
  const mm = m - prefix - suffix;
  const A = aIds.subarray(prefix, prefix + mn);
  const B = bIds.subarray(prefix, prefix + mm);

  // Change runs: stretches of deletions+insertions between kept lines,
  // at old line o and new line p (absolute line indices).
  const changes = [];
  let deleted = 0;
  let inserted = 0;
  let cur = null;
  const flush = () => { if (cur) { changes.push(cur); cur = null; } };
  if (mn === 0 && mm === 0) {
    // nothing between prefix and suffix
  } else if (mn === 0) {
    cur = { o: prefix, p: prefix, dels: 0, ins: mm };
    inserted = mm;
    flush();
  } else if (mm === 0) {
    cur = { o: prefix, p: prefix, dels: mn, ins: 0 };
    deleted = mn;
    flush();
  } else {
    const { kinds, poss } = myersOps(A, mn, B, mm);
    let o = prefix;
    let p = prefix;
    for (let i = 0; i < kinds.length; i++) {
      const kind = kinds[i];
      if (kind === KEEP) { flush(); o++; p++; }
      else if (kind === DEL) {
        if (!cur) cur = { o, p, dels: 0, ins: 0 };
        cur.dels++; o++; deleted++;
      } else {
        if (!cur) cur = { o, p, dels: 0, ins: 0 };
        cur.ins++; p++; inserted++;
      }
    }
    flush();
  }

  // Hunks: change runs at most 2*CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const lastC = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (lastC.o + lastC.dels));
    const oldEnd = lastC.o + lastC.dels + after;
    const newEnd = lastC.p + lastC.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
