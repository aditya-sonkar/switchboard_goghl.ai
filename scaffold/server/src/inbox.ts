import { config } from './config.js';
import { getCollections } from './db.js';
import { emitWsEvent } from './events.js';
import type { OutboundStatus } from './types.js';

export function isValidWorkspace(workspace: unknown): workspace is string {
  return typeof workspace === 'string' && workspace in config.pigeon.apiKeys;
}

export function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

export async function ensureConversation(
  workspace: string,
  contact: string,
  activityAt: Date = new Date()
): Promise<void> {
  const { conversations } = await getCollections();
  const now = new Date();
  try {
    await conversations.updateOne(
      { workspace, contact },
      {
        $setOnInsert: {
          workspace,
          contact,
          assignee: null,
          status: 'open',
          createdAt: now,
        },
        $max: { lastActivityAt: activityAt },
      },
      { upsert: true }
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    await conversations.updateOne(
      { workspace, contact },
      { $max: { lastActivityAt: activityAt } }
    );
  }
}

export async function claimConversation(
  workspace: string,
  contact: string,
  agent: string
): Promise<{ ok: true; assignee: string } | { ok: false; status: number; error: string }> {
  if (!isValidWorkspace(workspace)) {
    return { ok: false, status: 400, error: 'unknown workspace' };
  }
  if (!contact || !agent) {
    return { ok: false, status: 400, error: 'contact and agent are required' };
  }

  await ensureConversation(workspace, contact);
  const { conversations } = await getCollections();

  const previous = await conversations.findOneAndUpdate(
    {
      workspace,
      contact,
      $or: [{ assignee: null }, { assignee: agent }],
    },
    {
      $set: { assignee: agent, status: 'open', lastActivityAt: new Date() },
    },
    { returnDocument: 'before' }
  );

  if (!previous) {
    return { ok: false, status: 409, error: 'conversation already claimed by another agent' };
  }

  if (previous.assignee !== agent) {
    await emitWsEvent(workspace, {
      type: 'conversation.assigned',
      contact,
      assignee: agent,
    });
  }

  return { ok: true, assignee: agent };
}

export async function releaseConversation(
  workspace: string,
  contact: string,
  agent: string
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!isValidWorkspace(workspace)) {
    return { ok: false, status: 400, error: 'unknown workspace' };
  }
  const { conversations } = await getCollections();
  const updated = await conversations.findOneAndUpdate(
    { workspace, contact, assignee: agent },
    { $set: { assignee: null } },
    { returnDocument: 'after' }
  );
  if (!updated) {
    return { ok: false, status: 409, error: 'only the assignee can release this conversation' };
  }
  await emitWsEvent(workspace, {
    type: 'conversation.assigned',
    contact,
    assignee: null,
  });
  return { ok: true };
}

export async function setConversationState(
  workspace: string,
  contact: string,
  status: 'open' | 'closed'
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!isValidWorkspace(workspace)) {
    return { ok: false, status: 400, error: 'unknown workspace' };
  }
  const { conversations } = await getCollections();
  const res = await conversations.updateOne(
    { workspace, contact },
    { $set: { status } }
  );
  if (res.matchedCount === 0) {
    return { ok: false, status: 404, error: 'conversation not found' };
  }
  await emitWsEvent(workspace, {
    type: 'conversation.status',
    contact,
    status,
  });
  return { ok: true };
}

let workerWakeCallback: (() => void) | undefined;
export function registerWorkerWake(cb: () => void): void {
  workerWakeCallback = cb;
}

