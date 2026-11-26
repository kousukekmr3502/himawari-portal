import {
  randomToken,
  sha256,
  safeEqual,
  passwordHash,
  verifyPassword,
  validPassword,
  publicUser,
} from "./security.js";
import { validMonth, validateShifts } from "./validation.js";
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      Vary: "Cookie",
      ...extra,
    },
  });
const cookie = (value, age) =>
  `__Host-shift=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
async function body(req) {
  if (!req.headers.get("content-type")?.includes("application/json"))
    fail(415, "JSON形式が必要です。");
  const text = await req.text();
  if (text.length > 1000000) fail(413, "データが大きすぎます。");
  try {
    return JSON.parse(text);
  } catch {
    fail(400, "データを読み取れません。");
  }
}
async function rate(db, key, max, seconds = 900) {
  const now = Math.floor(Date.now() / 1000);
  const r = await db
    .prepare(
      "INSERT INTO rate_limits(key,count,expires) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN expires<=? THEN 1 ELSE count+1 END, expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING count",
    )
    .bind(key, now + seconds, now, now)
    .first();
  if (r.count > max)
    fail(429, "試行回数が多いため、しばらく待ってからお試しください。");
}
function accountInput(b) {
  if (typeof b.loginId !== "string" || !/^[A-Za-z0-9_-]{3,40}$/.test(b.loginId))
    fail(400, "IDは半角英数字・ハイフン・アンダーバーの3〜40文字です。");
  if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 80)
    fail(400, "氏名は1〜80文字です。");
  if (!validPassword(b.password)) fail(400, "パスワードは1文字以上で入力してください。");
}
export async function handle(req, env) {
  try {
    const url = new URL(req.url),
      path = url.pathname.replace(/^\/api/, "");
    const db = env.DB;
    if (!db)
      fail(
        503,
        "データベースが未設定です。セットアップ手順を確認してください。",
      );
    if (!["GET", "POST"].includes(req.method))
      fail(405, "許可されていない操作です。");
    if (req.method === "POST" && req.headers.get("origin") !== url.origin)
      fail(403, "操作元を確認できません。画面を再読み込みしてください。");
    const ip = req.headers.get("CF-Connecting-IP") || "local";
    if (path === "/setup" && req.method === "POST") {
      await rate(db, "setup:" + (await sha256(ip)), 5);
      const b = await body(req);
      if (!env.SETUP_TOKEN || !safeEqual(b.token, env.SETUP_TOKEN))
        fail(403, "初期設定キーが一致しません。");
      accountInput(b);
      const hash = await passwordHash(b.password),
        id = crypto.randomUUID();
      if (await db.prepare("SELECT id FROM setup_lock WHERE id=1").first())
        fail(409, "初期設定は完了しています。");
      try {
        await db.batch([
          db.prepare("INSERT INTO setup_lock(id) VALUES(1)"),
          db
            .prepare(
              "INSERT INTO users(id,login_id,name,role,password_hash,must_change) VALUES(?,?,?,?,?,0)",
            )
            .bind(id, b.loginId, b.name.trim(), "admin", hash),
        ]);
      } catch {
        fail(409, "初期設定は完了済みか、IDが使用されています。");
      }
      return json({ ok: true });
    }
    if (path === "/login" && req.method === "POST") {
      const b = await body(req);
      if (
        typeof b.loginId !== "string" ||
        typeof b.password !== "string" ||
        b.password.length > 4096
      )
        fail(400, "IDとパスワードを確認してください。");
      await rate(db, "ip:" + (await sha256(ip)), 60);
      await rate(db, "id:" + (await sha256(b.loginId)), 12);
      const u = await db
        .prepare("SELECT * FROM users WHERE login_id=?")
        .bind(b.loginId)
        .first();
      const dummy =
        "pbkdf2-sha256$100000$0000000000000000000000000000000000000000000000000000000000000000$0000000000000000000000000000000000000000000000000000000000000000";
      const matches = await verifyPassword(
        b.password,
        u?.password_hash || dummy,
      );
      if (!u || !matches || !u.active)
        fail(401, "IDまたはパスワードが違います。");
      const token = randomToken(),
        now = Math.floor(Date.now() / 1000);
      await db.batch([
        db.prepare("DELETE FROM sessions WHERE expires<?").bind(now),
        db.prepare("DELETE FROM rate_limits WHERE expires<?").bind(now),
        db
          .prepare(
            "INSERT INTO sessions(token_hash,user_id,expires) VALUES(?,?,?)",
          )
          .bind(await sha256(token), u.id, now + 43200),
      ]);
      return json({ user: publicUser(u) }, 200, {
        "Set-Cookie": cookie(token, 43200),
      });
    }
    const token = req.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)__Host-shift=([a-f0-9]{64})(?:;|$)/)?.[1];
    const tokenHash = token ? await sha256(token) : "";
    const u = token
      ? await db
          .prepare(
            "SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>? AND u.active=1",
          )
          .bind(tokenHash, Math.floor(Date.now() / 1000))
          .first()
      : null;
    if (!u) fail(401, "ログインしてください。");
    if (path === "/me" && req.method === "GET")
      return json({ user: publicUser(u) });
    if (path === "/logout" && req.method === "POST") {
      await db
        .prepare("DELETE FROM sessions WHERE token_hash=?")
        .bind(tokenHash)
        .run();
      return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });
    }
    if (path === "/password" && req.method === "POST") {
      await rate(db, "password:" + u.id, 10);
      const b = await body(req);
      if (
        !validPassword(b.password) ||
        typeof b.current !== "string" ||
        b.current.length > 4096
      )
        fail(400, "新しいパスワードは1文字以上で入力してください。");
      if (!(await verifyPassword(b.current, u.password_hash)))
        fail(400, "現在のパスワードが違います。");
      if (b.current === b.password)
        fail(400, "別のパスワードを指定してください。");
      await db.batch([
        db
          .prepare("UPDATE users SET password_hash=?,must_change=0 WHERE id=?")
          .bind(await passwordHash(b.password), u.id),
        db.prepare("DELETE FROM sessions WHERE user_id=?").bind(u.id),
      ]);
      return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });
    }
    if (u.must_change)
      fail(403, "初回ログイン時にパスワードを変更してください。");
    if (path === "/months" && req.method === "GET") {
      const list = await db.prepare(u.role === "admin"
        ? "SELECT month,published_at FROM months ORDER BY month DESC"
        : "SELECT month,published_at FROM months WHERE published_at IS NOT NULL ORDER BY month DESC").all();
      return json({ months: list.results });
    }
    if (path === "/shifts" && req.method === "GET") {
      const month = url.searchParams.get("month");
      if (!validMonth(month)) fail(400, "対象月が正しくありません。");
      const m = await db
        .prepare("SELECT published,published_at FROM months WHERE month=?")
        .bind(month)
        .first();
      const users = await db.prepare("SELECT id,name FROM users").all();
      return json({
        rows: JSON.parse(m?.published || "[]"),
        publishedAt: m?.published_at || null,
        users: users.results,
      });
    }
    if (u.role !== "admin") fail(403, "管理者のみ利用できます。");
    if (path === "/users" && req.method === "GET") {
      const users = await db
        .prepare("SELECT * FROM users ORDER BY login_id")
        .all();
      return json({ users: users.results.map(publicUser) });
    }
    if (path === "/users" && req.method === "POST") {
      const b = await body(req);
      accountInput(b);
      if (!["staff", "admin"].includes(b.role))
        fail(400, "権限が正しくありません。");
      const id = crypto.randomUUID();
      try {
        await db.batch([
          db
            .prepare(
              "INSERT INTO users(id,login_id,name,role,password_hash) VALUES(?,?,?,?,?)",
            )
            .bind(
              id,
              b.loginId,
              b.name.trim(),
              b.role,
              await passwordHash(b.password),
            ),
          db
            .prepare("INSERT INTO audit(actor,action) VALUES(?,?)")
            .bind(u.id, "create-user:" + id),
        ]);
      } catch {
        fail(409, "そのIDは使用されています。");
      }
      return json({ ok: true });
    }
    if (path === "/users/update" && req.method === "POST") {
      const b = await body(req);
      if (typeof b.id !== "string" || b.id === u.id)
        fail(400, "自分の停止・再設定はこの画面ではできません。");
      const target = await db
        .prepare("SELECT id FROM users WHERE id=?")
        .bind(b.id)
        .first();
      if (!target) fail(404, "スタッフが見つかりません。");
      const statements = [];
      if (typeof b.active === "boolean")
        statements.push(
          db
            .prepare("UPDATE users SET active=? WHERE id=?")
            .bind(b.active ? 1 : 0, b.id),
        );
      if (b.password !== undefined) {
        if (!validPassword(b.password))
          fail(400, "パスワードは1文字以上で入力してください。");
        statements.push(
          db
            .prepare(
              "UPDATE users SET password_hash=?,must_change=1 WHERE id=?",
            )
            .bind(await passwordHash(b.password), b.id),
        );
      }
      if (b.loginId !== undefined) {
        if (typeof b.loginId !== "string" || !/^[A-Za-z0-9_-]{3,40}$/.test(b.loginId))
          fail(400, "IDは半角英数字・ハイフン・アンダーバーの3〜40文字です。");
        const conflict = await db.prepare("SELECT id FROM users WHERE login_id=? AND id<>?").bind(b.loginId, b.id).first();
        if (conflict) fail(409, "そのスタッフIDは使用されています。");
        statements.push(db.prepare("UPDATE users SET login_id=? WHERE id=?").bind(b.loginId, b.id));
      }
      if (b.role !== undefined) {
        if (!["staff", "admin"].includes(b.role)) fail(400, "権限が正しくありません。");
        statements.push(db.prepare("UPDATE users SET role=? WHERE id=?").bind(b.role, b.id));
      }
      if (b.name !== undefined) {
        if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 80)
          fail(400, "氏名は1〜80文字です。");
        statements.push(
          db
            .prepare("UPDATE users SET name=? WHERE id=?")
            .bind(b.name.trim(), b.id),
        );
      }
      if (!statements.length) fail(400, "変更項目がありません。");
      statements.push(
        db.prepare("DELETE FROM sessions WHERE user_id=?").bind(b.id),
        db
          .prepare("INSERT INTO audit(actor,action) VALUES(?,?)")
          .bind(u.id, "update-user:" + b.id),
      );
      await db.batch(statements);
      return json({ ok: true });
    }
    if (path === "/users/delete" && req.method === "POST") {
      const b = await body(req);
      if (typeof b.id !== "string" || b.id === u.id) fail(400, "自分自身は削除できません。");
      const target = await db.prepare("SELECT id,name FROM users WHERE id=?").bind(b.id).first();
      if (!target) fail(404, "スタッフが見つかりません。");
      // Past shift records refer to user IDs. Do not delete those records or reuse their IDs.
      // Deactivate the account and revoke sessions, preserving published and draft histories.
      await db.batch([
        db.prepare("UPDATE users SET active=0 WHERE id=?").bind(b.id),
        db.prepare("DELETE FROM sessions WHERE user_id=?").bind(b.id),
        db.prepare("INSERT INTO audit(actor,action) VALUES(?,?)").bind(u.id, "archive-user:" + b.id),
      ]);
      return json({ ok: true, archived: true });
    }
    if (path === "/draft" && req.method === "GET") {
      const month = url.searchParams.get("month");
      if (!validMonth(month)) fail(400, "対象月が正しくありません。");
      const m = await db
        .prepare("SELECT draft,revision,published_at FROM months WHERE month=?")
        .bind(month)
        .first();
      return json({
        rows: JSON.parse(m?.draft || "[]"),
        revision: m?.revision || 0,
        publishedAt: m?.published_at || null,
      });
    }
    if (path === "/draft" && req.method === "POST") {
      const b = await body(req);
      const users = await db.prepare("SELECT id,name FROM users").all();
      let rows;
      try {
        rows = validateShifts(b.rows, b.month, users.results);
      } catch (e) {
        fail(400, e.message);
      }
      if (!Number.isInteger(b.revision) || b.revision < 0)
        fail(400, "版番号が不正です。");
      const r = await db
        .prepare(
          "INSERT INTO months(month,draft,revision,updated_by) SELECT ?,?,1,? WHERE ?=0 ON CONFLICT(month) DO UPDATE SET draft=excluded.draft,revision=months.revision+1,updated_by=excluded.updated_by WHERE months.revision=? RETURNING revision",
        )
        .bind(b.month, JSON.stringify(rows), u.id, b.revision, b.revision)
        .first();
      // Existing rows with a nonzero revision use UPDATE, because INSERT SELECT is intentionally gated.
      let revision = r?.revision;
      if (!revision && b.revision > 0) {
        const updated = await db
          .prepare(
            "UPDATE months SET draft=?,revision=revision+1,updated_by=? WHERE month=? AND revision=? RETURNING revision",
          )
          .bind(JSON.stringify(rows), u.id, b.month, b.revision)
          .first();
        revision = updated?.revision;
      }
      if (!revision)
        fail(409, "他の画面で更新されました。編集内容はこの画面に残っています。必要な修正を控えてから下書きを読み直してください。");
      return json({ revision });
    }
    if (path === "/publish" && req.method === "POST") {
      const b = await body(req);
      if (!validMonth(b.month) || !Number.isInteger(b.revision))
        fail(400, "対象月または版番号が正しくありません。");
      const r = await db.batch([
        db
          .prepare(
            "UPDATE months SET published=draft,published_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'),revision=revision+1,updated_by=? WHERE month=? AND revision=?",
          )
          .bind(u.id, b.month, b.revision),
        db
          .prepare(
            "INSERT INTO audit(actor,action,month) SELECT ?,?,? WHERE changes()=1",
          )
          .bind(u.id, "publish", b.month),
      ]);
      if (r[0].meta.changes !== 1)
        fail(409, "下書きが更新されています。読み直して確認してください。");
      return json({ ok: true, revision: b.revision + 1 });
    }
    fail(404, "ページが見つかりません。");
  } catch (e) {
    return json(
      {
        error: e.status
          ? e.message
          : "処理に失敗しました。接続とデータベース設定を確認してください。",
      },
      e.status || 500,
    );
  }
}
