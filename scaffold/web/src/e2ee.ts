const STORAGE_PREFIX = 'sb_e2ee_keypair_v1_';

export interface AgentKeypair {
  publicKeyJwk: JsonWebKey;
  privateKey: CryptoKey;
}

export interface NoteEnvelope {
  recipientSub: string;
  ephPubJwk: JsonWebKey;
  wrapIv: string;
  wrappedDek: string;
}

export interface EncryptedNotePayload {
  noteId: string;
  authorSub: string;
  authorName?: string;
  ciphertext: string;
  iv: string;
  aad: string;
  envelopes: NoteEnvelope[];
  createdAt: string;
}

function toBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buf = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function getOrCreateAgentKeypair(sub: string): Promise<AgentKeypair> {
  const storageKey = `${STORAGE_PREFIX}${sub}`;
  const stored = localStorage.getItem(storageKey);
  if (stored) {
    try {
      const parsed = JSON.parse(stored) as { pub: JsonWebKey; priv: JsonWebKey };
      const privateKey = await crypto.subtle.importKey(
        'jwk',
        parsed.priv,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveBits']
      );
      return { publicKeyJwk: parsed.pub, privateKey };
    } catch {
      localStorage.removeItem(storageKey);
    }
  }

  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  localStorage.setItem(storageKey, JSON.stringify({ pub, priv }));

  const nonExtractablePriv = await crypto.subtle.importKey(
    'jwk',
    priv,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  return { publicKeyJwk: pub, privateKey: nonExtractablePriv };
}

async function deriveKek(
  myPrivateKey: CryptoKey,
  peerPublicJwk: JsonWebKey,
  saltBytes: Uint8Array<ArrayBuffer>,
  infoText: string
): Promise<CryptoKey> {
  const peerPub = await crypto.subtle.importKey(
    'jwk',
    peerPublicJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPub },
    myPrivateKey,
    256
  );
  const hkdfKey = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: new TextEncoder().encode(infoText),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptNoteForRecipients(
  plaintext: string,
  workspace: string,
  contact: string,
  recipients: Array<{ sub: string; publicKeyJwk: JsonWebKey }>
): Promise<{
  ciphertext: string;
  iv: string;
  aad: string;
  envelopes: NoteEnvelope[];
}> {
  const dekRaw = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
  const dekKey = await crypto.subtle.importKey('raw', dekRaw, { name: 'AES-GCM' }, false, ['encrypt']);

  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aadText = `${workspace}|${contact}`;
  const aadBytes = new TextEncoder().encode(aadText);

  const ciphertextBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadBytes },
    dekKey,
    new TextEncoder().encode(plaintext)
  );

  const envelopes: NoteEnvelope[] = [];
  for (const recipient of recipients) {
    const eph = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits']
    );
    const ephPubJwk = await crypto.subtle.exportKey('jwk', eph.publicKey);
    const wrapIv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
    const kek = await deriveKek(
      eph.privateKey,
      recipient.publicKeyJwk,
      wrapIv,
      `switchboard-note-wrap|${workspace}|${recipient.sub}`
    );
    const wrappedDekBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: wrapIv },
      kek,
      dekRaw
    );
    envelopes.push({
      recipientSub: recipient.sub,
      ephPubJwk,
      wrapIv: toBase64(wrapIv),
      wrappedDek: toBase64(wrappedDekBuf),
    });
  }

  return {
    ciphertext: toBase64(ciphertextBuf),
    iv: toBase64(iv),
    aad: aadText,
    envelopes,
  };
}

export async function decryptNote(
  note: EncryptedNotePayload,
  mySub: string,
  myPrivateKey: CryptoKey,
  workspace: string,
  contact: string
): Promise<{ ok: true; text: string } | { ok: false }> {
  const expectedAad = `${workspace}|${contact}`;
  if (note.aad !== expectedAad) {
    return { ok: false };
  }
  const env = note.envelopes.find((e) => e.recipientSub === mySub);
  if (!env) {
    return { ok: false };
  }
  try {
    const wrapIv = fromBase64(env.wrapIv);
    const kek = await deriveKek(
      myPrivateKey,
      env.ephPubJwk,
      wrapIv,
      `switchboard-note-wrap|${workspace}|${mySub}`
    );
    const dekRaw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: wrapIv },
      kek,
      fromBase64(env.wrappedDek)
    );
    const dekKey = await crypto.subtle.importKey('raw', dekRaw, { name: 'AES-GCM' }, false, ['decrypt']);
    const plainBuf = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64(note.iv),
        additionalData: new TextEncoder().encode(expectedAad),
      },
      dekKey,
      fromBase64(note.ciphertext)
    );
    return { ok: true, text: new TextDecoder().decode(plainBuf) };
  } catch {
    return { ok: false };
  }
}
