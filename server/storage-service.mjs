/**
 * V1: koppelen van een opslag-ID per speler ("Bewaar automatisch"). Ontwerp:
 * werkmap/plan/v1-opslag-id.md (privé). De bouwstenen (eigen SDK-versies) staan in dream/.
 *
 *   createPairing   ingelogde speler kiest privé of openbaar → koppel-QR, getekend door D, met een
 *                   opslag-ID uit de voorraad als cadeau (als er een is)
 *   acceptResponse  het antwoord van Verus Mobile (via het terugkeeradres): ontsleutelen, de
 *                   handtekening van de speler nakijken (SDK op de eigen daemon), de opslag-ID op de
 *                   chain nakijken (sleutel van D erop, de speler als intrekautoriteit), bewaren
 *   status / current / stop
 *
 * De server zendt hier nooit iets uit: Mobile doet de transactie. Het antwoord-adres van elke QR
 * volgt uit een geheim in server/data/storage/ en het request-ID; de leessleutel van het kanaal
 * staat alleen in de database onder server/data/ en verlaat deze dienst nooit.
 */
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { replyKeyFromSecret } from '../dream/channel-crypto.mjs';
import { ARCADE_ID, isIAddress } from '../dream/config.mjs';
import { daemonSigner } from '../dream/daemon.mjs';
import { findGiftKey } from '../dream/gift-inventory.mjs';
import { buildPairingRequest, checkPairingRequest, newRequestId, readStoredRequest, signPairingRequest } from '../dream/pairing-request.mjs';
import { readPairingResponse } from '../dream/pairing-response.mjs';

export const STORAGE_RETURN_PATH = '/verus/storage/return';
export const STORAGE_DONE_PATH = '/verus/storage/ontvangen';
/** Scannen, goedkeuren, op een blok wachten (op testnet soms ±15 min) en "Notify app": ruim. */
export const PAIRING_TTL_SECONDS = 2 * 60 * 60;
/** Het cadeau blijft nog even gereserveerd na het verlopen van de QR (een late bevestiging). */
const GIFT_HOLD_MS = 30 * 60 * 1000;

export class StorageServiceError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'StorageServiceError';
    this.code = code;
    this.status = status;
  }
}
const fail = (code, message, status) => { throw new StorageServiceError(code, message, status); };

/** Wat de app en de speler mogen zien: nooit de leessleutel, het antwoord of de QR van een ander. */
function summary(pairing, giftName = null) {
  if (!pairing) return null;
  return {
    requestId: pairing.requestId,
    status: pairing.status,
    visibility: pairing.visibility,
    storage: pairing.storage,
    gift: pairing.giftIdentityAddress ? { identityAddress: pairing.giftIdentityAddress, name: giftName } : null,
    createdAt: new Date(pairing.createdAtMs).toISOString(),
    expiresAt: new Date(pairing.expiresAtMs).toISOString(),
    activatedAt: pairing.activatedAtMs ? new Date(pairing.activatedAtMs).toISOString() : null,
    stoppedAt: pairing.stoppedAtMs ? new Date(pairing.stoppedAtMs).toISOString() : null,
    stopReason: pairing.stopReason,
    failureReason: pairing.failureReason,
  };
}

export class StoragePairingService {
  /**
   * @param {{
   *   store: import('./db/storage-repository.mjs').StorageRepository,
   *   daemon: { rpc: (method: string, params?: any[]) => Promise<any>, sdk: () => any },
   *   delegateId: string, appId?: string, origin: string, dataDir: string,
   *   now?: () => number, ttlSeconds?: number,
   * }} options
   */
  constructor({ store, daemon, delegateId, appId = ARCADE_ID, origin, dataDir, now = Date.now, ttlSeconds = PAIRING_TTL_SECONDS }) {
    if (!isIAddress(delegateId)) throw new Error('StoragePairingService needs the i-address of D');
    this.store = store;
    this.daemon = daemon;
    this.delegateId = delegateId;
    this.appId = appId;
    this.origin = origin.replace(/\/+$/, '');
    this.dataDir = dataDir;
    this.giftDir = path.join(dataDir, 'storage-gifts');
    this.now = now;
    this.ttlSeconds = ttlSeconds;
  }

