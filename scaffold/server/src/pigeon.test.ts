import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import type { Request, Response } from 'express';
import { hasWorkspaceAccess, parseCookies } from './auth.js';
import { isValidWorkspace } from './inbox.js';
import { handlePigeonWebhook, verifyPigeonSignature } from './pigeon.js';
import { isValidPublicJwk, validateEncryptedNotePayload } from './notes.js';

function sign(secret: string, t: number, body: string): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

function makeMockReqRes(body: Buffer | string, headers: Record<string, string>) {
  const lowered = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const req = {
    body: Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'),
    header(name: string) {
      return lowered[name.toLowerCase()];
    },
  } as unknown as Request;

  let statusCode = 200;
  let jsonBody: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      jsonBody = payload;
      return this;
    },
  } as unknown as Response;

  return { req, res, getResult: () => ({ statusCode, jsonBody }) };
}

test('verifyPigeonSignature accepts valid signature within 5 minutes', () => {
  const secret = 'whsec_test';
  const now = 1_700_000_000;
  const body = JSON.stringify({ id: 'evt_1', type: 'message.inbound' });
  const sig = sign(secret, now - 120, body);
  assert.deepEqual(verifyPigeonSignature(body, sig, secret, now), { valid: true });
});

test('verifyPigeonSignature rejects forged, malformed, missing, and stale signatures', () => {
  const secret = 'whsec_test';
  const now = 1_700_000_000;
  const body = '{"ok":true}';

  assert.equal(verifyPigeonSignature(body, undefined, secret, now).valid, false);
  assert.equal(verifyPigeonSignature(body, 't=abc,v1=123', secret, now).valid, false);
  assert.equal(verifyPigeonSignature(body, sign('wrong', now, body), secret, now).valid, false);
  assert.equal(verifyPigeonSignature(body, sign(secret, now - 301, body), secret, now).valid, false);
  assert.equal(verifyPigeonSignature(body, sign(secret, now + 301, body), secret, now).valid, false);
});

test('handlePigeonWebhook enforces 401/400/200 contract rules without touching DB', async () => {
  const secret = 'whsec_pigeon_dev';
  const now = Math.floor(Date.now() / 1000);

  // Missing signature -> 401
  const r1 = makeMockReqRes('{"id":"1"}', {});
  await handlePigeonWebhook(r1.req, r1.res);
  assert.equal(r1.getResult().statusCode, 401);

  // Valid signature, invalid JSON -> 400
  const badJson = '{not-json';
  const r2 = makeMockReqRes(badJson, { 'x-pigeon-signature': sign(secret, now, badJson) });
  await handlePigeonWebhook(r2.req, r2.res);
  assert.equal(r2.getResult().statusCode, 400);

  // Valid signature, unknown workspace -> 200 (ignored)
  const unknownWs = JSON.stringify({ id: 'evt_x', type: 'message.inbound', workspace: 'ws_unknown' });
  const r3 = makeMockReqRes(unknownWs, { 'x-pigeon-signature': sign(secret, now, unknownWs) });
  await handlePigeonWebhook(r3.req, r3.res);
  assert.equal(r3.getResult().statusCode, 200);
});

test('workspace access and validation helpers enforce tenant boundaries', () => {
  assert.equal(isValidWorkspace('ws_acme'), true);
  assert.equal(isValidWorkspace('ws_globex'), true);
  assert.equal(isValidWorkspace('ws_other'), false);

  const ben = { sub: 'u_ben', workspaces: [{ id: 'ws_acme', role: 'agent' as const }] };
  assert.equal(hasWorkspaceAccess(ben, 'ws_acme'), true);
  assert.equal(hasWorkspaceAccess(ben, 'ws_globex'), false);
});

test('parseCookies decodes cookie pairs safely', () => {
  const parsed = parseCookies('a=1; sb_session=abc%3D123; empty=');
  assert.equal(parsed.a, '1');
  assert.equal(parsed.sb_session, 'abc=123');
  assert.equal(parsed.empty, '');
});

test('E2EE note validation rejects private key material and plaintext fields', () => {
  const validPub = { kty: 'EC', crv: 'P-256', x: 'abc', y: 'def' };
  const privLeak = { kty: 'EC', crv: 'P-256', x: 'abc', y: 'def', d: 'secret' };

  assert.equal(isValidPublicJwk(validPub), true);
  assert.equal(isValidPublicJwk(privLeak), false);

  const goodNote = {
    ciphertext: 'AAAA',
    iv: 'BBBB',
    aad: 'ws_acme|+14155550101',
    envelopes: [{ recipientSub: 'u_ben', ephPubJwk: validPub, wrapIv: 'CCCC', wrappedDek: 'DDDD' }],
  };
  assert.equal(validateEncryptedNotePayload(goodNote).ok, true);
  assert.equal(validateEncryptedNotePayload({ ...goodNote, text: 'secret' }).ok, false);
  assert.equal(
    validateEncryptedNotePayload({
      ...goodNote,
      envelopes: [{ recipientSub: 'u_ben', ephPubJwk: privLeak, wrapIv: 'CCCC', wrappedDek: 'DDDD' }],
    }).ok,
    false
  );
});
