/**
 * V1 opslag-ID: de antwoord-sleutel en versleutelen naar een adres. Afgeleid van de proef
 * (scripts/dream-proef/channel-crypto.mjs, 22 dec 2026); de afleiding is dezelfde.
 *
 * 1. Antwoord-sleutel: Verus Mobile versleutelt zijn antwoord naar een Sapling-adres dat
 *    wij in het verzoek zetten (`encryptResponseToAddress`). Wij leiden dat adres en de
 *    bijhorende `ivk` af uit één geheim van 32 bytes (alleen onder server/data/), zoals
 *    shared/round-key.mjs dat doet met de salt van een ronde (andere personalisaties, zodat
 *    een ronde-sleutel en een antwoord-sleutel nooit samenvallen). Er hoort geen spending
 *    key bij: er kan nooit geld naartoe, en D heeft er geen privé-adres op de chain voor nodig.
 *
 *      ivk         = BLAKE2b-256(geheim, "ArcadeDreamIvkV1"), hoogste 5 bits op 0
 *      diversifier = BLAKE2b-88(geheim ‖ teller, "ArcadeDreamDivV1"), eerste geldige
 *      adres       = bech32("zs", diversifier ‖ [ivk]·DiversifyHash(diversifier))
 *
 * 2. Versleutelen naar een adres (een privé-record in een opslag-ID, zonder leessleutel), zoals de
 *    daemon (`encrypttoaddress`) en Verus Mobile dat doen:
 *      esk willekeurig · epk = [esk]·g_d · sleutel = BLAKE2b-256([8·esk]·pk_d ‖ epk, "Zcash_SaplingKDF")
 *      klare tekst = VDXF-verpakte DataDescriptor · ChaCha20-Poly1305 (nonce 0, geen AAD)
 *    Resultaat: een DataDescriptor met flags 5 (versleuteld + epk), zonder ivk.
 *    Lezen gebeurt met shared/verus-decrypt.mjs, dezelfde code als de verifier.
 */
import { randomBytes } from 'node:crypto';

import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { jubjub } from '@noble/curves/jubjub';
import { jubjub_groupHash } from '@noble/curves/misc';
import { blake2b } from '@noble/hashes/blake2b';

import { parseSaplingAddress, saplingAddress } from '../shared/round-key.mjs';
import {
  DATA_DESCRIPTOR_KEY, DATA_DESCRIPTOR_KEY_HEX, FLAG_ENCRYPTED, FLAG_EPK, bytesToHex, hexToBytes, openSealed,
  parseDataDescriptor, symmetricKey, unwrapVdxf,
} from '../shared/verus-decrypt.mjs';

import { DreamError, check } from './config.mjs';

const text = (/** @type {string} */ value) => new TextEncoder().encode(value);
const IVK_PERSONALIZATION = text('ArcadeDreamIvkV1');
const DIVERSIFIER_PERSONALIZATION = text('ArcadeDreamDivV1');
const DIVERSIFY_PERSONALIZATION = text('Zcash_gd');
const KDF_PERSONALIZATION = text('Zcash_SaplingKDF');
const ZERO_NONCE = new Uint8Array(12);
const HEX64 = /^[0-9a-f]{64}$/;

