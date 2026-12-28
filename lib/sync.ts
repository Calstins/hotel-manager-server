import pg from "pg";
import { handle } from "./gateway.js";

// One small pool per warm instance. Use Neon's pooled connection string (the host with "-pooler") for DATABASE_URL.
let pool: pg.Pool | null = null;
const db = () =>
  (pool ??= new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 15_000,
  }));

const allowed = (process.env.ALLOWED_ORIGIN ?? "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
function cors(req: any, res: any) {
  const origin = String(req.headers.origin ?? "");
  res.setHeader(
    "Access-Control-Allow-Origin",
    allowed.includes("*")
      ? "*"
      : allowed.includes(origin)
        ? origin
        : (allowed[0] ?? ""),
  );
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Cache-Control", "no-store");
}

export const config = { api: { bodyParser: { sizeLimit: "4mb" } } };

export default async function handler(req: any, res: any) {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST")
    return res.status(405).json({ ok: false, error: "POST only" });
  const secret = process.env.GATEWAY_SECRET;
  if (!secret || secret.length < 32 || !process.env.DATABASE_URL)
    return res
      .status(500)
      .json({
        ok: false,
        error:
          "The gateway is not configured: set DATABASE_URL and a GATEWAY_SECRET of at least 32 characters.",
      });
  let body: any = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ ok: false, error: "Bad request" });
    }
  }
  const r = await handle(db() as any, { secret }, body);
  res.status(r.status).json(r.body);
}
