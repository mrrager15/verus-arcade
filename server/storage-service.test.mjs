import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import express from 'express';

import { replyKeyFromSecret } from '../dream/channel-crypto.mjs';
import { giftKeyFromEntropy } from '../dream/gift-key.mjs';
import { AppAuthorizationOutcome, simulateMobileResponse } from '../dream/mobile-sim.mjs';
import { readStoredRequest } from '../dream/pairing-request.mjs';
import { migrate } from './db/migrate.mjs';
import { StorageRepository } from './db/storage-repository.mjs';
import { createStorageReturnRouter } from './storage-router.mjs';
import { STORAGE_DONE_PATH, STORAGE_RETURN_PATH, StoragePairingService } from './storage-service.mjs';
import { GENERIC_RESPONSE_QUERY_KEY } from './verus/requests.mjs';

const D = 'iE7rc89WmMJ6XhMpMXxUhrsxVW5ApeSkky';
const D_KEY = 'RGdVo4cBqYP4ecB5UbtmFdnJa5DTpjxLgG';
const U = 'iMogC8G57T6dtmBYUi2WTBchnWw26Jhsjp';
const U_KEY = 'RPF3kWdJ5LW2B9v4nddcTRiRfv6ZvudmVs';
const OTHER = 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g';
const GIFT = 'iNfg6amrEfQV2p4owCU6k4hJFizuJAye6n';
const OWN_STORAGE = 'i58i4QA5SRK6VxBmj66BWSaSaXGZYpcJw9';
const ENTROPY = 'cd'.repeat(32);
const T0 = Date.parse('2026-12-22T18:00:00Z');
const channel = replyKeyFromSecret('c3'.repeat(32));

const made = [];
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

