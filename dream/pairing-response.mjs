/**
 * V1 opslag-ID: het antwoord van Verus Mobile op het koppelverzoek lezen. Afgeleid van de proef
 * (scripts/dream-proef/pairing-response.mjs, live bewezen op 22 dec 2026).
 *
 * Mobile tekent het antwoord met de speler (U) en versleutelt de inhoud naar ons
 * antwoord-adres (`encryptResponseToAddress`; Mobile encryptGenericResponseDetails.js).
 * Daarin zit (verusid-ts-client 249b42d, handshake.ts 623–709):
 *   - de uitkomst en de lijst opslag-ID's (AppAuthorizationResponseDetails);
 *   - het kanaal: een DataResponse met een DataDescriptor die nóg eens naar ons
 *     antwoord-adres versleuteld is, met daarin AppEncryptionResponseDetails
 *     (zs-adres + incoming viewing key; nooit een spending key).
 *
 * Ontsleutelen gebeurt met shared/verus-decrypt.mjs (zelfde code als de verifier). De
 * handtekening van U kijkt de SDK na tegen de chain (`verifyAppAuthorizationResponse`),
 * via een meegegeven functie, zodat de tests zonder netwerk draaien.
 *
 * De leessleutel van het kanaal verlaat deze module alleen in het resultaat; de aanroeper
 * bewaart ze alleen onder server/data/ en toont ze nooit.
 */
import * as P from 'verus-typescript-primitives';
import { validateAppAuthorizationResponse } from 'verusid-ts-client';

import { openSealed, symmetricKey } from '../shared/verus-decrypt.mjs';

import { ARCADE_ID, VRSCTEST_SYSTEM_ID, check } from './config.mjs';
import { addressMatchesIvk, openToBytes } from './channel-crypto.mjs';

const RESPONSE_QUERY_KEY = P.GENERIC_RESPONSE_DEEPLINK_VDXF_KEY.vdxfid;
const MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * De antwoordbytes uit wat Simon of de server aanlevert: een volledige redirect-URL
 * (met `?<key>=<base64url>`), alleen de base64url-tekst, of hex.
 * @param {string} input
 */
export function responseBytesFromText(input) {
  const textValue = String(input ?? '').trim();
  check(textValue.length > 0, 'EMPTY_RESPONSE', 'No response given');
  let encoded = textValue;
  if (/^[a-z]+:\/\//i.test(textValue)) {
    const values = new URL(textValue).searchParams.getAll(RESPONSE_QUERY_KEY);
    check(values.length === 1, 'NO_RESPONSE_IN_URL', 'The URL does not carry exactly one wallet response');
    encoded = values[0];
  }
  let bytes;
  if (/^(?:[0-9a-f]{2})+$/.test(encoded)) bytes = Buffer.from(encoded, 'hex');
  else {
    check(/^[A-Za-z0-9_-]+$/.test(encoded), 'INVALID_ENCODING', 'The response is not base64url');
    bytes = Buffer.from(encoded, 'base64url');
    check(bytes.toString('base64url') === encoded, 'INVALID_ENCODING', 'Noncanonical base64url');
  }
  check(bytes.length > 0 && bytes.length <= MAX_RESPONSE_BYTES, 'INVALID_SIZE', 'Unexpected response size');
  return bytes;
}

/** @param {Buffer} bytes */
export function parseResponse(bytes) {
  const response = new P.GenericResponse();
  let read;
  try { read = response.fromBuffer(bytes); } catch { read = -1; }
  check(read === bytes.length && response.toBuffer().equals(bytes), 'INVALID_RESPONSE', 'The bytes are not exactly one wallet response');
  return response;
}

/**
 * De functie die de SDK krijgt om de inhoud te openen: geeft de geverifieerde klare tekst
 * (de VDXF-verpakking), zoals de SDK die verwacht.
 * @param {Uint8Array} ivk
 */
export function detailsDecryptor(ivk) {
  return (/** @type {any} */ descriptor) => {
    check(!descriptor.ivk?.length && !descriptor.ssk?.length, 'KEY_EXPOSED', 'The response carries its own decryption key');
    return Buffer.from(openSealed(symmetricKey(descriptor.epk, ivk), descriptor.objectdata));
  };
}

/** Kopie van het antwoord met de ontsleutelde inhoud (vlag "versleuteld" eraf). @param {any} response @param {Uint8Array} ivk */
export function readableResponse(response, ivk) {
  check(response.detailsAreEncrypted(), 'NOT_ENCRYPTED', 'The response details must be encrypted to our reply address');
  const descriptor = response.details[0]?.data;
  check(descriptor instanceof P.DataDescriptor, 'NOT_ENCRYPTED', 'Expected one encrypted data descriptor');
  const details = Buffer.from(openToBytes({ epk: descriptor.epk, objectdata: descriptor.objectdata, flags: descriptor.flags.toNumber(), ivk: descriptor.ivk }, ivk));
  const copy = parseResponse(response.toBuffer());
  copy.flags = copy.flags.xor(P.GenericResponse.FLAG_DETAILS_ARE_ENCRYPTED);
  let read;
  try { read = copy.setDetailsFromBuffer(details); } catch { read = -1; }
  check(read === details.length && copy.getDetailsBuffer().equals(details), 'INVALID_DETAILS', 'The decrypted details do not parse exactly');
  return copy;
}

/**
 * Het kanaal uit het tweede deel van het antwoord: zs-adres + ivk, nagekeken.
 * @param {any} detail @param {string} requestId @param {Uint8Array} replyIvk
 */