/** @param {Uint8Array} bytes */
function littleEndian(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

/**
 * Antwoord-sleutel uit het geheim (64 hex-tekens).
 * @param {string} secretHex
 * @returns {{ address: string, ivkHex: string, ivk: Uint8Array }}
 */
export function replyKeyFromSecret(secretHex) {
  check(typeof secretHex === 'string' && HEX64.test(secretHex), 'INVALID_SECRET', 'The reply secret must be 64 hex characters');
  const secret = hexToBytes(secretHex);
  const ivk = blake2b(secret, { dkLen: 32, personalization: IVK_PERSONALIZATION });
  ivk[31] &= 0x07;
  const scalar = littleEndian(ivk);
  check(scalar !== 0n, 'INVALID_SECRET', 'Reply key is zero');
  for (let counter = 0; counter < 256; counter++) {
    const diversifier = blake2b(Uint8Array.of(...secret, counter), { dkLen: 11, personalization: DIVERSIFIER_PERSONALIZATION });
    let gd;
    try { gd = jubjub_groupHash(diversifier, DIVERSIFY_PERSONALIZATION); } catch { continue; }
    const pkd = gd.multiply(scalar).toRawBytes();
    return { address: saplingAddress(diversifier, pkd), ivkHex: bytesToHex(ivk), ivk };
  }
  throw new DreamError('INVALID_SECRET', 'No valid diversifier for this secret');
}

/** Een nieuw geheim van 32 bytes (hex). */
export const newSecretHex = () => randomBytes(32).toString('hex');

/** Willekeurige scalar < orde van de Jubjub-subgroep, niet nul. */
function randomScalar() {
  for (let attempt = 0; attempt < 256; attempt++) {
    const bytes = new Uint8Array(randomBytes(32));
    bytes[31] &= 0x0f;
    const n = littleEndian(bytes);
    if (n !== 0n && n < jubjub.CURVE.n) return n;
  }
  throw new DreamError('RANDOM', 'Could not draw a scalar');
}

/** compactsize zoals Bitcoin/Verus het schrijft. @param {number} n */
function compactSize(n) {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  check(n <= 0xffffffff, 'TOO_LARGE', 'Value too large');
  return Uint8Array.of(0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
}

/** @param {Uint8Array[]} parts */
function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

/**
 * Een klare DataDescriptor (versie 1, flags 0) met `objectdata`, verpakt als VDXF-object
 * met de DataDescriptor-key: precies wat Mobile en de daemon versleutelen.
 * @param {Uint8Array} objectdata
 */
export function wrapPlainDescriptor(objectdata) {
  const descriptor = concat([Uint8Array.of(1, 0), compactSize(objectdata.length), objectdata]);
  return concat([hexToBytes(DATA_DESCRIPTOR_KEY_HEX), Uint8Array.of(1), compactSize(descriptor.length), descriptor]);
}

/**
 * Versleutelt `objectdata` naar een Sapling-adres. Geeft de JSON-vorm voor een contentmultimap
 * (`{ <DataDescriptorKey>: { version, flags: 5, epk, objectdata } }`), zonder ivk.
 * @param {string} address @param {Uint8Array} objectdata
 */
export function encryptToAddress(address, objectdata) {
  const { diversifier, pkd } = parseSaplingAddress(address);
  const gd = jubjub_groupHash(diversifier, DIVERSIFY_PERSONALIZATION);
  const recipient = jubjub.ExtendedPoint.fromHex(pkd);
  check(!recipient.isSmallOrder() && recipient.isTorsionFree(), 'INVALID_ADDRESS', 'The address has an invalid public key');
  const esk = randomScalar();
  const epk = gd.multiply(esk).toRawBytes();
  const shared = recipient.multiply(esk).multiply(8n).toRawBytes();
  const key = blake2b(concat([shared, epk]), { dkLen: 32, personalization: KDF_PERSONALIZATION });
  const sealed = chacha20poly1305(key, ZERO_NONCE).encrypt(wrapPlainDescriptor(objectdata));
  key.fill(0);
  return {
    [DATA_DESCRIPTOR_KEY]: { version: 1, flags: FLAG_ENCRYPTED | FLAG_EPK, epk: bytesToHex(epk), objectdata: bytesToHex(sealed) },
  };
}

/**
 * Opent een versleutelde DataDescriptor (JSON of velden) met een ivk en geeft de binnenste
 * `objectdata`. Gebruikt de gedeelde lezer van de verifier; gooit bij een verkeerde sleutel.
 * @param {{ epk: string|Uint8Array, objectdata: string|Uint8Array, flags?: number, ivk?: unknown }} descriptor
 * @param {Uint8Array} ivk
 */
export function openToBytes(descriptor, ivk) {
  const json = descriptor && typeof descriptor === 'object' && DATA_DESCRIPTOR_KEY in descriptor
    ? /** @type {any} */ (descriptor)[DATA_DESCRIPTOR_KEY] : descriptor;
  const asBytes = (/** @type {string|Uint8Array} */ v) => (typeof v === 'string' ? hexToBytes(v) : v);
  check(json?.epk && json?.objectdata, 'NOT_ENCRYPTED', 'Expected an encrypted descriptor with epk');
  if (json.flags !== undefined) {
    check((Number(json.flags) & (FLAG_ENCRYPTED | FLAG_EPK)) === (FLAG_ENCRYPTED | FLAG_EPK), 'NOT_ENCRYPTED', 'Descriptor is not encrypted with an epk');
  }
  check(!json.ivk || asBytes(json.ivk).length === 0, 'KEY_EXPOSED', 'The descriptor carries its own viewing key');
  const plain = openSealed(symmetricKey(asBytes(json.epk), ivk), asBytes(json.objectdata));
  const inner = unwrapVdxf(plain);
  check(inner.key === DATA_DESCRIPTOR_KEY_HEX, 'NOT_A_DESCRIPTOR', 'Decrypted data is not a data descriptor');
  const descriptorOut = parseDataDescriptor(inner.data);
  check((descriptorOut.flags & FLAG_ENCRYPTED) === 0, 'NESTED', 'Unexpected nested encryption');
  return descriptorOut.objectdata;
}

/** Het opgegeven adres hoort bij deze ivk (zoals Zdar: versleutelen en terug openen). */
export function addressMatchesIvk(address, ivk) {
  const probe = new Uint8Array(randomBytes(32));
  try {
    const opened = openToBytes(encryptToAddress(address, probe), ivk);
    return bytesToHex(opened) === bytesToHex(probe);
  } catch {
    return false;
  }
}
