import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { parseWorkbook, parseTimeRange } from "../src/importer.js";
import { findOverlaps, validateShifts } from "../server/validation.js";
import { passwordHash, verifyPassword } from "../server/security.js";
const make = () => {
  const ws = XLSX.utils.aoa_to_sheet([
    [],
    ["", "従業員", "1日（木）", "2日（金）"],
    [1, "123456 テストスタッフ", "9-13,18-22", "20:30-22"],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "10月前半");
  return wb;
};
test("split shifts and minutes are retained and staff ID is matched", () => {
  const r = parseWorkbook(make(), {
    month: "2026-10",
    sheets: ["10月前半"],
    users: [{ id: "u", loginId: "123456", name: "テストスタッフ" }],
  });
  assert.equal(r.rows.length, 3);
  assert.equal(r.rows[2].start, "20:30");
  assert.equal(r.rows[0].userId, "u");
  assert.equal(r.issues.length, 0);
});
test("Excel date-coerced time requires warning", () => {
  const wb = make();
  wb.Sheets["10月前半"].C3 = { t: "n", v: 46283, z: "m-d", w: "9-18" };
  const r = parseWorkbook(wb, { month: "2026-10", sheets: ["10月前半"] });
  assert.equal(r.rows[0].start, "09:00");
  assert.equal(r.rows[0].end, "18:00");
  assert.equal(r.converted, 1);
  assert.match(r.issues[0].message, /仮復元/);
});
test("invalid date column and weekday mismatch are reported", () => {
  const wb = make();
  wb.SheetNames = ["9月前半"];
  wb.Sheets["9月前半"] = wb.Sheets["10月前半"];
  wb.Sheets["9月前半"].C2.v = "31日（木）";
  const r = parseWorkbook(wb, { month: "2026-09", sheets: ["9月前半"] });
  assert.ok(r.issues.some((x) => x.message.includes("存在しません")));
  assert.ok(r.issues.some((x) => x.message.includes("曜日")));
  assert.equal(r.rows.length, 1);
});
test("unknown text remains editable and is never silently omitted", () => {
  const wb = make();
  wb.Sheets["10月前半"].C3.v = "初出勤";
  const r = parseWorkbook(wb, { month: "2026-10", sheets: ["10月前半"] });
  assert.equal(r.rows[0].start, "");
  assert.equal(r.rows[0].note, "初出勤");
  assert.ok(r.issues.length);
});
test("time validation rejects malformed and overnight ranges", () => {
  for (const v of ["25-26", "9:60-18", "22-9", "9-9"])
    assert.equal(parseTimeRange(v), null);
  assert.deepEqual(parseTimeRange("9-24"), { start: "09:00", end: "24:00" });
});
const row = {
  userId: "u",
  date: "2026-10-01",
  start: "09:00",
  end: "13:00",
  breakMinutes: 0,
  note: "",
};
test("server rejects overlap, invalid staff, wrong month and breaks", () => {
  assert.equal(validateShifts([row], "2026-10", [{ id: "u" }]).length, 1);
  for (const bad of [
    { userId: "other" },
    { date: "2026-09-01" },
    { date: "2026-10-32" },
    { breakMinutes: 240 },
    { end: "08:00" },
  ])
    assert.throws(() =>
      validateShifts([{ ...row, ...bad }], "2026-10", [{ id: "u" }]),
    );
  assert.throws(() =>
    validateShifts([row, { ...row, start: "12:00" }], "2026-10", [{ id: "u" }]),
  );
});
test("passwords are salted and verifiable", async () => {
  const a = await passwordHash("long-test-password"),
    b = await passwordHash("long-test-password");
  assert.notEqual(a, b);
  assert.ok(await verifyPassword("long-test-password", a));
  assert.equal(await verifyPassword("wrong", a), false);
});

import { mergeImport } from "../src/merge.js";
test("wrong-month sheets are rejected rather than shifted into the selected month", () => {
  assert.throws(() => parseWorkbook(make(), { month: "2026-09", sheets: ["10月前半"] }), /異なります/);
});
test("overlap reports all nested pairs, original rows, names and sources; adjacency is valid", () => {
  const input = [{ ...row, start: "12:00", end: "14:00", source: "10月前半!C3" }, { ...row, start: "09:00", end: "18:00" }, { ...row, start: "15:00", end: "16:00" }];
  const conflicts = findOverlaps(input, [{ id: "u", name: "架空スタッフ" }]);
  assert.equal(conflicts.length, 2);
  assert.deepEqual(conflicts[0].indices, [1, 0]);
  assert.match(conflicts[0].message, /架空スタッフ.*2026-10-01.*2行目.*1行目.*C3.*12:00〜14:00/);
  assert.equal(findOverlaps([row, { ...row, start: "13:00", end: "18:00" }]).length, 0);
  assert.equal(findOverlaps([row, { ...row, userId: "other" }]).length, 0);
});
test("append retains earlier days, skips exact reimports, preserves metadata conflicts", () => {
  const existing = [row, { ...row, date: "2026-10-02" }];
  const report = { rows: [row, { ...row, date: "2026-10-16" }], coverage: [] };
  const result = mergeImport(existing, report);
  assert.equal(result.rows.length, 3);
  assert.equal(result.skipped, 1);
  assert.deepEqual(existing, [row, { ...row, date: "2026-10-02" }]);
  const conflict = mergeImport([{ ...row, breakMinutes: 30 }], { rows: [row], coverage: [] });
  assert.equal(findOverlaps(conflict.rows).length, 1);
});
test("partial update handles explicit off days without deleting blank or unrelated staff/day", () => {
  const old = [row, { ...row, date: "2026-10-02" }, { ...row, userId: "v" }];
  const wb = make(); wb.Sheets["10月前半"].C3.v = "休"; delete wb.Sheets["10月前半"].D3;
  const report = parseWorkbook(wb, { month: "2026-10", sheets: ["10月前半"], users: [{ id: "u", loginId: "123456", name: "テストスタッフ" }] });
  const merged = mergeImport(old, report, "replace");
  assert.equal(merged.removed.length, 1);
  assert.deepEqual(merged.rows, old.slice(1));
  assert.throws(() => mergeImport(old, { rows: [], coverage: [{ userId: "", date: row.date }] }, "replace"), /登録/);
});
test("split shifts replace as a group; duplicate source rows still require correction", () => {
  const report = { rows: [row, { ...row, start: "18:00", end: "22:00" }], coverage: [row] };
  assert.equal(mergeImport([{ ...row, end: "20:00" }], report, "replace").rows.length, 2);
  assert.equal(findOverlaps(mergeImport([], { rows: [row, row], coverage: [row] }).rows).length, 1);
});
