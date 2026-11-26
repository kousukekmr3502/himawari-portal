import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { loadWorkbook, inspectSheets, parseWorkbook } from "./importer";
import { mergeImport } from "./merge";
import { minutes, findOverlaps, validateShifts } from "../server/validation";
import "./style.css";
const today = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo",
}).format(new Date());
async function api(path, data) {
  try {
  const r = await fetch("/api" + path, {
    method: data === undefined ? "GET" : "POST",
    headers: data === undefined ? {} : { "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
    credentials: "same-origin",
    cache: "no-store",
  });
  let v;
  try {
    v = await r.json();
  } catch {
    throw Error(
      "サーバーに接続できません。Cloudflareの設定を確認してください。",
    );
  }
  if (!r.ok) {
    if (r.status === 401 && !path.startsWith("/login"))
      window.dispatchEvent(new Event("session-expired"));
    throw Error(v.error || "処理に失敗しました。");
  }
  return v;
  } catch (e) {
    if (e instanceof TypeError) throw Error("通信できませんでした。編集は画面に残っています。接続を確認し、再度保存してください。");
    throw e;
  }
}
const fmt = (month) => `${+month.slice(0, 4)}年 ${+month.slice(5)}月`;
const hours = (rows) =>
  rows
    .reduce(
      (n, r) => n + (minutes(r.end) - minutes(r.start) - r.breakMinutes) / 60,
      0,
    )
    .toFixed(1);
const scheduledHours = (r) => Math.max(0, minutes(r.end) - minutes(r.start)) / 60;
const paidHours = (r) => Math.max(0, scheduledHours(r) - (scheduledHours(r) >= 6 ? 1 : 0));
function downloadCalendar(rows, month) {
  if (!rows.length) return;
  const escape = (value) => String(value ?? "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const events = rows.map((r, index) => {
    const date = r.date.replace(/-/g, "");
    const start = r.start.replace(":", "") + "00";
    const end = r.end.replace(":", "") + "00";
    return ["BEGIN:VEVENT", `UID:${date}-${index}-${r.userId}@gymshift-sample`, `DTSTAMP:${stamp}`, `DTSTART;TZID=Asia/Tokyo:${date}T${start}`, `DTEND;TZID=Asia/Tokyo:${date}T${end}`, `SUMMARY:${escape("GymShift サンプル店 シフト")}`, `DESCRIPTION:${escape(`勤務予定 ${r.start}〜${r.end} / 休憩 ${r.breakMinutes || 0}分${r.note ? " / " + r.note : ""}`)}`, "END:VEVENT"].join("\r\n");
  });
  const content = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SHIFT.UP//Staff Schedule//JA", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", ...events, "END:VCALENDAR", ""].join("\r\n");
  const url = URL.createObjectURL(new Blob([content], { type: "text/calendar;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `shift-${month}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function CalendarExport({ rows, month }) {
  return <section className="card calendar-export-card">
    <div><h2>スマホのカレンダーに登録</h2><p>選択中の月の自分の勤務予定をカレンダーファイル（.ics）で保存できます。</p></div>
    <button type="button" className="primary" disabled={!rows.length} onClick={() => downloadCalendar(rows, month)}>カレンダーに追加する ↓</button>
    <small>※ ダウンロード後、端末のカレンダーアプリでファイルを開いて取り込んでください。すでに登録済みの予定との重複にご注意ください。</small>
  </section>;
}
function SalaryEstimate({ rows, month }) {
  const [wage, setWage] = useState("");
  const total = rows.reduce((sum, r) => sum + paidHours(r), 0);
  const amount = wage.trim() !== "" && Number.isFinite(Number(wage)) && Number(wage) >= 0
    ? Math.round(total * Number(wage)) : null;
  return <section className="card salary-card">
    <div className="section-title"><h2>給与概算</h2><span className="salary-period">{fmt(month)}</span></div>
    <label className="field salary-input"><span>時給（円）</span><input type="number" inputMode="numeric" min="0" step="1" value={wage} onChange={e => setWage(e.target.value)} placeholder="例：1200" /></label>
    <div className="salary-summary"><div><small>給与計算上の勤務時間</small><strong>{Number(total.toFixed(2)).toLocaleString("ja-JP")} 時間</strong></div><div><small>概算給与</small><strong>{amount === null ? "時給を入力してください" : `${amount.toLocaleString("ja-JP")} 円`}</strong></div></div>
    <p className="salary-notice">※ 6時間以上の勤務は1勤務につき1時間の休憩を差し引いて計算します。打刻時間に基づく計算ではないため、あくまで概算です。深夜割増・交通費・税金などは含みません。</p>
  </section>;
}
function Field({ label, ...props }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input aria-label={label} {...props} />
    </label>
  );
}
function App() {
  const [unsaved, setUnsaved] = useState(false);
  const [user, setUser] = useState(null),
    [loading, setLoading] = useState(true),
    [tab, setTab] = useState("all"),
    [month, setMonth] = useState(today.slice(0, 7)),
    [savedMonths, setSavedMonths] = useState([]),
    [data, setData] = useState({ rows: [], users: [], publishedAt: null }),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function load() {
    setData(await api("/shifts?month=" + month));
    setSavedMonths((await api("/months")).months);
  }
  useEffect(() => {
    api("/me")
      .then((v) => setUser(v.user))
      .catch(() => {})
      .finally(() => setLoading(false));
    const expired = () => {
      setUser(null);
      setData({ rows: [], users: [], publishedAt: null });
    };
    window.addEventListener("session-expired", expired);
    return () => window.removeEventListener("session-expired", expired);
  }, []);
  useEffect(() => {
    if (user && !user.mustChange) {
      let live = true;
      api("/months").then(v => { if (live) setSavedMonths(v.months); }).catch(e => { if (live) setError(e.message); });
      setData({ rows: [], users: [], publishedAt: null });
      setBusy(true);
      api("/shifts?month=" + month)
        .then((v) => {
          if (live) {
            setData(v);
            setError("");
          }
        })
        .catch((e) => live && setError(e.message))
        .finally(() => live && setBusy(false));
      return () => {
        live = false;
      };
    }
  }, [user, month]);
  useEffect(() => {
    if (tab !== "all" || busy || !user || user.mustChange || month !== today.slice(0, 7)) return;
    const timer = window.setTimeout(() => {
      document.getElementById("day-" + today)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 450);
    return () => window.clearTimeout(timer);
  }, [tab, month, busy, user]);
  async function logout() {
    try {
      await api("/logout", {});
      setUser(null);
      setData({ rows: [], users: [], publishedAt: null });
      setTab("all");
    } catch (e) {
      setError(e.message);
    }
  }
  if (loading)
    return (
      <div className="loading">
        GymShift <span>読み込み中…</span>
      </div>
    );
  if (!user)
    return (
      <Login
        onLogin={(u) => {
          setUser(u);
          setTab("all");
        }}
      />
    );
  if (user.mustChange)
    return (
      <div className="login-shell">
        <div className="login-card">
          <Brand />
          <h1>パスワードを変更</h1>
          <p>初回ログインです。自分だけのパスワードを設定してください。</p>
          <Password onDone={() => setUser(null)} />
          <button className="text" onClick={logout}>
            ログアウト
          </button>
        </div>
      </div>
    );
  // Match stable staff IDs even when older imported data serialized the ID differently.
  const mine = data.rows.filter((r) => String(r.userId ?? "").trim() === String(user.id ?? "").trim());
  const hasUnmatchedPersonalShifts = Boolean(data.publishedAt && data.rows.length > 0 && mine.length === 0);
  return (
    <div className="app">
      <aside>
        <Brand />
        <span className="aside-label">STAFF PORTAL</span>
        <nav>
          {[
            ["mine", "▦", "マイシフト"],
            ["all", "≡", "シフト表"],
            ...(user.role === "admin"
              ? [
                  ["admin", "↥", "シフト管理"],
                  ["users", "♧", "スタッフ管理"],
                ]
              : []),
            ["account", "⚙", "アカウント"],
          ].map(([id, icon, label]) => (
            <button
              key={id}
              className={tab === id ? "active" : ""}
              onClick={() => {
                if (
                  !unsaved ||
                  confirm("未保存の編集を破棄して移動しますか？")
                ) {
                  setUnsaved(false);
                  setTab(id);
                }
              }}
            >
              <span>{icon}</span>
              {label}
            </button>
          ))}
        </nav>
        <div className="profile">
          <b>{user.name}</b>
          <small>
            {user.role === "admin" ? "管理者" : "スタッフ"} · {user.loginId}
          </small>
          <button className="text" onClick={logout}>
            ログアウト ↗
          </button>
        </div>
      </aside>
      <main>
        <header>
          <div>
            <span className="eyebrow">SAMPLE / SHIFT PORTAL</span>
            <h1>
              {
                {
                  mine: "マイシフト",
                  all: "シフト表",
                  admin: "シフト管理",
                  users: "スタッフ管理",
                  account: "アカウント",
                }[tab]
              }
            </h1>
          </div>
          <span className="store-tag">サンプル店</span>
        </header>
        {error && (
          <p className="alert" role="alert">
            {error}
          </p>
        )}
        {["mine", "all", "admin"].includes(tab) && (
          <div className="month-bar">
            <div>
              <h2>{fmt(month)}</h2>
              <small>
                {data.publishedAt
                  ? `最終公開 ${new Date(data.publishedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}`
                  : "この月のシフトは未公開です"}
              </small>
            </div>
            <label className="field"><span>保存済みの月・過去シフト</span>
              <select aria-label="保存済みの月" value={savedMonths.some(m => m.month === month) ? month : ""} onChange={e => {
                if (e.target.value && (!unsaved || confirm("未保存の編集を破棄して月を変更しますか？"))) { setUnsaved(false); setMonth(e.target.value); }
              }}><option value="" disabled>月を選択</option>{savedMonths.map(m => <option key={m.month} value={m.month}>{fmt(m.month)}{m.published_at ? "（公開済み）" : "（下書き）"}</option>)}</select>
            </label>
            <Field
              label="表示する月"
              type="month"
              min="2000-01"
              max="2100-12"
              value={month}
              onChange={(e) => {
                if (
                  e.target.value &&
                  (!unsaved ||
                    confirm("未保存の編集を破棄して対象月を変更しますか？"))
                ) {
                  setUnsaved(false);
                  setMonth(e.target.value);
                }
              }}
            />
          </div>
        )}
        {busy && <p role="status">読み込み中…</p>}
        {tab === "mine" && (
          <>
            <section className="stats">
              <div>
                <span>出勤日数</span>
                <strong>
                  {new Set(mine.map((r) => r.date)).size}
                  <small>日</small>
                </strong>
              </div>
              <div>
                <span>勤務予定時間</span>
                <strong>
                  {hours(mine)}
                  <small>時間</small>
                </strong>
              </div>
              <div className="stat-note">
                <span>YOUR SCHEDULE</span>
                <p>
                  {data.publishedAt
                    ? "今月の予定を確認しましょう。"
                    : "公開されるとここに表示されます。"}
                </p>
                <small>時間は入力された休憩を除きます。</small>
              </div>
            </section>
            {hasUnmatchedPersonalShifts && <div className="alert" role="status">この月のシフトは公開されていますが、ログイン中の「{user.name}」に紐付く勤務がありません。シフト表に自分の名前がある場合は、管理者に「スタッフ管理」の登録アカウントと「シフト管理」のスタッフ割り当てを確認してもらってください。別のスタッフの勤務を誤って表示しないよう、自動的な名前照合は行っていません。</div>}
            <SalaryEstimate month={month} rows={mine} />
            <CalendarExport month={month} rows={mine} />
            <Calendar month={month} rows={mine} />
          </>
        )}
        {tab === "all" && (
          <Timeline month={month} rows={data.rows} users={data.users} published={Boolean(data.publishedAt)} />
        )}
        {tab === "admin" && (
          <Admin
            key={month}
            month={month}
            onPublished={load}
            onDirty={setUnsaved}
          />
        )}
        {tab === "users" && <Users current={user} />}
        {tab === "account" && (
          <section className="card narrow">
            <h2>パスワードの変更</h2>
            <Password onDone={() => setUser(null)} />
            <button className="text" onClick={logout}>
              ログアウト
            </button>
          </section>
        )}
        <footer>
          GymShift サンプル店 <span>スタッフ専用シフトポータル</span>
        </footer>
      </main>
    </div>
  );
}
function Brand() {
  return (
    <div className="brand" aria-label="サンプル シフトポータル">
      <span className="brand-mark" aria-hidden="true">↗</span>
      <span className="brand-words"><strong>SHIFT<span className="brand-dot">.</span>UP</strong><small>SAMPLE · STAFF PORTAL</small></span>
    </div>
  );
}
function Login({ onLogin }) {
  const [setup, setSetup] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [done, setDone] = useState("");
  async function submit(e) {
    e.preventDefault();
    setError("");
    setBusy(true);
    const b = Object.fromEntries(new FormData(e.currentTarget));
    try {
      if (setup) {
        await api("/setup", b);
        setSetup(false);
        setDone("管理者を作成しました。ログインしてください。");
      } else {
        onLogin((await api("/login", b)).user);
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="login-shell">
      <section className="login-intro">
        <Brand />
        <span className="eyebrow">STAFF SHIFT PORTAL</span>
        <h1>
          次のシフトを、
          <br />
          いつでも手元に。
        </h1>
        <p>
          GymShift サンプル店
          <br />
          スタッフ専用ポータル
        </p>
        <div className="intro-grid">
          01 <span>予定を確認</span>02 <span>チームと共有</span>
        </div>
      </section>
      <section className="login-card">
        <span className="eyebrow">WELCOME BACK</span>
        <h2>{setup ? "初期管理者の登録" : "おかえりなさい"}</h2>
        <p>
          {setup
            ? "Cloudflareで設定した初期設定キーが必要です。"
            : "スタッフIDとパスワードでログインしてください。"}
        </p>
        {done && <p className="success">{done}</p>}
        {error && (
          <p className="alert" role="alert">
            {error}
          </p>
        )}
        <form onSubmit={submit}>
          {setup && (
            <>
              <Field
                label="初期設定キー"
                name="token"
                type="password"
                required
              />
              <Field label="管理者名" name="name" maxLength="80" required />
            </>
          )}
          <Field
            label="スタッフID"
            name="loginId"
            autoComplete="username"
            required
            pattern="[A-Za-z0-9_-]{3,40}"
            placeholder="管理者から案内されたID"
          />
          <Field
            label="パスワード"
            name="password"
            type="password"
            autoComplete={setup ? "new-password" : "current-password"}
            
            required
          />
          <button className="primary full" disabled={busy}>
            {busy ? "確認中…" : setup ? "管理者を登録" : "ログイン →"}
          </button>
        </form>
        <p className="helper">
          パスワードがわからない場合は店舗管理者にご連絡ください。
        </p>
        <button
          className="text"
          onClick={() => {
            setSetup(!setup);
            setError("");
          }}
        >
          {setup ? "ログイン画面へ戻る" : "管理者の初期設定"}
        </button>
      </section>
    </div>
  );
}
function Password({ onDone }) {
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const b = Object.fromEntries(new FormData(e.currentTarget));
        if (b.password !== b.confirm) {
          setError("新しいパスワードが一致しません。");
          return;
        }
        setBusy(true);
        try {
          await api("/password", b);
          onDone();
        } catch (e) {
          setError(e.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {error && <p className="alert">{error}</p>}
      <Field
        label="現在のパスワード"
        name="current"
        type="password"
        autoComplete="current-password"
        required
      />
      <Field
        label="新しいパスワード"
        name="password"
        type="password"
        autoComplete="new-password"
        
        required
      />
      <Field
        label="新しいパスワードを再入力"
        name="confirm"
        type="password"
        autoComplete="new-password"
        required
      />
      <button className="primary" disabled={busy}>
        変更して再ログイン
      </button>
    </form>
  );
}
function Calendar({ month, rows }) {
  const [y, m] = month.split("-").map(Number),
    n = new Date(y, m, 0).getDate(),
    offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  return (
    <section className="card calendar-card">
      <div className="section-title">
        <h2>月間カレンダー</h2>
        <span className="legend">● 勤務予定</span>
      </div>
      <div className="calendar">
        {["月", "火", "水", "木", "金", "土", "日"].map((d) => (
          <div className="week" key={d}>
            {d}
          </div>
        ))}
        {Array.from({ length: offset }, (_, i) => (
          <div className="day empty" key={"e" + i} />
        ))}
        {Array.from({ length: n }, (_, i) => {
          const date = `${month}-${String(i + 1).padStart(2, "0")}`,
            shifts = rows.filter((r) => r.date === date);
          return (
            <div
              key={date}
              className={"day " + (date === today ? "today" : "")}
            >
              <span className="day-number">{i + 1}</span>
              {shifts.map((r, j) => (
                <div className="shift-chip" key={j}>
                  <b>
                    {r.start}–{r.end}
                  </b>
                  {r.breakMinutes > 0 && <small>休憩 {r.breakMinutes}分</small>}
                  {r.note && <small>{r.note}</small>}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}
function Timeline({ month, rows, users, published }) {
  const count = new Date(+month.slice(0, 4), +month.slice(5), 0).getDate();
  const min = Math.min(9, ...rows.map(r => Math.floor(minutes(r.start) / 60)));
  const max = Math.max(22, ...rows.map(r => Math.ceil(minutes(r.end) / 60)));
  const span = max - min;
  return <section className="month-timeline" aria-label="月間シフト表">
    <div className="timeline-help"><span>縦にスクロールして月末まで確認・時間軸は横スクロール</span>
      {month === today.slice(0, 7) && <button onClick={() => document.getElementById("day-" + today)?.scrollIntoView({ behavior: "smooth", block: "start" })}>今日</button>}
    </div>
    {Array.from({ length: count }, (_, i) => {
      const date = `${month}-${String(i + 1).padStart(2, "0")}`;
      const shifts = rows.filter(r => r.date === date).sort((a, b) => a.start.localeCompare(b.start) || a.userId.localeCompare(b.userId));
      const shortages = published ? [[9, 10], [21, 22]].flatMap(([start, end]) => {
        const working = new Set(shifts.filter(r => minutes(r.start) <= start * 60 && minutes(r.end) >= end * 60).map(r => r.userId)).size;
        return Array.from({ length: Math.max(0, 3 - working) }, (_, i) => ({ start: `${start}:00`, end: `${end}:00`, id: `${start}-${i}` }));
      }) : [];
      const weekday = new Date(date + "T00:00:00+09:00").getDay();
      return <article key={date} id={"day-" + date} className={"day-card " + (date === today ? "is-today" : "")}>
        <div className={"date-rail weekday-" + weekday}><span>{"日月火水木金土"[weekday]}</span><strong>{i + 1}</strong><small>{new Set(shifts.map(r => r.userId)).size}人</small></div>
        <div className="day-scroll"><div className="day-canvas" style={{ minHeight: Math.max(190, (shifts.length + shortages.length) * 38 + 32) }}>
          <div className="day-ruler">{Array.from({ length: span + 1 }, (_, h) => <span key={h} style={{ left: `${h / span * 100}%` }}>{min + h}</span>)}</div>
          <div className="day-grid" style={{ backgroundSize: `${100 / span}% 100%` }}>
            {!shifts.length && !shortages.length && <p className="day-empty">勤務予定なし（未公開の場合は公開後に表示）</p>}
            {shifts.map((r, j) => {
              const name = users.find(u => u.id === r.userId)?.name || "登録スタッフ";
              const color = ["#257c79", "#7862af", "#4c71b0", "#638936"][Math.max(0, users.findIndex(u => u.id === r.userId)) % 4];
              return <div className="day-lane" key={j}><div className="shift-bar" style={{ left: `${(minutes(r.start) / 60 - min) / span * 100}%`, width: `${(minutes(r.end) - minutes(r.start)) / 60 / span * 100}%`, backgroundColor: color }} title={`${name} ${r.start}〜${r.end} / 休憩${r.breakMinutes}分 ${r.note}`}>
                <span className="bar-name">{name} <span className="bar-duration">{Number(scheduledHours(r).toFixed(2))}</span></span>
              </div></div>;
            })}
            {shortages.map(r => <div className="day-lane" key={"short-" + r.id}>
              <a className="shift-bar shortage-bar shortage-link" href={`https://722176c59045785f97f24d86.kintai.smarthr.plus/my/attendances?period=${date}`} target="_blank" rel="noopener noreferrer" style={{ left: `${(minutes(r.start) / 60 - min) / span * 100}%`, width: `${1 / span * 100}%` }} title={`${date} ${r.start}〜${r.end} の不足をSmartHRで確認`} aria-label={`${date} ${r.start}〜${r.end} の不足：SmartHRを開く`}>
                <span className="bar-name shortage-name">不足</span>
              </a>
            </div>)}
          </div>
        </div></div>
      </article>;
    })}
  </section>;
}
function Admin({ month, onPublished, onDirty }) {
  const [users, setUsers] = useState([]),
    [rows, setRows] = useState([]),
    [revision, setRevision] = useState(0),
    [wb, setWb] = useState(null),
    [selected, setSelected] = useState([]),
    [report, setReport] = useState(null),
    [pending, setPending] = useState(null),
    [importMode, setImportMode] = useState("append"),
    [checked, setChecked] = useState(false),
    [dirty, setDirty] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [ready, setReady] = useState(false);
  useEffect(() => {
    Promise.all([api("/users"), api("/draft?month=" + month)])
      .then(([u, d]) => {
        setUsers(u.users);
        setRows(d.rows);
        setRevision(d.revision);
        setReady(true);
      })
      .catch((e) => setError(e.message));
  }, [month]);
  useEffect(() => {
    const f = (e) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", f);
    return () => window.removeEventListener("beforeunload", f);
  }, [dirty]);
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  function change(next) {
    setRows(next);
    setError("");
    setDirty(true);
    setChecked(false);
    setNotice("");
  }
  async function run(fn) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const conflicts = findOverlaps(rows, users);
  const invalidRows = new Set(conflicts.flatMap(c => c.indices));
  const jumpTo = i => { const row = document.getElementById("edit-row-" + i); row?.scrollIntoView({ behavior: "smooth", block: "center" }); row?.querySelector("input,select")?.focus({ preventScroll: true }); };
  async function save() {
    const normalized = validateShifts(rows, month, users);
    const result = await api("/draft", { month, rows: normalized, revision });
    setRevision(result.revision);
    setDirty(false);
    setNotice("下書きを保存しました。スタッフにはまだ反映されません。");
  }
  return (
    <>
      <section className="card">
        <div className="section-title">
          <div>
            <h2>Excelから取り込む</h2>
            <small>① ファイル選択 → ② シート選択 → ③ 確認・修正 → ④ 公開</small>
          </div>
          <span className="badge">管理者専用</span>
        </div>
        {error && (
          <p className="alert" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="success" role="status">
            {notice}
          </p>
        )}
        <p>
          対象月：<b>{fmt(month)}</b>
          。年はExcelに記載されていないため、上の「表示する月」で指定してください。休憩は自動推測せず、0分で取り込みます。
        </p>
        <p className="helper">Excelは月ごとに追加できます。他の月や過去シフトは保持されます。前半だけ・後半だけの追加もできます。</p>
        <label className="field"><span>取込方法</span><select value={importMode} disabled={busy || !!pending} onChange={e => setImportMode(e.target.value)}>
          <option value="append">追加（既存勤務を保持・完全一致は追加しない）</option>
          <option value="replace">部分更新（Excelに記載されたスタッフ・日付のみ）</option>
        </select></label>
        <p className="helper">部分更新では同じスタッフ・日付の勤務を入れ替えます。「休」はその日の勤務を削除し、空白セルは変更しません。休憩・メモもExcelの内容で更新するため確認してください。</p>
        <label className="upload">
          ↥ <b>Excelファイルを選択</b>
          <span>サンプル店の前半・後半形式（.xlsx / 5MBまで）</span>
          <input
            type="file"
            accept=".xlsx"
            disabled={busy || !ready || !!pending}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              run(async () => {
                if (f.size > 5 * 1024 * 1024)
                  throw Error("Excelは5MB以内にしてください。");
                const book = loadWorkbook(await f.arrayBuffer());
                setWb(book);
                setSelected(
                  inspectSheets(book)
                    .filter(
                      (s) =>
                        !s.hidden && s.name.startsWith(+month.slice(5) + "月"),
                    )
                    .map((s) => s.name),
                );
                setReport(null);
                setChecked(false);
              });
            }}
          />
        </label>
        {wb && (
          <div className="import-options">
            {inspectSheets(wb).map((s) => (
              <label key={s.name}>
                <input
                  type="checkbox"
                  disabled={busy || !!pending}
                  checked={selected.includes(s.name)}
                  onChange={(e) =>
                    setSelected(
                      e.target.checked
                        ? [...selected, s.name]
                        : selected.filter((n) => n !== s.name),
                    )
                  }
                />
                {s.name}
                {s.hidden ? "（非表示シート）" : ""}
              </label>
            ))}
            <button
              disabled={!selected.length || busy || !!pending}
              onClick={() =>
                run(async () => {
                  const fresh = await api("/users");
                  setUsers(fresh.users);
                  const r = parseWorkbook(wb, {
                    month,
                    sheets: selected,
                    users: fresh.users,
                  });
                  const plan = mergeImport(rows, r, importMode);
                  setPending({ ...plan, report: r });
                })
              }
            >
              選択したシートを解析
            </button>
          </div>
        )}
        {pending && <div className="warnings" role="region" aria-label="取込前の確認">
          <h3>取込前の確認：{fmt(month)}</h3>
          <p>現在 {rows.length}件 → {pending.rows.length}件。追加 {pending.added.length}件、置換・削除 {pending.removed.length}件、同一勤務の追加省略 {pending.skipped}件。</p>
          <p>他の月と、今回の対象外の勤務は保持します。まだ保存・公開は行いません。</p>
          <p>曜日は日付の数字を優先して自動補正します（{pending.report.weekdayCorrected || 0}列）。</p>
          <details><summary>追加・置換される勤務を確認</summary><ul>
            {pending.removed.map((r, i) => <li key={"r" + i}>削除：{users.find(u => u.id === r.userId)?.name} {r.date} {r.start}〜{r.end} 休憩{r.breakMinutes}分 {r.note}</li>)}
            {pending.added.map((r, i) => <li key={"a" + i}>追加：{r.name} {r.date} {r.start}〜{r.end}（{r.source}）</li>)}
          </ul></details>
          <button onClick={() => { setReport(pending.report); change(pending.rows); setPending(null); }}>この内容を編集欄に反映</button>{" "}
          <button onClick={() => setPending(null)}>キャンセル</button>
        </div>}
        {report && (
          <>
            <div className="import-summary">
              <b>{report.rows.length}件の勤務</b>
              <span>日付から仮復元 {report.converted}セル</span>
              <span>休み {report.off}セル</span>
              <span>曜日を自動補正 {report.weekdayCorrected || 0}列</span>
              <span>確認事項 {report.issues.length}件</span>
            </div>
            {report.issues.length > 0 && (
              <details className="warnings" open>
                <summary>読み取り時の確認事項（元Excelの診断）</summary>
                <ul>
                  {report.issues.map((i, n) => (
                    <li key={n}>
                      <b>
                        {i.sheet} {i.cell}
                      </b>{" "}
                      — {i.message}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <p className="helper">
              スタッフ未登録の場合は「スタッフ管理」で社員番号をIDとして登録し、下の選択欄で対応付けてください。画面を移動する前に、元Excelを手元に残してください。
            </p>
          </>
        )}
      </section>
      <section className="card">
        <div className="section-title">
          <h2>
            下書きの確認・修正 <small>{rows.length}件</small>
          </h2>
          <button
            disabled={!ready || busy || !!pending}
            onClick={() =>
              change([
                ...rows,
                {
                  userId: "",
                  date: month + "-01",
                  start: "09:00",
                  end: "18:00",
                  breakMinutes: 0,
                  note: "",
                },
              ])
            }
          >
            ＋ 勤務を追加
          </button>
        </div>
        <p className="helper">
          既存勤務と追加分を含む、この一覧を対象月の下書きとして保存します。他の月は変更しません。勤務の削除は該当行の「削除」で行えます。画面を移動する前に保存してください。
        </p>
        {conflicts.length > 0 && <div className="alert" role="alert"><b>勤務時間の重複が{conflicts.length}件あります。赤い行を修正してください。</b><ul>
          {conflicts.map((c, i) => <li key={i}>{c.message} {c.indices.map(n => <button key={n} onClick={() => jumpTo(n)}>{n + 1}行目を修正</button>)}</li>)}
        </ul></div>}
        <fieldset disabled={busy || !!pending} className="edit-fields">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>スタッフ</th>
                <th>日付</th>
                <th>開始</th>
                <th>終了</th>
                <th>休憩（分）</th>
                <th>メモ / 取込元</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const update = (k, v) =>
                  change(
                    rows.map((row, j) => (j === i ? { ...row, [k]: v } : row)),
                  );
                return (
                  <tr key={i} id={"edit-row-" + i} className={invalidRows.has(i) ? "overlap-row" : !r.userId ? "unmapped" : ""}>
                    <td>
                      <small className="row-number">{i + 1}行目{invalidRows.has(i) ? "・時間重複" : ""}</small>
                      <select
                        aria-label={`${i + 1}行目 スタッフ`}
                        value={r.userId}
                        onChange={(e) => update("userId", e.target.value)}
                      >
                        <option value="">
                          {r.name
                            ? `${r.loginId} ${r.name}（未登録）`
                            : "スタッフを選択"}
                        </option>
                        {users.map((u) => (
                          <option value={u.id} key={u.id}>
                            {u.name} · {u.loginId}
                            {u.active ? "" : "（停止）"}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        aria-label={`${i + 1}行目 日付`}
                        type="date"
                        value={r.date}
                        onChange={(e) => update("date", e.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`${i + 1}行目 開始`}
                        placeholder="09:00"
                        value={r.start}
                        onChange={(e) => update("start", e.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`${i + 1}行目 終了`}
                        placeholder="22:00"
                        value={r.end}
                        onChange={(e) => update("end", e.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`${i + 1}行目 休憩`}
                        type="number"
                        min="0"
                        value={r.breakMinutes}
                        onChange={(e) =>
                          update("breakMinutes", Number(e.target.value))
                        }
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`${i + 1}行目 メモ`}
                        maxLength="200"
                        value={r.note}
                        onChange={(e) => update("note", e.target.value)}
                      />
                      <small>
                        {r.source}
                        {r.raw ? " / " + r.raw : ""}
                      </small>
                    </td>
                    <td>
                      <button
                        className="text danger"
                        onClick={() => change(rows.filter((_, j) => j !== i))}
                      >
                        削除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </fieldset>
        {!rows.length && (
          <div className="empty-state">
            まだ下書きがありません。Excelを取り込むか勤務を追加してください。
          </div>
        )}
        <div className="publish-panel">
          <p className="helper">{conflicts.length ? "重複を修正してから保存してください。" : dirty ? "① 下書きを保存 → ② 確認チェック → ③ スタッフに公開 の順で進めてください。" : "保存済みの下書きを確認し、チェックを入れると公開できます。"}</p>
          {error && <p className="alert" role="alert">{error}</p>}
          <button disabled={busy || !!pending} onClick={() => run(async () => {
            if (dirty && !confirm("画面の未保存編集を破棄して、保存済み下書きを読み直しますか？")) return;
            const d = await api("/draft?month=" + month); setRows(d.rows); setRevision(d.revision); setDirty(false); setChecked(false); setReport(null); setNotice("保存済みの下書きを読み直しました。");
          })}>保存済み下書きを読み直す</button>
          <label>
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            対象月・確認事項・勤務時刻・スタッフ・休憩を確認しました
          </label>
          <div className="actions">
            <span>
              {dirty ? "未保存の変更があります" : `保存版 ${revision}`}
            </span>
            <button disabled={busy || !ready || !!pending} onClick={() => run(save)}>
              下書きを保存
            </button>
            <button
              className="primary"
              disabled={busy || !ready || !!pending || dirty || !checked || revision === 0 || conflicts.length > 0}
              onClick={() =>
                run(async () => {
                  if (
                    !confirm(
                      `${fmt(month)}の公開シフトを${rows.length}件の下書きで置き換えます。スタッフに公開しますか？`,
                    )
                  )
                    return;
                  const v = await api("/publish", { month, revision });
                  setRevision(v.revision);
                  setChecked(false);
                  setNotice("スタッフに公開しました。");
                  await onPublished();
                })
              }
            >
              スタッフに公開 →
            </button>
          </div>
        </div>
      </section>
    </>
  );
}
function Users({ current }) {
  const [users, setUsers] = useState([]),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [editing, setEditing] = useState(null);
  const load = async () => setUsers((await api("/users")).users);
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, []);
  async function action(fn) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <section className="card">
        <h2>スタッフを登録</h2>
        <p>
          Excelに記載された社員番号をスタッフIDにすると、自動で照合されます。仮パスワードは個別にお渡しください。初回ログインで変更が必要です。
        </p>
        {error && <p className="alert">{error}</p>}
        {notice && <p className="success">{notice}</p>}
        <form
          className="user-form"
          onSubmit={(e) => {
            e.preventDefault();
            const f = e.currentTarget,
              b = Object.fromEntries(new FormData(f));
            action(async () => {
              await api("/users", b);
              f.reset();
              setNotice("スタッフを登録しました。");
            });
          }}
        >
          <Field
            label="スタッフID / 社員番号"
            name="loginId"
            pattern="[A-Za-z0-9_-]{3,40}"
            required
          />
          <Field label="氏名" name="name" maxLength="80" required />
          <Field
            label="仮パスワード"
            type="password"
            name="password"
            autoComplete="new-password"
            
            required
          />
          <label className="field">
            <span>権限</span>
            <select name="role">
              <option value="staff">スタッフ</option>
              <option value="admin">管理者</option>
            </select>
          </label>
          <button className="primary" disabled={busy}>
            登録
          </button>
        </form>
      </section>
      <section className="card">
        <h2>登録済みスタッフ</h2>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>氏名</th>
                <th>権限</th>
                <th>状態</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>{u.loginId}</td>
                  <td>{u.name}</td>
                  <td>{u.role === "admin" ? "管理者" : "スタッフ"}</td>
                  <td>{u.active ? "有効" : "停止中"}</td>
                  <td>
                    {u.id !== current.id && (
                      <div className="actions">
                        <button disabled={busy} onClick={() => setEditing(u)}>
                          編集 / 再設定
                        </button>
                        <button disabled={busy} className="danger" onClick={() => {
                          if (!confirm(`${u.name}さんを削除扱い（ログイン不可・履歴保持）にしますか？`)) return;
                          action(async () => { await api("/users/delete", { id: u.id }); setNotice("スタッフを削除扱いにしました。過去の勤務履歴は保持されます。"); });
                        }}>削除</button>
                        <button
                          disabled={busy}
                          onClick={() =>
                            action(async () => {
                              if (
                                confirm(
                                  `${u.name}さんを${u.active ? "利用停止" : "再開"}しますか？`,
                                )
                              )
                                await api("/users/update", {
                                  id: u.id,
                                  active: !u.active,
                                });
                            })
                          }
                        >
                          {u.active ? "停止" : "再開"}
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {editing && (
        <div className="modal-backdrop">
          <section
            className="card modal"
            role="dialog"
            aria-modal="true"
            aria-label="スタッフ編集"
          >
            <h2>{editing.loginId} の編集</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const b = Object.fromEntries(new FormData(e.currentTarget));
                if (!b.password) delete b.password;
                action(async () => {
                  await api("/users/update", { ...b, id: editing.id });
                  setEditing(null);
                  setNotice("スタッフ情報を更新しました。");
                });
              }}
            >
              <Field
                label="氏名"
                name="name"
                defaultValue={editing.name}
                required
              />
              <Field label="スタッフID / 社員番号" name="loginId" defaultValue={editing.loginId} pattern="[A-Za-z0-9_-]{3,40}" required />
              <label className="field"><span>権限</span><select name="role" defaultValue={editing.role}><option value="staff">スタッフ</option><option value="admin">管理者</option></select></label>

              <Field
                label="新しい仮パスワード（変更する場合のみ）"
                name="password"
                type="password"
                autoComplete="new-password"
                
              />
              <div className="actions">
                <button type="button" onClick={() => setEditing(null)}>
                  閉じる
                </button>
                <button className="primary" disabled={busy}>
                  保存
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </>
  );
}
createRoot(document.getElementById("root")).render(<App />);
