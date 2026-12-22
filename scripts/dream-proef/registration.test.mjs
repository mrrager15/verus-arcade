/**
 * Tests voor stap 6 van de proef: de controle vóór het uitzenden van een sub-ID-registratie
 * onder dudecoin. Het voorbeeld is een echte registratie op VRSCTEST (behaveskull.dudecoin,
 * Zdar, blok 1356422), met de uitvoer van de reservering erbij.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { DUDECOIN_ID } from './config.mjs';
import { checkRegistrationPreconditions, checkSubIdRegistration, expectedStorageIdentity, registrationIdentity } from './registration.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/dudecoin-subid-registration.json', import.meta.url), 'utf8'));
const expected = () => expectedStorageIdentity({
  name: fixture.expected.name, identityAddress: fixture.expected.identityaddress,
  playerPrimary: fixture.expected.primaryaddresses[0], playerId: fixture.expected.authority,
});
const input = (changes = {}) => ({
  decoded: structuredClone(fixture.decoded), prevouts: structuredClone(fixture.prevouts), expected: expected(),
  fundsAddress: fixture.fundsAddress, commitmentTxid: fixture.commitmentTxid, ...changes,
});

test('de echte registratie onder dudecoin past (kosten 0,02)', () => {
  const result = checkSubIdRegistration(input());
  assert.equal(result.costSats, 2_000_000);
  assert.equal(result.identityAddress, fixture.expected.identityaddress);
});

test('registratie: elke afwijking wordt geweigerd', () => {
  const refuse = (mutate, pattern) => {
    const i = input();
    mutate(i);
    assert.throws(() => checkSubIdRegistration(i), (e) => e.code === 'REGISTRATION_CHECK_FAILED' && pattern.test(e.message), pattern.toString());
  };
  const id = (i) => i.decoded.vout.find((o) => o.scriptPubKey.identityprimary).scriptPubKey.identityprimary;
  refuse((i) => { id(i).primaryaddresses = ['RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ']; }, /Primary addresses/);
  refuse((i) => { id(i).minimumsignatures = 2; }, /minimumsignatures/);
  refuse((i) => { id(i).revocationauthority = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp'; }, /revocationauthority/);
  refuse((i) => { id(i).parent = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq'; }, /parent/);
  refuse((i) => { id(i).contentmultimap = { i5m7tdxizT2PWqLakjjdwsnMAoUqFQXEj7: ['00'] }; }, /start empty/);
  refuse((i) => { i.decoded.vout.find((o) => o.scriptPubKey.identityreservation).scriptPubKey.identityreservation.referral = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp'; }, /referral/);
  refuse((i) => { i.decoded.vout.find((o) => o.scriptPubKey.reserveoutput).value = 1; }, /fee output must be zero/);
  refuse((i) => { i.decoded.vout.push({ n: 4, value: 0.01, scriptPubKey: { type: 'pubkeyhash', addresses: ['RTtW1iEGW13WMdzGYQ8tGCTRCTF2AnsFNh'] } }); }, /Unexpected output/);
  refuse((i) => { i.prevouts[1].addresses = ['RTtW1iEGW13WMdzGYQ8tGCTRCTF2AnsFNh']; }, /not from the funds address/);
  refuse((i) => { i.commitmentTxid = '00'.repeat(32); }, /name commitment exactly once/);
  refuse((i) => { i.maxCostSats = 1_000_000; }, /would cost/);
});

test('registratie: identiteit voor registeridentity en voorwaarden vooraf', () => {
  const exp = expectedStorageIdentity({ name: 'arcproef1', playerPrimary: 'RGdVo4cBqYP4ecB5UbtmFdnJa5DTpjxLgG', playerId: 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g' });
  assert.deepEqual(registrationIdentity(exp), {
    name: 'arcproef1', parent: DUDECOIN_ID, primaryaddresses: ['RGdVo4cBqYP4ecB5UbtmFdnJa5DTpjxLgG'], minimumsignatures: 1,
    revocationauthority: 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g', recoveryauthority: 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g',
  });
  assert.throws(() => expectedStorageIdentity({ name: 'Arc Proef', playerPrimary: 'RGdVo4cBqYP4ecB5UbtmFdnJa5DTpjxLgG', playerId: 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g' }), { code: 'INVALID_NAME' });
  const currency = { currencyid: DUDECOIN_ID, systemid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', idregistrationfees: 0, idreferrallevels: 0, options: 32 };
  assert.deepEqual(checkRegistrationPreconditions({ currency, existing: null, fundsSats: 249e8 }), { ok: true });
  assert.throws(() => checkRegistrationPreconditions({ currency, existing: { identity: {} }, fundsSats: 249e8 }), { code: 'NAME_TAKEN' });
  assert.throws(() => checkRegistrationPreconditions({ currency: { ...currency, idregistrationfees: 1 }, existing: null, fundsSats: 249e8 }), { code: 'PARENT_FEES' });
  assert.throws(() => checkRegistrationPreconditions({ currency: { ...currency, options: 34 }, existing: null, fundsSats: 249e8 }), { code: 'PARENT_CLOSED' });
  assert.throws(() => checkRegistrationPreconditions({ currency, existing: null, fundsSats: 1_000_000 }), { code: 'NO_FUNDS' });
});
