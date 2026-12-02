export type Role = 'admin' | 'agent';

export interface WorkspaceMembership {
  id: string;
  role: Role;
}

export interface SessionUser {
  sub: string;
  name?: string;
  email?: string;
  workspaces: WorkspaceMembership[];
}

export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';

export interface ConversationDoc {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  lastActivityAt: Date;
  createdAt: Date;
}

export interface InboundMessageDoc {
  workspace: string;
  contact: string;
  messageId: string;
  text: string;
  occurredAt: Date;
  createdAt: Date;
}

export interface OutboundMessageDoc {
  workspace: string;
  contact: string;
  text: string;
  clientRef: string;
  pigeonMessageId: string | null;
  status: OutboundStatus;
  attempts: number;
  nextAttemptAt: Date;
  leaseUntil: Date;
  leaseOwner: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WsFrame {
  seq: number;
  type: string;
  [key: string]: unknown;
}

export interface WsEventDoc {
  workspace: string;
  seq: number;
  frame: WsFrame;
  createdAt: Date;
}

export interface AgentKeyDoc {
  sub: string;
  workspaces: string[];
  publicKeyJwk: Record<string, unknown>;
  updatedAt: Date;
}

export interface NoteEnvelope {
  recipientSub: string;
  ephPubJwk: Record<string, unknown>;
  wrapIv: string;
  wrappedDek: string;
}

export interface PrivateNoteDoc {
  noteId: string;
  workspace: string;
  contact: string;
  authorSub: string;
  authorName?: string;
  ciphertext: string;
  iv: string;
  aad: string;
  envelopes: NoteEnvelope[];
  createdAt: Date;
}
