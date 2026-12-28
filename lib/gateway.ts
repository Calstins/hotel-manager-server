/**
 * Hotel Manager web gateway: the only thing that talks to NeonDB for the browser app.
 * Deliberately tiny: three real actions (login, push, pull), plain `pg`, no ORM, one SQL statement per pushed record,
 * one UNION query per pull. Browsers keep the full data locally, so everything else runs on the device, not on Vercel.
 */
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { SYNC_TABLES, type SyncTable } from "./tables.js";

export type Row = Record<string, any>;
export interface Db {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: any[]; rowCount: number | null }>;
}
export interface Env {
  secret: string;
  now?: () => number;
}
export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

const TOKEN_DAYS = 14;
const PRIVILEGED = new Set(["owner", "manager"]);
const OWNER_TABLES = new Set<string>(["role_permissions", "settings"]);
const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
const RECV = `to_char(received_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const bare = (iso: string) =>
  new Date(iso).toISOString().replace("T", " ").replace("Z", "");
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

// ---------------------------------------------------------------- tokens (HMAC, no library)
export interface Claims {
  uid: string;
  u: string;
  role: string;
  exp: number;
}
export function signToken(c: Claims, secret: string) {
  const p = b64(JSON.stringify(c));
  return `${p}.${b64(crypto.createHmac("sha256", secret).update(p).digest())}`;
}
export function readToken(
  t: unknown,
  secret: string,
  now = Date.now(),
): Claims | null {
  if (typeof t !== "string" || t.length > 600) return null;
  const [p, s] = t.split(".");
  if (!p || !s) return null;
  const want = crypto.createHmac("sha256", secret).update(p).digest();
  let got: Buffer;
  try {
    got = Buffer.from(s, "base64url");
  } catch {
    return null;
  }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want))
    return null;
  try {
    const c = JSON.parse(
      Buffer.from(p, "base64url").toString("utf8"),
    ) as Claims;
    return c.exp > now ? c : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- login (best-effort throttle per warm instance)
const fails = new Map<string, { n: number; until: number }>();
function throttled(key: string, now: number) {
  const f = fails.get(key);
  return !!f && f.n >= 6 && f.until > now;
}
function noteFail(key: string, now: number) {
  const f = fails.get(key);
  fails.set(key, {
    n: (f && f.until > now ? f.n : 0) + 1,
    until: now + 15 * 60_000,
  });
}

// ---------------------------------------------------------------- column cache
const cols = new Map<string, string[]>();
async function columns(db: Db, table: SyncTable): Promise<string[]> {
  let c = cols.get(table);
  if (!c) {
    const r = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`,
      [table],
    );
    c = r.rows
      .map((x: any) => x.column_name as string)
      .filter((n: string) => n !== "received_at");
    if (!c.length)
      throw new Error(
        `The cloud database has no "${table}" table. Run "npm run cloud:migrate" first.`,
      );
    cols.set(table, c);
  }
  return c;
}
const shape = (r: any): Row => {
  const { received_at, __recv, ...rest } = r;
  return rest;
};

/** Same rule as the desktop cloud (src/main/sync/cloud.ts decidePush). */
export function decide(
  existing: Row | null,
  rec: { base_version: number; row: Row; force?: boolean },
): "write" | "duplicate" | "conflict" {
  if (!existing) return "write";
  if (rec.force) return "write";
  if (
    existing.device_id === rec.row.device_id &&
    existing.version >= rec.row.version
  )
    return "duplicate";
  if (existing.version <= rec.base_version) return "write";
  return "conflict";
}

