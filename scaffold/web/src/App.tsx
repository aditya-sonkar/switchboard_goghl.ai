import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  decryptNote,
  encryptNoteForRecipients,
  getOrCreateAgentKeypair,
  type AgentKeypair,
  type EncryptedNotePayload,
} from './e2ee';

interface WorkspaceMembership {
  id: string;
  role: 'admin' | 'agent';
}

interface User {
  sub: string;
  name?: string;
  email?: string;
  workspaces: WorkspaceMembership[];
}

interface ConversationSummary {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  lastActivityAt: string;
  lastMessageText: string;
  lastMessageDirection: 'inbound' | 'outbound' | null;
}

interface MessageItem {
  id: string;
  direction: 'inbound' | 'outbound' | 'note';
  text: string;
  status?: 'queued' | 'sent' | 'delivered' | 'failed';
  clientRef?: string;
  authorLabel?: string;
  timestamp: string;
}

interface WsFrame {
  seq: number;
  type: string;
  contact?: string;
  message_id?: string;
  text?: string;
  occurred_at?: string;
  client_ref?: string;
  status?: string;
  assignee?: string | null;
  note?: EncryptedNotePayload;
}

type FilterMode = 'all' | 'open' | 'mine' | 'closed';
const PAGE_SIZE = 25;

function initialsForUser(name?: string, sub?: string): string {
  const src = (name || sub || '?').trim();
  const parts = src.split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return src.slice(0, 2).toUpperCase();
}

