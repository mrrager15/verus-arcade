/**
 * V1 opslag-ID: de lezer. Werkt met elke RPC (de publieke node volstaat), zonder onze server,
 * zoals een onafhankelijke verifier. Afgeleid van de proef (scripts/dream-proef/reader.mjs), met
 * de twee lessen van 22 dec 2026:
 *   - `getidentitieswithrevocation` geeft elke ID zoals ze was toen ze de speler als
 *     intrekautoriteit kreeg: alleen kandidaten; de actuele stand komt van `getidentity`;
 *   - `getidentity` toont alleen de inhoud van de laatste update: de records van alle nachten
 *     komen van `getidentitycontent`.
 */
import { DATA_DESCRIPTOR_KEY, hexToBytes } from '../shared/verus-decrypt.mjs';

import { openToBytes } from './channel-crypto.mjs';
import { check } from './config.mjs';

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
 * Leest één waarde uit een opslag-ID: openbaar (flags 0) of privé (flags 5, versleuteld naar het
 * kanaal, zonder sleutel in de ID). Zonder `ivk` geeft een privé-waarde `NEEDS_KEY`.
 * @param {any} value @param {{ ivk?: Uint8Array }} [options]
 * @returns {{ visibility: 'public' | 'private', bytes: Uint8Array }}
 */
export function readStorageValue(value, { ivk } = {}) {
  const descriptor = value?.[DATA_DESCRIPTOR_KEY];
  check(descriptor && typeof descriptor === 'object', 'NOT_A_DESCRIPTOR', 'Expected a data descriptor');
  const flags = Number(descriptor.flags ?? 0);
  if (flags === 0) {
    check(typeof descriptor.objectdata === 'string', 'INVALID_VALUE', 'Expected hex object data');
    return { visibility: 'public', bytes: hexToBytes(descriptor.objectdata) };
  }
  check(flags === 5 && !descriptor.ivk && !descriptor.ssk, 'UNEXPECTED_VALUE', `Unexpected descriptor (flags ${flags})`);
  check(ivk instanceof Uint8Array, 'NEEDS_KEY', 'This record is private: the channel key is needed');
  return { visibility: 'private', bytes: openToBytes(descriptor, ivk) };
}
