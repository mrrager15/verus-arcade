import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { migrate } from './migrate.mjs';
import { StorageRepository } from './storage-repository.mjs';

const DUDECOIN = 'iFhnaURhtBLFdtGcTwi5GHxpoSpqjKfWmP';
const D = 'iE7rc89WmMJ6XhMpMXxUhrsxVW5ApeSkky';
const U = 'iMogC8G57T6dtmBYUi2WTBchnWw26Jhsjp';
const V = 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g';
const S1 = 'i58i4QA5SRK6VxBmj66BWSaSaXGZYpcJw9';
const S2 = 'i7udJmFmxtZPk3FBPsBmnmtdrJheYpZJkP';
const T0 = 1_800_000_000_000;

function store() {
  const database = new DatabaseSync(':memory:');
  migrate(database);
  return new StorageRepository(database);
}
const conflict = (code) => (error) => error.name === 'RepositoryConflictError' && error.code === code;
const addGift = (repo, id, name, now) => {
  repo.addCommittedGift({ identityAddress: id, name, parent: DUDECOIN, giftPrimaryAddress: `Rgift${name}`, commitmentTxid: `c-${name}`, now });
  return repo.markGiftAvailable({ identityAddress: id, registrationTxid: `r-${name}`, registeredHeight: 1371700, now });
};
const pairing = (repo, requestId, player, extra = {}) => repo.createPairing({
  requestId, player, visibility: 'private', delegate: D, requestHex: 'aa', walletUri: 'verus://1/x', createdAtMs: T0, expiresAtMs: T0 + 86_400_000, ...extra,
});

test('voorraad: committed → available → reserved → (verlopen) → reserved → claimed', () => {
  const repo = store();
  repo.addCommittedGift({ identityAddress: S1, name: 'arcbox1', parent: DUDECOIN, giftPrimaryAddress: 'Rgift1', commitmentTxid: 'c1', now: T0 });
  assert.equal(repo.reserveGift({ requestId: 'q1', untilMs: T0 + 10, now: T0 }), null, 'nog niets beschikbaar');
  repo.markGiftAvailable({ identityAddress: S1, registrationTxid: 'r1', registeredHeight: 1, now: T0 + 1 });
  addGift(repo, S2, 'arcbox2', T0 + 2);
  assert.deepEqual(repo.countGifts(), { available: 2 });
  const first = repo.reserveGift({ requestId: 'q1', untilMs: T0 + 100, now: T0 + 3 });
  assert.equal(first.identityAddress, S1, 'de oudste eerst');
  assert.equal(first.reservedRequestId, 'q1');
  assert.equal(repo.reserveGift({ requestId: 'q2', untilMs: T0 + 100, now: T0 + 4 }).identityAddress, S2);
  assert.equal(repo.reserveGift({ requestId: 'q3', untilMs: T0 + 100, now: T0 + 5 }), null, 'voorraad op');
  // Na de vervaltijd van q1 komt S1 terug en gaat hij naar q3.
  const again = repo.reserveGift({ requestId: 'q3', untilMs: T0 + 300, now: T0 + 100 });
  assert.equal(again.identityAddress, S1);
  assert.equal(again.reservedRequestId, 'q3');
  assert.equal(repo.releaseReservation({ requestId: 'q9', now: T0 + 150 }), null, 'onbekende reservering');
  assert.equal(repo.releaseReservation({ requestId: 'q3', now: T0 + 150 }).status, 'available', 'speler nam het cadeau niet');
  repo.reserveGift({ requestId: 'q4', untilMs: T0 + 300, now: T0 + 160 });
  const claimed = repo.markGiftClaimed({ identityAddress: S1, claimedBy: U, now: T0 + 200 });
  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.reservedRequestId, null);
  assert.throws(() => repo.markGiftClaimed({ identityAddress: S1, claimedBy: V, now: T0 + 201 }), conflict('GIFT_STATE_CONFLICT'));
  assert.throws(() => repo.retireGift({ identityAddress: S2, reason: '', now: T0 }), conflict('GIFT_REASON_REQUIRED'));
  assert.equal(repo.retireGift({ identityAddress: S2, reason: 'vorm klopt niet meer', now: T0 + 300 }).status, 'retired');
  assert.equal(repo.releaseExpiredReservations(T0 + 1_000), 0);
  assert.deepEqual(repo.countGifts(), { claimed: 1, retired: 1 });
  assert.throws(() => repo.markGiftAvailable({ identityAddress: 'iOnbekend', registrationTxid: 'r', registeredHeight: 1, now: T0 }), conflict('GIFT_NOT_FOUND'));
});

