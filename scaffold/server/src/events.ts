import { getCollections, nextSeq } from './db.js';
import { getRedis } from './redis.js';
import type { WsFrame } from './types.js';

export function wsChannel(workspace: string): string {
  return `ws:${workspace}`;
}

export async function emitWsEvent(
  workspace: string,
  payload: { type: string; [key: string]: unknown }
): Promise<WsFrame> {
  const seq = await nextSeq(workspace);
  const frame: WsFrame = { ...payload, seq };
  const { wsEvents } = await getCollections();
  await wsEvents.insertOne({
    workspace,
    seq,
    frame,
    createdAt: new Date(),
  });
  await getRedis().publish(wsChannel(workspace), JSON.stringify(frame));
  return frame;
}
