import { Router, type NextFunction, type Request, type Response } from 'express';
import { config } from './config.js';
import { getCollections } from './db.js';
import { claimConversation, enqueueOutboundReply, isValidWorkspace } from './inbox.js';
import { clearWorkspaceRateState } from './redis.js';

function requireGraderToken(req: Request, res: Response, next: NextFunction): void {
  const token = req.header('x-grader-token');
  if (!token || token !== config.graderToken) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}

export function createGraderRouter(): Router {
  const router = Router();
  router.use(requireGraderToken);

  router.post('/reset', async (_req: Request, res: Response) => {
    const cols = await getCollections();
    await Promise.all([
      cols.conversations.deleteMany({}),
      cols.inboundMessages.deleteMany({}),
      cols.outboundMessages.deleteMany({}),
      cols.wsEvents.deleteMany({}),
      cols.counters.deleteMany({}),
      cols.webhookEvents.deleteMany({}),
      cols.agentKeys.deleteMany({}),
      cols.privateNotes.deleteMany({}),
      clearWorkspaceRateState(),
    ]);
    res.json({ ok: true });
  });

  router.get('/snapshot', async (_req: Request, res: Response) => {
    const { conversations, inboundMessages, outboundMessages } = await getCollections();
    const [convs, inbound, outbound] = await Promise.all([
      conversations.find({}).toArray(),
      inboundMessages.find({}).sort({ occurredAt: 1, messageId: 1 }).toArray(),
      outboundMessages.find({}).toArray(),
    ]);

    const workspaces: Record<
      string,
      {
        contacts: Record<string, { inbound: string[]; assignee: string | null }>;
        outbound: Record<string, string>;
      }
    > = {};

    const ensureWs = (ws: string) => {
      if (!workspaces[ws]) {
        workspaces[ws] = { contacts: {}, outbound: {} };
      }
      return workspaces[ws];
    };

    for (const c of convs) {
      const ws = ensureWs(c.workspace);
      ws.contacts[c.contact] = { inbound: [], assignee: c.assignee ?? null };
    }

    for (const m of inbound) {
      const ws = ensureWs(m.workspace);
      if (!ws.contacts[m.contact]) {
        ws.contacts[m.contact] = { inbound: [], assignee: null };
      }
      ws.contacts[m.contact].inbound.push(m.messageId);
    }

    for (const m of outbound) {
      const ws = ensureWs(m.workspace);
      ws.outbound[m.clientRef] = m.status;
    }

    res.json({ workspaces });
  });

  router.post('/reply', async (req: Request, res: Response) => {
    const { workspace, contact, text, client_ref } = (req.body || {}) as {
      workspace?: string;
      contact?: string;
      text?: string;
      client_ref?: string;
    };

    if (!isValidWorkspace(workspace)) {
      res.status(400).json({ error: 'unknown workspace' });
      return;
    }

    const result = await enqueueOutboundReply(
      workspace,
      String(contact || ''),
      String(text || ''),
      String(client_ref || '')
    );

    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res.status(202).json({ ok: true, status: result.status });
  });

  router.post('/claim', async (req: Request, res: Response) => {
    const { workspace, contact, agent } = (req.body || {}) as {
      workspace?: string;
      contact?: string;
      agent?: string;
    };

    const result = await claimConversation(
      String(workspace || ''),
      String(contact || ''),
      String(agent || '')
    );

    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res.status(200).json({ ok: true, assignee: result.assignee });
  });

  return router;
}
