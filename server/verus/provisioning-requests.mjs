/**
 * Fase 9-B: de Verus-kant van "kies je naam" (provisioning).
 *
 * Drie dingen, in de vorm die Verus Mobile 1.1.1 gebruikt (zie
 * werkmap/plan/fase-9-provisioning.md voor de bronnen):
 *   1. Het verzoek in de QR: een GenericRequest van Arcade@ met een inlogvraag en
 *      ProvisionIdentityDetails (webhook, system en parent = VRSCTEST), zonder
 *      antwoordadres ("noLogin": de speler logt daarna gewoon in).
 *   2. De aanvraag van de wallet nakijken: een LoginConsentProvisioningRequest,
 *      getekend met het R-adres van de speler (zonder blokhoogte).
 *   3. Ons antwoord tekenen: een LoginConsentProvisioningResponse van Arcade@
 *      (pending, complete of failed), zoals Mobile het controleert.
 *
 * Alleen VRSCTEST; native namen (`naam.VRSCTEST@`). Registreren gebeurt hier niet.
 */
import { createRequire } from 'node:module';

import {
  MOBILE_MAX_DEEPLINK_LENGTH, P, TESTNET_SYSTEM_ID, VerusRequestError, check, compact, rawId, requestId, signatureWrapper,
} from './requests.mjs';

const require = createRequire(import.meta.url);
const { VerusIdInterface } = require('verusid-ts-client');

const R_ADDRESS_VERSION = 60;
/** Native testnet-namen hangen onder VRSCTEST zelf. */
export const PROVISIONING_PARENT_ID = TESTNET_SYSTEM_ID;
export const PROVISIONING_PARENT_NAME = 'VRSCTEST';

export const PROVISIONING_STATES = Object.freeze({
  pending: P.LOGIN_CONSENT_PROVISIONING_RESULT_STATE_PENDINGAPPROVAL.vdxfid,
  complete: P.LOGIN_CONSENT_PROVISIONING_RESULT_STATE_COMPLETE.vdxfid,
  failed: P.LOGIN_CONSENT_PROVISIONING_RESULT_STATE_FAILED.vdxfid,
});

export const PROVISIONING_ERROR_KEYS = Object.freeze({
  nameTaken: P.LOGIN_CONSENT_PROVISIONING_ERROR_KEY_NAMETAKEN.vdxfid,
  unknown: P.LOGIN_CONSENT_PROVISIONING_ERROR_KEY_UNKNOWN.vdxfid,
  commitFailed: P.LOGIN_CONSENT_PROVISIONING_ERROR_KEY_COMMIT_FAILED.vdxfid,
  creationFailed: P.LOGIN_CONSENT_PROVISIONING_ERROR_KEY_CREATION_FAILED.vdxfid,
});

/** i-adres van `naam.VRSCTEST@`, zoals de daemon (`getvdxfid`) en Verus Mobile het berekenen. */
export function nativeIdentityAddress(name) {
  check(typeof name === 'string' && name.length > 0 && !/[.@]/.test(name), 'Invalid identity name.');
  return P.toIAddress(`${name}.${PROVISIONING_PARENT_NAME}@`);
}

/**
 * Bouwt en tekent het verzoek voor de QR. `webhookUrl` is waar Mobile de aanvraag
 * heen stuurt (gewone POST; op Android werkt in de praktijk alleen https).
 *
 * @param {import('./requests.mjs').VerusRequests} verus
 * @param {{ webhookUrl: string, requestIdHex: string }} input
 */
export async function createProvisioningRequest(verus, { webhookUrl, requestIdHex }) {
  let url;
  try { url = new URL(webhookUrl); } catch { check(false, 'Invalid webhook URL.'); }
  check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash, 'Invalid webhook URL.');
  const id = requestId(requestIdHex);
  const { height, historical } = await verus.serviceState();
  const request = new P.GenericRequest({
    version: P.GenericRequest.VERSION_CURRENT,
    flags: P.GenericRequest.FLAG_IS_TESTNET,
    requestID: id,
    createdAt: new P.BigNumber(Math.floor(verus.now() / 1000)),
    preferredHandler: P.VERUS_MOBILE_GENERIC_REQUEST_HANDLER_ID,
    signature: new P.VerifiableSignatureData({
      version: P.VerifiableSignatureData.TYPE_VERUSID_DEFAULT, isTestnet: true,
      systemID: compact(TESTNET_SYSTEM_ID), identityID: compact(verus.serviceId),
    }),
    // Mobile eist dat de provisioning-details ná de inlogvraag komen.
    details: [
      new P.AuthenticationRequestOrdinalVDXFObject({ data: new P.AuthenticationRequestDetails({ requestID: id }) }),
      new P.ProvisionIdentityDetailsOrdinalVDXFObject({ data: new P.ProvisionIdentityDetails({
        uri: P.RequestURI.fromUriString(webhookUrl),
        // Als i-adres: een naam zou Mobile met de root VRSC lezen. Parent altijd meegeven:
        // zonder parent loopt Mobile 1.1.1 vast (ProvisionIdentityConfirm.js:151).
        systemID: compact(TESTNET_SYSTEM_ID),
        parentID: compact(PROVISIONING_PARENT_ID),
      }) }),
    ],
  });
  let signed;
  try { signed = await verus.client.signGenericRequest(request, verus.serviceWif, historical, height); } catch {
    throw new VerusRequestError('SERVICE_UNAVAILABLE', 'The service signing key is invalid or unauthorized.');
  }
  signatureWrapper(signed.signature);
  const time = await verus.blockTime(height);
  if (!await verus.client.verifyGenericRequest(signed, historical, TESTNET_SYSTEM_ID, time)) {
    throw new VerusRequestError('SERVICE_UNAVAILABLE', 'The service identity signature could not be verified.');
  }
  const walletUri = signed.toWalletDeeplinkUri();
  if (walletUri.length > MOBILE_MAX_DEEPLINK_LENGTH) {
    throw new VerusRequestError('WALLET_REQUEST_TOO_LARGE', `The wallet request is ${walletUri.length} characters; Verus Mobile accepts at most ${MOBILE_MAX_DEEPLINK_LENGTH}.`);
  }
  return { requestId: id.address, requestHex: signed.toBuffer().toString('hex'), walletUri, height };
}

