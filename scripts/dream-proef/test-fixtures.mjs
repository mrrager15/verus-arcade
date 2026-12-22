/**
 * Gedeelde testgegevens voor de proef: vaste sleutels, een getekend koppelverzoek (met een
 * nep-handtekening) en een nagebootste Verus Mobile die antwoordt zoals v1.1.1-1
 * (createAppAuthorizationResponse + encryptGenericResponseDetails). Geen netwerk.
 */
import BN from 'bn.js';
import * as P from 'verus-typescript-primitives';
import { createAppAuthorizationResponse } from 'verusid-ts-client';

import { encryptToAddress, replyKeyFromSecret } from './channel-crypto.mjs';
import { VRSCTEST_SYSTEM_ID } from './config.mjs';
import { buildPairingRequest, signPairingRequest } from './pairing-request.mjs';

export const USER = 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g';
export const S1 = 'iBVPuwnBtcbYgkK8edqSVofPMnDJBGrd9a';
export const S2 = 'iRDM52Uxpgcm57G9MP8DTmgKMdtWYN9tun';
export const RETURN_URL = 'http://192.168.0.240:8100/verus/wallet-return?kind=proef';
export const NOW = 1_797_900_000;
export const fakeSignature = async () => Buffer.alloc(72, 7).toString('base64');

export const reply = replyKeyFromSecret('5a'.repeat(32));
export const channelKey = replyKeyFromSecret('c3'.repeat(32));

export function signedRequest(overrides = {}) {
  const request = buildPairingRequest({ replyAddress: reply.address, returnUrl: RETURN_URL, nowSeconds: NOW, ...overrides });
  return signPairingRequest(request, fakeSignature);
}

/** Doet wat Verus Mobile doet: antwoord maken, inhoud versleutelen naar het antwoord-adres, tekenen. */
export function mobileResponse(request, { user = USER, outcome = P.AppAuthorizationOutcome.SUCCESS, storage = [S1, S2], channel = channelKey, channelRequestId, spendingKey = false } = {}) {
  const requestId = request.requestID.toIAddress();
  const channelDetails = new P.AppEncryptionResponseDetails({
    version: new BN(1),
    requestID: P.CompactIAddressObject.fromAddress(channelRequestId ?? requestId),
    incomingViewingKey: Buffer.from(channel.ivk),
    extendedViewingKey: new P.SaplingExtendedViewingKey({}),
    address: P.SaplingPaymentAddress.fromAddressString(channel.address),
    ...(spendingKey ? { extendedSpendingKey: new P.SaplingExtendedSpendingKey({}) } : {}),
  });
  const channelValue = encryptToAddress(reply.address, channelDetails.toBuffer()).i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv;
  const success = outcome === P.AppAuthorizationOutcome.SUCCESS;
  const response = createAppAuthorizationResponse(request, {
    user: { identityID: user, systemID: VRSCTEST_SYSTEM_ID },
    outcome,
    ...(success ? { storageIDs: storage.map((id) => ({ storageID: P.CompactIAddressObject.fromAddress(id) })) } : {}),
    ...(success ? {
      appEncryptionResponse: new P.DataResponseOrdinalVDXFObject({
        data: new P.DataResponseDetails({
          flags: P.DataResponseDetails.FLAG_HAS_REQUEST_ID,
          requestID: P.CompactIAddressObject.fromAddress(requestId),
          data: P.DataDescriptor.fromJson(channelValue),
        }),
      }),
    } : {}),
  });
  // encryptGenericResponseDetails (Mobile): alle details samen versleuteld naar het antwoord-adres.
  const multi = response.details.length > 1;
  response.setFlags();
  const encrypted = encryptToAddress(request.encryptResponseToAddress.toAddressString(), response.getDetailsBuffer());
  response.details = [new P.DataDescriptorOrdinalVDXFObject({ data: P.DataDescriptor.fromJson(encrypted.i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv) })];
  response.flags = response.flags.or(P.GenericResponse.FLAG_DETAILS_ARE_ENCRYPTED);
  if (multi) response.flags = response.flags.or(P.GenericResponse.FLAG_MULTI_DETAILS);
  response.setFlags();
  response.setSigned();
  response.signature.signatureAsVch = Buffer.alloc(72, 9);
  return response.toBuffer();
}
