import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { P, TESTNET_SYSTEM_ID } from './requests.mjs';
import { PROVISIONING_PARENT_ID, nativeIdentityAddress, parseProvisioningSubmission, storedProvisioningRequest } from './provisioning-requests.mjs';

const require = createRequire(import.meta.url);
const { VerusIdInterface } = require('verusid-ts-client');
const { ECPair, networks } = require('@bitgo/utxo-lib');

/** Zoals Verus Mobile: een LoginConsentProvisioningRequest, getekend met een R-adres, als JSON gepost. */
async function walletSubmission({ name = 'testspeler', challengeId = 'iAcDcBdNwFffsRV67GgLEZDq33YTZy3FoA', key = ECPair.makeRandom({ network: networks.verus }) } = {}) {
  const challenge = new P.LoginConsentProvisioningChallenge({
    challenge_id: challengeId, created_at: Math.floor(Date.now() / 1000), name, system_id: TESTNET_SYSTEM_ID, parent: PROVISIONING_PARENT_ID,
  });
  const signed = await VerusIdInterface.createVerusIdProvisioningRequest(key.getAddress(), challenge, key.toWIF());
  // axios zet de klasse zelf om naar JSON, niet via toJson().
  return { body: JSON.parse(JSON.stringify(signed)), address: key.getAddress() };
}

test('native testnet-namen krijgen het i-adres dat de daemon geeft', () => {
  // Nagevraagd op api.verustest.net (21 dec 2026): getidentity en getvdxfid.
  assert.equal(nativeIdentityAddress('mrrager'), 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g');
  assert.equal(nativeIdentityAddress('bestaatnietxyz123'), 'iAcDcBdNwFffsRV67GgLEZDq33YTZy3FoA');
  assert.equal(nativeIdentityAddress('MrRager'), nativeIdentityAddress('mrrager'));
  assert.throws(() => nativeIdentityAddress('a.b'));
  assert.throws(() => nativeIdentityAddress('a@'));
});

test('een aanvraag zoals Verus Mobile ze stuurt wordt gelezen en nagekeken', async () => {
  const { body, address } = await walletSubmission({ name: 'testspeler' });
  const parsed = await parseProvisioningSubmission(body);
  assert.equal(parsed.name, 'testspeler');
  assert.equal(parsed.signingAddress, address);
  assert.equal(parsed.challengeId, 'iAcDcBdNwFffsRV67GgLEZDq33YTZy3FoA');
  assert.equal(parsed.systemId, TESTNET_SYSTEM_ID);
  assert.equal(parsed.parent, PROVISIONING_PARENT_ID);
  // Opgeslagen en weer ingelezen: dezelfde aanvraag, handtekening nog geldig.
  const again = storedProvisioningRequest(parsed.json);
  assert.equal(await VerusIdInterface.verifyVerusIdProvisioningRequest(again, address), true);
});

test('een gewijzigde of vreemd getekende aanvraag wordt geweigerd', async () => {
  const { body } = await walletSubmission({ name: 'testspeler' });
  await assert.rejects(parseProvisioningSubmission({ ...body, challenge: { ...body.challenge, name: 'andere-naam' } }), { code: 'INVALID_SIGNATURE' });
  const other = ECPair.makeRandom({ network: networks.verus });
  await assert.rejects(parseProvisioningSubmission({ ...body, signing_address: other.getAddress() }), { code: 'INVALID_SIGNATURE' });
  await assert.rejects(parseProvisioningSubmission({ ...body, signing_address: 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g' }), { code: 'INVALID_SIGNATURE' });
  await assert.rejects(parseProvisioningSubmission({ ...body, signature: undefined }), { code: 'INVALID_SIGNATURE' });
  await assert.rejects(parseProvisioningSubmission(null), { code: 'INVALID_SIGNATURE' });
  await assert.rejects(parseProvisioningSubmission([body]), { code: 'INVALID_SIGNATURE' });
});
