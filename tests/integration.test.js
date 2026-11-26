import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { handle } from "../server/api.js";
// A D1-compatible adapter backed by real SQLite; production runtime is also smoke-tested with Wrangler.
function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    fs.readFileSync(new URL("../migrations/0001.sql", import.meta.url), "utf8"),
  );
  function prepare(sql) {
    return {
      values: [],
      bind(...values) {
        this.values = values;
        return this;
      },
      async first() {
        return sqlite.prepare(sql).get(...this.values) || null;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...this.values) };
      },
      async run() {
        return {
          meta: { changes: sqlite.prepare(sql).run(...this.values).changes },
        };
      },
    };
  }
  return {
    prepare,
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
    close: () => sqlite.close(),
  };
}
test("authentication, roles, publish isolation, conflicts, password reset and CSRF", async () => {
  const DB = database(),
    env = { DB, SETUP_TOKEN: "fixture-key" };
  let cookie = "";
  const request = async (path, data, options = {}) => {
    const r = await handle(
      new Request("https://example.test/api" + path, {
        method: data === undefined ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: options.origin || "https://example.test",
          Cookie: options.cookie ?? cookie,
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      }),
      env,
    );
    const b = await r.json();
    return {
      status: r.status,
      b,
      cookie: r.headers.get("set-cookie")?.split(";")[0],
    };
  };
  assert.equal((await request("/shifts?month=2026-10")).status, 401);
  assert.equal((await request("/users")).status, 401);
  assert.equal((await request("/setup", { token: "wrong" })).status, 403);
  assert.equal(
    (
      await request("/setup", {
        token: "fixture-key",
        loginId: "admin",
        name: "Test Admin",
        password: "admin-password-123",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request("/setup", {
        token: "fixture-key",
        loginId: "admin2",
        name: "Test",
        password: "admin-password-123",
      })
    ).status,
    409,
  );
  assert.equal(
    (await request("/login", { loginId: "admin", password: "bad" })).status,
    401,
  );
  cookie = (
    await request("/login", {
      loginId: "admin",
      password: "admin-password-123",
    })
  ).cookie;
  assert.ok(cookie);
  assert.equal(
    (
      await request("/users", {
        loginId: "100001",
        name: "Test Staff",
        password: "staff-password-123",
        role: "staff",
      })
    ).status,
    200,
  );
  const staff = (await request("/users")).b.users.find(
    (x) => x.loginId === "100001",
  );
  const rows = [
    {
      userId: staff.id,
      date: "2026-10-01",
      start: "09:00",
      end: "18:00",
      breakMinutes: 60,
      note: "",
    },
  ];
  assert.equal(
    (await request("/draft", { month: "2026-10", revision: 0, rows })).b
      .revision,
    1,
  );
  assert.equal(
    (await request("/draft", { month: "2026-10", revision: 0, rows })).status,
    409,
  );
  assert.equal((await request("/shifts?month=2026-10")).b.rows.length, 0);
  assert.equal(
    (
      await request(
        "/publish",
        { month: "2026-10", revision: 1 },
        { origin: "https://evil.test" },
      )
    ).status,
    403,
  );
  assert.equal(
    (await request("/publish", { month: "2026-10", revision: 1 })).status,
    200,
  );
  assert.equal((await request("/shifts?month=2026-10")).b.rows.length, 1);
  assert.equal(
    (await request("/draft", { month: "2026-10", revision: 2, rows: [] })).b
      .revision,
    3,
  );
  assert.equal((await request("/shifts?month=2026-10")).b.rows.length, 1);
  assert.equal(
    (await request("/publish", { month: "2026-10", revision: 2 })).status,
    409,
  );
  // Save and publish a second month without changing historical publication.
  const november = rows.map(r => ({ ...r, date: "2026-11-01" }));
  assert.equal((await request("/draft", { month: "2026-11", revision: 0, rows: november })).b.revision, 1);
  assert.equal((await request("/months")).b.months.length, 2);
  assert.equal((await request("/publish", { month: "2026-11", revision: 1 })).status, 200);
  assert.deepEqual((await request("/shifts?month=2026-10")).b.rows, rows);
  const overlap = await request("/draft", { month: "2026-11", revision: 2, rows: [november[0], { ...november[0], start: "12:00" }] });
  assert.equal(overlap.status, 400);
  assert.match(overlap.b.error, /Test Staff.*2026-11-01.*1行目.*2行目/);
  assert.deepEqual((await request("/draft?month=2026-11")).b.rows, november);
  assert.equal((await request("/draft", { month: "2026-12", revision: 0, rows: [] })).status, 200);
  const adminCookie = cookie;
  cookie = (
    await request("/login", {
      loginId: "100001",
      password: "staff-password-123",
    })
  ).cookie;
  assert.equal((await request("/shifts?month=2026-10")).status, 403);
  assert.equal(
    (
      await request("/password", {
        current: "staff-password-123",
        password: "changed-password-123",
      })
    ).status,
    200,
  );
  assert.equal((await request("/me")).status, 401);
  cookie = (
    await request("/login", {
      loginId: "100001",
      password: "changed-password-123",
    })
  ).cookie;
  assert.equal((await request("/users")).status, 403);
  assert.equal((await request("/draft?month=2026-10")).status, 403);
  assert.equal((await request("/shifts?month=2026-10")).b.rows.length, 1);
  assert.equal((await request("/months")).b.months.length, 2);
  assert.equal((await request("/draft", { month: "2026-11", revision: 2, rows: [] })).status, 403);
  assert.equal((await request("/publish", { month: "2026-11", revision: 2 })).status, 403);
  const staffCookie = cookie;
  cookie = adminCookie;
  assert.equal(
    (await request("/users/update", { id: staff.id, active: false })).status,
    200,
  );
  assert.equal(
    (await request("/me", undefined, { cookie: staffCookie })).status,
    401,
  );
  assert.equal((await request("/logout", {})).status, 200);
  assert.equal((await request("/me")).status, 401);
  DB.close();
});
test("failed login attempts are rate limited", async () => {
  const DB = database();
  for (let i = 0; i < 13; i++) {
    const r = await handle(
      new Request("https://example.test/api/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://example.test",
        },
        body: JSON.stringify({ loginId: "missing", password: "wrong" }),
      }),
      { DB },
    );
    assert.equal(r.status, i === 12 ? 429 : 401);
  }
  DB.close();
});