export function readChannel(detail, requestId, replyIvk) {
  check(detail instanceof P.DataResponseOrdinalVDXFObject && detail.data instanceof P.DataResponseDetails, 'NO_CHANNEL', 'Expected the encrypted channel response');
  check(detail.data.requestID?.toIAddress() === requestId, 'WRONG_CHANNEL', 'The channel answers another request');
  const wrapped = detail.data.data;
  check(wrapped instanceof P.DataDescriptor, 'NO_CHANNEL', 'The channel response holds no data descriptor');
  const bytes = Buffer.from(openToBytes({ epk: wrapped.epk, objectdata: wrapped.objectdata, flags: wrapped.flags.toNumber(), ivk: wrapped.ivk }, replyIvk));
  const result = new P.AppEncryptionResponseDetails();
  let read;
  try { read = result.fromBuffer(bytes); } catch { read = -1; }
  check(read === bytes.length && result.toBuffer().equals(bytes), 'INVALID_CHANNEL', 'The channel does not parse exactly');
  check(result.version.eqn(1), 'INVALID_CHANNEL', 'Unsupported channel version');
  check(!result.containsExtendedSpendingKey(), 'SPENDING_KEY', 'The channel must never carry a spending key');
  check(result.requestID?.toIAddress() === requestId, 'WRONG_CHANNEL', 'The channel answers another request');
  const address = result.address.toAddressString();
  const ivk = new Uint8Array(result.incomingViewingKey);
  check(/^zs1/.test(address) && ivk.length === 32, 'INVALID_CHANNEL', 'The channel is not a Sapling address with a 32-byte viewing key');
  check(addressMatchesIvk(address, ivk), 'CHANNEL_MISMATCH', 'The channel address and viewing key do not belong together');
  return { address, ivkHex: Buffer.from(ivk).toString('hex') };
}

/**
 * Leest en controleert het antwoord.
 * @param {{
 *   responseBytes: Buffer,
 *   request: any,                         het opgeslagen, getekende koppelverzoek
 *   replyIvk: Uint8Array,
 *   expectedUserId?: string,
 *   expectedStorageIds?: string[],        opslag-ID's die er zeker in moeten staan (bv. het cadeau)
 *   appId?: string,                       A: standaard Arcade@ (D volgt uit de handtekening van het verzoek)
 *   verifySignature: (response: any, request: any, user: { identityID: string, systemID: string }, decrypt: Function) => Promise<boolean>,
 * }} input
 */
export async function readPairingResponse({ responseBytes, request, replyIvk, expectedUserId, expectedStorageIds, verifySignature, appId = ARCADE_ID }) {
  const delegateId = request.signature.identityID.toIAddress();
  const response = parseResponse(responseBytes);
  check(response.isTestnet() && response.isSigned(), 'NOT_TESTNET', 'Expected a signed VRSCTEST response');
  const user = { identityID: response.signature.identityID.toIAddress(), systemID: response.signature.systemID.toIAddress() };
  check(user.systemID === VRSCTEST_SYSTEM_ID, 'WRONG_SYSTEM', 'The player must be on VRSCTEST');
  check(![appId, delegateId].includes(user.identityID), 'WRONG_USER', 'The player cannot be the app or D');
  if (expectedUserId) check(user.identityID === expectedUserId, 'WRONG_USER', `Answered by ${user.identityID}, expected ${expectedUserId}`);
  check(response.hasAppOrDelegatorID() && response.appOrDelegatorID.toIAddress() === appId, 'WRONG_APP', 'The response is not for the app');
  check(response.hasRequestHash() && response.requestHash.equals(request.getRawDataSha256(true)), 'WRONG_REQUEST', 'The response answers another request');
  const requestId = request.requestID.toIAddress();

  const readable = readableResponse(response, replyIvk);
  // Structuur en koppeling zoals de SDK ze eist (uitkomst, opslag, kanaal, request-hash, speler).
  const details = validateAppAuthorizationResponse(readable, request, user);
  const valid = await verifySignature(response, request, user, detailsDecryptor(replyIvk));
  check(valid === true, 'INVALID_SIGNATURE', 'The player signature on the response does not verify');

  const outcome = details.outcome === P.AppAuthorizationOutcome.SUCCESS ? 'success'
    : details.outcome === P.AppAuthorizationOutcome.REJECTED ? 'rejected' : 'failed';
  if (outcome !== 'success') return { outcome, user, storageIds: [], channel: null, requestId };

  const storageIds = (details.storageIDs ?? []).map((entry) => {
    const systemId = entry.systemID?.toIAddress() ?? VRSCTEST_SYSTEM_ID;
    check(systemId === VRSCTEST_SYSTEM_ID, 'WRONG_SYSTEM', 'A storage identity is on another chain');
    return entry.storageID.toIAddress();
  });
  check(storageIds.length > 0, 'NO_STORAGE', 'The approval lists no storage identity');
  for (const id of storageIds) check(![user.identityID, appId, delegateId].includes(id), 'WRONG_STORAGE', 'Storage must be a separate identity');
  check(new Set(storageIds).size === storageIds.length, 'WRONG_STORAGE', 'Duplicate storage identity');
  if (expectedStorageIds) {
    const missing = expectedStorageIds.filter((id) => !storageIds.includes(id));
    check(missing.length === 0, 'MISSING_STORAGE', `Not approved: ${missing.join(', ')}`);
  }
  check(readable.details.length === 2, 'NO_CHANNEL', 'Expected the approval and its encrypted channel');
  const channel = readChannel(readable.details[1], requestId, replyIvk);
  return { outcome, user, storageIds, channel, requestId };
}
