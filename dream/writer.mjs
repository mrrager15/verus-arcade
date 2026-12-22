/**
 * V1 opslag-ID: de schrijver. Eén transactie werkt meerdere opslag-ID's tegelijk bij
 * (verusid-ts-client 249b42d, `createUpdateIdentitiesTransaction`; daemon identity.cpp
 * 2878–2900 aanvaardt meerdere ID's per transactie). Afgeleid van de proef
 * (scripts/dream-proef/writer.mjs), daar live bewezen met twee opslag-ID's (blok 1371594, 1371615).
 *
 *   bouwen    → SDK (alleen inline inhoud: privé-records zijn daarom vooraf in JavaScript versleuteld)
 *   tekenen   → de daemon (`signrawtransaction`): de sleutel van D is primair op elke opslag-ID
 *   nakijken  → checkBundledUpdate (hieronder), vóór er iets uitgezonden wordt
 *   uitzenden → alleen een operator-script, met ACK
 *
 * De fee komt alleen van het i-adres van D (hoogstens 0,01 VRSCTEST); het wisselgeld gaat
 * terug naar D. Twee onbevestigde updates van dezelfde ID gaven op testnet vorken: één
 * schrijfactie per keer, en pas weer na bevestiging.
 */
import * as P from 'verus-typescript-primitives';

import { DATA_DESCRIPTOR_KEY, bytesToHex, hexToBytes } from '../shared/verus-decrypt.mjs';

import { MAX_WRITE_FEE_SATS, VRSCTEST_SYSTEM_ID, check, sats } from './config.mjs';
import { openToBytes } from './channel-crypto.mjs';

/** Velden die een schrijfactie nooit mag veranderen (alles behalve de contentmultimap). */
const UNCHANGED_FIELDS = ['version', 'flags', 'primaryaddresses', 'minimumsignatures', 'name', 'identityaddress', 'parent', 'systemid', 'contentmap', 'revocationauthority', 'recoveryauthority', 'privateaddress', 'timelock'];
const SPECIAL_OUTPUT_KEYS = ['identityprimary', 'identityreservation', 'advancedidentityreservation', 'reservetransfer', 'crosschainimport', 'crosschainexport', 'currencydefinition', 'notarization', 'commitmenthash'];

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Alleen gewone, besteedbare uitvoer van de betaler (geen ID-definities, geen nul-uitvoer).
 * @param {any[]} utxos  `getaddressutxos {addresses:[payer]}`
 * @param {string} payer
 */
export function fundingUtxos(utxos, payer) {
  return (utxos ?? []).filter((u) => u.address === payer && u.isspendable !== 0 && Number(u.satoshis) > 0
    && (!u.addresses || sameList(u.addresses, [payer]))
    // Native VRSCTEST naar een i-adres toont de daemon ook als currencyvalues; andere currencies niet.
    && Object.keys(u.currencyvalues ?? {}).every((currency) => currency === VRSCTEST_SYSTEM_ID));
}

/**
 * Bouwt de gebundelde, nog niet getekende transactie.
 * @param {{
 *   client: any,                                     VerusIdInterface (SDK van Mobile) op de eigen daemon
 *   entries: Array<{ identity: any, rawTransaction: string, records: Array<{ keyId: string, value: any }> }>,
 *                                                    identity = `getidentity` (met txid, blockheight);
 *                                                    per key één nieuwe waarde
 *   payer: string, utxos: any[], currentHeight: number, maxFeeSats?: number,
 * }} input
 */
