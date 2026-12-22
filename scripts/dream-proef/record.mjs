/**
 * Proef opslag-ID, stap 5a: het proefrecord. Geen productschema: alleen om te bewijzen dat
 * D zonder scan in de opslag-ID's van de speler schrijft, privé (S1) en openbaar (S2).
 *
 * Inhoud (canonieke JSON):
 *   - schema, dag, ronde, speler (i-adres van U), schrijver (D);
 *   - een attestatie in dezelfde vorm als de app (server/attestation.mjs: MMR met gezouten
 *     velden), voor de proef getekend door D over de wortel (`signdata` van de daemon). De
 *     sleutel van Arcade@ (service-WIF) komt in de proef niet voor;
 *   - S1 bovendien de waarden en de zouten (de volledige descriptor).
 *
 * In de contentmultimap staat het onder één key per dag in de namespace van Arcade@:
 *   `Arcade.VRSCTEST.::arcade.dream.proef.<JJJJ-MM-DD>`.
 * S2: een klare DataDescriptor (flags 0). S1: dezelfde vorm, versleuteld naar het kanaal
 * (flags 5, zonder ivk), zie channel-crypto.mjs.
 */
import { buildAttestation } from '../../server/attestation.mjs';
import { canonicalJson } from '../../shared/canonical-json.mjs';
import { DATA_DESCRIPTOR_KEY, bytesToHex, hexToBytes } from '../../shared/verus-decrypt.mjs';
import { vdxfDataKey } from '../../shared/vdxf-key.mjs';

import { encryptToAddress, openToBytes } from './channel-crypto.mjs';
import { ARCADE_ID, DELEGATE_ID, check } from './config.mjs';

export const PROEF_SCHEMA = 'arcade-dream-proef';
export const PROEF_VERSION = 1;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const I_ADDRESS = /^i[1-9A-HJ-NP-Za-km-z]{33}$/;
const utf8 = new TextEncoder();

/** @param {string} day JJJJ-MM-DD */
export const proefKeyName = (day) => {
  check(typeof day === 'string' && DAY.test(day), 'INVALID_DAY', 'Day must be YYYY-MM-DD');
  return `arcade.dream.proef.${day}`;
};

/** De VDXF-key (i-adres) van het proefrecord van die dag. @param {string} day */
export const proefKeyId = (day) => vdxfDataKey(proefKeyName(day), ARCADE_ID);

/**
 * Bouwt het openbare en het privé-record. `signRoot` tekent de 32 bytes van de wortel als D
 * (de daemon: `signdata {address: D, datahash}`) en geeft de handtekening in base64.
 * @param {{ day: string, player: string, roundId?: string, stats?: { streak: number, rounds: number, solved: number },
 *           signRoot: (root: Buffer) => Promise<string>, salts?: string[] }} input
 */
export async function buildProefRecords({ day, player, roundId = `number-target:1.0.0:${day}`, stats = { streak: 0, rounds: 0, solved: 0 }, signRoot, salts }) {
  proefKeyName(day);
  check(I_ADDRESS.test(player ?? ''), 'INVALID_PLAYER', 'Player must be an i-address');
  const attestation = buildAttestation({ player, roundId, stats, salts });
  const signature = await signRoot(Buffer.from(attestation.root, 'hex'));
  check(typeof signature === 'string' && signature.length > 0, 'NO_SIGNATURE', 'No signature over the attestation root');
  const base = {
    schema: PROEF_SCHEMA, version: PROEF_VERSION, day, round: roundId, player, writer: DELEGATE_ID,
    attestation: { root: attestation.root, sealed: attestation.sealed, signedBy: DELEGATE_ID, signature },
  };
  const publicRecord = base;
  const privateRecord = { ...base, attestation: { ...base.attestation, values: attestation.values, descriptor: attestation.descriptor } };
  return {
    publicRecord, privateRecord,
    publicBytes: utf8.encode(canonicalJson(publicRecord)),
    privateBytes: utf8.encode(canonicalJson(privateRecord)),
  };
}

/** Klare waarde voor S2: `{ <DataDescriptorKey>: { version: 1, flags: 0, objectdata } }`. @param {Uint8Array} bytes */
export const publicValue = (bytes) => ({ [DATA_DESCRIPTOR_KEY]: { version: 1, flags: 0, objectdata: bytesToHex(bytes) } });

/** Versleutelde waarde voor S1, naar het kanaal van de speler. @param {string} channelAddress @param {Uint8Array} bytes */
export const privateValue = (channelAddress, bytes) => encryptToAddress(channelAddress, bytes);

/**
 * Leest een waarde uit een contentmultimap terug tot het record (JSON). Een klare waarde
 * (flags 0) zonder sleutel; een versleutelde alleen met de ivk van het kanaal.
 * @param {any} value @param {{ ivk?: Uint8Array }} [options]
 * @returns {{ visibility: 'public'|'private', record: any }}
 */
export function readProefValue(value, { ivk } = {}) {
  const json = value?.[DATA_DESCRIPTOR_KEY];
  check(json && typeof json === 'object', 'NOT_A_DESCRIPTOR', 'Expected a data descriptor');
  const flags = Number(json.flags ?? 0);
  if (flags === 0) {
    check(typeof json.objectdata === 'string', 'INVALID_VALUE', 'Expected hex object data');
    return { visibility: 'public', record: parseRecord(hexToBytes(json.objectdata)) };
  }
  check(ivk instanceof Uint8Array, 'NEEDS_KEY', 'This record is private: the channel key is needed');
  return { visibility: 'private', record: parseRecord(openToBytes(json, ivk)) };
}

/** @param {Uint8Array} bytes */
function parseRecord(bytes) {
  let record;
  try { record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch {
    check(false, 'INVALID_RECORD', 'The value is not JSON');
  }
  check(record?.schema === PROEF_SCHEMA && record?.version === PROEF_VERSION, 'INVALID_RECORD', 'Not a proef record');
  check(canonicalJson(record) === new TextDecoder().decode(bytes), 'INVALID_RECORD', 'The record is not canonical JSON');
  return record;
}
