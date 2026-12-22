/**
 * Gedeelde testgegevens voor V1 (afgeleid van de proef): vaste sleutels, een getekend koppelverzoek (met een
 * nep-handtekening) en een nagebootste Verus Mobile (mobile-sim.mjs). Geen netwerk.
 */
import * as P from 'verus-typescript-primitives';

import { replyKeyFromSecret } from './channel-crypto.mjs';
import { simulateMobileResponse } from './mobile-sim.mjs';
import { buildPairingRequest, signPairingRequest } from './pairing-request.mjs';

/** D in de tests: testspeler-2.VRSCTEST@, zoals in de proef. */
export const DELEGATE = 'iE7rc89WmMJ6XhMpMXxUhrsxVW5ApeSkky';
export const USER = 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g';
export const S1 = 'iBVPuwnBtcbYgkK8edqSVofPMnDJBGrd9a';
export const S2 = 'iRDM52Uxpgcm57G9MP8DTmgKMdtWYN9tun';
export const RETURN_URL = 'http://192.168.0.240:8100/verus/storage/return';
export const NOW = 1_797_900_000;
export const fakeSignature = async () => Buffer.alloc(72, 7).toString('base64');

export const reply = replyKeyFromSecret('5a'.repeat(32));
export const channelKey = replyKeyFromSecret('c3'.repeat(32));

export function signedRequest(overrides = {}) {
  const request = buildPairingRequest({ delegateId: DELEGATE, replyAddress: reply.address, returnUrl: RETURN_URL, nowSeconds: NOW, ...overrides });
  return signPairingRequest(request, fakeSignature);
}

/** Doet wat Verus Mobile doet (mobile-sim.mjs), met een nep-handtekening. */
export function mobileResponse(request, { user = USER, outcome = P.AppAuthorizationOutcome.SUCCESS, storage = [S1, S2], channel = channelKey, channelRequestId, spendingKey = false } = {}) {
  return simulateMobileResponse({ request, user, outcome, storage, channel, channelRequestId, spendingKey, sign: async () => Buffer.alloc(72, 9) });
}
