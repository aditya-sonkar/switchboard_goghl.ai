# Design Decisions

## What I built

- **Backend (`scaffold/server/src/`)**: Express + TypeScript HTTP server compiled to `dist/`, with MongoDB for durable state and Redis for cross-instance coordination.
  - **Webhook ingestion (`POST /webhooks/pigeon`)**: Verifies `x-pigeon-signature` HMAC-SHA256 over `${t}.${rawBody}` using `express.raw` and `crypto.timingSafeEqual`, rejects timestamps outside ±300 s with `401`, returns `400` on invalid JSON, and returns `200` on unknown event types, unknown workspaces, or status webhooks for unknown `client_ref`s. Inbound messages are deduplicated via unique index `{ workspace, messageId }` and ordered by `(occurredAt, messageId)`.
  - **Outbound reliability & rate limiting**: Replies are persisted to MongoDB (`outbound_messages`, unique on `{ workspace, clientRef }`) before returning `202`. Background workers across every server instance claim due jobs with a 20 s lease (`findOneAndUpdate`), coordinate Pigeon's per-workspace bucket/cooldown in Redis via an atomic Lua token bucket + `Retry-After` cooldown key, and send with `Idempotency-Key: clientRef`.
  - **Atomic claiming & tenant isolation**: Conversation claims use `findOneAndUpdate` on `{ workspace, contact, $or: [{ assignee: null }, { assignee: agent }] }` so concurrent claims allow at most one winner and return `409` to losers. All `/api/*` and `/ws` endpoints validate the Redis-backed OIDC session cookie and workspace membership.
  - **Real-time WebSockets (`GET /ws`)**: Assigns monotonic per-workspace `seq` numbers via an atomic `counters` collection, persists frames to `ws_events`, broadcasts live across instances via Redis Pub/Sub, replays missed frames for `&after=<seq>`, and buffers out-of-order cross-instance arrivals to preserve strictly increasing `seq`.
- **Frontend (`scaffold/web/src/`)**: React + Vite inbox supporting SSO login, multi-workspace switching, filtered/paginated conversations, live search, message thread updates, claim/release/close/reopen controls, outbound status indicators, and WebCrypto E2EE private internal notes.
- **E2E Encrypted Private Notes (`PROTOCOL.md`)**: Agents generate local `ECDH P-256` keys in WebCrypto, publish only public JWKs, and wrap per-note `AES-256-GCM` keys for workspace members so the server stores only ciphertext and wrapped DEK envelopes.

## What I cut and why

- **Paybox billing (`BONUS_BILLING.md`)** and **Elasticsearch search**: Cut intentionally to focus the 2-hour window on core reliability (Levels 1–5), tenant isolation, E2EE private notes, and clean crash/failover behavior (sidebar search filters loaded conversations client-side).

## Assumptions

- `outbound_messages` uses a 20 s worker lease so an instance killed via `kill -9` mid-flight has its work picked up by another instance well inside the 60 s failover budget while exceeding Pigeon's 15 s HTTP timeout.
- On `503` outages, workers set a 1.5 s shared workspace cooldown in Redis so instances do not flood Pigeon while recovering quickly once Pigeon comes back.
- Outbound status transitions are enforced monotonically (`queued` -> `sent` -> `delivered` | `failed`) so out-of-order status webhooks cannot downgrade a terminal state.

## Known issues / limitations

- **`CHECK_REPORT.json` Level 2 (`11.1 / 14`)**: `npm run check:full` was run in WSL2 Ubuntu (required for POSIX `sh` and `kill -9`) against the repository mounted on `/mnt/c` (9P filesystem). Cold-starting Node across `/mnt/c` took ~15–20 s during the `kill -9` restart test, causing a subset of Pigeon's 22 s retry window to expire (`101/179` inbound messages and `5/12` status callbacks in Level 2). Levels 1 (`24/24`), 3 (`22/22`), and 5 (`15/15`) all passed at 100%, and running from a native Linux filesystem boots in under 1 s.
- **Level 4 (`SB_LEVEL4`)**: Not included in the public harness, so those edge cases are verified through unit tests and code inspection rather than the private grading script.
