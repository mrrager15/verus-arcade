/**
 * Nagebootste wallet voor tests: beantwoordt de verzoeken van Arcade zoals Verus
 * Mobile dat doet, met een test-ID waarvan de sleutel in de eigen VRSCTEST-daemon zit.
 *
 *   inloggen            AuthenticationRequest   → AuthenticationResponse
 *   poging tekenen      DataPacketRequest       → DataResponse met handtekening
 *   in de ID zetten     IdentityUpdateRequest   → IdentityUpdateResponse met txid
 *
 * Tekenen doet de daemon (`signdata` over de hash van het antwoord); dit proces ziet
 * nooit een sleutel. De wallet zendt zelf NIETS uit: bij een IdentityUpdateRequest
 * laat hij de daemon de transactie alleen bouwen en tekenen (`updateidentity` met
 * `returntx`). Uitzenden kan alleen via een meegegeven `broadcast` (e2e-live.mjs); dan
 * betaalt de test-ID de fee uit haar eigen saldo, en controleert de wallet vooraf dat de
 * transactie niets anders doet en hoogstens MAX_FEE_SATS kost.
 *
 * Zoals een echte wallet weigert hij een verzoek dat niet van de verwachte dienst
 * komt, niet voor testnet is, of meer wil wijzigen dan inhoud van de eigen ID.
 */
import { createHash } from 'node:crypto';

import {
  GENERIC_RESPONSE_QUERY_KEY, P, TESTNET_SYSTEM_ID, compact, compactId, exactParse, nativeHeight,
} from '../../server/verus/requests.mjs';

const sha256 = (data) => createHash('sha256').update(data).digest();
const HASH_SHA256 = 5;
const CONTAINS_NAME_AND_PARENT_ONLY = 3;
const COIN = 100_000_000;
/** Fee per update, zoals Verus Mobile ze betaalt (±0,0049), en de harde bovengrens. */
export const FEE_SATS = 500_000;
export const MAX_FEE_SATS = 1_000_000;

/** Alles wat deze wallet van de daemon mag vragen; nooit iets dat uitzendt. */
const RPC_ALLOWED = new Set(['getinfo', 'getidentity', 'signdata', 'verifysignature', 'updateidentity', 'decoderawtransaction', 'getaddressutxos']);

export class TestWalletError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'TestWalletError';
    this.code = code;
  }
}

function refuse(ok, code, message) {
  if (!ok) throw new TestWalletError(code, message);
}

export class TestWallet {
  #rpc;

  /**
   * @param {{
   *   rpc: (method: string, params?: any[]) => Promise<any>,
   *   identityId: string,
   *   serviceId: string,
   *   broadcast?: ((rawTransaction: string) => Promise<string>) | null,
   *   now?: () => number,
   * }} options  `serviceId`: de enige ID waarvan verzoeken aanvaard worden (Arcade@)
   */
  constructor({ rpc, identityId, serviceId, broadcast = null, now = () => Date.now() }) {
    this.#rpc = rpc;
    this.identityId = identityId;
    this.serviceId = serviceId;
    this.broadcast = broadcast;
    this.now = now;
  }

