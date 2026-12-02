import crypto from 'node:crypto';
import { getCollections } from './db.js';
import { emitWsEvent } from './events.js';
import { ensureConversation, isValidWorkspace } from './inbox.js';
import type { NoteEnvelope, PrivateNoteDoc, SessionUser } from './types.js';

export function isValidPublicJwk(jwk: unknown): jwk is Record<string, unknown> {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return false;
  const k = jwk as Record<string, unknown>;
  return k.kty === 'EC' && k.crv === 'P-256' && typeof k.x === 'string' && typeof k.y === 'string' && !('d' in k);
}

export async function registerAgentPublicKey(
  user: SessionUser,
  publicKeyJwk: Record<string, unknown>
): Promise<void> {
  const { agentKeys } = await getCollections();
  const workspaces = user.workspaces.map((w) => w.id);
  await agentKeys.updateOne(
    { sub: user.sub },
    {
      $set: {
        sub: user.sub,
        workspaces,
        publicKeyJwk,
        updatedAt: new Date(),
      },
    },
    { upsert: true }
  );
}

export async function listWorkspaceAgentKeys(workspace: string) {
  const { agentKeys } = await getCollections();
  const docs = await agentKeys.find({ workspaces: workspace }).toArray();
  return docs.map((d) => ({
    sub: d.sub,
    publicKeyJwk: d.publicKeyJwk,
  }));
}

export function validateEncryptedNotePayload(body: unknown): {
  ok: true;
  ciphertext: string;
  iv: string;
  aad: string;
  envelopes: NoteEnvelope[];
} | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid body' };
  }
  const b = body as Record<string, unknown>;
  if (
    typeof b.ciphertext !== 'string' ||
    !b.ciphertext ||
    typeof b.iv !== 'string' ||
    !b.iv ||
    typeof b.aad !== 'string' ||
    !Array.isArray(b.envelopes) ||
    b.envelopes.length === 0
  ) {
    return { ok: false, error: 'ciphertext, iv, aad, and envelopes are required' };
  }
  // Reject accidental plaintext fields
  if ('text' in b || 'plaintext' in b) {
    return { ok: false, error: 'plaintext fields are not allowed on encrypted notes' };
  }
  for (const env of b.envelopes) {
    if (
      !env ||
      typeof env !== 'object' ||
      typeof (env as NoteEnvelope).recipientSub !== 'string' ||
      !isValidPublicJwk((env as NoteEnvelope).ephPubJwk) ||
      typeof (env as NoteEnvelope).wrapIv !== 'string' ||
      typeof (env as NoteEnvelope).wrappedDek !== 'string'
    ) {
      return { ok: false, error: 'invalid envelope format' };
    }
  }
  return {
    ok: true,
    ciphertext: b.ciphertext,
    iv: b.iv,
    aad: b.aad,
    envelopes: b.envelopes as NoteEnvelope[],
  };
}

export async function createEncryptedNote(
  user: SessionUser,
  workspace: string,
  contact: string,
  payload: { ciphertext: string; iv: string; aad: string; envelopes: NoteEnvelope[] }
): Promise<PrivateNoteDoc> {
  if (!isValidWorkspace(workspace)) {
    throw new Error('unknown workspace');
  }
  const now = new Date();
  await ensureConversation(workspace, contact, now);

  const doc: PrivateNoteDoc = {
    noteId: `note_${crypto.randomBytes(8).toString('hex')}`,
    workspace,
    contact,
    authorSub: user.sub,
    authorName: user.name,
    ciphertext: payload.ciphertext,
    iv: payload.iv,
    aad: payload.aad,
    envelopes: payload.envelopes,
    createdAt: now,
  };

  const { privateNotes } = await getCollections();
  await privateNotes.insertOne(doc);

  await emitWsEvent(workspace, {
    type: 'note.created',
    contact,
    note: {
      noteId: doc.noteId,
      authorSub: doc.authorSub,
      authorName: doc.authorName,
      ciphertext: doc.ciphertext,
      iv: doc.iv,
      aad: doc.aad,
      envelopes: doc.envelopes,
      createdAt: doc.createdAt.toISOString(),
    },
  });

  return doc;
}

export async function listEncryptedNotes(workspace: string, contact: string) {
  const { privateNotes } = await getCollections();
  const docs = await privateNotes
    .find({ workspace, contact })
    .sort({ createdAt: 1 })
    .toArray();

  return docs.map((d) => ({
    noteId: d.noteId,
    authorSub: d.authorSub,
    authorName: d.authorName,
    ciphertext: d.ciphertext,
    iv: d.iv,
    aad: d.aad,
    envelopes: d.envelopes,
    createdAt: d.createdAt.toISOString(),
  }));
}