/** Een dienst met een nagebootste daemon; `chain` beschrijft wat getidentity teruggeeft. */
function setup({ withGift = true, privateAddress = 'zs1speler', storageState = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-service-'));
  made.push(dataDir);
  const database = new DatabaseSync(':memory:');
  migrate(database);
  const store = new StorageRepository(database);
  if (withGift) {
    const giftAddress = giftKeyFromEntropy(ENTROPY).address;
    fs.mkdirSync(path.join(dataDir, 'storage-gifts'));
    fs.writeFileSync(path.join(dataDir, 'storage-gifts', '0123456789abcdef.json'), JSON.stringify({
      format: 'arcade-storage-gift-batch', version: 1, batchId: '0123456789abcdef', parent: 'iFhnaURhtBLFdtGcTwi5GHxpoSpqjKfWmP', fundSats: 2_000_000,
      gifts: [{ name: 'arcbox1939130', identityAddress: GIFT, giftAddress, entropy: ENTROPY }],
    }));
    store.addCommittedGift({ identityAddress: GIFT, name: 'arcbox1939130', parent: 'iFhnaURhtBLFdtGcTwi5GHxpoSpqjKfWmP', giftPrimaryAddress: giftAddress, commitmentTxid: 'c', now: T0 - 10 });
    store.markGiftAvailable({ identityAddress: GIFT, registrationTxid: 'r', registeredHeight: 1, now: T0 - 5 });
  }
  const storage = (id) => ({ blockheight: 1371800, identity: { identityaddress: id, primaryaddresses: [U_KEY, D_KEY], revocationauthority: U, recoveryauthority: U, ...storageState[id] } });
  const calls = [];
  const rpc = async (method, params = []) => {
    calls.push(method);
    if (method === 'signdata') return { signature: Buffer.alloc(72, 7).toString('base64') };
    if (method === 'getidentity') {
      const [id] = params;
      if (id === U) return { blockheight: 1371555, identity: { identityaddress: U, primaryaddresses: [U_KEY], ...(privateAddress ? { privateaddress: privateAddress } : {}) } };
      if (id === D) return { blockheight: 1369897, identity: { identityaddress: D, primaryaddresses: [D_KEY] } };
      if (id === GIFT || id === OWN_STORAGE) return storage(id);
      throw Object.assign(new Error('not found'), { code: -5 });
    }
    throw new Error(`unexpected ${method}`);
  };
  const sdk = { verifyGenericRequest: async () => true, verifyAppAuthorizationResponse: async () => true };
  let clock = T0;
  const service = new StoragePairingService({ store, daemon: { rpc, sdk: () => sdk }, delegateId: D, origin: 'http://192.168.0.240:8100', dataDir, now: () => clock });
  return { service, store, calls, dataDir, tick: (ms) => { clock += ms; } };
}

/** Doet wat Verus Mobile doet met de QR van deze koppeling. */
async function answer(store, requestId, { storage = [GIFT], user = U, outcome } = {}) {
  const request = readStoredRequest(store.getPairing(requestId).requestHex);
  return simulateMobileResponse({ request, user, storage, channel, ...(outcome !== undefined ? { outcome } : {}), sign: async () => Buffer.alloc(72, 9) });
}

test('koppelen met cadeau: QR met de opslag-ID uit de voorraad, antwoord → actief, cadeau opgeëist', async () => {
  const { service, store, dataDir } = setup();
  const made = await service.createPairing({ player: U, visibility: 'private' });
  assert.equal(made.status, 'open');
  assert.equal(made.gift.identityAddress, GIFT);
  assert.equal(made.gift.name, 'arcbox1939130');
  assert.ok(made.deeplink.startsWith('verus://') && made.deeplinkChars < 2045, `deeplink ${made.deeplinkChars}`);
  assert.equal(store.getGift(GIFT).status, 'reserved');
  assert.ok(!JSON.stringify(made).includes(ENTROPY), 'de entropie zit in de QR, maar niet leesbaar in het antwoord van de API');
  assert.ok(fs.existsSync(path.join(dataDir, 'storage', 'reply-master.json')), 'het antwoord-geheim staat onder de datamap');
  const bytes = await answer(store, made.requestId);
  const active = await service.acceptResponse({ requestId: made.requestId, responseBytes: bytes });
  assert.equal(active.status, 'active');
  assert.equal(active.storage, GIFT);
  assert.equal(store.getPairing(made.requestId).channelIvk, channel.ivkHex, 'kanaal bewaard (niet in de samenvatting)');
  assert.equal(active.channelIvk, undefined);
  assert.equal(store.getGift(GIFT).status, 'claimed');
  assert.equal(store.getGift(GIFT).claimedBy, U);
  // Mobile levert hetzelfde antwoord nog eens af: geen fout.
  assert.equal((await service.acceptResponse({ requestId: made.requestId, responseBytes: bytes })).status, 'active');
  assert.equal(service.current({ player: U }).requestId, made.requestId);
  assert.equal(service.stop({ player: U }).status, 'stopped');
  assert.equal(service.current({ player: U }), null);
});

test('koppelen: eigen lege opslag-ID gekozen → het cadeau gaat terug naar de voorraad', async () => {
  const { service, store } = setup();
  const made = await service.createPairing({ player: U, visibility: 'public' });
  const active = await service.acceptResponse({ requestId: made.requestId, responseBytes: await answer(store, made.requestId, { storage: [OWN_STORAGE] }) });
  assert.equal(active.storage, OWN_STORAGE);
  assert.equal(active.visibility, 'public');
  assert.equal(store.getGift(GIFT).status, 'available');
});

test('koppelen: zonder voorraad een QR zonder cadeau; zonder privé-adres geweigerd', async () => {
  const empty = setup({ withGift: false });
  const plain = await empty.service.createPairing({ player: U, visibility: 'private' });
  assert.equal(plain.gift, null);
  const none = setup({ privateAddress: null });
  await assert.rejects(none.service.createPairing({ player: U, visibility: 'private' }), { code: 'NO_PRIVATE_ADDRESS' });
  assert.equal(none.store.getGift(GIFT).status, 'available', 'geen reservering bij een weigering');
  await assert.rejects(none.service.createPairing({ player: U, visibility: 'iedereen' }), { code: 'INVALID_VISIBILITY' });
});

test('koppelen: afwijkingen → mislukt met een code, en het cadeau komt vrij', async () => {
  const noKey = setup({ storageState: { [GIFT]: { primaryaddresses: [U_KEY] } } });
  const a = await noKey.service.createPairing({ player: U, visibility: 'private' });
  await assert.rejects(noKey.service.acceptResponse({ requestId: a.requestId, responseBytes: await answer(noKey.store, a.requestId) }), { code: 'NO_DELEGATE_KEY' });
  assert.equal(noKey.store.getPairing(a.requestId).status, 'failed');
  assert.equal(noKey.store.getGift(GIFT).status, 'available');

  const wrongAuthority = setup({ storageState: { [GIFT]: { revocationauthority: OTHER } } });
  const b = await wrongAuthority.service.createPairing({ player: U, visibility: 'private' });
  await assert.rejects(wrongAuthority.service.acceptResponse({ requestId: b.requestId, responseBytes: await answer(wrongAuthority.store, b.requestId) }), { code: 'STORAGE_AUTHORITY' });

  // Een antwoord van een andere speler kan Mobile niet eens maken: de QR is alleen voor U (recipient constraint).
  const forU = setup();
  const c = await forU.service.createPairing({ player: U, visibility: 'private' });
  await assert.rejects(answer(forU.store, c.requestId, { user: OTHER }), /recipient constraints/);

  const late = setup();
  const d = await late.service.createPairing({ player: U, visibility: 'private' });
  late.tick(3 * 60 * 60 * 1000);
  await assert.rejects(late.service.acceptResponse({ requestId: d.requestId, responseBytes: await answer(late.store, d.requestId) }), { code: 'PAIRING_EXPIRED' });

  const rejected = setup();
  const e = await rejected.service.createPairing({ player: U, visibility: 'private' });
  const result = await rejected.service.acceptResponse({ requestId: e.requestId, responseBytes: await answer(rejected.store, e.requestId, { outcome: AppAuthorizationOutcome.REJECTED }) });
  assert.equal(result.status, 'rejected');
  assert.equal(rejected.store.getGift(GIFT).status, 'available');
});

test('terugkeeradres: Mobile opent de URL uit de QR met het antwoord erbij → landingspagina', async () => {
  const { service, store } = setup();
  const made = await service.createPairing({ player: U, visibility: 'private' });
  const app = express();
  app.use(createStorageReturnRouter({ storageService: service }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Zoals Mobile v1.1.1-1 (deliverGenericResponse.js): de terug-URL uit de QR, met het antwoord erbij.
    const request = readStoredRequest(store.getPairing(made.requestId).requestHex);
    const url = new URL(request.responseURIs[0].getUriString());
    assert.equal(url.pathname, STORAGE_RETURN_PATH);
    url.searchParams.set(GENERIC_RESPONSE_QUERY_KEY, (await answer(store, made.requestId)).toString('base64url'));
    const ok = await fetch(`${base}${url.pathname}${url.search}`, { redirect: 'manual' });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), `${STORAGE_DONE_PATH}?ok=1`);
    assert.equal(store.getPairing(made.requestId).status, 'active');
    const bad = await fetch(`${base}${STORAGE_RETURN_PATH}?request=${made.requestId}`, { redirect: 'manual' });
    assert.equal(bad.headers.get('location'), `${STORAGE_DONE_PATH}?returnError=INVALID_CALLBACK`);
    const page = await (await fetch(`${base}${STORAGE_DONE_PATH}?ok=1`)).text();
    assert.match(page, /Opslag gekoppeld/);
  } finally {
    server.close();
  }
});