export async function buildBundledUpdate({ client, entries, payer, utxos, currentHeight, maxFeeSats = MAX_WRITE_FEE_SATS }) {
  check(entries.length >= 1, 'NO_UPDATES', 'Nothing to write');
  for (const entry of entries) {
    const keys = (entry.records ?? []).map((r) => r.keyId);
    check(keys.length >= 1 && new Set(keys).size === keys.length, 'INVALID_RECORDS', `${entry.identity?.identity?.identityaddress}: expected one value per distinct key`);
  }
  const funding = fundingUtxos(utxos, payer);
  check(funding.length > 0, 'NO_FUNDS', `No spendable VRSCTEST on ${payer} for the fee`);
  const updates = entries.map(({ identity, rawTransaction, records }) => ({
    identity: P.IdentityUpdateRequestDetails.fromCLIJson({
      name: identity.identity.name,
      parent: identity.identity.parent,
      contentmultimap: Object.fromEntries(records.map(({ keyId, value }) => [keyId, [value]])),
    }),
    rawIdentityTransaction: rawTransaction,
    identityTransactionHeight: identity.blockheight,
  }));
  return client.createUpdateIdentitiesTransaction(updates, payer, funding, {
    maxFee: maxFeeSats / 100_000_000,
    isTestnet: true,
    chainIAddr: VRSCTEST_SYSTEM_ID,
    currentHeight,
  });
}

/** objectdata uit de JSON van de daemon (hex, of `{message}` voor tekst) als hex. */
function objectdataHex(value) {
  if (typeof value === 'string') return value.toLowerCase();
  if (value && typeof value.message === 'string') return bytesToHex(new TextEncoder().encode(value.message));
  return null;
}

/**
 * Kijkt de getekende transactie na vóór ze uitgezonden wordt. Gooit bij elke afwijking.
 * @param {{
 *   decoded: any,                                    `decoderawtransaction`
 *   prevouts: Array<{ txid: string, vout: number, value: number, addresses: string[], identityprimary?: any }>,
 *   expected: Array<{ id: string, current: any, outpoint: { txid: string, vout: number }, channelIvk?: Uint8Array,
 *                     records: Array<{ keyId: string, publicBytes?: Uint8Array, privateBytes?: Uint8Array }> }>,
 *   payer: string, maxFeeSats?: number,
 * }} input
 * @returns {{ feeSats: number, changeSats: number, txid: string, identities: string[] }}
 */
export function checkBundledUpdate({ decoded, prevouts, expected, payer, maxFeeSats = MAX_WRITE_FEE_SATS }) {
  const fail = (/** @type {string} */ message) => check(false, 'WRITE_CHECK_FAILED', message);
  check(decoded && Array.isArray(decoded.vin) && Array.isArray(decoded.vout), 'WRITE_CHECK_FAILED', 'Not a decoded transaction');
  check(prevouts.length === decoded.vin.length, 'WRITE_CHECK_FAILED', 'Missing input values');
  const byId = new Map(expected.map((e) => [e.id, e]));
  check(byId.size === expected.length && expected.length >= 1, 'WRITE_CHECK_FAILED', 'Expected distinct storage identities');

  // Invoer: precies de huidige definitie van elke opslag-ID, en verder alleen geld van de betaler.
  const spent = new Set();
  let inputSats = 0;
  decoded.vin.forEach((input, index) => {
    const prevout = prevouts[index];
    if (prevout.txid !== input.txid || prevout.vout !== input.vout) fail(`Input ${index} does not match its previous output`);
    inputSats += sats(prevout.value);
    const id = prevout.identityprimary?.identityaddress;
    if (id) {
      const entry = byId.get(id);
      if (!entry) fail(`Input ${index} spends the identity ${id}, which is not a storage identity of this write`);
      if (input.txid !== entry.outpoint.txid || input.vout !== entry.outpoint.vout) fail(`Input ${index} is not the current definition of ${id}`);
      if (spent.has(id)) fail(`The definition of ${id} is spent twice`);
      if (sats(prevout.value) !== 0) fail(`The definition of ${id} carries coins`);
      spent.add(id);
    } else if (!sameList(prevout.addresses, [payer])) {
      fail(`Input ${index} comes from ${JSON.stringify(prevout.addresses)}, not only from ${payer}`);
    }
  });
  for (const { id } of expected) if (!spent.has(id)) fail(`The current definition of ${id} is not spent`);

  // Uitvoer: elke opslag-ID één keer, ongewijzigd behalve de inhoud; verder alleen wisselgeld naar de betaler.
  const written = new Set();
  let outputSats = 0;
  let changeSats = 0;
  for (const output of decoded.vout) {
    const script = output.scriptPubKey ?? {};
    const value = sats(output.value);
    outputSats += value;
    const identity = script.identityprimary;
    if (identity) {
      const entry = byId.get(identity.identityaddress);
      if (!entry) fail(`Output ${output.n} defines the identity ${identity.identityaddress}, which is not a storage identity of this write`);
      if (written.has(entry.id)) fail(`Output ${output.n} defines ${entry.id} a second time`);
      if (value !== 0) fail(`The identity output of ${entry.id} carries coins`);
      for (const field of UNCHANGED_FIELDS) {
        if (!sameJson(identity[field], entry.current[field])) fail(`${entry.id}: ${field} would change from ${JSON.stringify(entry.current[field])} to ${JSON.stringify(identity[field])}`);
      }
      checkContent(entry, identity.contentmultimap ?? {}, fail);
      written.add(entry.id);
    } else {
      if (SPECIAL_OUTPUT_KEYS.some((key) => key in script)) fail(`Output ${output.n} is a special output (${script.type})`);
      if (!sameList(script.addresses, [payer])) fail(`Output ${output.n} pays ${value} sats to ${JSON.stringify(script.addresses)}, not to ${payer}`);
      const currencies = Object.keys(script.reserveoutput?.currencyvalues ?? {});
      if (currencies.some((c) => c !== VRSCTEST_SYSTEM_ID)) fail(`Output ${output.n} carries another currency`);
      changeSats += value;
    }
  }
  for (const { id } of expected) if (!written.has(id)) fail(`${id} is not written`);
  const feeSats = inputSats - outputSats;
  if (feeSats < 0) fail('Outputs exceed inputs');
  if (feeSats > maxFeeSats) fail(`The fee would be ${feeSats / 1e8} VRSCTEST (at most ${maxFeeSats / 1e8})`);
  return { feeSats, changeSats, txid: decoded.txid, identities: [...written] };
}

