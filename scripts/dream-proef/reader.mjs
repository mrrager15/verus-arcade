/**
 * Proef opslag-ID, stap 7: de lezer. Alleen de publieke node (api.verustest.net), zonder onze
 * server en zonder daemon, zoals een onafhankelijke verifier:
 *   1. de opslag-ID's van speler U vinden: `getidentitieswithrevocation` op U (U is intrek-
 *      autoriteit van zijn opslag), gefilterd op ID's waarin de sleutel van D primair staat;
 *   2. S2 lezen (openbaar, flags 0);
 *   3. S1 zonder sleutel (moet onleesbaar zijn) en met de leessleutel van het kanaal.
 */
import { DATA_DESCRIPTOR_KEY } from '../../shared/verus-decrypt.mjs';

import { check } from './config.mjs';
import { readProefValue } from './record.mjs';

/**
 * @param {{ rpc: (method: string, params?: any[]) => Promise<any>, userId: string, delegateId: string }} input
 * @returns {Promise<{ userId: string, delegateKeys: string[], storage: Array<{ id: string, name: string, primaryaddresses: string[] }> }>}
 */
export async function findStorage({ rpc, userId, delegateId }) {
  const delegate = await rpc('getidentity', [delegateId]);
  const delegateKeys = delegate?.identity?.primaryaddresses ?? [];
  check(delegateKeys.length > 0, 'NO_DELEGATE', 'D has no primary addresses');
  // Een naam (`naam.VRSCTEST@`) eerst omzetten naar het i-adres.
  if (!/^i[1-9A-HJ-NP-Za-km-z]{33}$/.test(userId)) userId = (await rpc('getidentity', [userId]))?.identity?.identityaddress;
  check(typeof userId === 'string', 'NO_USER', 'The player identity does not exist');
  const list = await rpc('getidentitieswithrevocation', [{ identityid: userId }]);
  check(Array.isArray(list), 'UNEXPECTED_RESULT', 'getidentitieswithrevocation did not return a list');
  // De index geeft elke ID zoals ze was toen ze U als intrekautoriteit kreeg (live gezien op
  // 22 dec: de registratie, nog zonder de sleutel van D). De actuele stand komt van getidentity.
  const candidates = [...new Set(list.map((entry) => (entry.identity ?? entry).identityaddress))].filter((id) => id !== userId);
  const storage = [];
  for (const candidate of candidates) {
    const current = (await rpc('getidentity', [candidate]))?.identity;
    if (!current || current.identityaddress !== candidate || current.revocationauthority !== userId) continue;
    if (!delegateKeys.every((key) => (current.primaryaddresses ?? []).includes(key))) continue;
    storage.push({ id: current.identityaddress, name: current.name, primaryaddresses: current.primaryaddresses });
  }
  return { userId, delegateKeys, storage };
}

/**
 * Alle waarden onder de proef-key in een opslag-ID (huidige definitie, `getidentity`).
 * @param {{ rpc: (method: string, params?: any[]) => Promise<any>, id: string, keyId: string }} input
 */
export async function storageValues({ rpc, id, keyId }) {
  // getidentity toont alleen de inhoud van de laatste update (live gezien op 22 dec: na de schrijfactie
  // van dag 2 stond dag 1 er niet meer in); getidentitycontent geeft de hele geschiedenis.
  const result = await rpc('getidentitycontent', [id]);
  const values = result?.identity?.contentmultimap?.[keyId] ?? [];
  return { values: values.filter((v) => v && typeof v === 'object' && DATA_DESCRIPTOR_KEY in v), txid: result?.txid ?? null, blockheight: result?.blockheight ?? null };
}

/**
 * Leest één waarde zoals een buitenstaander (zonder sleutel) en, als die er is, met de sleutel.
 * @param {any} value @param {Uint8Array} [ivk]
 */
export function readAsOutsiderAndOwner(value, ivk) {
  let outsider;
  try {
    const read = readProefValue(value);
    outsider = { readable: true, visibility: read.visibility, record: read.record };
  } catch (error) {
    outsider = { readable: false, reason: /** @type {any} */ (error)?.code ?? 'UNREADABLE' };
  }
  let owner = null;
  if (ivk) {
    try {
      const read = readProefValue(value, { ivk });
      owner = { readable: true, visibility: read.visibility, record: read.record };
    } catch (error) {
      owner = { readable: false, reason: /** @type {any} */ (error)?.code ?? 'UNREADABLE' };
    }
  }
  return { outsider, owner };
}
