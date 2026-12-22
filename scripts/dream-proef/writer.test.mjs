/**
 * Tests voor stap 5 van de proef: het proefrecord en de vormcontrole van de gebundelde
 * schrijfactie. Het voorbeeld (fixtures/bundled-write.json) is een echte transactie die de
 * SDK van Mobile bouwde en de eigen daemon tekende in de droge run, met stand-ins voor S1, S2
 * en de betaler; nooit uitgezonden, handtekeningen en scripts verwijderd.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { DATA_DESCRIPTOR_KEY } from '../../shared/verus-decrypt.mjs';

import { replyKeyFromSecret } from './channel-crypto.mjs';
import { DELEGATE_ID } from './config.mjs';
import { buildProefRecords, privateValue, proefKeyId, proefKeyName, publicValue, readProefValue } from './record.mjs';
import { checkBundledUpdate, fundingUtxos } from './writer.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/bundled-write.json', import.meta.url), 'utf8'));
const hex = (value) => Uint8Array.from(Buffer.from(value, 'hex'));
const expected = () => fixture.expected.map((e) => ({
  ...e,
  ...(e.publicBytesHex ? { publicBytes: hex(e.publicBytesHex) } : {}),
  ...(e.privateBytesHex ? { privateBytes: hex(e.privateBytesHex), channelIvk: hex(e.channelIvkHex) } : {}),
}));
const input = (changes = {}) => ({ decoded: structuredClone(fixture.decoded), prevouts: structuredClone(fixture.prevouts), expected: expected(), payer: fixture.payer, ...changes });
const PLAYER = 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g';
const fakeSign = async () => Buffer.alloc(65, 3).toString('base64');

test('proefrecord: openbaar zonder waarden en zouten, privé met; key per dag in de namespace van Arcade@', async () => {
  const built = await buildProefRecords({ day: '2026-12-23', player: PLAYER, signRoot: fakeSign });
  assert.equal(built.publicRecord.writer, DELEGATE_ID);
  assert.equal(built.publicRecord.attestation.signedBy, DELEGATE_ID);
  assert.equal(built.publicRecord.attestation.values, undefined);
  assert.equal(built.privateRecord.attestation.values.player, PLAYER);
  assert.ok(built.privateRecord.attestation.descriptor.datadescriptors.length > 0, 'zouten zitten in het privé-record');
  assert.equal(proefKeyName('2026-12-23'), 'arcade.dream.proef.2026-12-23');
  assert.equal(proefKeyId('2026-12-22'), 'i8BZDnGq1pXPq2dqX7ys5BheAaaDPFx4N3');
  assert.notEqual(proefKeyId('2026-12-23'), proefKeyId('2026-12-22'));
  assert.throws(() => proefKeyName('23-12-2026'), { code: 'INVALID_DAY' });
  // Openbaar leest iedereen; privé alleen met de sleutel van het kanaal.
  const channel = replyKeyFromSecret('ab'.repeat(32));
  assert.deepEqual(readProefValue(publicValue(built.publicBytes)).record, built.publicRecord);
  const secret = privateValue(channel.address, built.privateBytes);
  assert.throws(() => readProefValue(secret), { code: 'NEEDS_KEY' });
  assert.deepEqual(readProefValue(secret, { ivk: channel.ivk }).record, built.privateRecord);
  assert.throws(() => readProefValue(secret, { ivk: replyKeyFromSecret('cd'.repeat(32)).ivk }));
  // Geen ander JSON-record of niet-canonieke JSON.
  assert.throws(() => readProefValue(publicValue(new TextEncoder().encode('{"schema":"x"}'))), { code: 'INVALID_RECORD' });
  assert.throws(() => readProefValue(publicValue(new TextEncoder().encode(`${new TextDecoder().decode(built.publicBytes)} `))), { code: 'INVALID_RECORD' });
});

test('betaler: alleen gewone, besteedbare VRSCTEST van dat ene adres', () => {
  const payer = 'iE7rc89WmMJ6XhMpMXxUhrsxVW5ApeSkky';
  const utxos = [
    { address: payer, isspendable: 0, satoshis: 0, addresses: [payer, 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp'] }, // ID-definitie
    { address: payer, isspendable: 1, satoshis: 50_000_000, currencyvalues: { iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq: 0.5 } },
    { address: payer, isspendable: 1, satoshis: 1, currencyvalues: { iFhnaURhtBLFdtGcTwi5GHxpoSpqjKfWmP: 3 } }, // andere currency
    { address: 'RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ', isspendable: 1, satoshis: 10 },
  ];
  assert.deepEqual(fundingUtxos(utxos, payer), [utxos[1]]);
});

test('gebundelde schrijfactie uit de droge run: twee opslag-ID\'s, één transactie, fee onder 0,01', () => {
  const result = checkBundledUpdate(input());
  assert.equal(result.identities.length, 2);
  assert.ok(result.feeSats > 0 && result.feeSats <= 1_000_000, `fee ${result.feeSats}`);
  assert.equal(result.txid, fixture.decoded.txid);
});

test('gebundelde schrijfactie: elke afwijking wordt geweigerd', () => {
  const refuse = (mutate, pattern) => {
    const i = input();
    mutate(i);
    assert.throws(() => checkBundledUpdate(i), (error) => error.code === 'WRITE_CHECK_FAILED' && pattern.test(error.message), pattern.toString());
  };
  const identityOut = (i, n) => i.decoded.vout.filter((o) => o.scriptPubKey.identityprimary)[n].scriptPubKey.identityprimary;
  const change = (i) => i.decoded.vout.find((o) => !o.scriptPubKey.identityprimary);
  refuse((i) => { i.payer = DELEGATE_ID; }, /not only from/);
  refuse((i) => { i.decoded.vout.push({ n: 9, value: 0.001, scriptPubKey: { type: 'pubkeyhash', addresses: ['RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ'] } }); }, /not to/);
  refuse((i) => { change(i).value -= 0.02; }, /fee would be/);
  refuse((i) => { identityOut(i, 0).primaryaddresses = ['RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ']; }, /primaryaddresses would change/);
  refuse((i) => { identityOut(i, 1).revocationauthority = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp'; }, /revocationauthority would change/);
  refuse((i) => { identityOut(i, 0).contentmultimap.i5m7tdxizT2PWqLakjjdwsnMAoUqFQXEj7 = []; }, /content keys/);
  refuse((i) => {
    const s1 = i.expected.find((e) => e.privateBytes);
    const out = i.decoded.vout.find((o) => o.scriptPubKey.identityprimary?.identityaddress === s1.id).scriptPubKey.identityprimary;
    out.contentmultimap[s1.keyId] = [publicValue(s1.privateBytes)];
  }, /must be encrypted/);
  refuse((i) => {
    const s1 = i.expected.find((e) => e.privateBytes);
    const out = i.decoded.vout.find((o) => o.scriptPubKey.identityprimary?.identityaddress === s1.id).scriptPubKey.identityprimary;
    out.contentmultimap[s1.keyId][0][DATA_DESCRIPTOR_KEY].ivk = s1.channelIvkHex;
  }, /carries a decryption key/);
  refuse((i) => { i.expected.find((e) => e.publicBytes).publicBytes = new TextEncoder().encode('{}'); }, /public record differs/);
  refuse((i) => { i.expected[0].outpoint = { txid: '00'.repeat(32), vout: 0 }; }, /not the current definition/);
  refuse((i) => { i.decoded.vout = i.decoded.vout.filter((o) => o.scriptPubKey.identityprimary?.identityaddress !== i.expected[1].id); }, /is not written/);
  refuse((i) => { i.decoded.vout.find((o) => o.scriptPubKey.identityprimary).value = 0.001; }, /carries coins/);
  refuse((i) => { const p = i.prevouts.find((x) => !x.identityprimary); p.addresses = ['RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ']; }, /not only from/);
  refuse((i) => { i.expected = i.expected.slice(0, 1); }, /not a storage identity of this write/);
});
