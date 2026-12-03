// Nonogram solver for make.fun "Build the best nonogram solver, 2 December 2026".
// Node 22 runs: node /bot/main.ts
// Reads every puzzle.txt under the input dir (MAKEFUN_INPUT_DIR or /input),
// writes solution.txt per instance under the output dir (MAKEFUN_OUTPUT_DIR or /output).
// Local use: node main.ts <inputDir> <outputDir>
//
// puzzle.txt format (per the brief): first line holds width and height, then the
// block lengths of every row (top to bottom), then of every column (left to
// right). Clue lines accept space/comma separated numbers; "0", "-" or an empty
// line means no blocks. Output: H lines of '#' (filled) and '.' (empty).
//
// Method (original implementation of standard nonogram techniques):
//  - per-line constraint propagation: a forward/backward DP over a block
//    automaton derives every forced cell of a line and exact placement counts;
//  - failed-literal probing: candidate cells are tentatively set both ways and
//    propagated; a value that contradicts forces the opposite value;
//  - deterministic DFS branching on the line with the fewest placements;
//  - line-repair local search: the cost of a line is the exact DP distance to
//    its nearest valid placement; a violated line is replaced by that nearest
//    placement, with seeded perturbations when progress stalls.
// All budgets are deterministic step counts (no clock, no unseeded randomness):
// two runs on the same input write the same bytes.

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";

const UNKNOWN = 0, FILLED = 1, EMPTY = -1;
const CAP = 1e15;

interface Puzzle { w: number; h: number; rows: number[][]; cols: number[][]; }

function parseClueLine(line: string): number[] {
  const t = line.trim();
  if (t === "" || t === "-" || t === "0") return [];
  return t.split(/[\s,]+/).filter((s) => s !== "").map((s) => parseInt(s, 10)).filter((n) => n > 0);
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  const head = lines[i++].trim().split(/[\s,]+/).map((s) => parseInt(s, 10));
  const w = head[0], h = head[1];
  const rows: number[][] = [], cols: number[][] = [];
  for (let r = 0; r < h; r++) rows.push(parseClueLine(lines[i++] ?? ""));
  for (let c = 0; c < w; c++) cols.push(parseClueLine(lines[i++] ?? ""));
  return { w, h, rows, cols };
}

// ---- Line automaton ------------------------------------------------------
// State (j, mode, r): j = next block index; mode 0 = between blocks;
// mode 1 = inside block j with r cells still to fill (counting the next cell);
// mode 2 = block j just finished (next cell must be empty, or the line ends).
interface Automaton { S: number; start: number; transF: Int32Array; transE: Int32Array; accept: Uint8Array; }
const autoCache = new Map<string, Automaton>();

function automaton(blocks: number[]): Automaton {
  const key = blocks.join(",");
  const hit = autoCache.get(key);
  if (hit) return hit;
  const k = blocks.length;
  const maxB = blocks.reduce((a, b) => Math.max(a, b), 0);
  const stride = maxB + 2;
  const S = (k + 1) * stride * 3;
  const id = (j: number, mode: number, r: number) => (j * stride + r) * 3 + mode;
  const transF = new Int32Array(S).fill(-1), transE = new Int32Array(S).fill(-1);
  const accept = new Uint8Array(S);
  for (let j = 0; j <= k; j++) {
    for (let r = 0; r < stride; r++) {
      transE[id(j, 0, r)] = id(j, 0, 0);
      if (j < k) transF[id(j, 0, r)] = blocks[j] === 1 ? id(j + 1, 2, 0) : id(j, 1, blocks[j] - 1);
      if (r >= 1) transF[id(j, 1, r)] = r === 1 ? id(j + 1, 2, 0) : id(j, 1, r - 1);
      transE[id(j, 2, r)] = id(j, 0, 0);
    }
    if (j === k) { accept[id(j, 0, 0)] = 1; accept[id(j, 2, 0)] = 1; }
  }
  const auto: Automaton = { S, start: id(0, 0, 0), transF, transE, accept };
  autoCache.set(key, auto);
  return auto;
}

interface LineInfo { ok: boolean; forced: Int8Array; count: number; }

let fwdBuf = new Float64Array(0);
let bwdBuf = new Uint8Array(0);
let activeBuf = new Int32Array(0);
function lineInfo(cells: Int8Array, blocks: number[]): LineInfo {
  const n = cells.length;
  const A = automaton(blocks);
  const { S, transF, transE, accept } = A;
  const need = (n + 1) * S;
  if (fwdBuf.length < need) { fwdBuf = new Float64Array(need); bwdBuf = new Uint8Array(need); }
  if (activeBuf.length < (n + 1) * S) activeBuf = new Int32Array((n + 1) * S);
  const fwd = fwdBuf, bwd = bwdBuf, active = activeBuf;
  fwd.fill(0, 0, need);
  // Forward pass over active states only; active[p*S + i] lists states at p,
  // with the count stored at active[(n+1)*S ... ] — instead keep counts in a
  // parallel small array via a second buffer region: use activeCount array.
  const counts = new Int32Array(n + 1);
  active[0] = A.start; counts[0] = 1;
  fwd[A.start] = 1;
  for (let p = 0; p < n; p++) {
    const c = cells[p], base = p * S, nb = (p + 1) * S;
    let cnt = 0;
    for (let ai = 0; ai < counts[p]; ai++) {
      const s = active[base + ai];
      const v = fwd[base + s]; if (!v) continue;
      if (c !== FILLED) { const t = transE[s]; if (t >= 0) { if (!fwd[nb + t]) active[nb + cnt++] = t; fwd[nb + t] = Math.min(CAP, fwd[nb + t] + v); } }
      if (c !== EMPTY) { const t = transF[s]; if (t >= 0) { if (!fwd[nb + t]) active[nb + cnt++] = t; fwd[nb + t] = Math.min(CAP, fwd[nb + t] + v); } }
    }
    counts[p + 1] = cnt;
  }
  let total = 0;
  const lastBase = n * S;
  for (let ai = 0; ai < counts[n]; ai++) { const s = active[lastBase + ai]; if (accept[s]) total = Math.min(CAP, total + fwd[lastBase + s]); }
  const forced = new Int8Array(n);
  if (total === 0) return { ok: false, forced, count: 0 };
  bwd.fill(0, 0, need);
  for (let s = 0; s < S; s++) if (accept[s]) bwd[lastBase + s] = 1;
  for (let p = n - 1; p >= 0; p--) {
    const c = cells[p], base = p * S, nb = (p + 1) * S;
    for (let ai = 0; ai < counts[p]; ai++) {
      const s = active[base + ai];
      if (c !== FILLED) { const t = transE[s]; if (t >= 0 && bwd[nb + t]) { bwd[base + s] = 1; continue; } }
      if (c !== EMPTY) { const t = transF[s]; if (t >= 0 && bwd[nb + t]) bwd[base + s] = 1; }
    }
  }
  for (let p = 0; p < n; p++) {
    let canFill = false, canEmpty = false;
    const c = cells[p], base = p * S, nb = (p + 1) * S;
    for (let ai = 0; ai < counts[p]; ai++) {
      const s = active[base + ai];
      if (!bwd[base + s]) continue;
      if (c !== EMPTY) { const t = transF[s]; if (t >= 0 && bwd[nb + t]) canFill = true; }
      if (c !== FILLED) { const t = transE[s]; if (t >= 0 && bwd[nb + t]) canEmpty = true; }
      if (canFill && canEmpty) break;
    }
    forced[p] = canFill && !canEmpty ? FILLED : canEmpty && !canFill ? EMPTY : UNKNOWN;
  }
  return { ok: true, forced, count: total };
}

