export function validMonth(m) {
  return (
    typeof m === "string" &&
    /^\d{4}-(0[1-9]|1[0-2])$/.test(m) &&
    +m.slice(0, 4) >= 2000 &&
    +m.slice(0, 4) <= 2100
  );
}
export function minutes(s) {
  if (typeof s !== "string" || !/^\d{2}:\d{2}$/.test(s)) return NaN;
  const [h, m] = s.split(":").map(Number);
  return h <= 24 && m < 60 && (h < 24 || m === 0) ? h * 60 + m : NaN;
}
export function validateShifts(rows, month, users) {
  if (!validMonth(month)) throw Error("対象月が正しくありません。");
  if (!Array.isArray(rows) || rows.length > 3000)
    throw Error("シフトは3,000件以内にしてください。");
  const ids = new Set(users.map((u) => u.id));
  const normalized = [];
  for (const [i, r] of rows.entries()) {
    const day = Number(String(r.date).slice(-2));
    const max = new Date(
      Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0),
    ).getUTCDate();
    if (!ids.has(r.userId))
      throw Error(`${i + 1}行目：スタッフを選択してください。`);
    if (
      typeof r.date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(r.date) ||
      !r.date.startsWith(month + "-") ||
      day < 1 ||
      day > max
    )
      throw Error(`${i + 1}行目：日付が対象月と一致しません。`);
    const start = minutes(r.start),
      end = minutes(r.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end)
      throw Error(`${i + 1}行目：開始・終了時刻を確認してください（同日内）。`);
    const breakMinutes = Number(r.breakMinutes ?? 0);
    if (
      !Number.isInteger(breakMinutes) ||
      breakMinutes < 0 ||
      breakMinutes >= end - start
    )
      throw Error(`${i + 1}行目：休憩時間を確認してください。`);
    if (typeof r.note !== "string" || r.note.length > 200)
      throw Error(`${i + 1}行目：メモは200文字以内です。`);
    normalized.push({
      userId: r.userId,
      date: r.date,
      start: r.start,
      end: r.end,
      breakMinutes,
      note: r.note,
    });
  }
  const conflicts = findOverlaps(rows, users);
  if (conflicts.length) throw Error(conflicts.map(c => c.message).join("\n"));
  return normalized;
}
export function findOverlaps(rows, users = []) {
  const groups = new Map(), conflicts = [];
  rows.forEach((r, index) => {
    const identity = r.userId || r.staffKey;
    if (!identity || !Number.isFinite(minutes(r.start)) || !Number.isFinite(minutes(r.end))) return;
    const key = identity + "|" + r.date;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...r, index });
  });
  for (const group of groups.values()) {
    group.sort((a, b) => minutes(a.start) - minutes(b.start));
    for (let i = 0; i < group.length; i++) {
      const a = group[i];
      for (let j = i + 1; j < group.length && minutes(group[j].start) < minutes(a.end); j++) {
        const b = group[j];
        const name = users.find(u => u.id === a.userId)?.name || a.name || a.userId;
        const overlap = `${b.start}〜${minutes(a.end) < minutes(b.end) ? a.end : b.end}`;
        conflicts.push({ indices: [a.index, b.index], message: `${name}・${a.date}：${a.index + 1}行目 ${a.start}〜${a.end}${a.source ? '（' + a.source + '）' : ''} と ${b.index + 1}行目 ${b.start}〜${b.end}${b.source ? '（' + b.source + '）' : ''} が重複（${overlap}）。` });
      }
    }
  }
  return conflicts;
}
