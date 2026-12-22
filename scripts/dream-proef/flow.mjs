/**
 * Proef opslag-ID: de stappen samen, voor proef.mjs (de echte proef) en dry-run.mjs.
 * Alles hier leest, bouwt en tekent; uitzenden staat alleen in proef.mjs, achter een ACK.
 */
import { DELEGATE_ID, check } from './config.mjs';
import { prevoutsOf } from './daemon.mjs';
import { buildPairingRequest, checkPairingRequest, signPairingRequest, assertNoDelegatorProfile } from './pairing-request.mjs';
import { buildBundledUpdate, checkBundledUpdate } from './writer.mjs';

/**
 * Tekent een hash van 32 bytes met een VerusID waarvan de sleutel in de daemon zit
 * (`signdata`), zoals de testspeler. Geeft base64.
 * @param {(method: string, params?: any[]) => Promise<any>} rpc @param {string} identityId
 */
export const daemonSigner = (rpc, identityId) => async (/** @type {Buffer} */ hash) => {
  const signed = await rpc('signdata', [{ address: identityId, datahash: Buffer.from(hash).toString('hex') }]);
  check(typeof signed?.signature === 'string', 'NO_SIGNATURE', `The daemon did not sign as ${identityId}`);
  return signed.signature;
};

/**
 * Bouwt, tekent (als D) en controleert de koppel-QR.
 * `daemonSdk` kijkt de handtekening na zoals Verus Mobile (verifyGenericRequest, ook het
 * delegator-profiel). Op de eigen daemon: api.verustest.net weigert `getblock <hoogte> 1`, dat de
 * SDK daarvoor vraagt, en v2api.verustest.net (die van Mobile) vraagt een app-sleutel.
 * @param {{ daemonRpc: Function, daemonSdk: any, publicRpc: Function, replyAddress: string, returnUrl: string,
 *           userId?: string, ttlSeconds?: number }} input
 */
export async function makePairingRequest({ daemonRpc, daemonSdk, publicRpc, replyAddress, returnUrl, userId, ttlSeconds }) {
  const arcade = await publicRpc('getidentitycontent', ['Arcade@']);
  assertNoDelegatorProfile(arcade?.identity?.contentmultimap ?? {});
  const request = buildPairingRequest({ replyAddress, returnUrl, userId, ttlSeconds });
  await signPairingRequest(request, daemonSigner(daemonRpc, DELEGATE_ID));
  const daemonCheck = await daemonRpc('verifysignature', [{
    address: DELEGATE_ID, signature: request.signature.signatureAsVch.toString('base64'), datahash: request.getRawDataSha256().toString('hex'),
  }]);
  check(daemonCheck?.signaturestatus === 'verified', 'INVALID_SIGNATURE', 'The daemon does not verify the signature of D');
  // Zoals Verus Mobile het nakijkt (SDK), maar tegen de eigen daemon.
  const sdkValid = await daemonSdk.verifyGenericRequest(request);
  check(sdkValid === true, 'INVALID_SIGNATURE', 'The SDK does not verify the signature of D');
  const summary = checkPairingRequest(request, { replyAddress });
  return { request, ...summary, sdkValid, daemonStatus: daemonCheck.signaturestatus };
}

/**
 * Bouwt, tekent en controleert de gebundelde schrijfactie (niet uitzenden).
 * @param {{
 *   rpc: Function, sdk: any,
 *   entries: Array<{ id: string, keyId: string, value: any, publicBytes?: Uint8Array, privateBytes?: Uint8Array, channelIvk?: Uint8Array }>,
 *   payer: string,
 * }} input
 */
export async function prepareWrite({ rpc, sdk, entries, payer }) {
  const info = await rpc('getinfo');
  const prepared = [];
  for (const entry of entries) {
    const identity = await rpc('getidentity', [entry.id]);
    check(identity?.identity?.identityaddress === entry.id, 'NO_IDENTITY', `${entry.id} does not exist`);
    check(identity.blockheight > 0 && identity.blockheight <= info.blocks, 'UNCONFIRMED', `${entry.id} has an unconfirmed update: wait for it first`);
    const rawTransaction = await rpc('getrawtransaction', [identity.txid, 0]);
    const definition = await rpc('getrawtransaction', [identity.txid, 1]);
    const vout = definition.vout.findIndex((o) => o.scriptPubKey?.identityprimary?.identityaddress === entry.id);
    check(vout >= 0, 'NO_IDENTITY', `No definition output for ${entry.id}`);
    prepared.push({ ...entry, identity, rawTransaction, outpoint: { txid: identity.txid, vout } });
  }
  const utxos = await rpc('getaddressutxos', [{ addresses: [payer] }]);
  const built = await buildBundledUpdate({ client: sdk, entries: prepared, payer, utxos, currentHeight: info.blocks });
  const signed = await rpc('signrawtransaction', [built.hex]);
  check(signed?.complete === true, 'NOT_SIGNED', `The daemon could not sign every input${signed?.errors ? `: ${JSON.stringify(signed.errors).slice(0, 300)}` : ''}`);
  const decoded = await rpc('decoderawtransaction', [signed.hex]);
  const prevouts = await prevoutsOf(rpc, decoded);
  const expected = prepared.map((p) => ({
    id: p.id, current: p.identity.identity, outpoint: p.outpoint, keyId: p.keyId,
    publicBytes: p.publicBytes, privateBytes: p.privateBytes, channelIvk: p.channelIvk,
  }));
  const result = checkBundledUpdate({ decoded, prevouts, expected, payer });
  return { signedHex: signed.hex, decoded, prevouts, expected, check: result, sizeBytes: signed.hex.length / 2, height: info.blocks };
}