/** Precies de verwachte keys, elk met precies één nieuwe waarde met de verwachte inhoud. */
function checkContent(entry, contentmultimap, fail) {
  const keys = Object.keys(contentmultimap).sort();
  const expectedKeys = entry.records.map((r) => r.keyId).sort();
  if (!sameList(keys, expectedKeys)) fail(`${entry.id}: content keys ${JSON.stringify(keys)}, expected ${JSON.stringify(expectedKeys)}`);
  for (const record of entry.records) {
    const values = contentmultimap[record.keyId];
    if (!Array.isArray(values) || values.length !== 1) fail(`${entry.id}: expected exactly one value under ${record.keyId}`);
    const descriptor = values[0]?.[DATA_DESCRIPTOR_KEY];
    if (!descriptor) fail(`${entry.id}: the value under ${record.keyId} is not a data descriptor`);
    const flags = Number(descriptor.flags ?? 0);
    if (record.privateBytes) {
      if (flags !== 5) fail(`${entry.id}: the private record must be encrypted with an epk and no key (flags 5), got ${flags}`);
      if (descriptor.ivk || descriptor.ssk) fail(`${entry.id}: the private record carries a decryption key`);
      let opened;
      try { opened = openToBytes(descriptor, /** @type {Uint8Array} */ (entry.channelIvk)); } catch { fail(`${entry.id}: the private record does not open with the channel key`); }
      if (bytesToHex(opened) !== bytesToHex(record.privateBytes)) fail(`${entry.id}: the private record differs from what we built`);
    } else {
      if (flags !== 0) fail(`${entry.id}: the public record must be plain (flags 0), got ${flags}`);
      const hex = objectdataHex(descriptor.objectdata);
      if (hex === null || hex !== bytesToHex(/** @type {Uint8Array} */ (record.publicBytes))) fail(`${entry.id}: the public record differs from what we built`);
      hexToBytes(hex);
    }
  }
}