/**
 * Leest en controleert de aanvraag die Verus Mobile naar de webhook stuurt.
 * Alleen de vorm en de handtekening; of de naam mag, beslist de service.
 *
 * @param {unknown} body JSON zoals Mobile het post (axios, de klasse als JSON)
 * @returns {Promise<{ request: object, json: string, challengeId: string, createdAt: number, name: string, systemId: string|null, parent: string|null, signingAddress: string }>}
 */
export async function parseProvisioningSubmission(body) {
  check(body && typeof body === 'object' && !Array.isArray(body), 'Expected a provisioning request.');
  let request;
  try { request = new P.LoginConsentProvisioningRequest(body); } catch { check(false, 'Malformed provisioning request.'); }
  const challenge = request.challenge;
  const signingAddress = request.signing_address;
  check(typeof signingAddress === 'string', 'Missing signing address.');
  rawId(signingAddress, R_ADDRESS_VERSION);
  check(typeof request.signature?.signature === 'string' && request.signature.signature.length > 0, 'Missing signature.');
  check(challenge && typeof challenge.challenge_id === 'string' && typeof challenge.name === 'string', 'Missing challenge.');
  rawId(challenge.challenge_id);
  check(Number.isSafeInteger(Number(challenge.created_at)), 'Invalid challenge time.');
  let valid = false;
  try { valid = await VerusIdInterface.verifyVerusIdProvisioningRequest(request, signingAddress); } catch { valid = false; }
  check(valid === true, 'The provisioning request signature is invalid.');
  return {
    request,
    json: JSON.stringify(request.toJson()),
    challengeId: challenge.challenge_id,
    createdAt: Number(challenge.created_at),
    name: challenge.name,
    systemId: challenge.system_id ?? null,
    parent: challenge.parent ?? null,
    signingAddress,
  };
}

/** Een opgeslagen aanvraag (JSON uit parseProvisioningSubmission) weer als SDK-object. */
export function storedProvisioningRequest(json) {
  return new P.LoginConsentProvisioningRequest(JSON.parse(json));
}

/**
 * Tekent ons antwoord met de service-identiteit (Arcade@) en controleert het zoals
 * Verus Mobile: handtekening op de blokhoogte, door de ID die het verzoek tekende.
 * We sturen alleen `identity_address` mee, geen `fully_qualified_name` (Mobile eist
 * dan letterlijk dezelfde schrijfwijze).
 *
 * @param {import('./requests.mjs').VerusRequests} verus
 * @param {{ request: object, decisionId: string, state: 'pending'|'complete'|'failed', identityAddress?: string,
 *           infoUri?: string, errorKey?: string, errorDesc?: string, commitmentTxid?: string, registrationTxid?: string }} input
 * @returns {Promise<object>} JSON voor het HTTP-antwoord
 */
export async function signProvisioningResponse(verus, input) {
  const { request, decisionId, state, identityAddress, infoUri, errorKey, errorDesc, commitmentTxid, registrationTxid } = input;
  check(Object.hasOwn(PROVISIONING_STATES, state), 'Unknown provisioning state.');
  rawId(decisionId);
  if (identityAddress !== undefined) rawId(identityAddress);
  const txids = [];
  if (commitmentTxid) txids.push(new P.ProvisioningTxid(commitmentTxid, P.IDENTITY_NAME_COMMITMENT_TXID.vdxfid));
  if (registrationTxid) txids.push(new P.ProvisioningTxid(registrationTxid, P.IDENTITY_REGISTRATION_TXID.vdxfid));
  const result = new P.LoginConsentProvisioningResult({
    state: PROVISIONING_STATES[state],
    ...(state === 'failed' ? { error_key: errorKey ?? PROVISIONING_ERROR_KEYS.unknown, error_desc: errorDesc } : {}),
    ...(identityAddress ? { identity_address: identityAddress } : {}),
    system_id: TESTNET_SYSTEM_ID,
    ...(infoUri ? { info_uri: infoUri } : {}),
    ...(txids.length ? { provisioning_txids: txids } : {}),
  });
  const decision = new P.LoginConsentProvisioningDecision({
    decision_id: decisionId,
    created_at: Math.floor(verus.now() / 1000),
    request,
    result,
  });
  const response = new P.LoginConsentProvisioningResponse({ system_id: TESTNET_SYSTEM_ID, signing_id: verus.serviceId, decision });
  const { height, historical } = await verus.serviceState();
  try { await verus.client.signVerusIdProvisioningResponse(response, verus.serviceWif, historical, height); } catch {
    throw new VerusRequestError('SERVICE_UNAVAILABLE', 'The service signing key is invalid or unauthorized.');
  }
  const json = JSON.parse(JSON.stringify(response.toJson()));
  let valid = false;
  try { valid = await verus.client.verifyVerusIdProvisioningResponse(new P.LoginConsentProvisioningResponse(json), historical, TESTNET_SYSTEM_ID); } catch { valid = false; }
  if (valid !== true) throw new VerusRequestError('SERVICE_UNAVAILABLE', 'The service identity signature could not be verified.');
  return json;
}
