import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { migrate } from './db/migrate.mjs';
import { ProvisioningRepository } from './db/provisioning-repository.mjs';
import { ProvisioningService, checkName } from './provisioning-service.mjs';
import { P, TESTNET_SYSTEM_ID } from './verus/requests.mjs';
import { PROVISIONING_ERROR_KEYS, PROVISIONING_PARENT_ID, nativeIdentityAddress } from './verus/provisioning-requests.mjs';

const require = createRequire(import.meta.url);
const { VerusIdInterface } = require('verusid-ts-client');
const { ECPair, networks } = require('@bitgo/utxo-lib');

const T0 = Date.UTC(2026, 11, 21, 9, 0, 0);

/** Service met een echte database en echte controle van de wallet; alleen het tekenen door Arcade@ is nagebootst. */
function setup({ taken = ['mrrager'], now = { value: T0 } } = {}) {
  const database = new DatabaseSync(':memory:');
  migrate(database);
  const store = new ProvisioningRepository(database);
  let counter = 0;
  const signed = [];
  const service = new ProvisioningService({
    store,
    verus: { serviceId: 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp' },
    origin: 'http://192.168.0.240:8100/',
    identityExists: async (address) => taken.some((name) => nativeIdentityAddress(name) === address),
    now: () => now.value,
    buildRequest: async (_verus, { webhookUrl, requestIdHex }) => {
      counter += 1;
      return { requestId: P.toBase58Check(Buffer.from(requestIdHex, 'hex'), 102), requestHex: `00${counter}`, walletUri: `verus://qr-${counter}?webhook=${webhookUrl}`, height: 1 };
    },
    signResponse: async (_verus, input) => {
      signed.push(input);
      return { signed: true, state: input.state, decisionId: input.decisionId, identityAddress: input.identityAddress ?? null, errorKey: input.errorKey ?? null, errorDesc: input.errorDesc ?? null, infoUri: input.infoUri };
    },
  });
  return { database, store, service, signed, now };
}

async function walletSubmission(challengeId, { name, key = ECPair.makeRandom({ network: networks.verus }), createdAt = Math.floor(T0 / 1000), parent = PROVISIONING_PARENT_ID, system = TESTNET_SYSTEM_ID } = {}) {
  const challenge = new P.LoginConsentProvisioningChallenge({ challenge_id: challengeId, created_at: createdAt, name, system_id: system, parent });
  const request = await VerusIdInterface.createVerusIdProvisioningRequest(key.getAddress(), challenge, key.toWIF());
  return { body: JSON.parse(JSON.stringify(request)), key };
}

test('naamregels', () => {
  for (const ok of ['simon', 'speler-1', 'abc', 'a1b', 'x'.repeat(24)]) assert.equal(checkName(ok).ok, true, ok);
  for (const bad of ['', 'ab', 'x'.repeat(25), 'Simon', 'simon.test', 'simon@', '1simon', '-simon', 'simon-', 'si--mon', 'si mon', 'sïmon', 'admin', 'arcade', 'myarcadename', 'verus']) {
    assert.equal(checkName(bad).ok, false, bad);
  }
});

test('QR maken: herstelkeuze verplicht, webhook op onze eigen site', async () => {
  const { service, store } = setup();
  await assert.rejects(service.createRequest({ recovery: 'iemand' }), { code: 'INVALID_RECOVERY' });
  await assert.rejects(service.createRequest({}), { code: 'INVALID_RECOVERY' });
  const made = await service.createRequest({ recovery: 'self' });
  assert.equal(made.status, 'open');
  assert.equal(made.recovery, 'self');
  assert.match(made.walletUri, /webhook=http:\/\/192\.168\.0\.240:8100\/api\/v1\/provisioning\/webhook$/);
  assert.equal(made.expiresAtMs - made.createdAtMs, 30 * 60_000);
  assert.equal(store.get(made.requestId).recovery, 'self');
  assert.equal((await service.createRequest({ recovery: 'arcade' })).recovery, 'arcade');
});

test('een geldige aanvraag wordt aangenomen en krijgt een getekend "pending"', async () => {
  const { service, signed, store } = setup();
  const qr = await service.createRequest({ recovery: 'arcade' });
  const { body, key } = await walletSubmission(qr.requestId, { name: 'nieuwe-speler' });
  const reply = await service.submit(body);
  assert.equal(reply.httpStatus, 200);
  assert.equal(reply.json.state, 'pending');
  assert.equal(reply.json.identityAddress, nativeIdentityAddress('nieuwe-speler'));
  assert.equal(reply.json.decisionId, qr.requestId);
  assert.equal(reply.json.infoUri, `http://192.168.0.240:8100/api/v1/provisioning/webhook/${qr.requestId}/status`);
  // Wat Mobile terugkrijgt, gaat over zijn eigen (nagekeken) aanvraag.
  assert.equal(signed.at(-1).request.challenge.name, 'nieuwe-speler');
  const row = store.get(qr.requestId);
  assert.equal(row.status, 'requested');
  assert.equal(row.primaryAddress, key.getAddress());
  assert.equal(row.recovery, 'arcade');
  const view = service.getRequest(qr.requestId);
  assert.equal(view.fullyQualifiedName, 'nieuwe-speler.VRSCTEST@');
  assert.equal(view.walletUri, null, 'a used QR is not shown again');
  // De info-URI geeft dezelfde stand, getekend.
  const info = await service.infoStatus(qr.requestId);
  assert.equal(info.json.state, 'pending');
});

test('dezelfde aanvraag twee keer: hetzelfde antwoord; een andere naam op dezelfde QR: geweigerd', async () => {
  const { service, store } = setup();
  const qr = await service.createRequest({ recovery: 'self' });
  const { body, key } = await walletSubmission(qr.requestId, { name: 'herhaling' });
  assert.equal((await service.submit(body)).json.state, 'pending');
  assert.equal((await service.submit(body)).json.state, 'pending');
  const other = await walletSubmission(qr.requestId, { name: 'andere', key });
  const refused = await service.submit(other.body);
  assert.equal(refused.json.state, 'failed');
  assert.match(refused.json.errorDesc, /already used/);
  assert.equal(store.get(qr.requestId).name, 'herhaling');
});

test('een naam die niet mag of bezet is: "failed" met de reden; de QR blijft bruikbaar', async () => {
  const { service, store } = setup({ taken: ['mrrager'] });
  const qr = await service.createRequest({ recovery: 'self' });
  const key = ECPair.makeRandom({ network: networks.verus });
  for (const [name, reason] of [['Simon', /lowercase/], ['arcade-fan', /reserved/], ['si', /3 to 24/], ['mrrager', /already taken/]]) {
    const reply = await service.submit((await walletSubmission(qr.requestId, { name, key })).body);
    assert.equal(reply.json.state, 'failed', name);
    assert.match(reply.json.errorDesc, reason, name);
    assert.equal(store.get(qr.requestId).status, 'open', name);
  }
  const taken = await service.submit((await walletSubmission(qr.requestId, { name: 'mrrager', key })).body);
  assert.equal(taken.json.errorKey, PROVISIONING_ERROR_KEYS.nameTaken);
  assert.equal((await service.submit((await walletSubmission(qr.requestId, { name: 'simon-2', key })).body)).json.state, 'pending');
});

test('één lopende aanvraag per naam en per wallet-adres', async () => {
  const { service } = setup();
  const first = await service.createRequest({ recovery: 'self' });
  const second = await service.createRequest({ recovery: 'self' });
  const third = await service.createRequest({ recovery: 'self' });
  const { key } = await walletSubmission(first.requestId, { name: 'eerste' });
  assert.equal((await service.submit((await walletSubmission(first.requestId, { name: 'eerste', key })).body)).json.state, 'pending');
  const sameName = await service.submit((await walletSubmission(second.requestId, { name: 'eerste' })).body);
  assert.equal(sameName.json.state, 'failed');
  assert.equal(sameName.json.errorKey, PROVISIONING_ERROR_KEYS.nameTaken);
  const sameWallet = await service.submit((await walletSubmission(third.requestId, { name: 'tweede', key })).body);
  assert.equal(sameWallet.json.state, 'failed');
  assert.match(sameWallet.json.errorDesc, /already asked/);
});

test('verkeerde chain of parent, verlopen QR, scheve klok, onbekende QR, kapotte handtekening', async () => {
  const now = { value: T0 };
  const { service } = setup({ now });
  const qr = await service.createRequest({ recovery: 'self' });
  const mainnet = await service.submit((await walletSubmission(qr.requestId, { name: 'speler', parent: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV' })).body);
  assert.match(mainnet.json.errorDesc, /VRSCTEST names only/);
  const skew = await service.submit((await walletSubmission(qr.requestId, { name: 'speler', createdAt: Math.floor(T0 / 1000) + 7200 })).body);
  assert.match(skew.json.errorDesc, /clock/);
  const unknown = await service.submit((await walletSubmission('iAcDcBdNwFffsRV67GgLEZDq33YTZy3FoA', { name: 'speler' })).body);
  assert.equal(unknown.httpStatus, 404);
  const { body } = await walletSubmission(qr.requestId, { name: 'speler' });
  const broken = await service.submit({ ...body, challenge: { ...body.challenge, name: 'iemand-anders' } });
  assert.equal(broken.httpStatus, 400);
  assert.equal(broken.json.error.code, 'INVALID_SIGNATURE');
  now.value = T0 + 31 * 60_000;
  const late = await service.submit(body);
  assert.match(late.json.errorDesc, /expired/);
  assert.equal(service.getRequest(qr.requestId).status, 'expired');
  await assert.rejects(service.infoStatus(qr.requestId), { code: 'PROVISIONING_NOT_FOUND' });
});

test('een storing van de chain is nooit "naam vrij"', async () => {
  const { service, store } = setup();
  service.identityExists = async () => { throw Object.assign(new Error('down'), { code: 'CHAIN_UNAVAILABLE' }); };
  const qr = await service.createRequest({ recovery: 'self' });
  await assert.rejects(service.submit((await walletSubmission(qr.requestId, { name: 'speler' })).body), { code: 'CHAIN_UNAVAILABLE' });
  assert.equal(store.get(qr.requestId).status, 'open');
});

test('een grens op het aantal open QR\'s', async () => {
  const { service } = setup();
  service.maxOpenRequests = 2;
  await service.createRequest({ recovery: 'self' });
  await service.createRequest({ recovery: 'self' });
  await assert.rejects(service.createRequest({ recovery: 'self' }), { code: 'TOO_MANY_OPEN_REQUESTS' });
});
