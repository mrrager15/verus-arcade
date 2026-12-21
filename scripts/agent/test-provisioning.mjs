/**
 * Fase 9-B: bootst na wat Verus Mobile 1.1.1 doet bij "Request VerusID".
 *
 *   1. De QR lezen: een GenericRequest van de dienst, met ProvisionIdentityDetails.
 *   2. De naam van de speler en zijn R-adres in een LoginConsentProvisioningRequest
 *      zetten, tekenen met dat adres (zonder blokhoogte) en als JSON naar de webhook posten.
 *   3. Het antwoord nakijken zoals Mobile: getekend door dezelfde ID als de QR, op de
 *      blokhoogte in de handtekening (opgevraagd bij de eigen node), met het i-adres
 *      van `naam.<parent>@`.
 *
 * Bron: ProvisionIdentityConfirm.js 140–236 en handleProvisioningResponse.js 59–135
 * (Verus Mobile d82d0e8). De sleutel is een wegwerpsleutel van de test zelf: er staat
 * nooit geld op, en hij verlaat dit proces niet.
 */
import { createRequire } from 'node:module';

import { P, TESTNET_SYSTEM_ID } from '../../server/verus/requests.mjs';
import { PROVISIONING_STATES } from '../../server/verus/provisioning-requests.mjs';

const require = createRequire(import.meta.url);
const { VerusIdInterface } = require('verusid-ts-client');
const { ECPair, networks } = require('@bitgo/utxo-lib');

/** Wegwerpsleutel zoals het eerste VRSCTEST-adres in een wallet. */
export function throwawayKey() {
  const key = ECPair.makeRandom({ network: networks.verus });
  return { address: key.getAddress(), wif: key.toWIF() };
}

/** Leest de QR zoals Mobile: wie vraagt, waar de webhook is, onder welke parent. */
export function readProvisioningQr(walletUri) {
  const request = P.GenericRequest.fromWalletDeeplinkUri(walletUri);
  const details = request.details.find((d) => d instanceof P.ProvisionIdentityDetailsOrdinalVDXFObject)?.data;
  if (!details) throw new Error('The QR asks for no identity');
  const authIndex = request.details.findIndex((d) => d instanceof P.AuthenticationRequestOrdinalVDXFObject);
  const provisionIndex = request.details.findIndex((d) => d instanceof P.ProvisionIdentityDetailsOrdinalVDXFObject);
  if (authIndex === -1 || provisionIndex < authIndex) throw new Error('Mobile wants the provisioning details after the login request');
  return {
    request,
    // Zoals Mobile (AuthenticationRequestInfo.js 1038–1050, ProvisionIdentityForm.js): adressen via
    // toAddress()/toIAddress(), de webhook als tekst (na het inlezen is `uri.uri` een Buffer).
    signerId: request.signature?.identityID?.toIAddress?.() ?? null,
    challengeId: request.requestID?.toAddress?.() ?? null,
    webhookUrl: details.uri.getUriString(),
    systemId: details.systemID?.toAddress?.() ?? null,
    parentId: details.parentID?.toAddress?.() ?? null,
    noLogin: !request.responseURIs || request.responseURIs.length === 0,
  };
}

/** Stap 2: de aanvraag tekenen en posten. Geeft de HTTP-status en het antwoord terug. */
export async function submitNameLikeMobile({ qr, name, key, createdAt = Math.floor(Date.now() / 1000), fetchImpl = fetch }) {
  const challenge = new P.LoginConsentProvisioningChallenge({
    challenge_id: qr.challengeId, created_at: createdAt, name, system_id: qr.systemId, parent: qr.parentId,
  });
  const signed = await VerusIdInterface.createVerusIdProvisioningRequest(key.address, challenge, key.wif);
  const response = await fetchImpl(qr.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(signed) });
  return { status: response.status, json: await response.json().catch(() => ({})), submitted: signed };
}

/**
 * Stap 3: het antwoord nakijken zoals Mobile. `client` is een VerusIdInterface met
 * een eigen RPC (Mobile gebruikt de zijne); de identiteit op tekenhoogte haalt hij zelf op.
 * @returns {Promise<{ state: 'pending'|'complete'|'failed', identityAddress: string|null, errorDesc: string|null, infoUri: string|null }>}
 */
export async function checkReplyLikeMobile({ client, qr, name, json }) {
  const response = new P.LoginConsentProvisioningResponse(json);
  if (!await client.verifyVerusIdProvisioningResponse(response, undefined, TESTNET_SYSTEM_ID)) throw new Error('Failed to verify response from service');
  if (response.signing_id !== qr.signerId) throw new Error('Provisioning response signer does not match the requested provider');
  const { result } = response.decision;
  const state = Object.entries(PROVISIONING_STATES).find(([, vdxfid]) => vdxfid === result.state)?.[0];
  if (!state) throw new Error('Unsupported provisioning response state');
  if (state !== 'failed') {
    const parent = (await client.interface.getIdentity(qr.parentId)).result;
    const requestedFqn = `${name.split('.')[0]}.${parent.fullyqualifiedname}`;
    const requestedId = P.toIAddress(requestedFqn);
    if (!result.identity_address && !result.fully_qualified_name) throw new Error('Provisioning response did not contain an identity or fully qualified name');
    if (result.identity_address && result.identity_address !== requestedId) throw new Error(`identity ${result.identity_address} does not match ${requestedId}`);
    if (result.fully_qualified_name && result.fully_qualified_name.toLowerCase() !== requestedFqn.toLowerCase()) throw new Error('fully qualified name does not match');
  }
  return { state, identityAddress: result.identity_address ?? null, errorDesc: result.error_desc ?? null, infoUri: result.info_uri ?? null };
}
