import pg from 'pg';

// Public status page. Shows whether the gateway is set up correctly. It never shows any secret or connection detail.
let pool: pg.Pool | null = null;
const db = () => (pool ??= new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 8_000 }));

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  const secretOk = (process.env.GATEWAY_SECRET ?? '').length >= 32;
  const urlOk = !!process.env.DATABASE_URL;
  let dbOk = false; let dbNote = urlOk ? '' : 'DATABASE_URL is not set';
  if (urlOk) {
    try { await db().query('select 1'); dbOk = true; } catch (e: any) { dbNote = String(e?.message || e?.code || 'Could not connect').slice(0, 120); }
  }
  const ok = secretOk && urlOk && dbOk;
  const body = { ok, service: 'Hotel Manager gateway', message: ok ? 'Deployed successfully. The gateway is running and connected to the database.' : 'Deployed, but setup is not finished. See the checks below.', checks: { secret_configured: secretOk, database_url_configured: urlOk, database_connected: dbOk, ...(dbNote ? { database_note: dbNote } : {}) }, time: new Date().toISOString() };
  const wantsHtml = String(req.headers.accept ?? '').includes('text/html');
  res.status(ok ? 200 : 503);
  if (!wantsHtml) return res.json(body);
  const row = (label: string, good: boolean) => `<tr><td>${label}</td><td class="${good ? 'y' : 'n'}">${good ? 'OK' : 'Needs attention'}</td></tr>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hotel Manager gateway</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#172532;font-family:system-ui,Segoe UI,Arial,sans-serif;color:#172532}
.c{background:#fff;border-radius:14px;padding:32px 36px;max-width:460px;width:calc(100% - 40px);border-top:6px solid ${ok ? '#57A567' : '#d97706'}}
h1{margin:0 0 6px;font-size:22px}p{margin:0 0 18px;color:#44525f;line-height:1.5}table{width:100%;border-collapse:collapse;font-size:14px}td{padding:8px 0;border-top:1px solid #e3e8ec}td+td{text-align:right;font-weight:600}.y{color:#2f7d46}.n{color:#b45309}small{display:block;margin-top:16px;color:#7a8794}
</style></head><body><div class="c"><h1>${ok ? 'Deployed successfully' : 'Deployed, setup not finished'}</h1><p>${body.message}</p><table>${row('Gateway secret', secretOk)}${row('Database address set', urlOk)}${row('Database connection', dbOk)}</table>${dbNote ? `<small>${dbNote.replace(/</g, '&lt;')}</small>` : ''}<small>Hotel Manager gateway | Calstins Ltd | ${body.time}</small></div></body></html>`);
}
