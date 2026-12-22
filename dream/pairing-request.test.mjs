/** Tests voor V1 (afgeleid van de proef): het koppelverzoek. */
import assert from 'node:assert/strict';
import test from 'node:test';

import * as P from 'verus-typescript-primitives';

import { ARCADE_ID, MAX_DEEPLINK_CHARS } from './config.mjs';
import { assertNoDelegatorProfile, buildPairingRequest, checkPairingRequest, readStoredRequest } from './pairing-request.mjs';
import { DELEGATE, NOW, RETURN_URL, USER, channelKey, reply, signedRequest } from './test-fixtures.mjs';

test('koppel-QR: drie delen, Arcade@ als app, D als ondertekenaar, onder 2045 tekens', async () => {
  const request = await signedRequest();
  const result = checkPairingRequest(request, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW + 60 });
  assert.equal(request.details.length, 3);
  assert.ok(request.details[0] instanceof P.AuthenticationRequestOrdinalVDXFObject);
  assert.ok(request.details[1] instanceof P.AppAuthorizationRequestOrdinalVDXFObject);
  assert.ok(request.details[2] instanceof P.AppEncryptionRequestOrdinalVDXFObject);
  assert.equal(request.appOrDelegatorID.toIAddress(), ARCADE_ID);
  assert.equal(request.signature.identityID.toIAddress(), DELEGATE);
  assert.ok(result.deeplinkChars < MAX_DEEPLINK_CHARS);
  assert.ok(result.deeplinkChars < 1000, `deeplink ${result.deeplinkChars} tekens`);
  assert.equal(result.expiresAtSeconds, NOW + 24 * 60 * 60, 'standaard 24 uur geldig');
  assert.equal(readStoredRequest(request.toBuffer().toString('hex')).toBuffer().equals(request.toBuffer()), true);
  // Met een vaste speler wordt de QR iets langer, maar blijft ruim onder de grens.
  const forUser = await signedRequest({ userId: USER });
  assert.ok(checkPairingRequest(forUser, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW }).deeplinkChars < 1000);
});

test('koppel-QR: verlopen, ander antwoord-adres of zonder handtekening wordt geweigerd', async () => {
  const request = await signedRequest({ ttlSeconds: 600 });
  assert.throws(() => checkPairingRequest(request, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW + 601 }));
  assert.throws(() => checkPairingRequest(request, { delegateId: DELEGATE, replyAddress: channelKey.address, nowSeconds: NOW }), { code: 'WRONG_REPLY_ADDRESS' });
  const unsigned = buildPairingRequest({ delegateId: DELEGATE, replyAddress: reply.address, returnUrl: RETURN_URL, nowSeconds: NOW });
  assert.throws(() => checkPairingRequest(unsigned, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW }));
  assert.throws(() => buildPairingRequest({ delegateId: DELEGATE, replyAddress: reply.address, returnUrl: 'javascript:alert(1)' }), { code: 'INVALID_RETURN_URL' });
});

test('delegator-profiel op Arcade@ houdt de QR tegen', () => {
  assert.doesNotThrow(() => assertNoDelegatorProfile({ i5m7tdxizT2PWqLakjjdwsnMAoUqFQXEj7: ['00'] }));
  assert.throws(() => assertNoDelegatorProfile({ iEt9qLvLckny1TVJz9ECTqXmktXKKM2sg9: [] }), { code: 'DELEGATOR_PROFILE' });
});

test('koppelverzoek: D en de app zijn parameters, en worden nagekeken', async () => {
  const request = await signedRequest();
  assert.throws(() => checkPairingRequest(request, { delegateId: USER, replyAddress: reply.address, nowSeconds: NOW }), { code: 'WRONG_SIGNER' });
  assert.throws(() => checkPairingRequest(request, { delegateId: DELEGATE, appId: USER, replyAddress: reply.address, nowSeconds: NOW }), { code: 'WRONG_APP' });
  assert.throws(() => checkPairingRequest(request, { replyAddress: reply.address, nowSeconds: NOW }), { code: 'INVALID_ROLES' });
  assert.throws(() => buildPairingRequest({ replyAddress: reply.address, returnUrl: RETURN_URL }), { code: 'INVALID_ROLES' });
  assert.throws(() => buildPairingRequest({ delegateId: ARCADE_ID, replyAddress: reply.address, returnUrl: RETURN_URL }), { code: 'INVALID_ROLES' });
});

test('koppelverzoek met cadeau: één opslag-ID alleen als opslag, met de cadeausleutel', async () => {
  const { giftKeyFromEntropy } = await import('./gift-key.mjs');
  const P = await import('verus-typescript-primitives');
  const entropyHex = 'cd'.repeat(32);
  const giftId = 'iNfg6amrEfQV2p4owCU6k4hJFizuJAye6n';
  const expected = { identityAddress: giftId, giftAddress: giftKeyFromEntropy(entropyHex).address };
  const request = await signedRequest({ userId: USER, gift: { entropyHex, identityAddress: giftId } });
  const result = checkPairingRequest(request, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW, gift: expected });
  assert.ok(result.deeplinkChars < 1000, `deeplink ${result.deeplinkChars} tekens`);
  const offers = request.details[1].data.offeredIdentities;
  assert.equal(offers.length, 1);
  assert.equal(Number(offers[0].role), P.AppAuthorizationOfferRole.STORAGE);
  // Zonder verwacht cadeau, met een ander cadeau-adres, of een verwacht cadeau dat er niet is: geweigerd.
  assert.throws(() => checkPairingRequest(request, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW }), { code: 'UNEXPECTED_GIFT' });
  assert.throws(() => checkPairingRequest(request, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW, gift: { ...expected, giftAddress: giftKeyFromEntropy('ef'.repeat(32)).address } }), { code: 'WRONG_GIFT' });
  assert.throws(() => checkPairingRequest(request, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW, gift: { ...expected, identityAddress: USER } }), { code: 'WRONG_GIFT' });
  const plain = await signedRequest();
  assert.throws(() => checkPairingRequest(plain, { delegateId: DELEGATE, replyAddress: reply.address, nowSeconds: NOW, gift: expected }), { code: 'NO_GIFT' });
  assert.throws(() => buildPairingRequest({ delegateId: DELEGATE, replyAddress: reply.address, returnUrl: RETURN_URL, gift: { entropyHex, identityAddress: DELEGATE } }), { code: 'INVALID_GIFT' });
});
