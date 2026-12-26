// Минимальный построчный unified-diff без внешних зависимостей.
// Сначала отрезаются общие префикс/суффикс, затем по середине — LCS.

type Op = { kind: 'same' | 'del' | 'add'; line: string };

function lcsOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ kind: 'add', line }));
  if (m === 0) return a.map((line) => ({ kind: 'del', line }));
  // DP по LCS; для больших вставок выше вызывающий код обрезает края.
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'same', line: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'del', line: a[i] });
      i += 1;
    } else {
      ops.push({ kind: 'add', line: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: 'del', line: a[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: 'add', line: b[j] });
    j += 1;
  }
  return ops;
}

function diffOps(oldLines: string[], newLines: string[]): Op[] {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  let mid: Op[];
  if (midOld.length * midNew.length > 400_000) {
    // Слишком большой объём для точного LCS — показываем консервативно:
    // все удалённые, потом все добавленные строки середины.
    mid = [
      ...midOld.map((line) => ({ kind: 'del' as const, line })),
      ...midNew.map((line) => ({ kind: 'add' as const, line })),
    ];
  } else {
    mid = lcsOps(midOld, midNew);
  }
  return [
    ...oldLines.slice(0, prefix).map((line) => ({ kind: 'same' as const, line })),
    ...mid,
    ...oldLines.slice(oldLines.length - suffix).map((line) => ({ kind: 'same' as const, line })),
  ];
}

/** Текст unified diff с контекстом в 3 строки вокруг групп изменений. */
export function unifiedDiff(oldText: string, newText: string, filename: string): string {
  const oldLines = oldText === '' ? [] : String(oldText).replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const newLines = newText === '' ? [] : String(newText).replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  if (oldText === newText) return `— ${filename}: без изменений —`;
  const ops = diffOps(oldLines, newLines);
  const context = 3;
  const changedIdx = ops.map((op, i) => (op.kind !== 'same' ? i : -1)).filter((i) => i >= 0);
  if (changedIdx.length === 0) return `— ${filename}: без изменений —`;

  let start = Math.max(0, changedIdx[0] - context);
  let end = Math.min(ops.length - 1, changedIdx[changedIdx.length - 1] + context);
  // Расширяем вокруг каждой группы, если группы близко — они сольются при печати.
  const ranges: [number, number][] = [];
  let curStart = start;
  let curEnd = end;
  for (let k = 1; k < changedIdx.length; k += 1) {
    const s = Math.max(0, changedIdx[k] - context);
    const e = Math.min(ops.length - 1, changedIdx[k] + context);
    if (s <= curEnd + 1) {
      curEnd = Math.max(curEnd, e);
    } else {
      ranges.push([curStart, curEnd]);
      curStart = s;
      curEnd = e;
    }
  }
  ranges.push([curStart, curEnd]);

  const out: string[] = [`--- ${filename} (было)`, `+++ ${filename} (станет)`];
  let oldNo = 0;
  let newNo = 0;
  const lineNoBefore = (upto: number): [number, number] => {
    let o = 0;
    let n = 0;
    for (let i = 0; i < upto; i += 1) {
      if (ops[i].kind !== 'add') o += 1;
      if (ops[i].kind !== 'del') n += 1;
    }
    return [o + 1, n + 1];
  };
  for (const [rs, re] of ranges) {
    const [oStart, nStart] = lineNoBefore(rs);
    let oCount = 0;
    let nCount = 0;
    for (let i = rs; i <= re; i += 1) {
      if (ops[i].kind !== 'add') oCount += 1;
      if (ops[i].kind !== 'del') nCount += 1;
    }
    out.push(`@@ -${oStart},${oCount} +${nStart},${nCount} @@`);
    void oldNo;
    void newNo;
    for (let i = rs; i <= re; i += 1) {
      const op = ops[i];
      const prefix = op.kind === 'same' ? ' ' : op.kind === 'del' ? '-' : '+';
      out.push(`${prefix}${op.line}`);
    }
  }
  return out.join('\n');
}
