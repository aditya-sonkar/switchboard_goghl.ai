# Switchboard

Shared multi-tenant customer support inbox built for the Switchboard build round.

## Prerequisites

- Node.js `>=22`
- Docker & Docker Compose (or local MongoDB `27017` + Redis `6379` with `npm run mocks`)

## Running from a clean clone

1. Start MongoDB, Redis, Pigeon, and the mock OIDC IdP:
   ```bash
   npm run up
   npm run doctor
   ```
2. Install server and frontend dependencies:
   ```bash
   npm run scaffold:install
   ```
3. Start the backend server (`PORT=4000` by default) and React frontend (`http://localhost:5173`):
   ```bash
   npm run scaffold:server
   npm run scaffold:web
   ```
4. Open `http://localhost:5173` and sign in via the mock OIDC IdP (`u_asha`, `u_ben`, `u_chloe`, `u_dev`, or `u_eli`).

## Configuration

All URLs, ports, and secrets are read from environment variables (defaults match `.env.example`):

- `PORT` (default `4000`)
- `WEB_ORIGIN` (default `http://localhost:5173`)
- `GRADER_TOKEN`
- `MONGO_URL`, `REDIS_URL`
- `PIGEON_URL`, `PIGEON_WEBHOOK_SECRET`, `PIGEON_KEY_WS_ACME`, `PIGEON_KEY_WS_GLOBEX`
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`

## Verification

Stop any running dev server on port `4000`, then run:

```bash
npm --prefix scaffold/server run typecheck
npm --prefix scaffold/server test
npm --prefix scaffold/web run typecheck
npm --prefix scaffold/web run build
npm run check:full
```
