import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { config } from './config.js';
import { getCollections } from './db.js';
import { emitWsEvent } from './events.js';
import { ensureConversation, isDuplicateKeyError, isValidWorkspace } from './inbox.js';
import type { OutboundStatus } from './types.js';

export interface SignatureVerifyResult {
  valid: boolean;
  reason?: string;
}

export function verifyPigeonSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): SignatureVerifyResult {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return { valid: false, reason: 'missing_signature' };
  }

  let timestampStr: string | undefined;
  let v1Hex: string | undefined;
  for (const part of signatureHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') timestampStr = v;
    else if (k === 'v1') v1Hex = v;
  }

  if (!timestampStr || !v1Hex || !/^\d+$/.test(timestampStr) || !/^[0-9a-fA-F]{64}$/.test(v1Hex)) {
    return { valid: false, reason: 'malformed_signature' };
  }

  const ts = Number(timestampStr);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > 300) {
    return { valid: false, reason: 'stale_timestamp' };
  }

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestampStr}.${bodyStr}`)
    .digest();
  const actual = Buffer.from(v1Hex, 'hex');

  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return { valid: false, reason: 'signature_mismatch' };
  }

  return { valid: true };
}

export async function handlePigeonWebhook(req: Request, res: Response): Promise<void> {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : '');
    const sigHeader = req.header('x-pigeon-signature');

    const sig = verifyPigeonSignature(rawBody, sigHeader, config.pigeon.webhookSecret);
    if (!sig.valid) {
      res.status(401).json({ error: sig.reason });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      res.status(400).json({ error: 'invalid_json' });
      return;
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }

    const ev = payload as Record<string, unknown>;
    const workspace = ev.workspace;
    if (!isValidWorkspace(workspace)) {
      res.status(200).json({ ok: true, ignored: 'unknown_workspace' });
      return;
    }

    const { inboundMessages, outboundMessages, webhookEvents } = await getCollections();
    const eventId = typeof ev.id === 'string' ? ev.id : null;

    if (ev.type === 'message.inbound') {
      const data = ev.data as Record<string, unknown> | undefined;
      const messageId = data?.message_id;
      const from = data?.from;
      const text = data?.text;
      const occurredAtRaw = ev.occurred_at;

      if (
        typeof messageId !== 'string' ||
        !messageId ||
        typeof from !== 'string' ||
        !from ||
        typeof text !== 'string' ||
        typeof occurredAtRaw !== 'string'
      ) {
        res.status(400).json({ error: 'invalid_inbound_fields' });
        return;
      }

      const occurredAt = new Date(occurredAtRaw);
      if (Number.isNaN(occurredAt.getTime())) {
        res.status(400).json({ error: 'invalid_occurred_at' });
        return;
      }

      await ensureConversation(workspace, from, occurredAt);

      let inserted = false;
      try {
        const up = await inboundMessages.updateOne(
          { workspace, messageId },
          {
            $setOnInsert: {
              workspace,
              contact: from,
              messageId,
              text,
              occurredAt,
              createdAt: new Date(),
            },
          },
          { upsert: true }
        );
        inserted = up.upsertedCount > 0;
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
      }

      if (eventId) {
        await webhookEvents
          .updateOne(
            { eventId },
            { $setOnInsert: { eventId, receivedAt: new Date() } },
            { upsert: true }
          )
          .catch((err) => {
            if (!isDuplicateKeyError(err)) throw err;
          });
      }

      if (inserted) {
        await emitWsEvent(workspace, {
          type: 'message.inbound',
          contact: from,
          message_id: messageId,
          text,
          occurred_at: occurredAt.toISOString(),
        });
      }

      res.status(200).json({ ok: true });
      return;
    }

    if (ev.type === 'message.status') {
      const data = ev.data as Record<string, unknown> | undefined;
      const clientRef = data?.client_ref;
      const status = data?.status;
      const pigeonMessageId = typeof data?.message_id === 'string' ? data.message_id : null;

      if (typeof clientRef !== 'string' || !clientRef || typeof status !== 'string') {
        res.status(400).json({ error: 'invalid_status_fields' });
        return;
      }

      if (status !== 'sent' && status !== 'delivered' && status !== 'failed') {
        res.status(200).json({ ok: true, ignored: 'unknown_status' });
        return;
      }

      const existing = await outboundMessages.findOne({ workspace, clientRef });
      if (!existing) {
        res.status(200).json({ ok: true, ignored: 'unknown_message' });
        return;
      }

      const allowedPrev: OutboundStatus[] = status === 'sent' ? ['queued'] : ['queued', 'sent'];
      const updateSet: Record<string, unknown> = {
        status,
        updatedAt: new Date(),
      };
      if (pigeonMessageId) {
        updateSet.pigeonMessageId = pigeonMessageId;
      }

      const updated = await outboundMessages.findOneAndUpdate(
        { workspace, clientRef, status: { $in: allowedPrev } },
        { $set: updateSet },
        { returnDocument: 'after' }
      );

      if (updated) {
        await emitWsEvent(workspace, {
          type: 'message.status',
          contact: updated.contact,
          client_ref: clientRef,
          status,
        });
      }

      res.status(200).json({ ok: true });
      return;
    }

    // Unknown event types must return 2xx so Pigeon does not retry.
    res.status(200).json({ ok: true, ignored: 'unknown_type' });
  } catch (err) {
    console.error('webhook error:', err);
    res.status(500).json({ error: 'internal_error' });
  }
}
