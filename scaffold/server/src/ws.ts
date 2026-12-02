import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { getSessionFromCookieHeader, hasWorkspaceAccess } from './auth.js';
import { getCollections } from './db.js';
import { wsChannel } from './events.js';
import { getSubRedis } from './redis.js';
import type { WsFrame } from './types.js';

interface ClientSocket {
  ws: WebSocket;
  workspace: string;
  lastSentSeq: number;
  ready: boolean;
  pending: Map<number, WsFrame>;
  gapTimer?: NodeJS.Timeout;
}

const clientsByWorkspace = new Map<string, Set<ClientSocket>>();
const subscribedChannels = new Set<string>();
let subInitialized = false;

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function sendFrame(client: ClientSocket, frame: WsFrame): void {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  if (frame.seq <= client.lastSentSeq) return;
  client.ws.send(JSON.stringify(frame));
  client.lastSentSeq = frame.seq;
}

async function catchUpFromDb(client: ClientSocket): Promise<void> {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  const { wsEvents } = await getCollections();
  const docs = await wsEvents
    .find({ workspace: client.workspace, seq: { $gt: Math.max(0, client.lastSentSeq) } })
    .sort({ seq: 1 })
    .toArray();
  for (const doc of docs) {
    sendFrame(client, doc.frame);
  }
  drainPending(client);
}

function drainPending(client: ClientSocket): void {
  if (!client.ready) return;
  if (client.lastSentSeq < 0) {
    const sorted = Array.from(client.pending.values()).sort((a, b) => a.seq - b.seq);
    client.pending.clear();
    for (const f of sorted) sendFrame(client, f);
    return;
  }
  while (client.pending.has(client.lastSentSeq + 1)) {
    const next = client.pending.get(client.lastSentSeq + 1)!;
    client.pending.delete(client.lastSentSeq + 1);
    sendFrame(client, next);
  }
  if (client.pending.size === 0 && client.gapTimer) {
    clearTimeout(client.gapTimer);
    client.gapTimer = undefined;
  }
}

function handleIncomingFrame(client: ClientSocket, frame: WsFrame): void {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  if (!client.ready) {
    client.pending.set(frame.seq, frame);
    return;
  }
  if (frame.seq <= client.lastSentSeq) return;

  if (client.lastSentSeq < 0 || frame.seq === client.lastSentSeq + 1) {
    sendFrame(client, frame);
    drainPending(client);
    return;
  }

  // Out-of-order frame from cross-instance publish: buffer briefly, then catch up from Mongo.
  client.pending.set(frame.seq, frame);
  if (!client.gapTimer) {
    client.gapTimer = setTimeout(() => {
      client.gapTimer = undefined;
      void catchUpFromDb(client);
    }, 40);
  }
}

function ensureSubscriber(): void {
  if (subInitialized) return;
  subInitialized = true;
  const sub = getSubRedis();
  sub.on('message', (channel, message) => {
    if (!channel.startsWith('ws:')) return;
    const workspace = channel.slice(3);
    const set = clientsByWorkspace.get(workspace);
    if (!set || set.size === 0) return;
    let frame: WsFrame;
    try {
      frame = JSON.parse(message) as WsFrame;
    } catch {
      return;
    }
    for (const client of set) {
      handleIncomingFrame(client, frame);
    }
  });
}

async function subscribeWorkspace(workspace: string): Promise<void> {
  ensureSubscriber();
  const ch = wsChannel(workspace);
  if (!subscribedChannels.has(ch)) {
    subscribedChannels.add(ch);
    await getSubRedis().subscribe(ch);
  }
}

export function attachWebSocketServer(server: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        rejectUpgrade(socket, 404, 'Not Found');
        return;
      }

      const workspace = url.searchParams.get('workspace') || '';
      const user = await getSessionFromCookieHeader(req.headers.cookie);
      if (!user) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      if (!workspace || !hasWorkspaceAccess(user, workspace)) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }

      const afterParam = url.searchParams.get('after');
      const hasAfter = afterParam !== null && afterParam !== '' && Number.isFinite(Number(afterParam));
      const afterSeq = hasAfter ? Number(afterParam) : -1;

      await subscribeWorkspace(workspace);

      wss.handleUpgrade(req, socket, head, (ws) => {
        const client: ClientSocket = {
          ws,
          workspace,
          lastSentSeq: hasAfter ? afterSeq : -1,
          ready: !hasAfter,
          pending: new Map(),
        };

        let set = clientsByWorkspace.get(workspace);
        if (!set) {
          set = new Set();
          clientsByWorkspace.set(workspace, set);
        }
        set.add(client);

        ws.on('close', () => {
          if (client.gapTimer) clearTimeout(client.gapTimer);
          set?.delete(client);
        });
        ws.on('error', () => {
          if (client.gapTimer) clearTimeout(client.gapTimer);
          set?.delete(client);
        });

        if (hasAfter) {
          void (async () => {
            try {
              const { wsEvents } = await getCollections();
              const missed = await wsEvents
                .find({ workspace, seq: { $gt: afterSeq } })
                .sort({ seq: 1 })
                .toArray();
              for (const doc of missed) {
                sendFrame(client, doc.frame);
              }
              client.ready = true;
              drainPending(client);
            } catch (err) {
              console.error('ws replay error:', err);
              ws.close(1011);
            }
          })();
        }
      });
    } catch (err) {
      console.error('ws upgrade error:', err);
      rejectUpgrade(socket, 500, 'Internal Server Error');
    }
  });

  return wss;
}