test('koppelingen: één open QR per speler, activeren, vervangen, stoppen', () => {
  const repo = store();
  addGift(repo, S1, 'arcbox1', T0);
  pairing(repo, 'q1', U, { giftIdentityAddress: S1 });
  pairing(repo, 'q2', U);
  assert.equal(repo.getPairing('q1').status, 'expired', 'een nieuwe QR laat de vorige vervallen');
  assert.equal(repo.openPairingForPlayer(U).requestId, 'q2');
  assert.throws(() => repo.activatePairing({ requestId: 'q1', responseHex: 'bb', storage: S1, channelAddress: 'zs1', channelIvk: 'ab', now: T0 + 1 }), conflict('PAIRING_NOT_OPEN'));
  assert.throws(() => repo.activatePairing({ requestId: 'q2', responseHex: 'bb', storage: S1, channelAddress: 'zs1', channelIvk: 'ab', now: T0 + 86_400_000 }), conflict('PAIRING_EXPIRED'));
  const active = repo.activatePairing({ requestId: 'q2', responseHex: 'bb', storage: S1, channelAddress: 'zs1', channelIvk: 'ab', now: T0 + 1 });
  assert.equal(active.status, 'active');
  assert.equal(active.storage, S1);
  assert.equal(active.channelIvk, 'ab');
  assert.equal(repo.activePairingForPlayer(U).requestId, 'q2');
  // Een andere speler kan dezelfde opslag-ID niet actief krijgen.
  pairing(repo, 'q3', V);
  assert.throws(() => repo.activatePairing({ requestId: 'q3', responseHex: 'cc', storage: S1, channelAddress: 'zs2', channelIvk: 'cd', now: T0 + 2 }), conflict('STORAGE_IN_USE'));
  // Dezelfde speler koppelt opnieuw: de vorige koppeling stopt ("replaced").
  pairing(repo, 'q4', U, { visibility: 'public' });
  repo.activatePairing({ requestId: 'q4', responseHex: 'dd', storage: S2, channelAddress: 'zs3', channelIvk: 'ef', now: T0 + 3 });
  assert.equal(repo.getPairing('q2').status, 'stopped');
  assert.equal(repo.getPairing('q2').stopReason, 'replaced');
  assert.deepEqual(repo.activePairings().map((p) => p.requestId), ['q4']);
  assert.throws(() => repo.stopPairing({ requestId: 'q4', reason: '', now: T0 + 4 }), conflict('PAIRING_REASON_REQUIRED'));
  assert.equal(repo.stopPairing({ requestId: 'q4', reason: 'player', now: T0 + 4 }).status, 'stopped');
  assert.throws(() => repo.stopPairing({ requestId: 'q4', reason: 'player', now: T0 + 5 }), conflict('PAIRING_NOT_ACTIVE'));
  // Weigeren en mislukken; open QR's vervallen.
  assert.equal(repo.rejectPairing({ requestId: 'q3', responseHex: 'ee', now: T0 + 6 }).status, 'rejected');
  pairing(repo, 'q5', V);
  assert.equal(repo.failPairing({ requestId: 'q5', reason: 'WRONG_USER', now: T0 + 7 }).failureReason, 'WRONG_USER');
  pairing(repo, 'q6', V);
  assert.equal(repo.expireOpenPairings(T0 + 86_400_000), 1);
  assert.equal(repo.getPairing('q6').status, 'expired');
});

