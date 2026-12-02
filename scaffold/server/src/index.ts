import express from 'express';
import { createServer } from 'node:http';
import {
  handleCallback,
  handleLogin,
  handleLogout,
  requireAuth,
  requireWorkspaceAccess,
  type AuthedRequest,
} from './auth.js';
import { config } from './config.js';
import { closeDb, ensureIndexes, getDb } from './db.js';
import { createGraderRouter } from './grader.js';
import {
  claimConversation,
  enqueueOutboundReply,
  getConversationMessages,
  listConversations,
  releaseConversation,
  setConversationState,
} from './inbox.js';
import { handlePigeonWebhook } from './pigeon.js';
import {
  createEncryptedNote,
  isValidPublicJwk,
  listEncryptedNotes,
  listWorkspaceAgentKeys,
  registerAgentPublicKey,
  validateEncryptedNotePayload,
} from './notes.js';
import { closeRedis, getRedis } from './redis.js';
import { startOutboundWorker, stopOutboundWorker } from './worker.js';
import { attachWebSocketServer } from './ws.js';

const app = express();
let ready = false;

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin === config.webOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-grader-token');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

app.get('/healthz', async (_req, res) => {
  if (!ready) {
    res.status(503).json({ ok: false });
    return;
  }
  res.json({ ok: true });
});

// Raw body MUST precede express.json() for HMAC signature verification.
app.post(
  '/webhooks/pigeon',
  express.raw({ type: '*/*', limit: '2mb' }),
  handlePigeonWebhook
);

app.use(express.json({ limit: '1mb' }));

// Auth endpoints
app.get('/auth/login', handleLogin);
app.get('/auth/callback', handleCallback);
app.post('/auth/logout', handleLogout);

// Grader endpoints
app.use('/__grader', createGraderRouter());

// Product API
app.get('/api/me', requireAuth, (req: AuthedRequest, res) => {
  res.json(req.user);
});

app.get('/api/conversations', requireAuth, requireWorkspaceAccess, async (req, res) => {
  const workspace = String(req.query.workspace);
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  const data = await listConversations(workspace, limit, offset);
  res.json(data);
});

app.get(
  '/api/conversations/:contact/messages',
  requireAuth,
  requireWorkspaceAccess,
  async (req, res) => {
    const workspace = String(req.query.workspace);
    const contact = decodeURIComponent(req.params.contact);
    const data = await getConversationMessages(workspace, contact);
    res.json(data);
  }
);

app.post(
  '/api/conversations/:contact/claim',
  requireAuth,
  requireWorkspaceAccess,
  async (req: AuthedRequest, res) => {
    const workspace = String(req.query.workspace || req.body?.workspace);
    const contact = decodeURIComponent(req.params.contact);
    const result = await claimConversation(workspace, contact, req.user!.sub);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, assignee: result.assignee });
  }
);

app.post(
  '/api/conversations/:contact/release',
  requireAuth,
  requireWorkspaceAccess,
  async (req: AuthedRequest, res) => {
    const workspace = String(req.query.workspace || req.body?.workspace);
    const contact = decodeURIComponent(req.params.contact);
    const result = await releaseConversation(workspace, contact, req.user!.sub);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  }
);

app.post(
  '/api/conversations/:contact/close',
  requireAuth,
  requireWorkspaceAccess,
  async (req, res) => {
    const workspace = String(req.query.workspace || req.body?.workspace);
    const contact = decodeURIComponent(req.params.contact);
    const result = await setConversationState(workspace, contact, 'closed');
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  }
);

app.post(
  '/api/conversations/:contact/reopen',
  requireAuth,
  requireWorkspaceAccess,
  async (req, res) => {
    const workspace = String(req.query.workspace || req.body?.workspace);
    const contact = decodeURIComponent(req.params.contact);
    const result = await setConversationState(workspace, contact, 'open');
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  }
);

app.post(
  '/api/conversations/:contact/reply',
  requireAuth,
  requireWorkspaceAccess,
  async (req, res) => {
    const workspace = String(req.query.workspace || req.body?.workspace);
    const contact = decodeURIComponent(req.params.contact);
    const text = String(req.body?.text || '');
    const clientRef = String(req.body?.client_ref || '');
    const result = await enqueueOutboundReply(workspace, contact, text, clientRef);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(202).json({ ok: true, status: result.status });
  }
);

app.post('/api/e2ee/keys', requireAuth, async (req: AuthedRequest, res) => {
  const publicKeyJwk = req.body?.publicKeyJwk;
  if (!isValidPublicJwk(publicKeyJwk)) {
    res.status(400).json({ error: 'valid P-256 publicKeyJwk (without private d) is required' });
    return;
  }
  await registerAgentPublicKey(req.user!, publicKeyJwk);
  res.json({ ok: true });
});

app.get('/api/e2ee/keys', requireAuth, requireWorkspaceAccess, async (req, res) => {
  const workspace = String(req.query.workspace);
  const keys = await listWorkspaceAgentKeys(workspace);
  res.json({ keys });
});

app.get(
  '/api/conversations/:contact/notes',
  requireAuth,
  requireWorkspaceAccess,
  async (req, res) => {
    const workspace = String(req.query.workspace);
    const contact = decodeURIComponent(req.params.contact);
    const notes = await listEncryptedNotes(workspace, contact);
    res.json({ notes });
  }
);

app.post(
  '/api/conversations/:contact/notes',
  requireAuth,
  requireWorkspaceAccess,
  async (req: AuthedRequest, res) => {
    const workspace = String(req.query.workspace || req.body?.workspace);
    const contact = decodeURIComponent(req.params.contact);
    const parsed = validateEncryptedNotePayload(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const note = await createEncryptedNote(req.user!, workspace, contact, parsed);
    res.status(201).json({
      noteId: note.noteId,
      createdAt: note.createdAt.toISOString(),
    });
  }
);

const server = createServer(app);
attachWebSocketServer(server);

async function main(): Promise<void> {
  await getDb();
  await ensureIndexes();
  await getRedis().ping();
  ready = true;
  startOutboundWorker();

  server.listen(config.port, () => {
    console.log(`server on http://localhost:${config.port}`);
  });
}

async function shutdown(): Promise<void> {
  ready = false;
  stopOutboundWorker();
  server.close();
  await closeRedis();
  await closeDb();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

main().catch((err) => {
  console.error('startup failed:', err);
  process.exit(1);
});