function contactBadge(contact: string): string {
  if (contact.startsWith('+1')) return 'US';
  if (contact.startsWith('+44')) return 'UK';
  if (contact.startsWith('+49')) return 'DE';
  if (contact.startsWith('+34')) return 'ES';
  return contact.slice(-2);
}

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [keypair, setKeypair] = useState<AgentKeypair | null>(null);
  const [workspace, setWorkspace] = useState<string>('');
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [filter, setFilter] = useState<FilterMode>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [notes, setNotes] = useState<MessageItem[]>([]);
  const [composerMode, setComposerMode] = useState<'reply' | 'note'>('reply');
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wsState, setWsState] = useState<'connected' | 'reconnecting' | 'disconnected'>('disconnected');

  const lastSeqRef = useRef<number>(-1);
  const selectedContactRef = useRef<string | null>(null);
  selectedContactRef.current = selectedContact;
  const keypairRef = useRef<AgentKeypair | null>(null);
  keypairRef.current = keypair;
  const userRef = useRef<User | null | undefined>(undefined);
  userRef.current = user;
  const threadEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    fetch('/api/me', { credentials: 'include' })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as User;
      })
      .catch(() => null)
      .then((me) => {
        setUser(me);
        if (me && me.workspaces.length > 0) {
          setWorkspace((prev) =>
            prev && me.workspaces.some((w) => w.id === prev) ? prev : me.workspaces[0].id
          );
        }
      });
  }, []);

  useEffect(() => {
    if (!user) {
      setKeypair(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const kp = await getOrCreateAgentKeypair(user.sub);
        if (cancelled) return;
        setKeypair(kp);
        await fetch('/api/e2ee/keys', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ publicKeyJwk: kp.publicKeyJwk }),
        });
      } catch {
        // Non-fatal
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  const decodeEncryptedNote = useCallback(
    async (
      raw: EncryptedNotePayload,
      ws: string,
      contact: string,
      activeUser: User,
      kp: AgentKeypair | null
    ): Promise<MessageItem> => {
      let text = 'Encrypted note (key not available on this device)';
      if (kp) {
        const res = await decryptNote(raw, activeUser.sub, kp.privateKey, ws, contact);
        if (res.ok) text = res.text;
      }
      return {
        id: raw.noteId,
        direction: 'note',
        text,
        authorLabel: raw.authorName || raw.authorSub,
        timestamp: raw.createdAt,
      };
    },
    []
  );

  const loadConversations = useCallback(async (ws: string, off: number) => {
    if (!ws) return;
    const res = await fetch(
      `/api/conversations?workspace=${encodeURIComponent(ws)}&limit=${PAGE_SIZE}&offset=${off}`,
      { credentials: 'include' }
    );
    if (!res.ok) return;
    const data = (await res.json()) as { items: ConversationSummary[]; total: number };
    setConversations(data.items);
    setTotal(data.total);
  }, []);

  const loadThread = useCallback(
    async (ws: string, contact: string) => {
      if (!ws || !contact || !userRef.current) return;
      const [msgRes, noteRes] = await Promise.all([
        fetch(
          `/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(ws)}`,
          { credentials: 'include' }
        ),
        fetch(
          `/api/conversations/${encodeURIComponent(contact)}/notes?workspace=${encodeURIComponent(ws)}`,
          { credentials: 'include' }
        ),
      ]);
      if (msgRes.ok) {
        const data = (await msgRes.json()) as { messages: MessageItem[] };
        setMessages(data.messages);
      }
      if (noteRes.ok && userRef.current) {
        const data = (await noteRes.json()) as { notes: EncryptedNotePayload[] };
        const activeUser = userRef.current;
        const kp = keypairRef.current;
        const decoded = await Promise.all(
          data.notes.map((n) => decodeEncryptedNote(n, ws, contact, activeUser, kp))
        );
        setNotes(decoded);
      }
    },
    [decodeEncryptedNote]
  );

  useEffect(() => {
    if (!workspace) return;
    setOffset(0);
    setSelectedContact(null);
    setMessages([]);
    setNotes([]);
    lastSeqRef.current = -1;
    void loadConversations(workspace, 0);
  }, [workspace, loadConversations]);

  useEffect(() => {
    if (!workspace) return;
    void loadConversations(workspace, offset);
  }, [workspace, offset, loadConversations]);

  useEffect(() => {
    if (!workspace || !selectedContact) {
      setMessages([]);
      setNotes([]);
      return;
    }
    void loadThread(workspace, selectedContact);
  }, [workspace, selectedContact, keypair, loadThread]);

  useEffect(() => {
    if (!user || !workspace) return;
    let closedByEffect = false;
    let socket: WebSocket | null = null;
    let retryTimer: number | undefined;

    const connect = () => {
      if (closedByEffect) return;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const afterPart = lastSeqRef.current >= 0 ? `&after=${lastSeqRef.current}` : '';
      const url = `${proto}//${location.host}/ws?workspace=${encodeURIComponent(workspace)}${afterPart}`;
      socket = new WebSocket(url);

      socket.onopen = () => setWsState('connected');

      socket.onmessage = (event) => {
        let frame: WsFrame;
        try {
          frame = JSON.parse(String(event.data)) as WsFrame;
        } catch {
          return;
        }
        if (typeof frame.seq === 'number') {
          if (frame.seq <= lastSeqRef.current) return;
          lastSeqRef.current = frame.seq;
        }

        if (frame.type === 'message.inbound' && frame.contact) {
          setConversations((prev) => {
            const idx = prev.findIndex((c) => c.contact === frame.contact);
            const updated: ConversationSummary =
              idx >= 0
                ? {
                    ...prev[idx],
                    lastActivityAt: frame.occurred_at || new Date().toISOString(),
                    lastMessageText: frame.text || '',
                    lastMessageDirection: 'inbound',
                  }
                : {
                    workspace,
                    contact: frame.contact!,
                    assignee: null,
                    status: 'open',
                    lastActivityAt: frame.occurred_at || new Date().toISOString(),
                    lastMessageText: frame.text || '',
                    lastMessageDirection: 'inbound',
                  };
            const next = prev.filter((c) => c.contact !== frame.contact);
            return [updated, ...next];
          });

          if (selectedContactRef.current === frame.contact && frame.message_id) {
            setMessages((prev) => {
              if (prev.some((m) => m.id === frame.message_id)) return prev;
              return [
                ...prev,
                {
                  id: frame.message_id!,
                  direction: 'inbound',
                  text: frame.text || '',
                  timestamp: frame.occurred_at || new Date().toISOString(),
                },
              ];
            });
          }
        } else if (frame.type === 'message.status' && frame.contact && frame.client_ref) {
          if (selectedContactRef.current === frame.contact) {
            setMessages((prev) => {
              const exists = prev.some((m) => m.id === frame.client_ref || m.clientRef === frame.client_ref);
              if (!exists && frame.text) {
                return [
                  ...prev,
                  {
                    id: frame.client_ref!,
                    clientRef: frame.client_ref,
                    direction: 'outbound',
                    text: frame.text,
                    status: (frame.status as MessageItem['status']) || 'queued',
                    timestamp: new Date().toISOString(),
                  },
                ];
              }
              return prev.map((m) =>
                m.id === frame.client_ref || m.clientRef === frame.client_ref
                  ? { ...m, status: (frame.status as MessageItem['status']) || m.status }
                  : m
              );
            });
          }
        } else if (frame.type === 'conversation.assigned' && frame.contact) {
          setConversations((prev) =>
            prev.map((c) =>
              c.contact === frame.contact ? { ...c, assignee: frame.assignee ?? null } : c
            )
          );
        } else if (frame.type === 'conversation.status' && frame.contact) {
          setConversations((prev) =>
            prev.map((c) =>
              c.contact === frame.contact
                ? { ...c, status: (frame.status as 'open' | 'closed') || c.status }
                : c
            )
          );
        } else if (frame.type === 'note.created' && frame.contact && frame.note && userRef.current) {
          if (selectedContactRef.current === frame.contact) {
            const rawNote = frame.note;
            void decodeEncryptedNote(
              rawNote,
              workspace,
              frame.contact,
              userRef.current,
              keypairRef.current
            ).then((decoded) => {
              setNotes((prev) => (prev.some((n) => n.id === decoded.id) ? prev : [...prev, decoded]));
            });
          }
        }
      };

      socket.onclose = () => {
        if (closedByEffect) return;
        setWsState('reconnecting');
        retryTimer = window.setTimeout(connect, 1000);
      };
    };

    connect();
    return () => {
      closedByEffect = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      socket?.close();
      setWsState('disconnected');
    };
  }, [user, workspace, decodeEncryptedNote]);

  const counts = useMemo(() => {
    return {
      all: conversations.length,
      open: conversations.filter((c) => c.status === 'open').length,
      mine: user ? conversations.filter((c) => c.assignee === user.sub).length : 0,
      closed: conversations.filter((c) => c.status === 'closed').length,
    };
  }, [conversations, user]);

  const filteredConversations = useMemo(() => {
    let list = conversations;
    if (user) {
      if (filter === 'open') list = list.filter((c) => c.status === 'open');
      else if (filter === 'closed') list = list.filter((c) => c.status === 'closed');
      else if (filter === 'mine') list = list.filter((c) => c.assignee === user.sub);
    }
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (c) =>
          c.contact.toLowerCase().includes(q) ||
          c.lastMessageText.toLowerCase().includes(q) ||
          (c.assignee || '').toLowerCase().includes(q)
      );
    }
    return list;
  }, [conversations, filter, searchQuery, user]);

  const timeline = useMemo(() => {
    return [...messages, ...notes].sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );
  }, [messages, notes]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [timeline.length, selectedContact]);

  const selectedConv = useMemo(
    () => conversations.find((c) => c.contact === selectedContact) || null,
    [conversations, selectedContact]
  );

  const handleAction = async (path: string) => {
    if (!workspace || !selectedContact) return;
    setError(null);
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(selectedContact)}/${path}?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', credentials: 'include' }
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setError(body.error || `Request failed (${res.status})`);
      return;
    }
    await loadConversations(workspace, offset);
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = replyText.trim();
    if (!text || !workspace || !selectedContact || sending || !user) return;
    setSending(true);
    setError(null);

    try {
      if (composerMode === 'note') {
        if (!keypair) {
          setError('Encryption key is not ready yet');
          return;
        }
        const keysRes = await fetch(`/api/e2ee/keys?workspace=${encodeURIComponent(workspace)}`, {
          credentials: 'include',
        });
        const keysData = keysRes.ok
          ? ((await keysRes.json()) as { keys: Array<{ sub: string; publicKeyJwk: JsonWebKey }> })
          : { keys: [] };

        const recipientMap = new Map<string, JsonWebKey>();
        for (const k of keysData.keys) recipientMap.set(k.sub, k.publicKeyJwk);
        recipientMap.set(user.sub, keypair.publicKeyJwk);

        const recipients = Array.from(recipientMap.entries()).map(([sub, publicKeyJwk]) => ({
          sub,
          publicKeyJwk,
        }));
        const encrypted = await encryptNoteForRecipients(text, workspace, selectedContact, recipients);

        const res = await fetch(
          `/api/conversations/${encodeURIComponent(selectedContact)}/notes?workspace=${encodeURIComponent(workspace)}`,
          {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(encrypted),
          }
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          setError(body.error || `Failed to save note (${res.status})`);
          return;
        }
        setReplyText('');
        return;
      }

      const clientRef = crypto.randomUUID();
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(selectedContact)}/reply?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, client_ref: clientRef }),
        }
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error || `Failed to send (${res.status})`);
        return;
      }
      setReplyText('');
      setMessages((prev) =>
        prev.some((m) => m.id === clientRef)
          ? prev
          : [
              ...prev,
              {
                id: clientRef,
                clientRef,
                direction: 'outbound',
                text,
                status: 'queued',
                timestamp: new Date().toISOString(),
              },
            ]
      );
    } finally {
      setSending(false);
    }
  };

  const handleLogout = async () => {
    await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
    setUser(null);
  };

  if (user === undefined) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <div className="login-logo">
            <span className="logo-mark">S</span>
            <h1>Switchboard</h1>
          </div>
          <p className="login-sub">Loading your session…</p>
        </div>
      </div>
    );
  }

  if (user === null) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <div className="login-logo">
            <span className="logo-mark">S</span>
            <h1>Switchboard</h1>
          </div>
          <p className="login-sub">
            Shared multi-tenant support inbox. Collaborate in real time, claim conversations, and keep internal team notes end-to-end encrypted.
          </p>
          <div className="login-features">
            <div className="login-feat">Live WebSockets</div>
            <div className="login-feat">Atomic Claiming</div>
            <div className="login-feat">E2EE Notes</div>
          </div>
          <a className="btn btn-primary btn-lg" href="/auth/login">
            Sign in with SSO
          </a>
          <div className="login-accounts">
            <strong>Workspaces:</strong> <code>ws_acme</code> (Asha, Ben, Eli) · <code>ws_globex</code> (Chloe, Dev, Eli)
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">
            <span className="logo-mark" style={{ width: 28, height: 28, fontSize: 14, borderRadius: 8 }}>
              S
            </span>
            Switchboard
          </span>
          <select
            className="ws-select"
            value={workspace}
            onChange={(e) => setWorkspace(e.target.value)}
            aria-label="Workspace"
          >
            {user.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id} ({w.role})
              </option>
            ))}
          </select>
          <span className="status-pill" title={`WebSocket: ${wsState}`}>
            <span className={`ws-dot ${wsState}`} />
            {wsState === 'connected' ? 'Live' : wsState === 'reconnecting' ? 'Reconnecting…' : 'Offline'}
          </span>
          {keypair && (
            <span className="status-pill" title="Browser WebCrypto ECDH P-256 key active">
              🔒 E2EE Active
            </span>
          )}
        </div>
        <div className="topbar-right">
          <span className="user-pill">
            <span className="user-avatar">{initialsForUser(user.name, user.sub)}</span>
            {user.name || user.sub}
          </span>
          <button className="btn btn-ghost-dark" onClick={handleLogout}>
            Sign out
          </button>
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}

      <div className="main-grid">
        <aside className="sidebar">
          <div className="sidebar-filters">
            <input
              className="search-input"
              type="search"
              placeholder="Search contact or message…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <div className="filter-row">
              {(['all', 'open', 'mine', 'closed'] as FilterMode[]).map((m) => (
                <button
                  key={m}
                  className={`filter-chip ${filter === m ? 'active' : ''}`}
                  onClick={() => setFilter(m)}
                >
                  {m === 'all'
                    ? `All (${counts.all})`
                    : m === 'open'
                      ? `Open (${counts.open})`
                      : m === 'mine'
                        ? `Mine (${counts.mine})`
                        : `Closed (${counts.closed})`}
                </button>
              ))}
            </div>
          </div>

          <div className="conv-list">
            {filteredConversations.length === 0 ? (
              <div className="empty-state" style={{ padding: 24 }}>
                No conversations match
              </div>
            ) : (
              filteredConversations.map((c) => (
                <button
                  key={c.contact}
                  className={`conv-item ${selectedContact === c.contact ? 'selected' : ''}`}
                  onClick={() => setSelectedContact(c.contact)}
                >
                  <span className="contact-avatar">{contactBadge(c.contact)}</span>
                  <div className="conv-body">
                    <div className="conv-row">
                      <span className="conv-contact">{c.contact}</span>
                      <span className={`badge ${c.status === 'open' ? 'badge-open' : 'badge-closed'}`}>
                        {c.status}
                      </span>
                    </div>
                    <div className="conv-preview">
                      {c.lastMessageDirection === 'outbound' ? 'You: ' : ''}
                      {c.lastMessageText || 'No messages yet'}
                    </div>
                    <div className="conv-meta">
                      {c.assignee ? (
                        <span className={`badge ${c.assignee === user.sub ? 'badge-mine' : 'badge-other'}`}>
                          {c.assignee === user.sub ? 'Assigned to you' : c.assignee}
                        </span>
                      ) : (
                        <span>Unassigned</span>
                      )}
                      <span>·</span>
                      <span>{new Date(c.lastActivityAt).toLocaleTimeString()}</span>
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="pagination">
            <button
              className="btn"
              disabled={offset === 0}
              onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
            >
              Prev
            </button>
            <span>
              {total === 0 ? '0' : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)}`} of {total}
            </span>
            <button
              className="btn"
              disabled={offset + PAGE_SIZE >= total}
              onClick={() => setOffset((o) => o + PAGE_SIZE)}
            >
              Next
            </button>
          </div>
        </aside>

        <section className="thread-pane">
          {!selectedContact ? (
            <div className="empty-state">
              <div style={{ fontSize: 16, fontWeight: 600, color: '#334155' }}>
                Select a conversation
              </div>
              <div>Pick a thread from the left to read messages, claim, reply, or leave an E2EE note.</div>
            </div>
          ) : (
            <>
              <div className="thread-header">
                <div className="thread-title-group">
                  <span className="contact-avatar">{contactBadge(selectedContact)}</span>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 16 }}>{selectedContact}</div>
                    <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
                      {selectedConv?.assignee
                        ? `Claimed by ${selectedConv.assignee === user.sub ? 'you' : selectedConv.assignee}`
                        : 'Unclaimed'}
                      {' · '}
                      {selectedConv?.status || 'open'}
                    </div>
                  </div>
                </div>
                <div className="thread-actions">
                  {selectedConv?.assignee === user.sub ? (
                    <button className="btn" onClick={() => void handleAction('release')}>
                      Release
                    </button>
                  ) : (
                    <button
                      className="btn btn-primary"
                      disabled={Boolean(selectedConv?.assignee && selectedConv.assignee !== user.sub)}
                      onClick={() => void handleAction('claim')}
                    >
                      Claim
                    </button>
                  )}
                  {selectedConv?.status === 'closed' ? (
                    <button className="btn" onClick={() => void handleAction('reopen')}>
                      Reopen
                    </button>
                  ) : (
                    <button className="btn" onClick={() => void handleAction('close')}>
                      Close
                    </button>
                  )}
                </div>
              </div>

              <div className="thread-messages">
                {timeline.map((m) => (
                  <div key={m.id} className={`msg-row ${m.direction}`}>
                    <div className="msg-bubble">{m.text}</div>
                    <div className="msg-foot">
                      {m.direction === 'note' && (
                        <span style={{ color: '#b45309', fontWeight: 600 }}>
                          🔒 Private note (E2EE) · {m.authorLabel}
                        </span>
                      )}
                      <span>{new Date(m.timestamp).toLocaleTimeString()}</span>
                      {m.direction === 'outbound' && m.status && (
                        <span className={`status-${m.status}`}>{m.status}</span>
                      )}
                    </div>
                  </div>
                ))}
                <div ref={threadEndRef} />
              </div>

              <div className="composer-wrap">
                <div className="composer-tabs">
                  <div className="composer-tab-group">
                    <button
                      type="button"
                      className={`composer-tab ${composerMode === 'reply' ? 'active-reply' : ''}`}
                      onClick={() => setComposerMode('reply')}
                    >
                      Reply to customer
                    </button>
                    <button
                      type="button"
                      className={`composer-tab ${composerMode === 'note' ? 'active-note' : ''}`}
                      onClick={() => setComposerMode('note')}
                    >
                      🔒 Private note (E2EE)
                    </button>
                  </div>
                  <span className="composer-hint">Enter to send · Shift+Enter for newline</span>
                </div>
                <form
                  className={`composer ${composerMode === 'note' ? 'note-mode' : ''}`}
                  onSubmit={(e) => void handleSend(e)}
                >
                  <textarea
                    rows={2}
                    placeholder={
                      composerMode === 'note'
                        ? 'Write an encrypted internal note (only workspace agents can read)…'
                        : 'Write a reply to the customer…'
                    }
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void handleSend(e);
                      }
                    }}
                  />
                  <button
                    type="submit"
                    className={`btn ${composerMode === 'note' ? 'btn-note' : 'btn-primary'}`}
                    disabled={sending || !replyText.trim()}
                  >
                    {sending ? 'Saving…' : composerMode === 'note' ? 'Save note' : 'Send'}
                  </button>
                </form>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
