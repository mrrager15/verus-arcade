/** Tests voor stap 3 van de proef: de koppel-QR. */
import assert from 'node:assert/strict';
import test from 'node:test';

import * as P from 'verus-typescript-primitives';

import { ARCADE_ID, DELEGATE_ID, MAX_DEEPLINK_CHARS } from './config.mjs';
import { assertNoDelegatorProfile, buildPairingRequest, checkPairingRequest, readStoredRequest } from './pairing-request.mjs';
import { NOW, RETURN_URL, USER, channelKey, reply, signedRequest } from './test-fixtures.mjs';

test('koppel-QR: drie delen, Arcade@ als app, D als ondertekenaar, onder 2045 tekens', async () => {
  const request = await signedRequest();
  const result = checkPairingRequest(request, { replyAddress: reply.address, nowSeconds: NOW + 60 });
  assert.equal(request.details.length, 3);
  assert.ok(request.details[0] instanceof P.AuthenticationRequestOrdinalVDXFObject);
  assert.ok(request.details[1] instanceof P.AppAuthorizationRequestOrdinalVDXFObject);
  assert.ok(request.details[2] instanceof P.AppEncryptionRequestOrdinalVDXFObject);
  assert.equal(request.appOrDelegatorID.toIAddress(), ARCADE_ID);
  assert.equal(request.signature.identityID.toIAddress(), DELEGATE_ID);
  assert.ok(result.deeplinkChars < MAX_DEEPLINK_CHARS);
  assert.ok(result.deeplinkChars < 1000, `deeplink ${result.deeplinkChars} tekens`);
  assert.equal(result.expiresAtSeconds, NOW + 24 * 60 * 60, 'standaard 24 uur geldig');
  assert.equal(readStoredRequest(request.toBuffer().toString('hex')).toBuffer().equals(request.toBuffer()), true);
  // Met een vaste speler wordt de QR iets langer, maar blijft ruim onder de grens.
  const forUser = await signedRequest({ userId: USER });
  assert.ok(checkPairingRequest(forUser, { replyAddress: reply.address, nowSeconds: NOW }).deeplinkChars < 1000);
});

test('koppel-QR: verlopen, ander antwoord-adres of zonder handtekening wordt geweigerd', async () => {
  const request = await signedRequest({ ttlSeconds: 600 });
  assert.throws(() => checkPairingRequest(request, { replyAddress: reply.address, nowSeconds: NOW + 601 }));
  assert.throws(() => checkPairingRequest(request, { replyAddress: channelKey.address, nowSeconds: NOW }), { code: 'WRONG_REPLY_ADDRESS' });
  const unsigned = buildPairingRequest({ replyAddress: reply.address, returnUrl: RETURN_URL, nowSeconds: NOW });
  assert.throws(() => checkPairingRequest(unsigned, { replyAddress: reply.address, nowSeconds: NOW }));
  assert.throws(() => buildPairingRequest({ replyAddress: reply.address, returnUrl: 'javascript:alert(1)' }), { code: 'INVALID_RETURN_URL' });
});

test('delegator-profiel op Arcade@ houdt de QR tegen', () => {
  assert.doesNotThrow(() => assertNoDelegatorProfile({ i5m7tdxizT2PWqLakjjdwsnMAoUqFQXEj7: ['00'] }));
  assert.throws(() => assertNoDelegatorProfile({ iEt9qLvLckny1TVJz9ECTqXmktXKKM2sg9: [] }), { code: 'DELEGATOR_PROFILE' });
});
