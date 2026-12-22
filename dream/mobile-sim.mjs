/**
 * Een nagebootste Verus Mobile (v1.1.1-1) voor tests en de droge run: beantwoordt het
 * koppelverzoek zoals de app dat doet (createAppAuthorizationResponse van de SDK, daarna
 * encryptGenericResponseDetails: alle details samen versleuteld naar het antwoord-adres),
 * en laat de handtekening zetten door een meegegeven functie (in de droge run de daemon met
 * de sleutel van een test-ID). Zendt niets uit en maakt geen transactie: de echte app doet
 * dat vóór ze antwoordt; dat deel test alleen de telefoon.
 */
import BN from 'bn.js';
import * as P from 'verus-typescript-primitives';
import { createAppAuthorizationResponse } from 'verusid-ts-client';

import { encryptToAddress } from './channel-crypto.mjs';
import { VRSCTEST_SYSTEM_ID } from './config.mjs';

const descriptorOf = (/** @type {any} */ value) => P.DataDescriptor.fromJson(value.i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv);

/**
 * @param {{
 *   request: any, user: string, storage?: string[], channel: { address: string, ivk: Uint8Array },
 *   outcome?: number, channelRequestId?: string, spendingKey?: boolean,
 *   sign: (hash: Buffer, identityId: string) => Promise<Buffer>, createdAt?: number,
 * }} input
 * @returns {Promise<Buffer>} de antwoordbytes, zoals Mobile ze in de redirect zet
 */
export async function simulateMobileResponse({ request, user, storage = [], channel, outcome = P.AppAuthorizationOutcome.SUCCESS, channelRequestId, spendingKey = false, sign, createdAt }) {
  const requestId = request.requestID.toIAddress();
  const replyAddress = request.encryptResponseToAddress.toAddressString();
  const success = outcome === P.AppAuthorizationOutcome.SUCCESS;
  const channelDetails = new P.AppEncryptionResponseDetails({
    version: new BN(1),
    requestID: P.CompactIAddressObject.fromAddress(channelRequestId ?? requestId),
    incomingViewingKey: Buffer.from(channel.ivk),
    extendedViewingKey: new P.SaplingExtendedViewingKey({}),
    address: P.SaplingPaymentAddress.fromAddressString(channel.address),
    ...(spendingKey ? { extendedSpendingKey: new P.SaplingExtendedSpendingKey({}) } : {}),
  });
  const response = createAppAuthorizationResponse(request, {
    user: { identityID: user, systemID: VRSCTEST_SYSTEM_ID },
    outcome,
    ...(createdAt ? { createdAt: new BN(createdAt) } : {}),
    ...(success ? {
      storageIDs: storage.map((id) => ({ storageID: P.CompactIAddressObject.fromAddress(id) })),
      appEncryptionResponse: new P.DataResponseOrdinalVDXFObject({
        data: new P.DataResponseDetails({
          flags: P.DataResponseDetails.FLAG_HAS_REQUEST_ID,
          requestID: P.CompactIAddressObject.fromAddress(requestId),
          data: descriptorOf(encryptToAddress(replyAddress, channelDetails.toBuffer())),
        }),
      }),
    } : {}),
  });
  const multi = response.details.length > 1;
  response.setFlags();
  response.details = [new P.DataDescriptorOrdinalVDXFObject({ data: descriptorOf(encryptToAddress(replyAddress, response.getDetailsBuffer())) })];
  response.flags = response.flags.or(P.GenericResponse.FLAG_DETAILS_ARE_ENCRYPTED);
  if (multi) response.flags = response.flags.or(P.GenericResponse.FLAG_MULTI_DETAILS);
  response.setFlags();
  response.setSigned();
  response.signature.signatureAsVch = await sign(response.getRawDataSha256(), user);
  return response.toBuffer();
}

/** De uitkomsten (SUCCESS, REJECTED, …) uit de SDK-versie van dream/, voor tests buiten deze map. */
export const AppAuthorizationOutcome = P.AppAuthorizationOutcome;