// Fill-share marginals for one line (used only for branching decisions).
function lineShare(cells: Int8Array, blocks: number[]): Float64Array {
  const n = cells.length;
  const A = automaton(blocks);
  const { S, transF, transE, accept } = A;
  const fwd = new Float64Array((n + 1) * S);
  fwd[A.start] = 1;
  for (let p = 0; p < n; p++) {
    const c = cells[p], base = p * S, nb = (p + 1) * S;
    for (let s = 0; s < S; s++) {
      const v = fwd[base + s]; if (!v) continue;
      if (c !== FILLED) { const t = transE[s]; if (t >= 0) fwd[nb + t] = Math.min(CAP, fwd[nb + t] + v); }
      if (c !== EMPTY) { const t = transF[s]; if (t >= 0) fwd[nb + t] = Math.min(CAP, fwd[nb + t] + v); }
    }
  }
  const bwd = new Float64Array((n + 1) * S);
  const lastBase = n * S;
  for (let s = 0; s < S; s++) if (accept[s]) bwd[lastBase + s] = 1;
  for (let p = n - 1; p >= 0; p--) {
    const c = cells[p], base = p * S, nb = (p + 1) * S;
    for (let s = 0; s < S; s++) {
      let v = 0;
      if (c !== FILLED) { const t = transE[s]; if (t >= 0) v += bwd[nb + t]; }
      if (c !== EMPTY) { const t = transF[s]; if (t >= 0) v += bwd[nb + t]; }
      bwd[base + s] = Math.min(CAP, v);
    }
  }
  const share = new Float64Array(n);
  for (let p = 0; p < n; p++) {
    let fw = 0, ew = 0;
    const c = cells[p], base = p * S, nb = (p + 1) * S;
    for (let s = 0; s < S; s++) {
      const fv = fwd[base + s]; if (!fv) continue;
      if (c !== EMPTY) { const t = transF[s]; if (t >= 0) fw = Math.min(CAP, fw + fv * bwd[nb + t]); }
      if (c !== FILLED) { const t = transE[s]; if (t >= 0) ew = Math.min(CAP, ew + fv * bwd[nb + t]); }
    }
    share[p] = fw + ew > 0 ? fw / (fw + ew) : 0;
  }
  return share;
}

// Enumerate placements of a line (deterministic order), capped.
function placements(cells: Int8Array, blocks: number[], cap: number): Int8Array[] {
  const n = cells.length, out: Int8Array[] = [];
  const cur = new Int8Array(n);
  const rec = (pos: number, j: number, runLeft: number, needGap: boolean): void => {
    if (out.length >= cap) return;
    if (pos === n) { if (j === blocks.length && runLeft === 0) out.push(Int8Array.from(cur)); return; }
    const c = cells[pos];
    if (runLeft === 0 && c !== FILLED) { cur[pos] = EMPTY; rec(pos + 1, j, 0, false); }
    if (c !== EMPTY) {
      if (runLeft > 0) { cur[pos] = FILLED; rec(pos + 1, runLeft - 1 === 0 ? j + 1 : j, runLeft - 1, runLeft - 1 === 0); }
      else if (!needGap && j < blocks.length) {
        cur[pos] = FILLED;
        if (blocks[j] === 1) rec(pos + 1, j + 1, 0, true);
        else rec(pos + 1, j, blocks[j] - 1, false);
      }
    }
    cur[pos] = UNKNOWN;
  };
  rec(0, 0, 0, false);
  return out;
}