test('schrijfacties: plannen, tekenen, uitzenden, bevestigen; een record hoogstens één keer', () => {
  const repo = store();
  pairing(repo, 'q1', U);
  repo.activatePairing({ requestId: 'q1', responseHex: 'bb', storage: S1, channelAddress: 'zs1', channelIvk: 'ab', now: T0 + 1 });
  const record = (kind, roundId = 'number-target:1.0.0:2026-12-23') => ({
    player: U, roundId, kind, storage: S1, requestId: 'q1', keyId: `i-${kind}`, visibility: 'private', recordSha256: kind === 'result' ? 'a'.repeat(64) : 'b'.repeat(64),
  });
  const key = { night: '2026-12-24', batch: 1, attempt: 1 };
  assert.throws(() => repo.planWrite({ ...key, delegate: D, records: [], now: T0 }), conflict('WRITE_EMPTY'));
  assert.equal(repo.planWrite({ ...key, delegate: D, records: [record('result'), record('attestation')], now: T0 }).status, 'planned');
  assert.equal(repo.writtenRecord(U, 'number-target:1.0.0:2026-12-23', 'result').status, 'pending');
  assert.throws(() => repo.planWrite({ night: '2026-12-24', batch: 2, attempt: 1, delegate: D, records: [record('result')], now: T0 }), conflict('RECORD_ALREADY_WRITTEN'));
  assert.throws(() => repo.markWriteSubmitted(key, { now: T0 }), conflict('WRITE_STATE_CONFLICT'));
  repo.markWriteSigned(key, { txid: 't1', signedHex: 'hex', expiryHeight: 1371720, feeSats: 3800, now: T0 + 1 });
  repo.markWriteSubmitted(key, { now: T0 + 2 });
  const confirmed = repo.confirmWrite(key, { confirmedHeight: 1371705, now: T0 + 3 });
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.feeSats, 3800);
  assert.deepEqual(repo.recordsOfWrite('2026-12-24', 1, 1).map((r) => [r.kind, r.status]), [['attestation', 'confirmed'], ['result', 'confirmed']]);
  assert.deepEqual(repo.writesForNight('2026-12-24').map((w) => w.status), ['confirmed']);
});

test('schrijfacties: vervallen of mislukt → de records mogen in een nieuwe poging', () => {
  const repo = store();
  pairing(repo, 'q1', U);
  repo.activatePairing({ requestId: 'q1', responseHex: 'bb', storage: S1, channelAddress: 'zs1', channelIvk: 'ab', now: T0 + 1 });
  const rec = { player: U, roundId: 'word-grid:1.0.0:2026-12-23', kind: 'result', storage: S1, requestId: 'q1', keyId: 'iK', visibility: 'public', recordSha256: 'c'.repeat(64) };
  const first = { night: '2026-12-24', batch: 1, attempt: 1 };
  repo.planWrite({ ...first, delegate: D, records: [rec], now: T0 });
  repo.markWriteSigned(first, { txid: 't1', signedHex: 'hex', expiryHeight: 10, feeSats: 1000, now: T0 + 1 });
  repo.markWriteSubmitted(first, { now: T0 + 2 });
  assert.equal(repo.expireWrite(first, { error: 'TX_EXPIRED', now: T0 + 3 }).status, 'expired');
  assert.equal(repo.writtenRecord(U, rec.roundId, 'result'), null, 'verworpen poging telt niet');
  const second = { night: '2026-12-24', batch: 1, attempt: 2 };
  repo.planWrite({ ...second, delegate: D, records: [rec], now: T0 + 4 });
  assert.throws(() => repo.failWrite(second, { error: '', now: T0 + 5 }), conflict('WRITE_REASON_REQUIRED'));
  assert.equal(repo.failWrite(second, { error: 'NOT_SIGNED', now: T0 + 5 }).status, 'failed');
  assert.equal(repo.writtenRecord(U, rec.roundId, 'result'), null);
  assert.deepEqual(repo.writesForNight('2026-12-24').map((w) => [w.attempt, w.status]), [[1, 'expired'], [2, 'failed']]);
  assert.throws(() => repo.confirmWrite(first, { confirmedHeight: 1, now: T0 + 6 }), conflict('WRITE_STATE_CONFLICT'));
});
