/**
 * V1 opslag-ID: het koppelverzoek (de koppel-QR). Afgeleid van de proef
 * (scripts/dream-proef/pairing-request.mjs, live bewezen op 22 dec 2026).
 *
 * Eén GenericRequest met drie delen, in deze volgorde (verusid-ts-client 249b42d,
 * src/authorization/handshake.ts 454–565; Zdar wallet.cjs 117–145):
 *   1. AuthenticationRequest (inloggen),
 *   2. AppAuthorizationRequest met de vlag "requires shared storage",
 *   3. AppEncryptionRequest (het kanaal: een zs-adres + leessleutel, afgeleid uit de seed
 *      van de speler; het antwoord komt versleuteld naar ons antwoord-adres).
 * `appOrDelegatorID` = de app (A, `Arcade@`); getekend door D (de serversleutel) via de daemon
 * (`signdata` over getRawDataSha256, zoals de testspeler tekent). A zelf tekent niets.
 *
 * Nakijken vóór de QR: geen `vrsc::identity.profile.delegator` op Arcade@ (anders weigert
 * Mobile v1), de handtekening klopt volgens de SDK, en de deeplink blijft onder 2045 tekens.
 */
import { randomBytes } from 'node:crypto';

import BN from 'bn.js';
import * as P from 'verus-typescript-primitives';
import { createAppAuthorizationRequest, validateAppAuthorizationRequest } from 'verusid-ts-client';

import { encodeBase58Check } from '../shared/vdxf-key.mjs';

import { ARCADE_ID, MAX_DEEPLINK_CHARS, VRSCTEST_SYSTEM_ID, check, isIAddress } from './config.mjs';
import { giftKeyFromEntropy, giftSpendableKey } from './gift-key.mjs';

const I_ADDRESS_VERSION = 102;
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

/** Een nieuw willekeurig request-ID (i-adres van 20 willekeurige bytes). */
export const newRequestId = () => encodeBase58Check(new Uint8Array(randomBytes(20)), I_ADDRESS_VERSION);

/**
 * Bouwt het (nog niet getekende) koppelverzoek.
 * @param {{
 *   delegateId: string,            D: de ID die het verzoek tekent (app-instantie)
 *   appId?: string,                A: standaard Arcade@
 *   replyAddress: string,          zs-adres waarnaar Mobile het antwoord versleutelt
 *   returnUrl: string,             waar Mobile het antwoord heen stuurt (redirect)
 *   requestId?: string,
 *   userId?: string,               optioneel: alleen deze VerusID mag antwoorden
 *   nowSeconds?: number,
 *   ttlSeconds?: number,
 *   gift?: { entropyHex: string, identityAddress: string },
 *                                  een opslag-ID uit de voorraad als cadeau, "alleen als opslag"
 *                                  (zoals Zdar: geen VerusID aangeboden, de speler kiest de zijne)
 * }} input
 */
export function buildPairingRequest({ delegateId, appId = ARCADE_ID, replyAddress, returnUrl, requestId = newRequestId(), userId, nowSeconds = Math.floor(Date.now() / 1000), ttlSeconds = DEFAULT_TTL_SECONDS, gift }) {
  check(isIAddress(delegateId) && isIAddress(appId) && delegateId !== appId, 'INVALID_ROLES', 'delegateId and appId must be two different i-addresses');
  check(typeof returnUrl === 'string' && /^https?:\/\/[^\s]+$/.test(returnUrl), 'INVALID_RETURN_URL', 'returnUrl must be an http(s) URL');
  check(Number.isSafeInteger(ttlSeconds) && ttlSeconds >= 600 && ttlSeconds <= 7 * 24 * 3600, 'INVALID_TTL', 'ttl must be between 10 minutes and 7 days');
  if (gift) check(isIAddress(gift.identityAddress) && ![delegateId, appId, userId].includes(gift.identityAddress), 'INVALID_GIFT', 'The gift must be a separate storage identity');
  const createdAt = new BN(nowSeconds);
  const recipientConstraints = [
    ...(userId ? [P.RecipientConstraint.requiredIDFromAddress(userId)] : []),
    P.RecipientConstraint.requiredSystemFromAddress(VRSCTEST_SYSTEM_ID),
  ];
  const request = createAppAuthorizationRequest({
    appID: appId,
    delegate: { identityID: delegateId, systemID: VRSCTEST_SYSTEM_ID },
    requestID: requestId,
    recipientConstraints,
    createdAt,
    expiryTime: createdAt.addn(ttlSeconds),
    requiresSharedStorage: true,
    isTestnet: true,
    encryptResponseToAddress: P.SaplingPaymentAddress.fromAddressString(replyAddress),
    responseURIs: [P.ResponseURI.fromUriString(returnUrl, P.ResponseURI.TYPE_REDIRECT)],
    ...(gift ? {
      gift: giftSpendableKey(gift.entropyHex),
      offeredIdentities: [{ role: P.AppAuthorizationOfferRole.STORAGE, identity: gift.identityAddress }],
    } : {}),
    // appEncryption weggelaten = het standaardkanaal van de SDK (derivationNumber 0),
    // met hetzelfde request-ID en hetzelfde antwoord-adres.
  });
  request.setSigned();
  return request;
}

/**
 * Tekent het verzoek als D. `signHash` krijgt de 32 bytes van getRawDataSha256 en geeft de
 * VerusID-handtekening (base64) terug, zoals `signdata {address: D, datahash}` op de daemon.
 * @param {any} request @param {(hash: Buffer) => Promise<string>} signHash
 */