// Nearest valid placement of a complete line (min cell flips), honouring fixed
// cells. Returns the flip distance (0 iff the line already satisfies its clue).
let dpBuf = new Int32Array(0);
let parentBuf = new Int32Array(0);
function lineBest(line: Int8Array, fixed: Uint8Array, blocks: number[]): { cost: number; placement: Int8Array } {
  const A = automaton(blocks);
  const { S, transF, transE, accept } = A;
  const n = line.length;
  const INF = 1e9;
  const need = (n + 1) * S;
  if (dpBuf.length < need) { dpBuf = new Int32Array(need); parentBuf = new Int32Array(need); }
  const dp = dpBuf, parent = parentBuf;
  dp.fill(INF, 0, need);
  dp[A.start] = 0;
  for (let p = 0; p < n; p++) {
    const base = p * S, nb = (p + 1) * S;
    const lv = line[p], fx = fixed[p];
    for (let s = 0; s < S; s++) {
      const cur = dp[base + s];
      if (cur >= INF) continue;
      if (!fx || lv === EMPTY) {
        const t = transE[s];
        if (t >= 0) {
          const cst = cur + (lv === EMPTY ? 0 : 1);
          if (cst < dp[nb + t]) { dp[nb + t] = cst; parent[nb + t] = s; }
        }
      }
      if (!fx || lv === FILLED) {
        const t = transF[s];
        if (t >= 0) {
          const cst = cur + (lv === FILLED ? 0 : 1);
          if (cst < dp[nb + t]) { dp[nb + t] = cst; parent[nb + t] = s; }
        }
      }
    }
  }
  let bestS = -1, bestC = INF;
  const lastBase = n * S;
  for (let s = 0; s < S; s++) if (accept[s] && dp[lastBase + s] < bestC) { bestC = dp[lastBase + s]; bestS = s; }
  const placement = new Int8Array(n);
  if (bestS < 0) return { cost: INF, placement };
  let s = bestS;
  for (let p = n - 1; p >= 0; p--) {
    const ps = parent[(p + 1) * S + s];
    placement[p] = transF[ps] === s && transE[ps] !== s ? FILLED : transE[ps] === s && transF[ps] !== s ? EMPTY : line[p] === FILLED ? FILLED : EMPTY;
    // When both transitions land on s (cannot happen: F and E targets differ by mode), fall back above.
    if (transF[ps] === s && transE[ps] === s) placement[p] = line[p];
    s = ps;
  }
  return { cost: bestC, placement };
}

