/** Local test server: DATABASE_URL=... GATEWAY_SECRET=... npm run dev   (port 8787). Not used on Vercel. */
import http from "node:http";
import pg from "pg";
import { handle } from "./lib/gateway.js";

if (
  !process.env.DATABASE_URL ||
  (process.env.GATEWAY_SECRET ?? "").length < 32
) {
  console.error(
    "Missing DATABASE_URL or GATEWAY_SECRET (32+ characters). Put them in server/.env and run: npm run dev",
  );
  process.exit(1);
}
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 3,
});
const secret = process.env.GATEWAY_SECRET ?? "";
http
  .createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    let raw = "";
    for await (const c of req) raw += c;
    let body: any = {};
    try {
      body = JSON.parse(raw);
    } catch {
      /* bad */
    }
    const r = await handle(pool as any, { secret }, body);
    res
      .writeHead(r.status, { "Content-Type": "application/json" })
      .end(JSON.stringify(r.body));
  })
  .listen(Number(process.env.PORT ?? 8787), () =>
    console.log("gateway on", process.env.PORT ?? 8787),
  );
