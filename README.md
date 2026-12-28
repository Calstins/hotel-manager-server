# Hotel Manager web server (Vercel)

A small Node.js function that sits between the browser app and your NeonDB. It does four things: log in, receive changed records, send back other devices' changes, and check health. It holds the only copy of the database password.

## Files

- `api/sync.ts` : the one Vercel function (the web address `/api/sync`)
- `lib/gateway.ts` : the logic (login, token, push, pull, role checks)
- `lib/tables.ts` : the list of synced tables (generated from the desktop schema, do not edit by hand)
- `dev.ts` : local test server only, not used on Vercel

## Deploy

1. Push this folder to its own GitHub repository.
2. In Vercel: Add New Project, pick the repository. Framework preset: Other. Leave the root directory as is.
3. Environment variables:

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | Neon pooled connection string (the host contains `-pooler`) |
   | `GATEWAY_SECRET` | A random string of 32 or more characters |
   | `ALLOWED_ORIGIN` | The address of the Cloudflare site, for example `https://hotel.example.com` |

   Generate a secret: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`
4. Pick the Vercel region closest to your Neon region (Settings, Functions).
5. Deploy. Open `https://<project>.vercel.app/` in a browser. A green page that says **Deployed successfully** means the secret is set and the database connects. An amber page lists what is missing. (`/api/sync` itself shows an error when opened in a browser. That is correct.)

The database must already contain the hotel (set up on the desktop app) and have migrations 0009 to 0011 applied.

## Run locally

```
npm install
# first put DATABASE_URL and GATEWAY_SECRET in a file named .env in this folder (copy .env.example)
npm run dev
```
