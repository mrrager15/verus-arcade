/**
 * Tests voor de cadeausleutel: entropie → 24 woorden (BIP39) → sleutel → R-adres, zoals Verus Mobile.
 * Het adres wordt nagerekend met @bitgo/utxo-lib, de bibliotheek die Mobile zelf gebruikt.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';

import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import * as P from 'verus-typescript-primitives';

import { giftKeyFromEntropy, giftMnemonic, giftSpendableKey, newGiftEntropy } from './gift-key.mjs';

const require = createRequire(import.meta.url);
const utxo = require('@bitgo/utxo-lib');

test('cadeausleutel: BIP39-zin van 24 woorden, standaard testvector', () => {
  // BIP39-testvector (Trezor): 32 bytes nul → 23 × "abandon" + "art".
  assert.equal(giftMnemonic('00'.repeat(32)), `${'abandon '.repeat(23)}art`);
  const words = giftMnemonic(newGiftEntropy());
  assert.equal(words.split(' ').length, 24);
  assert.ok(validateMnemonic(words, wordlist));
  assert.throws(() => giftMnemonic('zz'.repeat(32)), { code: 'INVALID_GIFT_ENTROPY' });
  assert.throws(() => giftMnemonic('00'.repeat(16)), { code: 'INVALID_GIFT_ENTROPY' });
});

test('cadeausleutel: sha256 van de zin met iguana-bits; adres gelijk aan utxo-lib (Verus Mobile)', () => {
  const fixed = giftKeyFromEntropy('ab'.repeat(32));
  assert.equal(fixed.address, 'RHh1agK7rhBRWchJKcFJUdVMPVxJvwFHYa');
  assert.equal(fixed.privateKey[0] & 7, 0, 'onderste 3 bits van byte 0 op 0');
  assert.equal(fixed.privateKey[31] & 0xc0, 0x40, 'byte 31: hoogste bit 0, tweede bit 1');
  for (let i = 0; i < 25; i += 1) {
    const key = giftKeyFromEntropy(randomBytes(32).toString('hex'));
    const pair = utxo.ECPair.fromPrivateKeyBuffer(Buffer.from(key.privateKey), utxo.networks.verus);
    assert.equal(pair.getAddress(), key.address);
    assert.equal(pair.getPublicKeyBuffer().toString('hex'), Buffer.from(key.publicKey).toString('hex'));
  }
});

test('cadeau in het verzoek: SpendableKeyDetails met de entropie, BIP39, niet versleuteld', () => {
  const entropy = newGiftEntropy();
  const details = giftSpendableKey(entropy);
  const back = new P.SpendableKeyDetails();
  back.fromBuffer(details.toBuffer());
  assert.equal(Buffer.from(back.data).toString('hex'), entropy);
  assert.equal(back.seedFormat.toNumber?.() ?? Number(back.seedFormat), P.SpendableKeyDetails.SEED_FORMAT_BIP39.toNumber?.() ?? Number(P.SpendableKeyDetails.SEED_FORMAT_BIP39));
  assert.equal(back.encryptionFormat.toNumber?.() ?? Number(back.encryptionFormat), P.SpendableKeyDetails.ENCRYPTION_FORMAT_NONE.toNumber?.() ?? Number(P.SpendableKeyDetails.ENCRYPTION_FORMAT_NONE));
});
