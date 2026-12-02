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
  direction: 'inbound' | 'outbound';
  text: string;
  status?: 'queued' | 'sent' | 'delivered' | 'failed';
  clientRef?: string;
  timestamp: string;
}

interface DecodedNote {
  id: string;
  authorLabel: string;
  text: string;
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

type InboxScope = 'all' | 'mine' | 'unassigned';
type StatusScope = 'all' | 'open' | 'closed';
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
  const [inboxScope, setInboxScope] = useState<InboxScope>('all');
  const [statusScope, setStatusScope] = useState<StatusScope>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [notes, setNotes] = useState<DecodedNote[]>([]);
  const [replyText, setReplyText] = useState('');
  const [noteText, setNoteText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [savingNote, setSavingNote] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wsState, setWsState] = useState<'connected' | 'reconnecting' | 'disconnected'>('disconnected');
  const [showNav, setShowNav] = useState(true);
  const [showDetails, setShowDetails] = useState(true);
  const [ssoAccount, setSsoAccount] = useState<string>('u_eli');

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
    ): Promise<DecodedNote> => {
      let text = 'Encrypted note (key not available on this device)';
      if (kp) {
        const res = await decryptNote(raw, activeUser.sub, kp.privateKey, ws, contact);
        if (res.ok) text = res.text;
      }
      return {
        id: raw.noteId,
        authorLabel: raw.authorName || raw.authorSub,
        text,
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
      mine: user ? conversations.filter((c) => c.assignee === user.sub).length : 0,
      unassigned: conversations.filter((c) => !c.assignee).length,
      open: conversations.filter((c) => c.status === 'open').length,
      closed: conversations.filter((c) => c.status === 'closed').length,
    };
  }, [conversations, user]);

  const filteredConversations = useMemo(() => {
    let list = conversations;
    if (inboxScope === 'mine' && user) list = list.filter((c) => c.assignee === user.sub);
    else if (inboxScope === 'unassigned') list = list.filter((c) => !c.assignee);

    if (statusScope === 'open') list = list.filter((c) => c.status === 'open');
    else if (statusScope === 'closed') list = list.filter((c) => c.status === 'closed');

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
  }, [conversations, inboxScope, statusScope, searchQuery, user]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, selectedContact]);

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

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = replyText.trim();
    if (!text || !workspace || !selectedContact || sendingReply) return;
    setSendingReply(true);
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
      setSendingReply(false);
    }
  };

  const handleSaveNote = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = noteText.trim();
    if (!text || !workspace || !selectedContact || savingNote || !user) return;
    if (!keypair) {
      setError('Encryption key is not ready yet');
      return;
    }
    setSavingNote(true);
    setError(null);
    try {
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
      setNoteText('');
    } finally {
      setSavingNote(false);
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
          <p className="login-sub">Loading session…</p>
        </div>
      </div>
    );
  }

  if (user === null) {
    const accounts = [
      { sub: 'u_eli', label: 'Eli Novak — eli@contractor.test (acme + globex)' },
      { sub: 'u_asha', label: 'Asha Rao — asha@acme.test (ws_acme · admin)' },
      { sub: 'u_ben', label: 'Ben Ortiz — ben@acme.test (ws_acme · agent)' },
      { sub: 'u_chloe', label: 'Chloe Martin — chloe@globex.test (ws_globex · admin)' },
      { sub: 'u_dev', label: 'Dev Patel — dev@globex.test (ws_globex · agent)' },
      { sub: '', label: 'Choose account on IdP page…' },
    ];
    return (
      <div className="login-shell">
        <div className="login-card">
          <div className="login-top">
            <div className="login-logo">
              <span className="logo-mark">S</span>
              <h1>Switchboard</h1>
            </div>
          </div>
          <p className="login-sub">
            Sign in to handle customer threads in real time, claim conversations, and share end-to-end encrypted internal notes.
          </p>
          <select
            className="login-select"
            aria-label="Select SSO account"
            value={ssoAccount}
            onChange={(e) => setSsoAccount(e.target.value)}
          >
            {accounts.map((a) => (
              <option key={a.sub || 'idp'} value={a.sub}>
                {a.label}
              </option>
            ))}
          </select>
          <a
            className="btn btn-sso btn-lg"
            href={ssoAccount ? `/auth/login?login=${ssoAccount}` : '/auth/login'}
          >
            Continue with SSO
          </a>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`workspace-shell ${!showNav ? 'hide-nav' : ''} ${!showDetails ? 'hide-details' : ''}`}
    >
      {error && (
        <div className="error-toast" onClick={() => setError(null)} role="alert">
          {error}
        </div>
      )}

      {/* Far-left Slim Icon Rail */}
      <aside className="icon-rail">
        <div className="rail-group">
          <span className="logo-mark" title="Switchboard">
            S
          </span>
          <button
            className={`rail-btn ${showNav ? 'active' : ''}`}
            title={showNav ? 'Collapse filters sidebar' : 'Expand filters sidebar'}
            onClick={() => setShowNav((v) => !v)}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="9" y1="3" x2="9" y2="21" />
            </svg>
          </button>
          <button
            className="rail-btn active"
            title="Team Inbox (reset filters)"
            onClick={() => {
              setInboxScope('all');
              setStatusScope('all');
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </button>
        </div>

        <div className="rail-group">
          <span className="rail-avatar" title={`${user.name || user.sub} (${user.email || ''})`}>
            {initialsForUser(user.name, user.sub)}
          </span>
          <button className="rail-btn" title="Sign out" onClick={handleLogout}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
          </button>
        </div>
      </aside>

      {/* Column 1: Inbox Navigation */}
      {showNav && (
      <aside className="nav-col">
        <div className="search-wrap">
          <span className="search-icon">🔍</span>
          <input
            className="nav-search"
            type="search"
            placeholder="Search chat"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <div>
          <div className="nav-section-title">Inbox</div>
          <button
            className={`nav-item ${inboxScope === 'all' ? 'active' : ''}`}
            onClick={() => setInboxScope('all')}
          >
            <span className="nav-left">All</span>
            <span className="nav-count">{counts.all}</span>
          </button>
          <button
            className={`nav-item ${inboxScope === 'mine' ? 'active' : ''}`}
            onClick={() => setInboxScope('mine')}
          >
            <span className="nav-left">Assigned to me</span>
            <span className="nav-count">{counts.mine}</span>
          </button>
          <button
            className={`nav-item ${inboxScope === 'unassigned' ? 'active' : ''}`}
            onClick={() => setInboxScope('unassigned')}
          >
            <span className="nav-left">Unassigned</span>
            <span className="nav-count">{counts.unassigned}</span>
          </button>
        </div>

        <div>
          <div className="nav-section-title">Status</div>
          <button
            className={`nav-item ${statusScope === 'all' ? 'active' : ''}`}
            onClick={() => setStatusScope('all')}
          >
            <span className="nav-left">
              <span className="dot dot-gray" />
              All
            </span>
            <span className="nav-count">{counts.all}</span>
          </button>
          <button
            className={`nav-item ${statusScope === 'open' ? 'active' : ''}`}
            onClick={() => setStatusScope('open')}
          >
            <span className="nav-left">
              <span className="dot dot-green" />
              Open
            </span>
            <span className="nav-count">{counts.open}</span>
          </button>
          <button
            className={`nav-item ${statusScope === 'closed' ? 'active' : ''}`}
            onClick={() => setStatusScope('closed')}
          >
            <span className="nav-left">
              <span className="dot dot-amber" />
              Closed
            </span>
            <span className="nav-count">{counts.closed}</span>
          </button>
        </div>

        <div>
          <div className="nav-section-title">Workspace</div>
          {user.workspaces.map((w) => (
            <button
              key={w.id}
              className={`nav-item ${workspace === w.id ? 'active' : ''}`}
              onClick={() => setWorkspace(w.id)}
            >
              <span className="nav-left">
                <span className={`dot ${workspace === w.id ? 'dot-blue' : 'dot-gray'}`} />
                {w.id}
              </span>
              <span className="nav-count">{w.role}</span>
            </button>
          ))}
        </div>

        <div>
          <div className="nav-section-title">Agent</div>
          <div style={{ padding: '4px 8px', fontSize: 12.5, color: '#374151', fontWeight: 500 }}>
            {user.name || user.sub}
          </div>
          <div style={{ padding: '0 8px', fontSize: 11.5, color: '#9ca3af' }}>
            {wsState === 'connected' ? '● Live WebSocket' : '○ Reconnecting…'}
          </div>
        </div>
      </aside>
      )}

      {/* Column 2: Conversation List */}
      <section className="list-col">
        <div className="list-header">
          <div className="list-title-row">
            <span className="list-title">{user.name || user.sub}</span>
            <span className="mini-tag">{workspace}</span>
          </div>
          <div className="pill-row">
            <button
              className={`filter-pill ${statusScope === 'open' ? 'active' : ''}`}
              onClick={() => setStatusScope((s) => (s === 'open' ? 'all' : 'open'))}
            >
              Open {statusScope === 'open' ? '×' : ''}
            </button>
            <button
              className={`filter-pill ${inboxScope === 'mine' ? 'active' : ''}`}
              onClick={() => setInboxScope((s) => (s === 'mine' ? 'all' : 'mine'))}
            >
              Mine {inboxScope === 'mine' ? '×' : ''}
            </button>
            <span className="filter-pill active">Newest</span>
          </div>
        </div>

        <div className="conv-scroll">
          {filteredConversations.length === 0 ? (
            <div className="empty-state">No conversations match</div>
          ) : (
            filteredConversations.map((c) => (
              <button
                key={c.contact}
                className={`conv-card ${selectedContact === c.contact ? 'selected' : ''}`}
                onClick={() => setSelectedContact(c.contact)}
              >
                <span className="avatar-circle">{contactBadge(c.contact)}</span>
                <div className="conv-mid">
                  <div className="conv-name">{c.contact}</div>
                  <div className="conv-snippet">
                    {c.lastMessageDirection === 'outbound' ? 'You: ' : ''}
                    {c.lastMessageText || 'No messages yet'}
                  </div>
                </div>
                <div className="conv-right">
                  <span className="conv-time">
                    {new Date(c.lastActivityAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                  {c.assignee ? (
                    <span className={`mini-tag ${c.assignee === user.sub ? 'mine' : ''}`}>
                      {c.assignee === user.sub ? 'You' : c.assignee}
                    </span>
                  ) : (
                    <span className="mini-tag">{c.status}</span>
                  )}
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
      </section>

      {/* Column 3: Active Chat Thread */}
      <main className="chat-col">
        {!selectedContact ? (
          <div className="empty-state">
            <div style={{ fontWeight: 600, fontSize: 15, color: '#111827' }}>
              Select a conversation
            </div>
            <div>Choose a customer thread from the list to reply or add encrypted team notes.</div>
          </div>
        ) : (
          <>
            <header className="chat-header">
              <div className="chat-contact">
                <span className="avatar-circle">{contactBadge(selectedContact)}</span>
                <div>
                  <div className="chat-contact-name">{selectedContact}</div>
                  <div className="chat-contact-sub">
                    {selectedConv?.assignee
                      ? `Claimed by ${selectedConv.assignee === user.sub ? 'you' : selectedConv.assignee}`
                      : 'Unclaimed'}
                    {' · '}
                    {selectedConv?.status || 'open'}
                  </div>
                </div>
              </div>
              <div className="chat-actions">
                {selectedConv?.assignee === user.sub ? (
                  <button className="btn" onClick={() => void handleAction('release')}>
                    Release
                  </button>
                ) : (
                  <button
                    className="btn"
                    disabled={Boolean(selectedConv?.assignee && selectedConv.assignee !== user.sub)}
                    onClick={() => void handleAction('claim')}
                  >
                    Claim
                  </button>
                )}
                {selectedConv?.status === 'closed' ? (
                  <button className="btn btn-dark" onClick={() => void handleAction('reopen')}>
                    Reopen
                  </button>
                ) : (
                  <button className="btn btn-dark" onClick={() => void handleAction('close')}>
                    ✓ Close
                  </button>
                )}
                <button
                  className="btn"
                  title={showDetails ? 'Hide details & notes panel' : 'Show details & notes panel'}
                  onClick={() => setShowDetails((v) => !v)}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <line x1="15" y1="3" x2="15" y2="21" />
                  </svg>
                  <span>{showDetails ? 'Hide panel' : 'Notes & Info'}</span>
                </button>
              </div>
            </header>

            <div className="chat-messages">
              {messages.map((m) => (
                <div key={m.id} className={`bubble-wrap ${m.direction}`}>
                  <div className="bubble">{m.text}</div>
                  <div className="bubble-meta">
                    <span>
                      {new Date(m.timestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    {m.direction === 'outbound' && m.status && (
                      <span className={`status-${m.status}`}>{m.status}</span>
                    )}
                  </div>
                </div>
              ))}
              <div ref={threadEndRef} />
            </div>

            <form className="composer-box" onSubmit={(e) => void handleSendReply(e)}>
              <textarea
                rows={2}
                placeholder="Write a reply to the customer…"
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendReply(e);
                  }
                }}
              />
              <div className="composer-footer">
                <span className="composer-hint">Enter to send · Shift+Enter for newline</span>
                <button
                  type="submit"
                  className="btn btn-send"
                  disabled={sendingReply || !replyText.trim()}
                >
                  {sendingReply ? 'Sending…' : 'Send ➤'}
                </button>
              </div>
            </form>
          </>
        )}
      </main>

      {/* Column 4: Contact Details + E2EE Private Notes */}
      {showDetails && (
      <aside className="detail-col">
        {!selectedContact ? (
          <div className="empty-state">Contact details & private E2EE notes appear here</div>
        ) : (
          <>
            <div className="detail-section">
              <div className="detail-profile">
                <span className="avatar-circle">{contactBadge(selectedContact)}</span>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{selectedContact}</div>
                  <div style={{ fontSize: 12, color: '#6b7280' }}>Customer contact</div>
                </div>
              </div>
              <div className="detail-grid">
                <span className="detail-label">Channel</span>
                <span className="detail-val">Pigeon</span>
                <span className="detail-label">Workspace</span>
                <span className="detail-val">{workspace}</span>
                <span className="detail-label">Status</span>
                <span className="detail-val">{selectedConv?.status || 'open'}</span>
                <span className="detail-label">Assignee</span>
                <span className="detail-val">{selectedConv?.assignee || 'Unassigned'}</span>
              </div>
            </div>

            <div className="detail-section" style={{ borderBottom: 0 }}>
              <div className="notes-header">
                <span className="notes-title">Notes</span>
                <span className="e2ee-badge">🔒 E2EE</span>
              </div>

              <form className="note-input-card" onSubmit={(e) => void handleSaveNote(e)}>
                <textarea
                  rows={2}
                  placeholder="Write a note… (encrypted in browser)"
                  value={noteText}
                  onChange={(e) => setNoteText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSaveNote(e);
                    }
                  }}
                />
                <div className="note-input-actions">
                  <button
                    type="submit"
                    className="btn btn-dark"
                    style={{ padding: '5px 10px', fontSize: 12 }}
                    disabled={savingNote || !noteText.trim()}
                  >
                    {savingNote ? 'Encrypting…' : 'Save note'}
                  </button>
                </div>
              </form>

              <div className="note-list">
                {notes.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: '#9ca3af' }}>
                    No private notes on this thread yet.
                  </div>
                ) : (
                  notes.map((n) => (
                    <div key={n.id} className="note-card">
                      <div className="note-author-row">
                        <span className="note-author">{n.authorLabel}</span>
                        <span className="note-time">
                          {new Date(n.timestamp).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>
                      <div className="note-text">{n.text}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </>
        )}
      </aside>
      )}
    </div>
  );
}