// ---- Solver ---------------------------------------------------------------
function solve(p: Puzzle): Int8Array {
  const { w, h } = p;
  const area = w * h;
  const rowCells = (g: Int8Array, r: number) => g.slice(r * w, r * w + w);
  const colCells = (g: Int8Array, c: number) => {
    const a = new Int8Array(h);
    for (let r = 0; r < h; r++) a[r] = g[r * w + c];
    return a;
  };
  const cache = new Map<string, LineInfo>();
  const info = (cells: Int8Array, blocks: number[]): LineInfo => {
    let key = blocks.join(",") + "|";
    for (let i = 0; i < cells.length; i++) key += cells[i] + 1;
    let v = cache.get(key);
    if (!v) {
      if (cache.size > 300000) cache.clear();
      v = lineInfo(cells, blocks);
      cache.set(key, v);
    }
    return v;
  };

  interface LineState { row: Array<LineInfo | null>; col: Array<LineInfo | null>; }
  const freshState = (): LineState => ({ row: new Array(h).fill(null), col: new Array(w).fill(null) });
  const cloneState = (s: LineState): LineState => ({ row: s.row.slice(), col: s.col.slice() });

  function propagate(g: Int8Array, seeds?: number[], state?: LineState): boolean {
    const queue: number[] = [];
    const inQ = new Uint8Array(h + w);
    const push = (code: number) => { if (!inQ[code]) { inQ[code] = 1; queue.push(code); } };
    if (seeds) for (const s of seeds) push(s);
    else { for (let r = 0; r < h; r++) push(r); for (let c = 0; c < w; c++) push(h + c); }
    for (let qi = 0; qi < queue.length; qi++) {
      const code = queue[qi];
      inQ[code] = 0;
      const isRow = code < h, idx = isRow ? code : code - h;
      const cells = isRow ? rowCells(g, idx) : colCells(g, idx);
      const inf = info(cells, isRow ? p.rows[idx] : p.cols[idx]);
      if (state) { if (isRow) state.row[idx] = inf; else state.col[idx] = inf; }
      if (!inf.ok) return false;
      for (let i = 0; i < cells.length; i++) {
        if (cells[i] === UNKNOWN && inf.forced[i] !== UNKNOWN) {
          if (isRow) { g[idx * w + i] = inf.forced[i]; push(h + i); }
          else { g[i * w + idx] = inf.forced[i]; push(i); }
        }
      }
    }
    return true;
  }

  // Deterministic PRNG seeded from the puzzle content.
  let hash = 2166136261;
  const mix = (n: number) => { hash ^= n & 0xff; hash = Math.imul(hash, 16777619); };
  for (const b of [...p.rows.flat(), ...p.cols.flat()]) mix(b);
  mix(w); mix(h);
  const rngFor = (restart: number) => {
    let a = (hash ^ Math.imul(restart + 1, 2654435761)) >>> 0;
    return () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // Failed-literal probing on cells of the most constrained lines.
  function probe(g: Int8Array): boolean {
    for (let round = 0; round < 3; round++) {
      const lineList: Array<{ isRow: boolean; idx: number; count: number }> = [];
      for (let r = 0; r < h; r++) {
        const cells = rowCells(g, r);
        if (cells.includes(UNKNOWN)) lineList.push({ isRow: true, idx: r, count: info(cells, p.rows[r]).count });
      }
      for (let c = 0; c < w; c++) {
        const cells = colCells(g, c);
        if (cells.includes(UNKNOWN)) lineList.push({ isRow: false, idx: c, count: info(cells, p.cols[c]).count });
      }
      lineList.sort((a, b) => a.count - b.count);
      const candSet = new Map<number, number>();
      for (const L of lineList.slice(0, 6)) {
        const cells = L.isRow ? rowCells(g, L.idx) : colCells(g, L.idx);
        const shares = lineShare(cells, L.isRow ? p.rows[L.idx] : p.cols[L.idx]);
        for (let i = 0; i < cells.length; i++) {
          if (cells[i] !== UNKNOWN) continue;
          candSet.set(L.isRow ? L.idx * w + i : i * w + L.idx, shares[i]);
        }
      }
      const cands = [...candSet.entries()]
        .sort((a, b) => Math.abs(a[1] - 0.5) - Math.abs(b[1] - 0.5) || a[0] - b[0])
        .slice(0, 20);
      if (!cands.length) return true;
      let forcedAny = false;
      for (const [pos] of cands) {
        if (g[pos] !== UNKNOWN) continue;
        const r = Math.floor(pos / w), c = pos % w;
        let fillOk = true, emptyOk = true;
        for (const v of [FILLED, EMPTY]) {
          const g2 = Int8Array.from(g); g2[pos] = v;
          const ok = propagate(g2, [r, h + c]);
          if (v === FILLED) fillOk = ok; else emptyOk = ok;
        }
        if (!fillOk && !emptyOk) return false;
        if (!fillOk || !emptyOk) {
          g[pos] = fillOk ? FILLED : EMPTY;
          if (!propagate(g, [r, h + c])) return false;
          forcedAny = true;
        }
      }
      if (!forcedAny) return true;
    }
    return true;
  }

  function dfs(g: Int8Array, budget: { left: number }, rng: () => number, seeds?: number[], state?: LineState): Int8Array | null {
    if (--budget.left < 0) return null;
    const st = state ?? freshState();
    if (!propagate(g, seeds, st)) return null;
    if (!g.includes(UNKNOWN)) return g;
    let bestCount = Infinity, bestIsRow = true, bestIdx = -1;
    for (let r = 0; r < h; r++) {
      let inf = st.row[r];
      if (!inf) { inf = info(rowCells(g, r), p.rows[r]); st.row[r] = inf; }
      if (inf.count > 1 && inf.count < bestCount) { bestCount = inf.count; bestIsRow = true; bestIdx = r; }
    }
    for (let c = 0; c < w; c++) {
      let inf = st.col[c];
      if (!inf) { inf = info(colCells(g, c), p.cols[c]); st.col[c] = inf; }
      if (inf.count > 1 && inf.count < bestCount) { bestCount = inf.count; bestIsRow = false; bestIdx = c; }
    }
    if (bestIdx < 0) return g;
    const cells = bestIsRow ? rowCells(g, bestIdx) : colCells(g, bestIdx);
    const blocks = bestIsRow ? p.rows[bestIdx] : p.cols[bestIdx];
    const apply = (pl: Int8Array): { g2: Int8Array; seeds: number[] } => {
      const g2 = Int8Array.from(g);
      const seeds: number[] = [bestIsRow ? bestIdx : h + bestIdx];
      for (let i = 0; i < pl.length; i++) {
        const pos = bestIsRow ? bestIdx * w + i : i * w + bestIdx;
        if (g2[pos] !== pl[i]) { g2[pos] = pl[i]; seeds.push(bestIsRow ? h + i : i); }
      }
      return { g2, seeds };
    };
    if (bestCount <= 64) {
      const pls = placements(cells, blocks, 64);
      const share = lineShare(cells, blocks);
      pls.sort((a, b) => {
        let sa = 0, sb = 0;
        for (let i = 0; i < a.length; i++) {
          sa += a[i] === FILLED ? share[i] : 1 - share[i];
          sb += b[i] === FILLED ? share[i] : 1 - share[i];
        }
        return sb - sa;
      });
      for (const pl of pls) {
        const { g2, seeds } = apply(pl);
        const res = dfs(g2, budget, rng, seeds, cloneState(st));
        if (res) return res;
        if (budget.left < 0) return null;
      }
      return null;
    }
    const shares = lineShare(cells, blocks);
    let cellIdx = -1, bestBal = Infinity;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] !== UNKNOWN) continue;
      const bal = Math.abs(shares[i] - 0.5);
      if (bal < bestBal) { bestBal = bal; cellIdx = i; }
    }
    const share = shares[cellIdx];
    let order = share >= 0.5 ? [FILLED, EMPTY] : [EMPTY, FILLED];
    if (rng() < 0.25) order = [order[1], order[0]];
    const pos = bestIsRow ? bestIdx * w + cellIdx : cellIdx * w + bestIdx;
    for (const v of order) {
      const g2 = Int8Array.from(g); g2[pos] = v;
      const res = dfs(g2, budget, rng, [Math.floor(pos / w), h + (pos % w)], cloneState(st));
      if (res) return res;
      if (budget.left < 0) return null;
    }
    return null;
  }

  // Sample one placement of a line, weighted by exact placement counts.
  function samplePlacement(cells: Int8Array, blocks: number[], rng: () => number, bias?: Float64Array): Int8Array | null {
    const n = cells.length;
    const A = automaton(blocks);
    const { S, transF, transE, accept } = A;
    const need = (n + 1) * S;
    if (fwdBuf.length < need) { fwdBuf = new Float64Array(need); bwdBuf = new Uint8Array(need); }
    const fwd = fwdBuf;
    fwd.fill(0, 0, need);
    fwd[A.start] = 1;
    for (let p = 0; p < n; p++) {
      const c = cells[p], base = p * S, nb = (p + 1) * S;
      for (let s = 0; s < S; s++) {
        const v = fwd[base + s]; if (!v) continue;
        if (c !== FILLED) { const t = transE[s]; if (t >= 0) fwd[nb + t] = Math.min(CAP, fwd[nb + t] + v); }
        if (c !== EMPTY) { const t = transF[s]; if (t >= 0) fwd[nb + t] = Math.min(CAP, fwd[nb + t] + v); }
      }
    }
    // Backward weights: number of completions from each state.
    const bwdW = new Float64Array(need);
    const lastBase = n * S;
    for (let s = 0; s < S; s++) if (accept[s]) bwdW[lastBase + s] = 1;
    for (let p = n - 1; p >= 0; p--) {
      const c = cells[p], base = p * S, nb = (p + 1) * S;
      for (let s = 0; s < S; s++) {
        let v = 0;
        if (c !== FILLED) { const t = transE[s]; if (t >= 0) v += bwdW[nb + t]; }
        if (c !== EMPTY) { const t = transF[s]; if (t >= 0) v += bwdW[nb + t]; }
        bwdW[base + s] = Math.min(CAP, v);
      }
    }
    if (bwdW[A.start] === 0) return null;
    const out = new Int8Array(n);
    let s = A.start;
    for (let p = 0; p < n; p++) {
      const c = cells[p], nb = (p + 1) * S;
      const tE = c !== FILLED ? transE[s] : -1;
      const tF = c !== EMPTY ? transF[s] : -1;
      let wE = tE >= 0 ? bwdW[nb + tE] : 0;
      let wF = tF >= 0 ? bwdW[nb + tF] : 0;
      if (bias) {
        const q = Math.min(0.98, Math.max(0.02, bias[p]));
        wF *= q * q;
        wE *= (1 - q) * (1 - q);
      }
      if (wE + wF === 0) return null;
      if (rng() < wF / (wE + wF)) { out[p] = FILLED; s = tF; }
      else { out[p] = EMPTY; s = tE; }
    }
    return out;
  }

  // Randomized greedy construction: repeatedly place the lowest-entropy
  // line by exact-count sampling, propagate, restart on contradiction.
  function greedyConstruct(root: Int8Array, restarts: number, seedBase: number): Int8Array | null {
    for (let restart = 0; restart < restarts; restart++) {
      const rng = rngFor(seedBase + restart * 13);
      const g = Int8Array.from(root);
      let ok = true;
      for (let iter = 0; iter < h + w + 5; iter++) {
        if (!propagate(g)) { ok = false; break; }
        if (!g.includes(UNKNOWN)) return g;
        // Choose line with lowest total share entropy among lines with unknowns.
        let bestCode = -1, bestEnt = Infinity;
        for (let r = 0; r < h; r++) {
          const cells = rowCells(g, r);
          if (!cells.includes(UNKNOWN)) continue;
          const shares = lineShare(cells, p.rows[r]);
          let ent = 0;
          for (let i = 0; i < w; i++) { const q = shares[i]; if (q > 0 && q < 1) ent += -q * Math.log(q) - (1 - q) * Math.log(1 - q); }
          if (ent < bestEnt) { bestEnt = ent; bestCode = r; }
        }
        for (let c = 0; c < w; c++) {
          const cells = colCells(g, c);
          if (!cells.includes(UNKNOWN)) continue;
          const shares = lineShare(cells, p.cols[c]);
          let ent = 0;
          for (let i = 0; i < h; i++) { const q = shares[i]; if (q > 0 && q < 1) ent += -q * Math.log(q) - (1 - q) * Math.log(1 - q); }
          if (ent < bestEnt) { bestEnt = ent; bestCode = h + c; }
        }
        if (bestCode < 0) return g;
        const isRow = bestCode < h, idx = isRow ? bestCode : bestCode - h;
        const cells = isRow ? rowCells(g, idx) : colCells(g, idx);
        const bias = new Float64Array(cells.length);
        if (isRow) for (let c = 0; c < w; c++) bias[c] = lineShare(colCells(g, c), p.cols[c])[idx];
        else for (let r = 0; r < h; r++) bias[r] = lineShare(rowCells(g, r), p.rows[r])[idx];
        const pl = samplePlacement(cells, isRow ? p.rows[idx] : p.cols[idx], rng, bias);
        if (!pl) { ok = false; break; }
        for (let i = 0; i < pl.length; i++) g[isRow ? idx * w + i : i * w + idx] = pl[i];
      }
      if (ok && !g.includes(UNKNOWN)) return g;
    }
    return null;
  }

  // ---- Fast boolean line solver + probing + DFS ---------------------------
  // Block-placement DP: feasF[j][i] = first j blocks fit in [0,i);
  // feasB[j][i] = blocks j.. fit in [i,L). O(k*L) per line.
  function solveLineBool(line: Int8Array, blocks: number[], out: Int8Array): boolean {
    const L = line.length, k = blocks.length;
    const emptyPre = new Int32Array(L + 1), filledPre = new Int32Array(L + 1);
    for (let i = 0; i < L; i++) {
      emptyPre[i + 1] = emptyPre[i] + (line[i] === EMPTY ? 1 : 0);
      filledPre[i + 1] = filledPre[i] + (line[i] === FILLED ? 1 : 0);
    }
    const noEmpty = (a: number, b: number) => emptyPre[b] - emptyPre[a] === 0;
    const noFilled = (a: number, b: number) => filledPre[b] - filledPre[a] === 0;
    const W = L + 1;
    const feasF = new Uint8Array((k + 1) * W);
    for (let i = 0; i <= L; i++) feasF[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = blocks[j - 1];
      for (let i = 1; i <= L; i++) {
        let ok = feasF[j * W + i - 1] === 1 && line[i - 1] !== FILLED;
        const s = i - len;
        if (!ok && s >= 0 && noEmpty(s, i)) {
          ok = j === 1 ? feasF[s] === 1 : s >= 1 && line[s - 1] !== FILLED && feasF[(j - 1) * W + s - 1] === 1;
        }
        feasF[j * W + i] = ok ? 1 : 0;
      }
    }
    if (feasF[k * W + L] !== 1) return false;
    const feasB = new Uint8Array((k + 1) * W);
    for (let i = 0; i <= L; i++) feasB[k * W + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = blocks[j];
      for (let i = L - 1; i >= 0; i--) {
        let ok = line[i] !== FILLED && feasB[j * W + i + 1] === 1;
        const e = i + len;
        if (!ok && e <= L && noEmpty(i, e)) {
          ok = j === k - 1 ? feasB[k * W + e] === 1 : e < L && line[e] !== FILLED && feasB[(j + 1) * W + e + 1] === 1;
        }
        feasB[j * W + i] = ok ? 1 : 0;
      }
    }
    for (let i = 0; i < L; i++) {
      if (line[i] !== UNKNOWN) { out[i] = line[i]; continue; }
      let canEmpty = false;
      for (let j = 0; j <= k; j++) if (feasF[j * W + i] === 1 && feasB[j * W + i + 1] === 1) { canEmpty = true; break; }
      let canFill = false;
      for (let j = 0; j < k && !canFill; j++) {
        const len = blocks[j];
        for (let s = Math.max(0, i - len + 1); s <= i; s++) {
          const e = s + len;
          if (e > L || !noEmpty(s, e)) continue;
          const preOk = s === 0 ? feasF[j * W] === 1 : line[s - 1] !== FILLED && feasF[j * W + s - 1] === 1;
          if (!preOk) continue;
          const sufOk = e === L ? feasB[(j + 1) * W + L] === 1 : line[e] !== FILLED && feasB[(j + 1) * W + e + 1] === 1;
          if (sufOk) { canFill = true; break; }
        }
      }
      out[i] = canFill && !canEmpty ? FILLED : canEmpty && !canFill ? EMPTY : UNKNOWN;
    }
    return true;
  }

  const lineOut = new Int8Array(512);
  function propagate2(g: Int8Array, seeds?: number[]): boolean {
    const queue: number[] = [];
    const inQ = new Uint8Array(h + w);
    const push = (code: number) => { if (!inQ[code]) { inQ[code] = 1; queue.push(code); } };
    if (seeds) for (const s of seeds) push(s);
    else { for (let r = 0; r < h; r++) push(r); for (let c = 0; c < w; c++) push(h + c); }
    for (let qi = 0; qi < queue.length; qi++) {
      const code = queue[qi];
      inQ[code] = 0;
      const isRow = code < h, idx = isRow ? code : code - h;
      const cells = isRow ? rowCells(g, idx) : colCells(g, idx);
      const out = lineOut.subarray(0, cells.length);
      if (!solveLineBool(cells, isRow ? p.rows[idx] : p.cols[idx], out)) return false;
      for (let i = 0; i < cells.length; i++) {
        if (cells[i] === UNKNOWN && out[i] !== UNKNOWN) {
          if (isRow) { g[idx * w + i] = out[i]; push(h + i); }
          else { g[i * w + idx] = out[i]; push(i); }
        }
      }
    }
    return true;
  }

  // Full probing: try both values for unknown cells; force when one side
  // contradicts. Repeats until a fixed point. Budget counts probed cells.
  function probe2(g: Int8Array, budget: { left: number }): boolean {
    let changed = true;
    while (changed) {
      changed = false;
      for (let pos = 0; pos < area; pos++) {
        if (g[pos] !== UNKNOWN) continue;
        if (--budget.left < 0) return true;
        const r = Math.floor(pos / w), c = pos % w;
        let fillOk = true, emptyOk = true;
        for (const v of [FILLED, EMPTY]) {
          const g2 = Int8Array.from(g); g2[pos] = v;
          const ok = propagate2(g2, [r, h + c]);
          if (v === FILLED) fillOk = ok; else emptyOk = ok;
          if (!ok) break;
        }
        if (!fillOk && !emptyOk) return false;
        if (!fillOk || !emptyOk) {
          g[pos] = fillOk ? FILLED : EMPTY;
          if (!propagate2(g, [r, h + c])) return false;
          changed = true;
        }
      }
    }
    return true;
  }

  function dfs2(g: Int8Array, budget: { left: number }, probeBudget: { left: number }): Int8Array | null {
    if (--budget.left < 0) return null;
    if (!propagate2(g)) return null;
    if (!probe2(g, probeBudget)) return null;
    if (!g.includes(UNKNOWN)) return g;
    // Branch on the unknown cell of the line with fewest unknowns.
    let bestPos = -1, bestUnknowns = Infinity;
    for (let r = 0; r < h; r++) {
      let cnt = 0, first = -1;
      for (let c = 0; c < w; c++) if (g[r * w + c] === UNKNOWN) { cnt++; if (first < 0) first = r * w + c; }
      if (cnt > 0 && cnt < bestUnknowns) { bestUnknowns = cnt; bestPos = first; }
    }
    for (let c = 0; c < w; c++) {
      let cnt = 0, first = -1;
      for (let r = 0; r < h; r++) if (g[r * w + c] === UNKNOWN) { cnt++; if (first < 0) first = r * w + c; }
      if (cnt > 0 && cnt < bestUnknowns) { bestUnknowns = cnt; bestPos = first; }
    }
    if (bestPos < 0) return g;
    const r = Math.floor(bestPos / w), c = bestPos % w;
    const share = lineShare(rowCells(g, r), p.rows[r])[c];
    const order = share >= 0.5 ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of order) {
      const g2 = Int8Array.from(g); g2[bestPos] = v;
      const res = dfs2(g2, budget, probeBudget);
      if (res) return res;
      if (budget.left < 0) return null;
    }
    return null;
  }

  // ---- Line-repair local search ------------------------------------------
  // Cost of a line = exact DP flip-distance to its nearest valid placement.
  // A step replaces one violated line by that nearest placement.
  const distCache = new Map<string, { cost: number; placement: Int8Array }>();
  function lineDist(line: Int8Array, fixed: Uint8Array, blocks: number[]): { cost: number; placement: Int8Array } {
    let key = blocks.join(",") + "|";
    for (let i = 0; i < line.length; i++) key += (line[i] === FILLED ? "2" : "0") + (fixed[i] ? "1" : "0");
    let v = distCache.get(key);
    if (!v) {
      if (distCache.size > 200000) distCache.clear();
      v = lineBest(line, fixed, blocks);
      distCache.set(key, v);
    }
    return v;
  }

  let bestFallback: Int8Array | null = null;
  let bestFallbackCost = Infinity;

  // Cheap run-length mismatch of a complete line (0 iff satisfied).
  function runCost(line: Int8Array, blocks: number[]): number {
    let cost = 0, run = 0, bi = 0;
    const runs: number[] = [];
    for (let i = 0; i < line.length; i++) {
      if (line[i] === FILLED) run++;
      else if (run) { runs.push(run); run = 0; }
    }
    if (run) runs.push(run);
    const m = Math.min(runs.length, blocks.length);
    for (let i = 0; i < m; i++) cost += Math.abs(runs[i] - blocks[i]);
    for (let i = m; i < runs.length; i++) cost += runs[i] + 2;
    for (let i = m; i < blocks.length; i++) cost += blocks[i] + 2;
    void bi;
    return cost;
  }

  // Exact-distance descent: two move types, both scored by the DP flip
  // distance. (A) replace a violated line by its nearest valid placement;
  // (B) flip one cell. Apply the best improving move found among sampled
  // violated lines; perturb the best grid when no sampled move improves.
  function lineRepair(base: Int8Array, stepBudget: number, seed: number): Int8Array | null {
    const fixed = new Uint8Array(area);
    for (let i = 0; i < area; i++) if (base[i] !== UNKNOWN) fixed[i] = 1;
    const rowFixed: Uint8Array[] = [], colFixed: Uint8Array[] = [];
    for (let r = 0; r < h; r++) rowFixed.push(fixed.slice(r * w, r * w + w));
    for (let c = 0; c < w; c++) {
      const a = new Uint8Array(h);
      for (let r = 0; r < h; r++) a[r] = fixed[r * w + c];
      colFixed.push(a);
    }
    const rng = rngFor(seed);
    const rowShare: Float64Array[] = [], colShare: Float64Array[] = [];
    for (let r = 0; r < h; r++) rowShare.push(lineShare(rowCells(base, r), p.rows[r]));
    for (let c = 0; c < w; c++) colShare.push(lineShare(colCells(base, c), p.cols[c]));
    const g = new Int8Array(area);
    const rowDist = new Float64Array(h), colDist = new Float64Array(w);
    let totalDist = 0;
    const recomputeAll = (): void => {
      totalDist = 0;
      for (let r = 0; r < h; r++) { rowDist[r] = lineDist(rowCells(g, r), rowFixed[r], p.rows[r]).cost; totalDist += rowDist[r]; }
      for (let c = 0; c < w; c++) { colDist[c] = lineDist(colCells(g, c), colFixed[c], p.cols[c]).cost; totalDist += colDist[c]; }
    };
    const initGrid = (sample: boolean): void => {
      for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
        const pos = r * w + c;
        if (fixed[pos]) { g[pos] = base[pos]; continue; }
        const prob = (rowShare[r][c] + colShare[c][r]) / 2;
        g[pos] = sample ? (rng() < prob ? FILLED : EMPTY) : (prob >= 0.5 ? FILLED : EMPTY);
      }
      recomputeAll();
    };
    // Delta of replacing line `code` by its nearest placement (negative = better).
    const lineReplaceDelta = (code: number): { delta: number; placement: Int8Array; changed: number[] } => {
      const isRow = code < h, idx = isRow ? code : code - h;
      const line = isRow ? rowCells(g, idx) : colCells(g, idx);
      const { placement } = lineDist(line, isRow ? rowFixed[idx] : colFixed[idx], isRow ? p.rows[idx] : p.cols[idx]);
      const changed: number[] = [];
      const saved: number[] = [];
      for (let i = 0; i < placement.length; i++) {
        const pos = isRow ? idx * w + i : i * w + idx;
        if (g[pos] !== placement[i]) { changed.push(i); saved.push(g[pos]); g[pos] = placement[i]; }
      }
      let delta = -(isRow ? rowDist[idx] : colDist[idx]);
      for (const i of changed) {
        if (isRow) delta += lineDist(colCells(g, i), colFixed[i], p.cols[i]).cost - colDist[i];
        else delta += lineDist(rowCells(g, i), rowFixed[i], p.rows[i]).cost - rowDist[i];
      }
      for (let k = 0; k < changed.length; k++) {
        const i = changed[k];
        g[isRow ? idx * w + i : i * w + idx] = saved[k];
      }
      return { delta, placement, changed };
    };
    const applyLineReplace = (code: number, placement: Int8Array, changed: number[]): void => {
      const isRow = code < h, idx = isRow ? code : code - h;
      for (const i of changed) g[isRow ? idx * w + i : i * w + idx] = placement[i];
      if (isRow) {
        totalDist -= rowDist[idx]; rowDist[idx] = 0;
        for (const c of changed) { totalDist -= colDist[c]; colDist[c] = lineDist(colCells(g, c), colFixed[c], p.cols[c]).cost; totalDist += colDist[c]; }
      } else {
        totalDist -= colDist[idx]; colDist[idx] = 0;
        for (const r of changed) { totalDist -= rowDist[r]; rowDist[r] = lineDist(rowCells(g, r), rowFixed[r], p.rows[r]).cost; totalDist += rowDist[r]; }
      }
    };
    const flipCell = (pos: number): void => {
      const r = Math.floor(pos / w), c = pos % w;
      g[pos] = g[pos] === FILLED ? EMPTY : FILLED;
      totalDist -= rowDist[r] + colDist[c];
      rowDist[r] = lineDist(rowCells(g, r), rowFixed[r], p.rows[r]).cost;
      colDist[c] = lineDist(colCells(g, c), colFixed[c], p.cols[c]).cost;
      totalDist += rowDist[r] + colDist[c];
    };
    initGrid(false);
    if (totalDist === 0) return g;
    let bestTotal = totalDist;
    let bestGrid = Int8Array.from(g);
    let sinceBest = 0;
    const perturbAfter = 40;
    for (let step = 0; step < stepBudget; step++) {
      const violated: number[] = [];
      for (let r = 0; r < h; r++) if (rowDist[r] > 0) violated.push(r);
      for (let c = 0; c < w; c++) if (colDist[c] > 0) violated.push(h + c);
      if (!violated.length) return g;
      // Sample violated lines; take the best improving line replacement.
      let bestDelta = 0, bestCode = -1, bestPlacement: Int8Array | null = null, bestChanged: number[] = [];
      const sampleN = Math.min(violated.length, 10);
      for (let s = 0; s < sampleN; s++) {
        const code = violated[Math.floor(rng() * violated.length)];
        const { delta, placement, changed } = lineReplaceDelta(code);
        if (delta < bestDelta) { bestDelta = delta; bestCode = code; bestPlacement = placement; bestChanged = changed; }
      }
      if (bestCode >= 0 && bestPlacement) {
        applyLineReplace(bestCode, bestPlacement, bestChanged);
      } else {
        // Best single-cell flip inside one violated line (exact delta).
        const code = violated[Math.floor(rng() * violated.length)];
        const isRow = code < h, idx = isRow ? code : code - h;
        const len = isRow ? w : h;
        let flipPos = -1, flipDelta = Infinity;
        for (let i = 0; i < len; i++) {
          const pos = isRow ? idx * w + i : i * w + idx;
          if (fixed[pos]) continue;
          const r = Math.floor(pos / w), c = pos % w;
          const before = rowDist[r] + colDist[c];
          g[pos] = g[pos] === FILLED ? EMPTY : FILLED;
          const after = lineDist(rowCells(g, r), rowFixed[r], p.rows[r]).cost + lineDist(colCells(g, c), colFixed[c], p.cols[c]).cost;
          g[pos] = g[pos] === FILLED ? EMPTY : FILLED;
          const delta = after - before;
          if (delta < flipDelta) { flipDelta = delta; flipPos = pos; }
        }
        if (flipPos >= 0 && flipDelta < 0) flipCell(flipPos);
        else {
          // Perturb: restore best grid, flip a few cells in violated lines.
          g.set(bestGrid);
          recomputeAll();
          const flips = 5 + Math.floor(rng() * 8);
          for (let k = 0; k < flips; k++) {
            for (let tries = 0; tries < 12; tries++) {
              const pos = Math.floor(rng() * area);
              if (fixed[pos]) continue;
              const r = Math.floor(pos / w), c = pos % w;
              if (rowDist[r] === 0 && colDist[c] === 0) continue;
              flipCell(pos);
              break;
            }
          }
          if (totalDist === 0) return g;
          sinceBest = 0;
          continue;
        }
      }
      if (totalDist === 0) return g;
      if (totalDist < bestTotal) { bestTotal = totalDist; bestGrid = Int8Array.from(g); sinceBest = 0; }
      else if (++sinceBest > perturbAfter) {
        g.set(bestGrid);
        recomputeAll();
        const flips = 5 + Math.floor(rng() * 8);
        for (let k = 0; k < flips; k++) {
          for (let tries = 0; tries < 12; tries++) {
            const pos = Math.floor(rng() * area);
            if (fixed[pos]) continue;
            const r = Math.floor(pos / w), c = pos % w;
            if (rowDist[r] === 0 && colDist[c] === 0) continue;
            flipCell(pos);
            break;
          }
        }
        if (totalDist === 0) return g;
        sinceBest = 0;
      }
    }
    if (bestTotal < bestFallbackCost) { bestFallbackCost = bestTotal; bestFallback = bestGrid; }
    return bestTotal === 0 ? bestGrid : null;
  }

  // Deterministic budgets by area (calibrated so a 10-puzzle set stays ≤60 s).
  const dfsBudget = area <= 700 ? 20000 : area <= 1600 ? 8000 : area <= 3600 ? 3000 : 1200;
  const repairSteps = area <= 700 ? 800 : area <= 1600 ? 1200 : area <= 3600 ? 1600 : 2000;

  const root = new Int8Array(area);
  if (!propagate(root)) return root.map((v) => (v === UNKNOWN ? EMPTY : v));
  if (!probe(root)) return root.map((v) => (v === UNKNOWN ? EMPTY : v));
  if (!root.includes(UNKNOWN)) return root;

  const d2 = dfs2(Int8Array.from(root), { left: area <= 3600 ? 4000 : 120 }, { left: area <= 3600 ? 300000 : 15000 });
  if (d2) return d2;
  if (area <= 3600) {
    const gc = greedyConstruct(root, 60, 5000);
    if (gc) return gc;
    for (let seed = 0; seed < 3; seed++) {
      const lr = lineRepair(root, repairSteps, 1000 + seed * 7);
      if (lr) return lr;
    }
    const r1 = dfs(Int8Array.from(root), { left: dfsBudget }, rngFor(0));
    if (r1) return r1;
  } else {
    const lr = lineRepair(root, 200, 1000);
    if (lr) return lr;
  }
  if (bestFallback) return bestFallback;
  const out = Int8Array.from(root);
  for (let i = 0; i < out.length; i++) if (out[i] === UNKNOWN) out[i] = EMPTY;
  return out;
}

function render(p: Puzzle, g: Int8Array): string {
  const lines: string[] = [];
  for (let r = 0; r < p.h; r++) {
    let s = "";
    for (let c = 0; c < p.w; c++) s += g[r * p.w + c] === FILLED ? "#" : ".";
    lines.push(s);
  }
  return lines.join("\n") + "\n";
}

// ---- Driver ---------------------------------------------------------------
function findPuzzles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name === "puzzle.txt" || name.endsWith(".txt")) out.push(path);
    }
  };
  walk(dir);
  return out.sort();
}

function main(): void {
  const inputDir = process.argv[2] ?? process.env.MAKEFUN_INPUT_DIR ?? (existsSync("/input") ? "/input" : "input");
  const outputDir = process.argv[3] ?? process.env.MAKEFUN_OUTPUT_DIR ?? (existsSync("/output") ? "/output" : "output");
  for (const file of findPuzzles(inputDir)) {
    const puzzle = parsePuzzle(readFileSync(file, "utf8"));
    const grid = solve(puzzle);
    const rel = relative(inputDir, file);
    const outPath = join(outputDir, dirname(rel), "solution.txt");
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, render(puzzle, grid));
  }
}

main();