async function pushOne(db: Db, who: Claims, rec: any): Promise<Row> {
  const table = rec?.table as SyncTable;
  if (
    !SYNC_TABLES.includes(table) ||
    typeof rec?.id !== "string" ||
    !rec.row ||
    rec.row.id !== rec.id
  )
    return { status: "error", message: `Bad record for ${String(rec?.table)}` };
  const list = await columns(db, table);
  const known = list.filter((c) => c in rec.row);
  const priv = PRIVILEGED.has(who.role);
  // authorisation: the local app already enforces permissions; the gateway stops a hand-made request from escalating
  if (!priv) {
    const deny = async (reason: string): Promise<Row> => {
      const r = await db.query(
        `${`SELECT *, ${RECV} AS __recv FROM ${q(table)}`} WHERE id = $1`,
        [rec.id],
      );
      return {
        status: "conflict",
        cloud_row: r.rows[0] ? shape(r.rows[0]) : {},
        reason,
      };
    };
    if (OWNER_TABLES.has(table))
      return deny("Only the owner or a manager can change this setting.");
    if (table === "users") {
      const r = await db.query(
        `SELECT role, is_active FROM "users" WHERE id = $1`,
        [rec.id],
      );
      const cur = r.rows[0];
      if (
        rec.id !== who.uid ||
        !cur ||
        cur.role !== rec.row.role ||
        Number(cur.is_active) !== Number(rec.row.is_active)
      )
        return deny("Only the owner or a manager can change staff accounts.");
    }
  }
  const names = [...known, "received_at"];
  const values = known.map((c) =>
    rec.row[c] === undefined ? null : rec.row[c],
  );
  const n = known.length;
  const ph = known
    .map((_, i) => `$${i + 1}`)
    .concat(`(now() AT TIME ZONE 'UTC')`);
  const upd = names
    .filter((c) => c !== "id")
    .map((c) => `${q(c)} = EXCLUDED.${q(c)}`)
    .join(", ");
  // One atomic statement: insert, or overwrite only when the cloud copy is not newer than what this device last saw (or the owner forced it).
  const sql = `INSERT INTO ${q(table)} AS t (${names.map(q).join(", ")}) VALUES (${ph.join(", ")})
    ON CONFLICT (id) DO UPDATE SET ${upd}
    WHERE $${n + 1}::boolean OR (NOT (t.device_id = EXCLUDED.device_id AND t.version >= EXCLUDED.version) AND t.version <= $${n + 2}::int)
    RETURNING id`;
  try {
    const r = await db.query(sql, [
      ...values,
      !!rec.force,
      Number(rec.base_version) || 0,
    ]);
    if (r.rows.length) return { status: "ok" };
    const cur = await db.query(
      `SELECT *, ${RECV} AS __recv FROM ${q(table)} WHERE id = $1`,
      [rec.id],
    );
    const existing = cur.rows[0] ? shape(cur.rows[0]) : null;
    const d = decide(existing, {
      base_version: Number(rec.base_version) || 0,
      row: rec.row,
      force: !!rec.force,
    });
    if (d === "duplicate") return { status: "duplicate" };
    if (d === "write")
      return {
        status: "error",
        message: "The cloud could not store this record. Try again.",
      };
    return {
      status: "conflict",
      cloud_row: existing ?? {},
      reason: "Changed on another device since this device last synced.",
    };
  } catch (e: any) {
    if (e?.code === "23505")
      return {
        status: "conflict",
        cloud_row: {},
        reason: `Duplicate value on a unique field (${String(e.constraint ?? e.detail ?? "").replace(/^.*_(\w+)_key$/, "$1")}). The same record was likely created on another device.`,
      };
    return { status: "error", message: String(e?.message ?? e).split("\n")[0] };
  }
}

async function pull(db: Db, since: string, limit: number): Promise<Row[]> {
  const lim = Math.min(Math.max(Number(limit) || 500, 1), 3000);
  if (!since || Number.isNaN(Date.parse(since))) throw new Error("Bad cursor");
  // 1) which records changed, across every table, in one statement
  const union = SYNC_TABLES.map(
    (t, i) =>
      `SELECT ${i} AS o, '${t}' AS t, id, received_at FROM ${q(t)} WHERE received_at >= $1::timestamp`,
  ).join(" UNION ALL ");
  const head = await db.query(
    `SELECT o, t, id, ${RECV} AS recv FROM (${union}) x ORDER BY received_at ASC, o ASC, id ASC LIMIT $2`,
    [bare(since), lim],
  );
  if (!head.rows.length) return [];
  // 2) the full rows, one query per table that has changes
  const byTable = new Map<string, string[]>();
  for (const h of head.rows) {
    const a = byTable.get(h.t) ?? [];
    a.push(h.id);
    byTable.set(h.t, a);
  }
  const full = new Map<string, Row>();
  for (const [t, ids] of byTable) {
    const r = await db.query(
      `SELECT *, ${RECV} AS __recv FROM ${q(t)} WHERE id = ANY($1::text[])`,
      [ids],
    );
    for (const row of r.rows) full.set(`${t}:${row.id}`, row);
  }
  return head.rows
    .map((h) => {
      const row = full.get(`${h.t}:${h.id}`);
      return row ? { table: h.t, row: shape(row), received_at: h.recv } : null;
    })
    .filter(Boolean) as Row[];
}

