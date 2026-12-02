import { MongoClient, type Db, type Collection } from 'mongodb';
import { config } from './config.js';
import type {
  AgentKeyDoc,
  ConversationDoc,
  InboundMessageDoc,
  OutboundMessageDoc,
  PrivateNoteDoc,
  WsEventDoc,
} from './types.js';

let client: MongoClient | undefined;
let indexesPromise: Promise<void> | undefined;

export async function getDb(): Promise<Db> {
  if (!client) {
    client = new MongoClient(config.mongoUrl);
    await client.connect();
  }
  return client.db();
}

export async function closeDb(): Promise<void> {
  if (client) {
    await client.close();
    client = undefined;
    indexesPromise = undefined;
  }
}

export interface Collections {
  conversations: Collection<ConversationDoc>;
  inboundMessages: Collection<InboundMessageDoc>;
  outboundMessages: Collection<OutboundMessageDoc>;
  wsEvents: Collection<WsEventDoc>;
  counters: Collection<{ _id: string; seq: number }>;
  webhookEvents: Collection<{ eventId: string; receivedAt: Date }>;
  agentKeys: Collection<AgentKeyDoc>;
  privateNotes: Collection<PrivateNoteDoc>;
}

export async function getCollections(): Promise<Collections> {
  const db = await getDb();
  return {
    conversations: db.collection<ConversationDoc>('conversations'),
    inboundMessages: db.collection<InboundMessageDoc>('inbound_messages'),
    outboundMessages: db.collection<OutboundMessageDoc>('outbound_messages'),
    wsEvents: db.collection<WsEventDoc>('ws_events'),
    counters: db.collection<{ _id: string; seq: number }>('counters'),
    webhookEvents: db.collection<{ eventId: string; receivedAt: Date }>('webhook_events'),
    agentKeys: db.collection<AgentKeyDoc>('agent_keys'),
    privateNotes: db.collection<PrivateNoteDoc>('private_notes'),
  };
}

export async function ensureIndexes(): Promise<void> {
  if (!indexesPromise) {
    indexesPromise = (async () => {
      const cols = await getCollections();
      await Promise.all([
        cols.conversations.createIndex({ workspace: 1, contact: 1 }, { unique: true }),
        cols.conversations.createIndex({ workspace: 1, lastActivityAt: -1 }),
        cols.inboundMessages.createIndex({ workspace: 1, messageId: 1 }, { unique: true }),
        cols.inboundMessages.createIndex({ workspace: 1, contact: 1, occurredAt: 1, messageId: 1 }),
        cols.outboundMessages.createIndex({ workspace: 1, clientRef: 1 }, { unique: true }),
        cols.outboundMessages.createIndex({ status: 1, nextAttemptAt: 1, leaseUntil: 1 }),
        cols.outboundMessages.createIndex({ workspace: 1, contact: 1, createdAt: 1 }),
        cols.wsEvents.createIndex({ workspace: 1, seq: 1 }, { unique: true }),
        cols.webhookEvents.createIndex({ eventId: 1 }, { unique: true }),
        cols.agentKeys.createIndex({ sub: 1 }, { unique: true }),
        cols.agentKeys.createIndex({ workspaces: 1 }),
        cols.privateNotes.createIndex({ workspace: 1, contact: 1, createdAt: 1 }),
      ]);
    })();
  }
  return indexesPromise;
}

export async function nextSeq(workspace: string): Promise<number> {
  const { counters } = await getCollections();
  const doc = await counters.findOneAndUpdate(
    { _id: workspace },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  return doc?.seq ?? 1;
}