  async #call(method, params) {
    refuse(RPC_ALLOWED.has(method), 'RPC_NOT_ALLOWED', `The test wallet never calls ${method}`);
    if (method === 'updateidentity') refuse(params[1] === true, 'RPC_NOT_ALLOWED', 'The test wallet only builds updates (returntx)');
    return this.#rpc(method, params);
  }

  /** Native VerusID-handtekening van de test-ID over een hash van 32 bytes. */
  async sign(hash, identityId = this.identityId) {
    const signed = await this.#call('signdata', [{ address: identityId, datahash: hash.toString('hex') }]);
    const bytes = Buffer.from(String(signed?.signature ?? ''), 'base64');
    nativeHeight(bytes); // vorm: één handtekening, versie 2, sha256
    return bytes;
  }

  /**
   * Leest een deeplink (de inhoud van de QR) en controleert wie hem tekende.
   * @param {string} walletUri
   */
  async open(walletUri) {
    let request;
    try { request = P.GenericRequest.fromWalletDeeplinkUri(walletUri); } catch {
      throw new TestWalletError('MALFORMED_REQUEST', 'This is not a readable Verus request');
    }
    refuse(request.isTestnet() && request.isSigned(), 'UNSUPPORTED_REQUEST', 'Only signed VRSCTEST requests are accepted');
    refuse(compactId(request.signature.systemID) === TESTNET_SYSTEM_ID, 'UNSUPPORTED_REQUEST', 'The request is for another chain');
    refuse(compactId(request.signature.identityID) === this.serviceId, 'UNKNOWN_SERVICE', 'The request was not signed by the expected service');
    const verified = await this.#call('verifysignature', [{
      address: this.serviceId,
      signature: request.signature.signatureAsVch.toString('base64'),
      datahash: request.getRawDataSha256().toString('hex'),
    }]);
    refuse(verified?.signaturestatus === 'verified', 'INVALID_REQUEST_SIGNATURE', 'The service signature on the request is invalid');
    refuse(request.details?.length === 1, 'UNSUPPORTED_REQUEST', 'Expected exactly one request');
    refuse(request.responseURIs?.length === 1, 'UNSUPPORTED_REQUEST', 'Expected exactly one return address');
    const [detail] = request.details;
    const kind = detail instanceof P.AuthenticationRequestOrdinalVDXFObject ? 'login'
      : detail instanceof P.DataPacketRequestOrdinalVDXFObject ? 'sign'
        : detail instanceof P.IdentityUpdateRequestOrdinalVDXFObject ? 'publish' : null;
    refuse(kind !== null, 'UNSUPPORTED_REQUEST', 'Unknown kind of request');
    const [uri] = request.responseURIs;
    return {
      kind, request, detail: detail.data,
      returnTo: { url: uri.getUriString(), redirect: uri.type.eq(P.ResponseURI.TYPE_REDIRECT) },
    };
  }

  /**
   * "Scannen en goedkeuren": leest het verzoek en maakt het getekende antwoord.
   * @param {string} walletUri
   * @param {{ signAs?: string }} [options]  `signAs`: antwoord met een andere ID (om een weigering te testen)
   */
  async approve(walletUri, { signAs = this.identityId } = {}) {
    const opened = await this.open(walletUri);
    const { kind, request, detail } = opened;
    const made = kind === 'login' ? { details: new P.AuthenticationResponseOrdinalVDXFObject({ data: new P.AuthenticationResponseDetails({}) }) }
      : kind === 'sign' ? await this.#signedData(detail, signAs)
        : await this.#identityUpdate(detail);

    const response = new P.GenericResponse({
      version: new P.BigNumber(1),
      ...(request.requestID ? { requestID: request.requestID } : {}),
      createdAt: new P.BigNumber(Math.floor(this.now() / 1000)),
      requestHash: request.getRawDataSha256(),
      requestHashType: new P.BigNumber(HASH_SHA256),
      handledBy: P.VERUS_MOBILE_GENERIC_REQUEST_HANDLER_ID,
      // Mobile laat de versie van de buitenste envelop weg (0); zie signatureWrapper in requests.mjs.
      signature: new P.VerifiableSignatureData({
        version: new P.BigNumber(0), isTestnet: true,
        systemID: compact(TESTNET_SYSTEM_ID), identityID: compact(signAs),
      }),
      details: [made.details],
    });
    response.setIsTestnet();
    response.setSigned();
    response.signature.signatureAsVch = await this.sign(response.getRawDataSha256(), signAs);
    const body = response.toBuffer();
    exactParse(new P.GenericResponse(), body);
    return { kind, body, returnTo: opened.returnTo, txid: made.txid ?? null, transaction: made.transaction ?? null, broadcast: made.broadcast ?? false };
  }

  /** De tekst die de speler op zijn scherm ziet, getekend met zijn ID. */
  async #signedData(detail, signAs) {
    refuse(detail.signableObjects?.length === 1 && typeof detail.signableObjects[0] === 'string', 'UNSUPPORTED_REQUEST', 'Expected one text to sign');
    const hash = sha256(Buffer.from(detail.signableObjects[0], 'utf8'));
    const signature = new P.SignatureData({
      version: new P.BigNumber(1), systemID: TESTNET_SYSTEM_ID, hashType: new P.BigNumber(HASH_SHA256),
      signatureHash: hash, identityID: signAs, sigType: new P.BigNumber(1),
      vdxfKeys: [], vdxfKeyNames: [], boundHashes: [], signatureAsVch: await this.sign(hash, signAs),
    });
    const value = new P.VdxfUniValue({ values: [{ [P.SignatureDataKey.vdxfid]: signature }] });
    const data = new P.DataDescriptor({ version: new P.BigNumber(1), flags: new P.BigNumber(0), objectdata: value.toBuffer() });
    return {
      details: new P.DataResponseOrdinalVDXFObject({
        data: new P.DataResponseDetails({ flags: new P.BigNumber(1), requestID: detail.requestID, data }),
      }),
    };
  }

  /**
   * De gevraagde inhoud in de eigen ID. De daemon bouwt en tekent de transactie; er
   * gaat niets het netwerk op, tenzij de aanroeper een `broadcast` meegaf.
   */
  async #identityUpdate(detail) {
    const json = detail.toCLIJson();
    refuse(detail.identity?.contains?.toNumber() === CONTAINS_NAME_AND_PARENT_ONLY, 'UNSAFE_UPDATE', 'The request wants to change more than identity content');
    refuse(detail.getIdentityAddress(true) === this.identityId, 'UNSAFE_UPDATE', 'The request is for another identity');
    const keys = Object.keys(json.contentmultimap ?? {});
    refuse(keys.length === 1, 'UNSAFE_UPDATE', 'Expected content under exactly one key');
    const { blocks } = await this.#call('getinfo', []);
    refuse(!detail.expiryHeight || blocks <= detail.expiryHeight.toNumber(), 'REQUEST_EXPIRED', 'The request has expired');

    const update = { name: json.name, parent: json.parent, contentmultimap: json.contentmultimap };
    // Alleen bouwen: geen fee nodig. Echt uitzenden: fee en wisselgeld van en naar de eigen ID.
    const raw = await this.#call('updateidentity', this.broadcast ? [update, true, false, FEE_SATS / COIN, this.identityId] : [update, true]);
    refuse(typeof raw === 'string' && /^(?:[0-9a-f]{2})+$/i.test(raw), 'UPDATE_FAILED', 'The daemon did not return a transaction');
    const transaction = await this.#call('decoderawtransaction', [raw]);
    const txid = transaction.txid;
    if (this.broadcast) {
      await this.#checkSpending(transaction);
      refuse(await this.broadcast(raw) === txid, 'UPDATE_FAILED', 'The transaction was not accepted');
    }
    const response = new P.IdentityUpdateResponseDetails({ requestID: detail.requestID });
    response.setTxidFromString(txid);
    if (!response.containsTxid()) response.toggleContainsTxid();
    return {
      details: new P.IdentityUpdateResponseOrdinalVDXFObject({ data: response }),
      txid, transaction, broadcast: Boolean(this.broadcast),
    };
  }

  /** Alleen de eigen ID bijwerken en de fee betalen: geen andere munten, geen andere ontvanger. */
  async #checkSpending(transaction) {
    const current = await this.#call('getidentity', [this.identityId]);
    const unspent = await this.#call('getaddressutxos', [{ addresses: [this.identityId] }]);
    const coins = new Map(unspent.map((u) => [`${u.txid}:${u.outputIndex}`, u.satoshis]));
    let paid = 0;
    for (const input of transaction.vin) {
      if (input.txid === current.txid && input.vout === current.vout) continue;
      const sats = coins.get(`${input.txid}:${input.vout}`);
      refuse(sats !== undefined, 'UNSAFE_UPDATE', 'The update would spend coins of another address');
      paid += sats;
    }
    for (const output of transaction.vout) {
      const sats = output.valueSat ?? Math.round(output.value * COIN);
      if (sats === 0) continue;
      const addresses = new Set(output.scriptPubKey?.addresses ?? []);
      refuse(addresses.size === 1 && addresses.has(this.identityId), 'UNSAFE_UPDATE', 'The update would pay another address');
      paid -= sats;
    }
    refuse(paid > 0 && paid <= MAX_FEE_SATS, 'UNSAFE_UPDATE', `The update would cost ${paid / COIN}`);
  }

  /**
   * Het antwoord terugsturen zoals de telefoon: de browser openen met het antwoord in
   * de URL (redirect), of de bytes posten. Geeft de bestemming van de redirect terug.
   * @param {{ body: Buffer, returnTo: { url: string, redirect: boolean } }} approved
   * @param {typeof fetch} [fetchImpl]
   */
  async deliver({ body, returnTo }, fetchImpl = fetch) {
    if (!returnTo.redirect) {
      const posted = await fetchImpl(returnTo.url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body });
      return { status: posted.status, landing: null, error: posted.ok ? null : `HTTP_${posted.status}` };
    }
    const url = new URL(returnTo.url);
    url.searchParams.set(GENERIC_RESPONSE_QUERY_KEY, body.toString('base64url'));
    const answered = await fetchImpl(url, { redirect: 'manual' });
    const location = answered.headers.get('location');
    const landing = location ? new URL(location, url) : null;
    return { status: answered.status, landing: landing?.toString() ?? null, error: landing?.searchParams.get('returnError') ?? (landing ? null : `HTTP_${answered.status}`) };
  }
}
