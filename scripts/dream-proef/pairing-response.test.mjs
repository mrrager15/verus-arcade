/**
 * Tests voor stap 4 van de proef: het antwoord van Verus Mobile lezen. Mobile wordt
 * nagebootst met dezelfde SDK-functies als v1.1.1-1 (test-fixtures.mjs); geen netwerk.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import * as P from 'verus-typescript-primitives';

import { DELEGATE_ID } from './config.mjs';
import { readPairingResponse, responseBytesFromText } from './pairing-response.mjs';
import { RETURN_URL, S1, S2, USER, channelKey, mobileResponse, reply, signedRequest } from './test-fixtures.mjs';

const acceptSignature = async () => true;

test('antwoord van Mobile: speler, opslag-ID\'s en kanaal komen eruit', async () => {
  const request = await signedRequest();
  const bytes = await mobileResponse(request);
  let seen = null;
  const result = await readPairingResponse({
    responseBytes: bytes, request, replyIvk: reply.ivk, expectedUserId: USER, expectedStorageIds: [S1, S2],
    verifySignature: async (response, req, user, decrypt) => {
      seen = { user, plain: decrypt(response.details[0].data) };
      return true;
    },
  });
  assert.equal(result.outcome, 'success');
  assert.equal(result.user.identityID, USER);
  assert.deepEqual(result.storageIds, [S1, S2]);
  assert.equal(result.channel.address, channelKey.address);
  assert.equal(result.channel.ivkHex, channelKey.ivkHex);
  assert.equal(seen.user.identityID, USER);
  assert.ok(Buffer.isBuffer(seen.plain) && seen.plain.length > 0, 'de SDK krijgt de klare tekst');
  // Ook via de redirect-URL zoals Mobile ze opent, en als kale base64url-tekst.
  const url = new URL(RETURN_URL);
  url.searchParams.set(P.GENERIC_RESPONSE_DEEPLINK_VDXF_KEY.vdxfid, bytes.toString('base64url'));
  assert.deepEqual(responseBytesFromText(url.toString()), bytes);
  assert.deepEqual(responseBytesFromText(bytes.toString('base64url')), bytes);
});

test('antwoord van Mobile: elke afwijking wordt geweigerd', async () => {
  const request = await signedRequest();
  const read = (bytes, extra = {}) => readPairingResponse({ responseBytes: bytes, request, replyIvk: reply.ivk, verifySignature: acceptSignature, ...extra });
  await assert.rejects(read(await mobileResponse(request), { replyIvk: channelKey.ivk }), 'verkeerde antwoord-sleutel');
  await assert.rejects(read(await mobileResponse(request), { verifySignature: async () => false }), { code: 'INVALID_SIGNATURE' });
  await assert.rejects(read(await mobileResponse(request), { expectedUserId: S1 }), { code: 'WRONG_USER' });
  await assert.rejects(read(await mobileResponse(request, { storage: [S1] }), { expectedStorageIds: [S1, S2] }), { code: 'MISSING_STORAGE' });
  await assert.rejects(read(await mobileResponse(request, { storage: [USER] })), 'eigen ID als opslag');
  await assert.rejects(read(await mobileResponse(request, { user: DELEGATE_ID })), { code: 'WRONG_USER' });
  await assert.rejects(read(await mobileResponse(request, { channel: { address: channelKey.address, ivk: reply.ivk } })), { code: 'CHANNEL_MISMATCH' });
  await assert.rejects(read(await mobileResponse(request, { spendingKey: true })), { code: 'SPENDING_KEY' });
  await assert.rejects(read(await mobileResponse(request, { channelRequestId: S1 })), { code: 'WRONG_CHANNEL' });
  const other = await signedRequest();
  await assert.rejects(read(await mobileResponse(other)), { code: 'WRONG_REQUEST' });
  const tampered = Buffer.from(await mobileResponse(request));
  tampered[tampered.length - 80] ^= 1;
  await assert.rejects(read(tampered));
  // Geweigerd in Mobile: geen opslag en geen kanaal, maar een geldig antwoord.
  const rejected = await read(await mobileResponse(request, { outcome: P.AppAuthorizationOutcome.REJECTED }));
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.channel, null);
});

test('antwoord van Mobile via de server: wat het terugkeeradres bewaart, leest read-response', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { storeDreamProefResponse } = await import('../../server/dream-proef-return.mjs');
  const request = await signedRequest();
  const bytes = await mobileResponse(request);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-proef-inbox-'));
  try {
    fs.writeFileSync(path.join(dataDir, 'pairing-request.json'), JSON.stringify({ expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    // Zoals Mobile v1.1.1-1 (deliverGenericResponse.js): de terug-URL uit de QR, met het antwoord erbij.
    const url = new URL(request.responseURIs[0].getUriString());
    assert.equal(url.toString(), RETURN_URL);
    url.searchParams.set(P.GENERIC_RESPONSE_DEEPLINK_VDXF_KEY.vdxfid, bytes.toString('base64url'));
    const { file } = storeDreamProefResponse({ dataDir, query: url.searchParams });
    const stored = fs.readFileSync(path.join(dataDir, 'inbox', file), 'utf8');
    assert.deepEqual(responseBytesFromText(stored), bytes);
    const result = await readPairingResponse({ responseBytes: responseBytesFromText(stored), request, replyIvk: reply.ivk, verifySignature: acceptSignature });
    assert.equal(result.outcome, 'success');
    assert.deepEqual(result.storageIds, [S1, S2]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