export async function enqueueOutboundReply(
  workspace: string,
  contact: string,
  text: string,
  clientRef: string
): Promise<{ ok: true; status: OutboundStatus } | { ok: false; status: number; error: string }> {
  if (!isValidWorkspace(workspace)) {
    return { ok: false, status: 400, error: 'unknown workspace' };
  }
  if (!contact || typeof text !== 'string' || !text.length || !clientRef) {
    return { ok: false, status: 400, error: 'contact, text, and client_ref are required' };
  }

  const now = new Date();
  await ensureConversation(workspace, contact, now);

  const { outboundMessages } = await getCollections();
  let inserted = false;
  try {
    const res = await outboundMessages.updateOne(
      { workspace, clientRef },
      {
        $setOnInsert: {
          workspace,
          contact,
          text,
          clientRef,
          pigeonMessageId: null,
          status: 'queued',
          attempts: 0,
          nextAttemptAt: now,
          leaseUntil: new Date(0),
          leaseOwner: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
    inserted = res.upsertedCount > 0;
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }

  if (inserted) {
    await emitWsEvent(workspace, {
      type: 'message.status',
      contact,
      client_ref: clientRef,
      status: 'queued',
      text,
    });
    workerWakeCallback?.();
  }

  const existing = await outboundMessages.findOne({ workspace, clientRef });
  return { ok: true, status: existing?.status ?? 'queued' };
}

export async function listConversations(
  workspace: string,
  limit = 20,
  offset = 0
) {
  const { conversations, inboundMessages, outboundMessages } = await getCollections();
  const safeLimit = Math.max(1, Math.min(100, limit));
  const safeOffset = Math.max(0, offset);

  const items = await conversations
    .find({ workspace })
    .sort({ lastActivityAt: -1, contact: 1 })
    .skip(safeOffset)
    .limit(safeLimit)
    .toArray();

  const total = await conversations.countDocuments({ workspace });

  const enriched = await Promise.all(
    items.map(async (conv) => {
      const [lastIn, lastOut] = await Promise.all([
        inboundMessages
          .find({ workspace, contact: conv.contact })
          .sort({ occurredAt: -1, messageId: -1 })
          .limit(1)
          .next(),
        outboundMessages
          .find({ workspace, contact: conv.contact })
          .sort({ createdAt: -1 })
          .limit(1)
          .next(),
      ]);

      let lastMessageText = '';
      let lastMessageDirection: 'inbound' | 'outbound' | null = null;
      const inTime = lastIn ? lastIn.occurredAt.getTime() : 0;
      const outTime = lastOut ? lastOut.createdAt.getTime() : 0;
      if (inTime >= outTime && lastIn) {
        lastMessageText = lastIn.text;
        lastMessageDirection = 'inbound';
      } else if (lastOut) {
        lastMessageText = lastOut.text;
        lastMessageDirection = 'outbound';
      }

      return {
        workspace: conv.workspace,
        contact: conv.contact,
        assignee: conv.assignee,
        status: conv.status,
        lastActivityAt: conv.lastActivityAt.toISOString(),
        lastMessageText,
        lastMessageDirection,
      };
    })
  );

  return { items: enriched, total, limit: safeLimit, offset: safeOffset };
}

export async function getConversationMessages(workspace: string, contact: string) {
  const { conversations, inboundMessages, outboundMessages } = await getCollections();
  const conv = await conversations.findOne({ workspace, contact });
  const [inbound, outbound] = await Promise.all([
    inboundMessages
      .find({ workspace, contact })
      .sort({ occurredAt: 1, messageId: 1 })
      .toArray(),
    outboundMessages
      .find({ workspace, contact })
      .sort({ createdAt: 1 })
      .toArray(),
  ]);

  const timeline = [
    ...inbound.map((m) => ({
      id: m.messageId,
      direction: 'inbound' as const,
      text: m.text,
      timestamp: m.occurredAt.toISOString(),
      sortMs: m.occurredAt.getTime(),
    })),
    ...outbound.map((m) => ({
      id: m.clientRef,
      direction: 'outbound' as const,
      text: m.text,
      status: m.status,
      clientRef: m.clientRef,
      pigeonMessageId: m.pigeonMessageId,
      timestamp: m.createdAt.toISOString(),
      sortMs: m.createdAt.getTime(),
    })),
  ].sort((a, b) => a.sortMs - b.sortMs || (a.id < b.id ? -1 : 1));

  return {
    conversation: conv
      ? {
          workspace: conv.workspace,
          contact: conv.contact,
          assignee: conv.assignee,
          status: conv.status,
          lastActivityAt: conv.lastActivityAt.toISOString(),
        }
      : null,
    messages: timeline.map(({ sortMs: _s, ...rest }) => rest),
  };
}
