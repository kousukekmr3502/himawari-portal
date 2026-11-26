import * as XLSX from "xlsx";
const clean = (v) =>
  String(v ?? "")
    .normalize("NFKC")
    .trim();
const key = (v) => clean(v).replace(/[\s　]/g, "");
export function parseTimeRange(value) {
  const raw = clean(value).replace(/[－−–—〜～~]/g, "-");
  const m = raw.match(/^(\d{1,2})(?::(\d{2}))?\s*-\s*(\d{1,2})(?::(\d{2}))?$/);
  if (!m) return null;
  const a = +m[1] * 60 + +(m[2] || 0),
    b = +m[3] * 60 + +(m[4] || 0);
  if (+(m[2] || 0) > 59 || +(m[4] || 0) > 59 || a >= b || b > 1440) return null;
  return {
    start: `${m[1].padStart(2, "0")}:${m[2] || "00"}`,
    end: `${m[3].padStart(2, "0")}:${m[4] || "00"}`,
  };
}
export function loadWorkbook(buffer) {
  if (buffer.byteLength > 5 * 1024 * 1024)
    throw Error("Excelは5MB以内にしてください。");
  const wb = XLSX.read(buffer, {
    type: "array",
    cellDates: false,
    cellNF: true,
    sheetRows: 500,
  });
  if (wb.SheetNames.length > 30)
    throw Error("シート数は30以内にしてください。");
  return wb;
}
export function inspectSheets(wb) {
  return wb.SheetNames.map((name, i) => ({
    name,
    hidden: !!wb.Workbook?.Sheets?.[i]?.Hidden,
  }));
}
export function parseWorkbook(wb, { month, sheets, users = [] }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
    throw Error("対象月を選択してください。");
  const year = +month.slice(0, 4),
    mon = +month.slice(5),
    max = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const rows = [],
    issues = [],
    staff = new Map();
  const coverage = [];
  let converted = 0,
    off = 0,
    weekdayCorrected = 0;
  const issue = (sheet, cell, message) => issues.push({ sheet, cell, message });
  for (const sheetName of sheets) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const sheetMonth = sheetName.match(/(\d{1,2})月/);
    if (sheetMonth && +sheetMonth[1] !== mon)
      throw Error(`${sheetName} は対象月 ${month} と異なります。月ごとに選択し直してください。`);
    const ref = XLSX.utils.decode_range(
      ws["!fullref"] || ws["!ref"] || "A1:A1",
    );
    if (ref.e.r > 499 || ref.e.c > 99)
      throw Error("シートが大きすぎます（500行・100列以内）。");
    let header = -1,
      nameCol = -1;
    for (let r = 0; r <= Math.min(ref.e.r, 20); r++)
      for (let c = 0; c <= ref.e.c; c++) {
        if (
          ["従業員", "スタッフ", "氏名"].includes(
            clean(ws[XLSX.utils.encode_cell({ r, c })]?.v),
          )
        ) {
          header = r;
          nameCol = c;
        }
      }
    if (header < 0) {
      issue(
        sheetName,
        "",
        "「従業員」見出しが見つかりません。このシートは取り込まれていません。",
      );
      continue;
    }
    const cols = [];
    for (let c = nameCol + 1; c <= ref.e.c; c++) {
      const addr = XLSX.utils.encode_cell({ r: header, c }),
        val = clean(ws[addr]?.v),
        d = val.match(/^(\d{1,2})日(?:[（(]([日月火水木金土])[）)])?/);
      if (!d) continue;
      const day = +d[1];
      if (day < 1 || day > max) {
        issue(
          sheetName,
          addr,
          `${day}日は対象月に存在しません。この列は取り込まれていません。`,
        );
        continue;
      }
      const weekday = "日月火水木金土"[
        new Date(Date.UTC(year, mon - 1, day)).getUTCDay()
      ];
      // 曜日はExcelの使い回し表記を信用せず、対象年月と日付から自動補正する。
      if (d[2] && d[2] !== weekday) weekdayCorrected++;
      cols.push({ c, date: `${month}-${String(day).padStart(2, "0")}` });
    }
    if (!cols.length) issue(sheetName, "", "日付列が見つかりません。");
    for (let r = header + 1; r <= ref.e.r; r++) {
      const label = clean(ws[XLSX.utils.encode_cell({ r, c: nameCol })]?.v);
      if (!label) continue;
      const match = label.match(/^(\d{3,})\s*(.+)$/);
      const loginId = match?.[1] || "",
        name = match?.[2] || label,
        staffKey = loginId || key(name);
      const found = (loginId ? users.find((u) => String(u.loginId) === loginId) : null)
        || users.find((u) => key(u.name) === key(name));
      if (staff.has(staffKey) && key(staff.get(staffKey).name) !== key(name))
        issue(
          sheetName,
          XLSX.utils.encode_cell({ r, c: nameCol }),
          `社員番号${loginId}で氏名表記が異なります。登録名を確認してください。`,
        );
      if (!staff.has(staffKey))
        staff.set(staffKey, { loginId, name, userId: found?.id || "" });
      if (found && key(found.name) !== key(name))
        issue(
          sheetName,
          XLSX.utils.encode_cell({ r, c: nameCol }),
          `社員番号${loginId}の氏名が登録情報と異なります。`,
        );
      for (const { c, date } of cols) {
        const addr = XLSX.utils.encode_cell({ r, c }),
          cell = ws[addr];
        if (!cell || cell.v == null || clean(cell.v) === "") continue;
        let text = clean(cell.v);
        coverage.push({ userId: found?.id || "", date, name, source: `${sheetName}!${addr}` });
        let recovered = false;
        if (["休", "公休", "有休", "有給", "休み", "-", "×"].includes(text)) {
          coverage.push({ userId: found?.id || "", date, name, source: `${sheetName}!${addr}` });
          off++;
          continue;
        }
        if (cell.f)
          issue(
            sheetName,
            addr,
            "数式の保存済み結果を使用しています。Excelで再計算済みか確認してください。",
          );
        if (typeof cell.v === "number" && cell.v >= 40000 && cell.v < 80000) {
          const d = XLSX.SSF.parse_date_code(cell.v, {
            date1904: !!wb.Workbook?.WBProps?.date1904,
          });
          if (d) {
            text = `${d.m}-${d.d}`;
            recovered = true;
            converted++;
            issue(
              sheetName,
              addr,
              `日付化された「${cell.w || cell.v}」を勤務「${text}」として仮復元しました。確認してください。`,
            );
          }
        }
        if (typeof cell.v === "number" && cell.v >= 0 && cell.v < 1) {
          issue(sheetName, addr, "Excelの時刻値が単独で入力されています。開始・終了時刻を確認してください。");
        }
        const parts = text
          .split(/[,、\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
        let any = false;
        for (const part of parts) {
          const range = parseTimeRange(part);
          if (range) {
            rows.push({
              userId: found?.id || "",
              staffKey,
              name,
              loginId,
              date,
              ...range,
              breakMinutes: 0,
              note: "",
              source: `${sheetName}!${addr}`,
              raw: cell.w || String(cell.v),
              recovered,
            });
            any = true;
          } else {
            issue(
              sheetName,
              addr,
              `「${part}」を勤務時間として読めません。下の一覧に空欄で追加しました。`,
            );
            rows.push({
              userId: found?.id || "",
              staffKey,
              name,
              loginId,
              date,
              start: "",
              end: "",
              breakMinutes: 0,
              note: part.slice(0, 200),
              source: `${sheetName}!${addr}`,
              raw: part,
            });
          }
        }
        if (!any && parts.length === 0)
          issue(sheetName, addr, "空の勤務表記です。");
      }
    }
  }
  const seen = new Set();
  for (const r of rows) {
    const k = [r.staffKey, r.date, r.start, r.end].join("|");
    if (seen.has(k))
      issue(
        r.source,
        "",
        "同じ勤務が重複しています。不要な行を削除してください。",
      );
    seen.add(k);
  }
  return { rows, issues, coverage, staff: [...staff.values()], converted, off, weekdayCorrected };
}
