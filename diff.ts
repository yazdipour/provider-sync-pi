/** Line diffing for models.json: LCS over lines with prefix/suffix trimming. */

export type DiffOp = { kind: "eq" | "del" | "add"; text: string };

function toLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function diffLines(before: string, after: string): DiffOp[] {
  const a = toLines(before);
  const b = toLines(after);
  const ops: DiffOp[] = [];

  // Trim the common prefix/suffix so the DP table stays small for localized JSON edits.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  for (let i = 0; i < start; i++) ops.push({ kind: "eq", text: a[i] });

  const am = a.slice(start, endA);
  const bm = b.slice(start, endB);
  const n = am.length;
  const m = bm.length;

  if (n === 0 || m === 0 || n * m > 9_000_000) {
    // Degenerate or oversized middle: a plain delete+add block is correct, just not minimal.
    for (const line of am) ops.push({ kind: "del", text: line });
    for (const line of bm) ops.push({ kind: "add", text: line });
  } else {
    // lcs[i * (m + 1) + j] = length of the LCS of am[i..] and bm[j..]
    const lcs = new Int32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * (m + 1) + j] = am[i] === bm[j]
          ? lcs[(i + 1) * (m + 1) + j + 1] + 1
          : Math.max(lcs[(i + 1) * (m + 1) + j], lcs[i * (m + 1) + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        ops.push({ kind: "eq", text: am[i] });
        i++;
        j++;
      } else if (lcs[(i + 1) * (m + 1) + j] >= lcs[i * (m + 1) + j + 1]) {
        ops.push({ kind: "del", text: am[i] });
        i++;
      } else {
        ops.push({ kind: "add", text: bm[j] });
        j++;
      }
    }
    while (i < n) {
      ops.push({ kind: "del", text: am[i] });
      i++;
    }
    while (j < m) {
      ops.push({ kind: "add", text: bm[j] });
      j++;
    }
  }

  for (let i = endA; i < a.length; i++) ops.push({ kind: "eq", text: a[i] });
  return ops;
}

/** Git-style unified diff with 3 lines of context. Returns "" when there is no change. */
export function unifiedDiff(
  before: string,
  after: string,
  context = 3,
  beforeLabel = "before",
  afterLabel = "after",
): string {
  const ops = diffLines(before, after);
  if (!ops.some(op => op.kind !== "eq")) return "";

  const n = ops.length;
  const beforeNo = new Array<number>(n);
  const afterNo = new Array<number>(n);
  let aLine = 1;
  let bLine = 1;
  for (let k = 0; k < n; k++) {
    beforeNo[k] = aLine;
    afterNo[k] = bLine;
    if (ops[k].kind === "eq") {
      aLine++;
      bLine++;
    } else if (ops[k].kind === "del") {
      aLine++;
    } else {
      bLine++;
    }
  }

  const changedAt: number[] = [];
  for (let k = 0; k < n; k++) if (ops[k].kind !== "eq") changedAt.push(k);

  // Cluster changed lines; a gap longer than 2*context equal lines starts a new hunk.
  const clusters: Array<[number, number]> = [];
  for (const index of changedAt) {
    const last = clusters[clusters.length - 1];
    if (last && index - last[1] <= 2 * context + 1) last[1] = index;
    else clusters.push([index, index]);
  }

  const lines: string[] = [`--- ${beforeLabel}`, `+++ ${afterLabel}`];
  for (const [first, last] of clusters) {
    const start = Math.max(0, first - context);
    const end = Math.min(n - 1, last + context);
    let aCount = 0;
    let bCount = 0;
    for (let k = start; k <= end; k++) {
      if (ops[k].kind !== "add") aCount++;
      if (ops[k].kind !== "del") bCount++;
    }
    // Git convention: an empty side reports the line *after* the last consumed line.
    const aStart = aCount === 0 ? beforeNo[start] - 1 : beforeNo[start];
    const bStart = bCount === 0 ? afterNo[start] - 1 : afterNo[start];
    lines.push(
      `@@ -${aStart}${aCount === 1 ? "" : `,${aCount}`} +${bStart}${bCount === 1 ? "" : `,${bCount}`} @@`,
    );
    for (let k = start; k <= end; k++) {
      const op = ops[k];
      lines.push(`${op.kind === "add" ? "+" : op.kind === "del" ? "-" : " "}${op.text}`);
    }
  }
  return lines.join("\n");
}
