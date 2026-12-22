import assert from 'node:assert/strict';
import test from 'node:test';

import {
  aggregateUpgrades, basketMoved, combine, isUpgradeActive, parseUpgradeDescriptor, readVarInt,
  switchVerdict, versionString,
} from './defi-check.mjs';

// Echte waarden uit de oracle, gelezen op 22 dec 2026.
const TESTNET_DISABLEDEFI = '018787a1035a9bd4179a3e0538ba9f90be7f231b69b0b588bac7b83800';
const MAINNET_DISABLEDEFI = '018787a1025a9bd4179a3e0538ba9f90be7f231b69b0b588ba80fd8a5b00';
const MAINNET_OTHER = '01878aff00fd7c63eac48e4e62ce28414f5d74ce88f6fbe0bc8188de5000';
// hash160result van getvdxfid "vrsc::system.upgradedata.disabledefi"
const DISABLEDEFI_ID = 'ba88b5b0691b237fbe909fba38053e9a17d49b5a';

test('VARINT zoals de daemon', () => {
  assert.deepEqual(readVarInt(Uint8Array.from([0x00]), 0), { value: 0, next: 1 });
  assert.deepEqual(readVarInt(Uint8Array.from([0x7f]), 0), { value: 127, next: 1 });
  assert.deepEqual(readVarInt(Uint8Array.from([0x80, 0x00]), 0), { value: 128, next: 2 });
  assert.equal(readVarInt(Uint8Array.from([0xc7, 0xb8, 0x38]), 0).value, 1_187_000);
  assert.equal(readVarInt(Uint8Array.from([0x80, 0xfd, 0x8a, 0x5b]), 0).value, 4_163_035);
  assert.throws(() => readVarInt(Uint8Array.from([0x80]), 0));
});

test('versie zoals VersionString', () => {
  assert.equal(versionString(0x01030000), 'v1.3.0');
  assert.equal(versionString(0x01021103), 'v1.2.17-3');
});

test('descriptors uit testnet en mainnet', () => {
  const t = parseUpgradeDescriptor(TESTNET_DISABLEDEFI);
  assert.ok(t);
  assert.equal(t.valid, true);
  assert.equal(t.upgradeId, DISABLEDEFI_ID);
  assert.equal(t.blockHeight, 1_187_000);
  assert.equal(t.targetTime, 0);
  assert.equal(versionString(t.minDaemonVersion), 'v1.2.17-3');

  const m = parseUpgradeDescriptor(MAINNET_DISABLEDEFI);
  assert.ok(m);
  assert.equal(m.upgradeId, DISABLEDEFI_ID);
  assert.equal(m.blockHeight, 4_163_035);
  assert.equal(versionString(m.minDaemonVersion), 'v1.2.17-2');

  assert.equal(parseUpgradeDescriptor('zz'), null);
  assert.equal(parseUpgradeDescriptor('01'), null);
});

test('optelsom: laatste geldige waarde wint, ongeldige wist niets', () => {
  const later = parseUpgradeDescriptor(MAINNET_DISABLEDEFI);
  assert.ok(later);
  // Zelfde upgrade, hoogte 0 en tijd 0: ongeldig, de node slaat ze over.
  const zero = MAINNET_DISABLEDEFI.slice(0, -10) + '0000';
  assert.equal(parseUpgradeDescriptor(zero)?.valid, false);

  const agg = aggregateUpgrades([TESTNET_DISABLEDEFI, MAINNET_DISABLEDEFI, MAINNET_OTHER, zero, 'zz']);
  assert.equal(agg.size, 2);
  assert.equal(agg.get(DISABLEDEFI_ID)?.blockHeight, 4_163_035);
});

test('schakelaar: aanwezig = dicht, ongeacht de hoogte in de waarde', () => {
  assert.equal(switchVerdict(aggregateUpgrades([MAINNET_DISABLEDEFI]), DISABLEDEFI_ID).state, 'dicht');
  // Een latere hoogte heropent niets: de node telt alleen of de waarde er staat.
  const far = MAINNET_DISABLEDEFI.slice(0, -10) + 'ffffff7f00';
  assert.equal(parseUpgradeDescriptor(far)?.valid, true);
  assert.equal(switchVerdict(aggregateUpgrades([MAINNET_DISABLEDEFI, far]), DISABLEDEFI_ID).state, 'dicht');
  assert.equal(switchVerdict(aggregateUpgrades([MAINNET_OTHER]), DISABLEDEFI_ID).state, 'open');
  assert.equal(switchVerdict(new Map(), DISABLEDEFI_ID).state, 'open');

  const d = parseUpgradeDescriptor(MAINNET_DISABLEDEFI);
  assert.ok(d);
  assert.equal(isUpgradeActive({ ...d, blockHeight: 0, targetTime: 100 }, 1, 100), true);
  assert.equal(isUpgradeActive({ ...d, blockHeight: 0, targetTime: 100 }, 1, 99), false);
});

test('basket-beweging', () => {
  /** @param {number} supply @param {number} reserves */
  const s = (supply, reserves) => ({ height: 1, currencystate: { supply, reservecurrencies: [{ currencyid: 'i1', reserves }] } });
  assert.equal(basketMoved([s(10, 5), s(10, 5), s(10, 5)]), false);
  assert.equal(basketMoved([s(10, 5), s(11, 5)]), true);
  assert.equal(basketMoved([s(10, 5), s(10, 6)]), true);
  assert.equal(basketMoved([]), false);
});

test('schakelaar en praktijk samen', () => {
  assert.equal(combine('dicht', false).verdict, 'dicht');
  assert.equal(combine('dicht', null).verdict, 'dicht');
  assert.equal(combine('dicht', true).verdict, 'onzeker');
  assert.equal(combine('open', true).verdict, 'open');
  assert.equal(combine('open', false).verdict, 'open');
});
