/**
 * Tests voor V1 (afgeleid van de proef): de controle vóór het uitzenden van een sub-ID-registratie
 * onder dudecoin. Het voorbeeld is een echte registratie op VRSCTEST (behaveskull.dudecoin,
 * Zdar, blok 1356422), met de uitvoer van de reservering erbij. Die heeft intrekken en
 * herstellen bij zichzelf: precies de vorm van de speler U.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { DUDECOIN_ID } from './config.mjs';
import { giftKeyFromEntropy } from './gift-key.mjs';
import { checkRegistrationPreconditions, checkSubIdRegistration, expectedSelfOwnedIdentity, registrationIdentity, subIdAddress } from './registration.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/dudecoin-subid-registration.json', import.meta.url), 'utf8'));
const expected = () => expectedSelfOwnedIdentity({ name: fixture.expected.name, primary: fixture.expected.primaryaddresses[0] });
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
  // Een cadeau-ID uit de voorraad: primair de cadeausleutel, intrekken en herstellen bij zichzelf.
  const gift = giftKeyFromEntropy('ab'.repeat(32));
  const exp = expectedSelfOwnedIdentity({ name: 'arcbox1', primary: gift.address });
  assert.deepEqual(registrationIdentity(exp), {
    name: 'arcbox1', parent: DUDECOIN_ID, primaryaddresses: [gift.address], minimumsignatures: 1,
    revocationauthority: subIdAddress('arcbox1'), recoveryauthority: subIdAddress('arcbox1'),
  });
  assert.throws(() => expectedSelfOwnedIdentity({ name: 'Arc Box', primary: gift.address }), { code: 'INVALID_NAME' });
  const currency = { currencyid: DUDECOIN_ID, systemid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', idregistrationfees: 0, idreferrallevels: 0, options: 32 };
  assert.deepEqual(checkRegistrationPreconditions({ currency, existing: null, fundsSats: 249e8 }), { ok: true });
  assert.throws(() => checkRegistrationPreconditions({ currency, existing: { identity: {} }, fundsSats: 249e8 }), { code: 'NAME_TAKEN' });
  assert.throws(() => checkRegistrationPreconditions({ currency: { ...currency, idregistrationfees: 1 }, existing: null, fundsSats: 249e8 }), { code: 'PARENT_FEES' });
  assert.throws(() => checkRegistrationPreconditions({ currency: { ...currency, options: 34 }, existing: null, fundsSats: 249e8 }), { code: 'PARENT_CLOSED' });
  assert.throws(() => checkRegistrationPreconditions({ currency, existing: null, fundsSats: 1_000_000 }), { code: 'NO_FUNDS' });
});

const SIMON_WALLET = 'RPF3kWdJ5LW2B9v4nddcTRiRfv6ZvudmVs';

test('ID die zichzelf bezit (cadeau of speler): i-adres zoals de daemon, intrekken en herstellen bij zichzelf', () => {
  assert.equal(subIdAddress('behaveskull'), fixture.expected.identityaddress, 'zelfde afleiding als de daemon');
  assert.equal(fixture.expected.authority, fixture.expected.identityaddress, 'het voorbeeld heeft zichzelf als autoriteit');
  const u = expectedSelfOwnedIdentity({ name: 'arcspeler', primary: SIMON_WALLET });
  assert.equal(u.identityaddress, 'iMogC8G57T6dtmBYUi2WTBchnWw26Jhsjp');
  assert.deepEqual(registrationIdentity(u), {
    name: 'arcspeler', parent: DUDECOIN_ID, primaryaddresses: [SIMON_WALLET], minimumsignatures: 1,
    revocationauthority: u.identityaddress, recoveryauthority: u.identityaddress,
  });
  assert.throws(() => expectedSelfOwnedIdentity({ name: 'arcspeler', primary: 'RPF3kWdJ5LW2B9v4nddcTRiRfv6ZvudmVt' }), { code: 'INVALID_PRIMARY' }, 'foute controlesom');
  assert.throws(() => expectedSelfOwnedIdentity({ name: 'arcspeler', primary: u.identityaddress }), { code: 'INVALID_PRIMARY' }, 'een i-adres is geen primair adres');
  assert.throws(() => expectedSelfOwnedIdentity({ name: 'Arc Speler', primary: SIMON_WALLET }), { code: 'INVALID_NAME' });
});

test('zelf-eigen ID: de registratie moet bij zichzelf blijven en bij de juiste naam horen', () => {
  const refuse = (mutate, pattern) => {
    const i = input();
    mutate(i);
    assert.throws(() => checkSubIdRegistration(i), (e) => e.code === 'REGISTRATION_CHECK_FAILED' && pattern.test(e.message), pattern.toString());
  };
  const id = (i) => i.decoded.vout.find((o) => o.scriptPubKey.identityprimary).scriptPubKey.identityprimary;
  refuse((i) => { id(i).recoveryauthority = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp'; }, /recoveryauthority/);
  refuse((i) => { id(i).identityaddress = 'iMogC8G57T6dtmBYUi2WTBchnWw26Jhsjp'; }, /Identity address/);
  refuse((i) => { i.expected = expectedSelfOwnedIdentity({ name: 'arcspeler', primary: fixture.expected.primaryaddresses[0] }); }, /Identity name/);
  refuse((i) => { id(i).privateaddress = 'zs1x'; }, /private address/);
});