// ---------------------------------------------------------------- entry point
export async function handle(db: Db, env: Env, body: any): Promise<Reply> {
  const now = (env.now ?? Date.now)();
  const a = body?.a;
  try {
    if (a === "health") return { status: 200, body: { ok: true, now } };
    if (a === "login") {
      const name = String(body.username ?? "")
        .trim()
        .toLowerCase();
      const pw = String(body.password ?? "");
      if (!name || !pw || name.length > 80 || pw.length > 200)
        return {
          status: 400,
          body: { ok: false, error: "Enter your username and password." },
        };
      if (throttled(name, now))
        return {
          status: 429,
          body: {
            ok: false,
            error: "Too many attempts. Wait a few minutes and try again.",
          },
        };
      const r = await db.query(
        `SELECT id, username, full_name, role, is_active, password_hash FROM "users" WHERE username = $1`,
        [name],
      );
      const u = r.rows[0];
      const ok = u
        ? bcrypt.compareSync(pw, u.password_hash)
        : (bcrypt.compareSync(
            pw,
            "$2a$11$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidi",
          ),
          false);
      if (!u || !ok) {
        noteFail(name, now);
        return {
          status: 401,
          body: { ok: false, error: "Incorrect username or password." },
        };
      }
      if (!Number(u.is_active))
        return {
          status: 403,
          body: {
            ok: false,
            error: "This account has been deactivated. Contact the owner.",
          },
        };
      fails.delete(name);
      const exp = now + TOKEN_DAYS * 86_400_000;
      return {
        status: 200,
        body: {
          ok: true,
          token: signToken(
            { uid: u.id, u: u.username, role: u.role, exp },
            env.secret,
          ),
          exp,
          user: {
            id: u.id,
            username: u.username,
            role: u.role,
            full_name: u.full_name,
          },
        },
      };
    }
    const who = readToken(body?.t, env.secret, now);
    if (!who)
      return {
        status: 401,
        body: {
          ok: false,
          error:
            "Your cloud sign-in expired. Sign in again while online to keep syncing.",
        },
      };
    if (a === "push") {
      const recs = Array.isArray(body.records)
        ? body.records.slice(0, 100)
        : [];
      // the account must still be active (a deactivated person's old token stops working at once)
      const act = await db.query(
        `SELECT is_active, role FROM "users" WHERE id = $1`,
        [who.uid],
      );
      if (!act.rows[0] || !Number(act.rows[0].is_active))
        return {
          status: 401,
          body: { ok: false, error: "This account is no longer active." },
        };
      const claims = { ...who, role: act.rows[0].role }; // role changes take effect immediately, not at token expiry
      const results: Row[] = [];
      for (const rec of recs) results.push(await pushOne(db, claims, rec));
      return { status: 200, body: { ok: true, results } };
    }
    if (a === "pull")
      return {
        status: 200,
        body: {
          ok: true,
          rows: await pull(db, String(body.since), Number(body.limit)),
        },
      };
    if (a === "fetch") {
      const t = body.table as SyncTable;
      if (!SYNC_TABLES.includes(t))
        return { status: 400, body: { ok: false, error: "Unknown table" } };
      const r = await db.query(
        `SELECT *, ${RECV} AS __recv FROM ${q(t)} WHERE id = $1`,
        [String(body.id)],
      );
      return {
        status: 200,
        body: { ok: true, row: r.rows[0] ? shape(r.rows[0]) : null },
      };
    }
    return { status: 400, body: { ok: false, error: "Unknown action" } };
  } catch (e: any) {
    console.error("[gateway]", a, e);
    const x: any = e?.errors?.[0] ?? e; // connection failures arrive wrapped (AggregateError) with an empty message
    const why = String(
      x?.message || x?.code || x?.name || e?.code || e?.name || "unknown error",
    )
      .split("\n")[0]
      .slice(0, 300);
    return {
      status: 500,
      body: { ok: false, error: `Server could not use the database: ${why}` },
    };
  }
}
