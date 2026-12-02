import crypto from 'node:crypto';
import { config } from './config.js';
import { getCollections } from './db.js';
import { emitWsEvent } from './events.js';
import { registerWorkerWake } from './inbox.js';
import { setWorkspaceCooldown, tryAcquireSendSlot } from './redis.js';
import type { OutboundMessageDoc } from './types.js';

const INSTANCE_ID = `worker_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
const LEASE_MS = 20_000;
const POLL_MS = 150;

let running = false;
let timer: NodeJS.Timeout | undefined;
let activeTicks = 0;

function backoffMs(attempts: number): number {
  const base = Math.min(8000, 400 * Math.pow(1.6, Math.max(0, attempts - 1)));
  return Math.round(base + Math.random() * 250);
}

async function claimNextJob(): Promise<OutboundMessageDoc | null> {
  const { outboundMessages } = await getCollections();
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);

  return outboundMessages.findOneAndUpdate(
    {
      status: 'queued',
      nextAttemptAt: { $lte: now },
      leaseUntil: { $lte: now },
    },
    {
      $set: { leaseUntil, leaseOwner: INSTANCE_ID, updatedAt: now },
    },
    {
      sort: { nextAttemptAt: 1, createdAt: 1 },
      returnDocument: 'after',
    }
  );
}

async function releaseJob(
  job: OutboundMessageDoc,
  delayMs: number,
  incrementAttempts: boolean
): Promise<void> {
  const { outboundMessages } = await getCollections();
  const nextAttemptAt = new Date(Date.now() + Math.max(50, delayMs));
  const update: Record<string, unknown> = {
    $set: {
      nextAttemptAt,
      leaseUntil: new Date(0),
      leaseOwner: null,
      updatedAt: new Date(),
    },
  };
  if (incrementAttempts) {
    update.$inc = { attempts: 1 };
  }
  await outboundMessages.updateOne(
    {
      workspace: job.workspace,
      clientRef: job.clientRef,
      status: 'queued',
      leaseOwner: INSTANCE_ID,
    },
    update
  );
}

async function processJob(job: OutboundMessageDoc): Promise<boolean> {
  const slot = await tryAcquireSendSlot(job.workspace);
  if (!slot.allowed) {
    await releaseJob(job, Math.max(100, slot.waitMs), false);
    return false;
  }

  const apiKey = config.pigeon.apiKeys[job.workspace];
  if (!apiKey) {
    const { outboundMessages } = await getCollections();
    await outboundMessages.updateOne(
      { workspace: job.workspace, clientRef: job.clientRef },
      { $set: { status: 'failed', leaseUntil: new Date(0), leaseOwner: null, updatedAt: new Date() } }
    );
    return false;
  }

  const { outboundMessages } = await getCollections();
  let res: globalThis.Response;
  try {
    res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'idempotency-key': job.clientRef,
      },
      body: JSON.stringify({
        to: job.contact,
        text: job.text,
        client_ref: job.clientRef,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    // Network error or 12s+ timeout: keep queued and retry with Idempotency-Key.
    await releaseJob(job, backoffMs(job.attempts + 1), true);
    return true;
  }

  if (res.ok) {
    const data = (await res.json().catch(() => ({}))) as { id?: string };
    const updated = await outboundMessages.findOneAndUpdate(
      { workspace: job.workspace, clientRef: job.clientRef, status: 'queued' },
      {
        $set: {
          status: 'sent',
          pigeonMessageId: data.id ?? job.pigeonMessageId ?? null,
          leaseUntil: new Date(0),
          leaseOwner: null,
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );
    if (updated) {
      await emitWsEvent(job.workspace, {
        type: 'message.status',
        contact: job.contact,
        client_ref: job.clientRef,
        status: 'sent',
      });
    } else {
      // Status webhook may have already moved it to delivered/failed before HTTP response returned.
      await outboundMessages.updateOne(
        { workspace: job.workspace, clientRef: job.clientRef },
        {
          $set: {
            pigeonMessageId: data.id ?? job.pigeonMessageId ?? null,
            leaseUntil: new Date(0),
            leaseOwner: null,
            updatedAt: new Date(),
          },
        }
      );
    }
    return true;
  }

  if (res.status === 429) {
    const retryAfterSec = Number(res.headers.get('retry-after') || '2');
    const cooldownMs = Math.max(500, (Number.isFinite(retryAfterSec) ? retryAfterSec : 2) * 1000) + 250;
    await setWorkspaceCooldown(job.workspace, cooldownMs);
    await releaseJob(job, cooldownMs, true);
    return false;
  }

  if (res.status >= 500) {
    // Back off globally per workspace on 503 outage to avoid flooding Pigeon.
    const outageBackoff = 1500;
    await setWorkspaceCooldown(job.workspace, outageBackoff);
    await releaseJob(job, Math.max(outageBackoff, backoffMs(job.attempts + 1)), true);
    return false;
  }

  // 4xx (non-429): permanent failure
  const failed = await outboundMessages.findOneAndUpdate(
    { workspace: job.workspace, clientRef: job.clientRef, status: 'queued' },
    {
      $set: {
        status: 'failed',
        leaseUntil: new Date(0),
        leaseOwner: null,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  if (failed) {
    await emitWsEvent(job.workspace, {
      type: 'message.status',
      contact: job.contact,
      client_ref: job.clientRef,
      status: 'failed',
    });
  }
  return false;
}

async function pump(): Promise<void> {
  if (!running || activeTicks >= 4) return;
  activeTicks++;
  try {
    let iterations = 0;
    while (running && iterations < 10) {
      iterations++;
      const job = await claimNextJob();
      if (!job) break;
      const shouldContinueImmediately = await processJob(job);
      if (!shouldContinueImmediately) break;
    }
  } catch (err) {
    console.error('worker tick error:', err);
  } finally {
    activeTicks--;
  }
}

export function startOutboundWorker(): void {
  if (running) return;
  running = true;
  registerWorkerWake(() => {
    void pump();
  });
  timer = setInterval(() => {
    void pump();
  }, POLL_MS);
  void pump();
}

export function stopOutboundWorker(): void {
  running = false;
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}
