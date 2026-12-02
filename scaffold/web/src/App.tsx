import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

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
  direction: 'inbound' | 'outbound';
  text: string;
  status?: 'queued' | 'sent' | 'delivered' | 'failed';
  clientRef?: string;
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
}

type FilterMode = 'all' | 'open' | 'mine' | 'closed';
const PAGE_SIZE = 25;

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [workspace, setWorkspace] = useState<string>('');
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [filter, setFilter] = useState<FilterMode>('all');
  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wsState, setWsState] = useState<'connected' | 'reconnecting' | 'disconnected'>('disconnected');

  const lastSeqRef = useRef<number>(-1);
  const selectedContactRef = useRef<string | null>(null);
  selectedContactRef.current = selectedContact;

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

  const loadConversations = useCallback(
    async (ws: string, off: number) => {
      if (!ws) return;
      const res = await fetch(
        `/api/conversations?workspace=${encodeURIComponent(ws)}&limit=${PAGE_SIZE}&offset=${off}`,
        { credentials: 'include' }
      );
      if (!res.ok) return;
      const data = (await res.json()) as { items: ConversationSummary[]; total: number };
      setConversations(data.items);
      setTotal(data.total);
    },
    []
  );

  const loadMessages = useCallback(async (ws: string, contact: string) => {
    if (!ws || !contact) return;
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(ws)}`,
      { credentials: 'include' }
    );
    if (!res.ok) return;
    const data = (await res.json()) as { messages: MessageItem[] };
    setMessages(data.messages);
  }, []);

  useEffect(() => {
    if (!workspace) return;
    setOffset(0);
    setSelectedContact(null);
    setMessages([]);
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
      return;
    }
    void loadMessages(workspace, selectedContact);
  }, [workspace, selectedContact, loadMessages]);

  // Real-time WebSocket with seq tracking and &after= replay on reconnect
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

      socket.onopen = () => {
        setWsState('connected');
      };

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
  }, [user, workspace]);

  const filteredConversations = useMemo(() => {
    if (!user) return conversations;
    if (filter === 'open') return conversations.filter((c) => c.status === 'open');
    if (filter === 'closed') return conversations.filter((c) => c.status === 'closed');
    if (filter === 'mine') return conversations.filter((c) => c.assignee === user.sub);
    return conversations;
  }, [conversations, filter, user]);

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
    if (!text || !workspace || !selectedContact || sending) return;
    setSending(true);
    setError(null);
    const clientRef = crypto.randomUUID();
    try {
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
          <h1>Switchboard</h1>
          <p>Loading session…</p>
        </div>
      </div>
    );
  }

  if (user === null) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <h1>Switchboard</h1>
          <p>Shared team inbox for customer support. Sign in with your workspace account to continue.</p>
          <a className="btn btn-primary" href="/auth/login">
            Sign in with SSO
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">Switchboard</span>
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
          <span title={`WebSocket: ${wsState}`} style={{ fontSize: 12, color: '#6b7280', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span className={`ws-dot ${wsState}`} />
            {wsState === 'connected' ? 'Live' : wsState === 'reconnecting' ? 'Reconnecting…' : 'Offline'}
          </span>
        </div>
        <div className="topbar-right">
          <span style={{ fontSize: 13, color: '#374151' }}>
            {user.name || user.sub}
          </span>
          <button className="btn" onClick={handleLogout}>
            Sign out
          </button>
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}

      <div className="main-grid">
        <aside className="sidebar">
          <div className="sidebar-filters">
            {(['all', 'open', 'mine', 'closed'] as FilterMode[]).map((m) => (
              <button
                key={m}
                className={`filter-chip ${filter === m ? 'active' : ''}`}
                onClick={() => setFilter(m)}
              >
                {m === 'all' ? 'All' : m === 'open' ? 'Open' : m === 'mine' ? 'Mine' : 'Closed'}
              </button>
            ))}
          </div>

          <div className="conv-list">
            {filteredConversations.length === 0 ? (
              <div className="empty-state" style={{ padding: 24 }}>
                No conversations yet
              </div>
            ) : (
              filteredConversations.map((c) => (
                <button
                  key={c.contact}
                  className={`conv-item ${selectedContact === c.contact ? 'selected' : ''}`}
                  onClick={() => setSelectedContact(c.contact)}
                >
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
            <div className="empty-state">Select a conversation from the inbox</div>
          ) : (
            <>
              <div className="thread-header">
                <div>
                  <div style={{ fontWeight: 700, fontSize: 16 }}>{selectedContact}</div>
                  <div style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>
                    {selectedConv?.assignee
                      ? `Claimed by ${selectedConv.assignee === user.sub ? 'you' : selectedConv.assignee}`
                      : 'Unclaimed'}
                    {' · '}
                    {selectedConv?.status || 'open'}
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
                {messages.map((m) => (
                  <div key={m.id} className={`msg-row ${m.direction}`}>
                    <div className="msg-bubble">{m.text}</div>
                    <div className="msg-foot">
                      <span>{new Date(m.timestamp).toLocaleTimeString()}</span>
                      {m.direction === 'outbound' && m.status && (
                        <span className={`status-${m.status}`}>{m.status}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <form className="composer" onSubmit={(e) => void handleSend(e)}>
                <textarea
                  rows={2}
                  placeholder="Write a reply…"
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
                  className="btn btn-primary"
                  disabled={sending || !replyText.trim()}
                >
                  {sending ? 'Sending…' : 'Send'}
                </button>
              </form>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
