/**
 * V1 opslag-ID: de cadeausleutel van een opslag-ID uit de voorraad.
 *
 * Een cadeau in het koppelverzoek is een `SpendableKeyDetails` met 32 bytes entropie (BIP39,
 * niet versleuteld). Verus Mobile (v1.1.1-1) maakt daar de Engelse BIP39-zin van (24 woorden) en
 * leidt de sleutel af zoals een Agama/"Electrum"-seed (`agama-wallet-lib/keys.js` seedToWif met
 * iguana-bits; `keys.js` deriveElectrumKeypair):
 *
 *   privé  = SHA-256(zin), byte 0 &= 248, byte 31 &= 127, byte 31 |= 64
 *   adres  = base58check(60 ‖ RIPEMD-160(SHA-256(gecomprimeerde publieke sleutel)))
 *
 * Zdar doet hetzelfde (`setup-key.cjs` giftKey). Mobile zoekt daarna de ID's met dit adres als
 * primair adres (`getidentitieswithaddress`) en de munten op dit adres: die horen bij het cadeau.
 *
 * De entropie is een geheim: wie ze kent, kan de opslag-ID opeisen zolang de speler dat niet deed.
 * Ze staat alleen in een privébestand onder server/data/ en in de koppel-QR zelf.
 */
import { randomBytes } from 'node:crypto';

import { secp256k1 } from '@noble/curves/secp256k1';
import { ripemd160 } from '@noble/hashes/legacy';
import { sha256 } from '@noble/hashes/sha2';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import * as P from 'verus-typescript-primitives';

import { encodeBase58Check } from '../shared/vdxf-key.mjs';

import { check } from './config.mjs';

const R_ADDRESS_VERSION = 60;
const ENTROPY = /^[0-9a-f]{64}$/;

/** 32 willekeurige bytes als hex: één cadeau. */
export const newGiftEntropy = () => randomBytes(32).toString('hex');

/** De 24 woorden die Mobile uit de entropie maakt. @param {string} entropyHex */
export function giftMnemonic(entropyHex) {
  check(ENTROPY.test(entropyHex ?? ''), 'INVALID_GIFT_ENTROPY', 'Gift entropy must be 32 bytes of hex');
  return entropyToMnemonic(Uint8Array.from(Buffer.from(entropyHex, 'hex')), wordlist);
}

/**
 * Sleutel en R-adres van het cadeau, zoals Verus Mobile ze afleidt.
 * @param {string} entropyHex
 * @returns {{ privateKey: Uint8Array, publicKey: Uint8Array, address: string }}
 */
export function giftKeyFromEntropy(entropyHex) {
  const key = sha256(new TextEncoder().encode(giftMnemonic(entropyHex)));
  key[0] &= 248;
  key[31] &= 127;
  key[31] |= 64;
  const publicKey = secp256k1.getPublicKey(key, true);
  const address = encodeBase58Check(ripemd160(sha256(publicKey)), R_ADDRESS_VERSION);
  return { privateKey: key, publicKey, address };
}

/** Het cadeau zoals het in het koppelverzoek komt (`gift` van createAppAuthorizationRequest). @param {string} entropyHex */
export function giftSpendableKey(entropyHex) {
  check(ENTROPY.test(entropyHex ?? ''), 'INVALID_GIFT_ENTROPY', 'Gift entropy must be 32 bytes of hex');
  return new P.SpendableKeyDetails({
    data: Buffer.from(entropyHex, 'hex'),
    seedFormat: P.SpendableKeyDetails.SEED_FORMAT_BIP39,
    encryptionFormat: P.SpendableKeyDetails.ENCRYPTION_FORMAT_NONE,
  });
}
