// Only explicit, nonblank staff/date cells may replace existing shifts.
const key = r => `${r.userId}|${r.date}`;
const same = (a, b) => a.userId && a.userId === b.userId && a.date === b.date && a.start === b.start && a.end === b.end && Number(a.breakMinutes) === Number(b.breakMinutes) && a.note === b.note;
export function mergeImport(existing, report, mode = "append") {
  if (!["append", "replace"].includes(mode)) throw Error("取込方法が不正です。");
  if (mode === "replace" && report.coverage.some(r => !r.userId)) throw Error("部分更新は全スタッフの登録・対応付け後に再解析してください。休みのセルも登録が必要です。");
  const targets = new Set(report.coverage.filter(r => r.userId).map(key));
  const removed = mode === "replace" ? existing.filter(r => targets.has(key(r))) : [];
  const kept = mode === "replace" ? existing.filter(r => !targets.has(key(r))) : existing;
  // Skip only records already present before this import; duplicates within Excel remain visible.
  const added = report.rows.filter(r => !kept.some(old => same(old, r)));
  return { rows: [...kept, ...added], removed, added, skipped: report.rows.length - added.length };
}