  /** Eén geheim per server (aangemaakt bij het eerste gebruik); per QR een afgeleid antwoord-adres. */
  #replyKey(requestId) {
    const file = path.join(this.dataDir, 'storage', 'reply-master.json');
    let master;
    if (fs.existsSync(file)) {
      master = JSON.parse(fs.readFileSync(file, 'utf8')).secretHex;
    } else {
      master = randomBytes(32).toString('hex');
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, `${JSON.stringify({ secretHex: master, createdAt: new Date(this.now()).toISOString() }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    }
    if (!/^[0-9a-f]{64}$/.test(master ?? '')) fail('REPLY_SECRET_INVALID', 'The reply secret is unreadable', 500);
    return replyKeyFromSecret(createHmac('sha256', Buffer.from(master, 'hex')).update(`arcade-storage-reply:${requestId}`).digest('hex'));
  }

  async #identity(id) {
    try {
      return await this.daemon.rpc('getidentity', [id]);
    } catch (error) {
      if (error?.code === -5) return null;
      throw error;
    }
  }

  /**
   * Een nieuwe koppel-QR voor de ingelogde speler. Eist een privé-adres op zijn ID: Verus Mobile
   * versleutelt de goedkeuring daarheen (encryptCredentials.js 60–74).
   * @param {{ player: string, visibility: 'private'|'public' }} input
   */
  async createPairing({ player, visibility }) {
    if (!isIAddress(player)) fail('NOT_AUTHENTICATED', 'Log in first', 401);
    if (!['private', 'public'].includes(visibility)) fail('INVALID_VISIBILITY', 'Choose private or public');
    if ([this.appId, this.delegateId].includes(player)) fail('INVALID_PLAYER', 'This identity cannot link storage');
    const own = await this.#identity(player);
    if (!own?.identity) fail('PLAYER_NOT_FOUND', 'Your VerusID was not found on the chain', 409);
    if (!own.identity.privateaddress) fail('NO_PRIVATE_ADDRESS', 'Your VerusID needs a private (z) address first: set it in Verus Mobile (Modify identity)', 409);

    const now = this.now();
    this.store.expireOpenPairings(now);
    this.store.releaseExpiredReservations(now);
    const requestId = newRequestId();
    const expiresAtMs = now + this.ttlSeconds * 1000;
    const reserved = this.store.reserveGift({ requestId, untilMs: expiresAtMs + GIFT_HOLD_MS, now });
    let gift = null;
    try {
      if (reserved) {
        const key = findGiftKey(this.giftDir, reserved.identityAddress);
        if (key.giftAddress !== reserved.giftPrimaryAddress) fail('GIFT_KEY_MISMATCH', 'The gift key does not match the inventory', 500);
        gift = { entropyHex: key.entropyHex, identityAddress: reserved.identityAddress, giftAddress: key.giftAddress, name: key.name };
      }
      const reply = this.#replyKey(requestId);
      const returnUrl = `${this.origin}${STORAGE_RETURN_PATH}?request=${requestId}`;
      const request = buildPairingRequest({
        delegateId: this.delegateId, appId: this.appId, replyAddress: reply.address, returnUrl, requestId, userId: player,
        nowSeconds: Math.floor(now / 1000), ttlSeconds: this.ttlSeconds,
        ...(gift ? { gift: { entropyHex: gift.entropyHex, identityAddress: gift.identityAddress } } : {}),
      });
      await signPairingRequest(request, daemonSigner(this.daemon.rpc, this.delegateId));
      const checked = checkPairingRequest(request, {
        delegateId: this.delegateId, appId: this.appId, replyAddress: reply.address, nowSeconds: Math.floor(now / 1000),
        ...(gift ? { gift: { identityAddress: gift.identityAddress, giftAddress: gift.giftAddress } } : {}),
      });
      // Zoals Mobile het nakijkt (SDK), maar tegen de eigen daemon (de publieke node weigert getblock h 1).
      if ((await this.daemon.sdk().verifyGenericRequest(request)) !== true) fail('SIGNATURE_FAILED', 'The pairing request did not verify', 500);
      const pairing = this.store.createPairing({
        requestId, player, visibility, delegate: this.delegateId, giftIdentityAddress: gift?.identityAddress ?? null,
        requestHex: request.toBuffer().toString('hex'), walletUri: checked.deeplink, createdAtMs: now, expiresAtMs,
      });
      return { ...summary(pairing, gift?.name ?? null), deeplink: checked.deeplink, deeplinkChars: checked.deeplinkChars };
    } catch (error) {
      if (reserved) this.store.releaseReservation({ requestId, now: this.now() });
      throw error;
    }
  }

  /**
   * Het antwoord van Verus Mobile op een koppel-QR. Geeft de nieuwe stand terug; gooit een
   * StorageServiceError met een code bij elke afwijking (de koppeling wordt dan `failed`).
   * @param {{ requestId: string, responseBytes: Buffer }} input
   */
  async acceptResponse({ requestId, responseBytes }) {
    const now = this.now();
    const pairing = this.store.getPairing(requestId);
    if (!pairing) fail('PAIRING_NOT_FOUND', 'Unknown pairing request', 404);
    if (pairing.status !== 'open') {
      // Mobile kan opnieuw afleveren ("Notify app again"): hetzelfde antwoord is geen fout.
      if (pairing.responseHex && pairing.responseHex === responseBytes.toString('hex')) return summary(pairing);
      fail('PAIRING_NOT_OPEN', `This pairing is ${pairing.status}`, 409);
    }
    if (pairing.expiresAtMs <= now) fail('PAIRING_EXPIRED', 'This pairing request has expired', 410);
    const request = readStoredRequest(pairing.requestHex);
    const responseHex = responseBytes.toString('hex');
    const failWith = (code, message) => {
      this.store.failPairing({ requestId, reason: code, responseHex, now: this.now() });
      this.store.releaseReservation({ requestId, now: this.now() });
      fail(code, message, 422);
    };
    let result;
    try {
      const sdk = this.daemon.sdk();
      result = await readPairingResponse({
        responseBytes, request, replyIvk: this.#replyKey(requestId).ivk, expectedUserId: pairing.player, appId: this.appId,
        verifySignature: (response, req, user, decrypt) => sdk.verifyAppAuthorizationResponse(response, req, user, undefined, decrypt),
      });
    } catch (error) {
      failWith(error?.code ?? 'RESPONSE_INVALID', error?.message ?? 'The response does not verify');
    }
    if (result.outcome === 'rejected') {
      this.store.releaseReservation({ requestId, now });
      return summary(this.store.rejectPairing({ requestId, responseHex, now }));
    }
    if (result.outcome !== 'success') failWith('RESPONSE_FAILED', 'Verus Mobile reports a failed approval');
    if (result.storageIds.length !== 1) failWith('ONE_STORAGE', 'Link exactly one storage identity');
    const storage = result.storageIds[0];

    // Op de chain: de goedkeuringstransactie is bevestigd, de sleutel van D staat op S, de speler is intrekautoriteit.
    const [onChain, delegate] = await Promise.all([this.#identity(storage), this.#identity(this.delegateId)]);
    const s = onChain?.identity;
    if (!s || !(onChain.blockheight > 0)) failWith('STORAGE_NOT_CONFIRMED', 'The storage identity is not confirmed on the chain yet');
    const delegateKeys = delegate?.identity?.primaryaddresses ?? [];
    if (!delegateKeys.length || !delegateKeys.every((k) => s.primaryaddresses.includes(k))) failWith('NO_DELEGATE_KEY', 'The storage identity does not carry the server key');
    if (s.revocationauthority !== pairing.player) failWith('STORAGE_AUTHORITY', 'Choose your own VerusID as revocation authority of the storage');

    if (pairing.giftIdentityAddress) {
      if (storage === pairing.giftIdentityAddress) {
        const gift = this.store.getGift(storage);
        if (gift && ['available', 'reserved'].includes(gift.status)) this.store.markGiftClaimed({ identityAddress: storage, claimedBy: pairing.player, now });
      } else {
        this.store.releaseReservation({ requestId, now });
      }
    }
    try {
      return summary(this.store.activatePairing({
        requestId, responseHex, storage, channelAddress: result.channel.address, channelIvk: result.channel.ivkHex, now,
      }));
    } catch (error) {
      if (error?.code === 'STORAGE_IN_USE') failWith('STORAGE_IN_USE', 'This storage identity is linked to another player');
      throw error;
    }
  }

  /** De stand van een eigen koppel-QR. */
  status({ requestId, player }) {
    const pairing = this.store.getPairing(requestId);
    if (!pairing || pairing.player !== player) fail('PAIRING_NOT_FOUND', 'Unknown pairing request', 404);
    return summary(pairing);
  }

  /** De actieve koppeling van de speler, of null. */
  current({ player }) {
    return summary(this.store.activePairingForPlayer(player));
  }

  /** "Stop automatisch bewaren": de server schrijft niets meer. */
  stop({ player }) {
    const active = this.store.activePairingForPlayer(player);
    if (!active) fail('NOT_LINKED', 'No storage is linked', 404);
    return summary(this.store.stopPairing({ requestId: active.requestId, reason: 'player', now: this.now() }));
  }
}