export async function signPairingRequest(request, signHash) {
  request.setSigned();
  const signature = await signHash(request.getRawDataSha256());
  check(typeof signature === 'string' && signature.length > 0, 'NO_SIGNATURE', 'The daemon returned no signature');
  request.signature.signatureAsVch = Buffer.from(signature, 'base64');
  return request;
}

/**
 * Vormcontrole van het getekende verzoek, zonder netwerk. Gooit bij elke afwijking.
 * @param {any} request
 * @param {{ delegateId: string, appId?: string, replyAddress: string, nowSeconds?: number,
 *           gift?: { identityAddress: string, giftAddress: string } }} expected   het verwachte cadeau, of geen
 */
export function checkPairingRequest(request, { delegateId, appId = ARCADE_ID, replyAddress, nowSeconds = Math.floor(Date.now() / 1000), gift }) {
  check(isIAddress(delegateId), 'INVALID_ROLES', 'Give the expected delegateId');
  const { authentication, authorization, appEncryption } = validateAppAuthorizationRequest(request, { now: nowSeconds });
  check(request.isTestnet(), 'NOT_TESTNET', 'The request must be for VRSCTEST');
  check(request.appOrDelegatorID.toIAddress() === appId, 'WRONG_APP', 'appOrDelegatorID must be the app');
  check(request.signature.identityID.toIAddress() === delegateId, 'WRONG_SIGNER', 'The request must be signed by D');
  check(request.signature.systemID.toIAddress() === VRSCTEST_SYSTEM_ID, 'WRONG_SYSTEM', 'The signer must be on VRSCTEST');
  check(request.encryptResponseToAddress.toAddressString() === replyAddress, 'WRONG_REPLY_ADDRESS', 'The response must be encrypted to our reply address');
  check(!authorization.flags.and(P.AppAuthorizationRequestDetails.FLAG_REQUIRES_SHARED_STORAGE).isZero(), 'NO_STORAGE_FLAG', 'The request must require shared storage');
  if (gift) {
    // Precies het verwachte cadeau: de sleutel hoort bij de cadeau-ID, en die wordt alleen als opslag aangeboden.
    const details = authorization.gift;
    check(details instanceof P.SpendableKeyDetails, 'NO_GIFT', 'The request carries no gift');
    check(Number(details.seedFormat) === Number(P.SpendableKeyDetails.SEED_FORMAT_BIP39) && Number(details.encryptionFormat) === Number(P.SpendableKeyDetails.ENCRYPTION_FORMAT_NONE),
      'WRONG_GIFT', 'The gift must be an unencrypted BIP39 seed');
    check(giftKeyFromEntropy(Buffer.from(details.data).toString('hex')).address === gift.giftAddress, 'WRONG_GIFT', 'The gift key does not belong to the gift identity');
    const offers = authorization.offeredIdentities ?? [];
    check(offers.length === 1 && Number(offers[0].role) === P.AppAuthorizationOfferRole.STORAGE && offers[0].identity.toIAddress() === gift.identityAddress && !offers[0].systemID,
      'WRONG_GIFT', 'The gift must be offered as storage only, and only the gift identity');
  } else {
    check(!authorization.gift && !(authorization.offeredIdentities?.length), 'UNEXPECTED_GIFT', 'This request offers no gift and no identities');
  }
  check(appEncryption !== undefined, 'NO_CHANNEL', 'The request must bundle the app-encryption channel');
  check(appEncryption.encryptResponseToAddress.toAddressString() === replyAddress, 'WRONG_REPLY_ADDRESS', 'The channel must be returned to our reply address');
  check(request.signature.signatureAsVch?.length > 0, 'UNSIGNED', 'The request is not signed');
  const deeplink = request.toWalletDeeplinkUri();
  check(deeplink.length < MAX_DEEPLINK_CHARS, 'DEEPLINK_TOO_LONG', `The deeplink is ${deeplink.length} characters (limit ${MAX_DEEPLINK_CHARS})`);
  const parsed = P.GenericRequest.fromWalletDeeplinkUri(deeplink);
  check(parsed.toBuffer().equals(request.toBuffer()), 'ROUNDTRIP', 'The deeplink does not read back to the same request');
  // Tot wanneer de server een antwoord aanvaardt (server/dream-proef-return.mjs).
  const expiresAtSeconds = authentication.expiryTime.toNumber();
  return { deeplink, deeplinkChars: deeplink.length, requestBytes: request.toBuffer().length, requestId: request.requestID.toIAddress(), expiresAtSeconds };
}

/**
 * Mobile weigert een verzoek als de app (A) een delegator-profiel heeft. `effectiveCmm` is de
 * contentmultimap uit `getidentitycontent` van Arcade@ (zoals de SDK het vraagt).
 * @param {Record<string, unknown>} effectiveCmm
 */
export function assertNoDelegatorProfile(effectiveCmm) {
  try {
    P.assertDelegatorProfileSupportedV1(effectiveCmm);
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'UNSUPPORTED_DELEGATOR_PROFILE') {
      check(false, 'DELEGATOR_PROFILE', 'Arcade@ has vrsc::identity.profile.delegator: Verus Mobile v1 would refuse the request');
    }
    throw error;
  }
}

/** Het opgeslagen verzoek (hex) terug inlezen, exact. @param {string} hex */
export function readStoredRequest(hex) {
  check(typeof hex === 'string' && /^(?:[0-9a-f]{2})+$/.test(hex), 'INVALID_STORED_REQUEST', 'Stored request is not hex');
  const bytes = Buffer.from(hex, 'hex');
  const request = new P.GenericRequest();
  check(request.fromBuffer(bytes) === bytes.length && request.toBuffer().equals(bytes), 'INVALID_STORED_REQUEST', 'Stored request does not read back exactly');
  return request;
}
