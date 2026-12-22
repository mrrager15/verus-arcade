/**
 * Tests voor V1: de vormcontrole van de gebundelde schrijfactie. Het voorbeeld
 * (fixtures/bundled-write.json) is een echte transactie die de SDK van Mobile bouwde en de eigen
 * daemon tekende in de droge run van de proef, met stand-ins voor twee opslag-ID's en de betaler;
 * nooit uitgezonden, handtekeningen en scripts verwijderd.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { DATA_DESCRIPTOR_KEY, bytesToHex } from '../shared/verus-decrypt.mjs';

import { checkBundledUpdate, fundingUtxos } from './writer.mjs';
import { DELEGATE } from './test-fixtures.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/bundled-write.json', import.meta.url), 'utf8'));
const hex = (value) => Uint8Array.from(Buffer.from(value, 'hex'));
const publicValue = (bytes) => ({ [DATA_DESCRIPTOR_KEY]: { version: 1, flags: 0, objectdata: bytesToHex(bytes) } });
// V1: per opslag-ID een lijst records (één waarde per key); het voorbeeld heeft er één per ID.
const expected = () => fixture.expected.map((e) => ({
  id: e.id, current: e.current, outpoint: e.outpoint,
  ...(e.channelIvkHex ? { channelIvk: hex(e.channelIvkHex) } : {}),
  records: [{ keyId: e.keyId, ...(e.publicBytesHex ? { publicBytes: hex(e.publicBytesHex) } : {}), ...(e.privateBytesHex ? { privateBytes: hex(e.privateBytesHex) } : {}) }],
}));
const input = (changes = {}) => ({ decoded: structuredClone(fixture.decoded), prevouts: structuredClone(fixture.prevouts), expected: expected(), payer: fixture.payer, ...changes });
const privateEntry = (i) => i.expected.find((e) => e.records[0].privateBytes);
const publicEntry = (i) => i.expected.find((e) => e.records[0].publicBytes);
const outputOf = (i, id) => i.decoded.vout.find((o) => o.scriptPubKey.identityprimary?.identityaddress === id).scriptPubKey.identityprimary;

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
  refuse((i) => { i.payer = DELEGATE; }, /not only from/);
  refuse((i) => { i.decoded.vout.push({ n: 9, value: 0.001, scriptPubKey: { type: 'pubkeyhash', addresses: ['RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ'] } }); }, /not to/);
  refuse((i) => { change(i).value -= 0.02; }, /fee would be/);
  refuse((i) => { identityOut(i, 0).primaryaddresses = ['RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ']; }, /primaryaddresses would change/);
  refuse((i) => { identityOut(i, 1).revocationauthority = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp'; }, /revocationauthority would change/);
  refuse((i) => { identityOut(i, 0).contentmultimap.i5m7tdxizT2PWqLakjjdwsnMAoUqFQXEj7 = []; }, /content keys/);
  refuse((i) => {
    const s1 = privateEntry(i);
    outputOf(i, s1.id).contentmultimap[s1.records[0].keyId] = [publicValue(s1.records[0].privateBytes)];
  }, /must be encrypted/);
  refuse((i) => {
    const s1 = privateEntry(i);
    outputOf(i, s1.id).contentmultimap[s1.records[0].keyId][0][DATA_DESCRIPTOR_KEY].ivk = bytesToHex(s1.channelIvk);
  }, /carries a decryption key/);
  refuse((i) => { publicEntry(i).records[0].publicBytes = new TextEncoder().encode('{}'); }, /public record differs/);
  // V1: meerdere records per opslag-ID; een ontbrekende of extra key wordt geweigerd.
  refuse((i) => { publicEntry(i).records.push({ keyId: 'i5m7tdxizT2PWqLakjjdwsnMAoUqFQXEj7', publicBytes: new Uint8Array([1]) }); }, /content keys/);
  refuse((i) => {
    const s2 = publicEntry(i);
    const values = outputOf(i, s2.id).contentmultimap[s2.records[0].keyId];
    values.push(values[0]);
  }, /exactly one value/);
  refuse((i) => { i.expected[0].outpoint = { txid: '00'.repeat(32), vout: 0 }; }, /not the current definition/);
  refuse((i) => { i.decoded.vout = i.decoded.vout.filter((o) => o.scriptPubKey.identityprimary?.identityaddress !== i.expected[1].id); }, /is not written/);
  refuse((i) => { i.decoded.vout.find((o) => o.scriptPubKey.identityprimary).value = 0.001; }, /carries coins/);
  refuse((i) => { const p = i.prevouts.find((x) => !x.identityprimary); p.addresses = ['RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ']; }, /not only from/);
  refuse((i) => { i.expected = i.expected.slice(0, 1); }, /not a storage identity of this write/);
});

test('gebundelde schrijfactie: meerdere records per opslag-ID (resultaat en attestatie)', () => {
  const i = input();
  const s2 = publicEntry(i);
  const extra = { keyId: 'iEuNeBozij6ZkEYeDaz7w5BCYAU5r714cA', publicBytes: new TextEncoder().encode('{"tweede":"record"}') };
  s2.records.push(extra);
  outputOf(i, s2.id).contentmultimap[extra.keyId] = [publicValue(extra.publicBytes)];
  assert.equal(checkBundledUpdate(i).identities.length, 2);
});
