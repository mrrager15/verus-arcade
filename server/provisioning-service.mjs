/**
 * Fase 9-B: "kies je naam". Een speler zonder VerusID vraagt via Verus Mobile een
 * gratis naam (`naam.VRSCTEST@`); Arcade registreert die later en betaalt.
 *
 * Deze service doet stap 1 van het ontwerp (werkmap/plan/fase-9-provisioning.md):
 *   - de QR maken, met de herstelkeuze van de speler ('self' of 'arcade');
 *   - de aanvraag van de wallet aannemen (webhook): handtekening, QR, naamregels,
 *     naam vrij op de chain, één lopende aanvraag per naam en per wallet-adres;
 *   - Mobile antwoorden met een getekend "pending" (of "failed" met de reden),
 *     en later via de info-URI de stand geven.
 * Registreren doet ze niet: dat is een operator-stap, na goedkeuring per naam.
 */
import { randomBytes } from 'node:crypto';

import { RepositoryConflictError } from './db/repository.mjs';
import { TESTNET_SYSTEM_ID, VerusRequestError } from './verus/requests.mjs';
import {
  PROVISIONING_ERROR_KEYS, PROVISIONING_PARENT_ID, PROVISIONING_PARENT_NAME, createProvisioningRequest,
  nativeIdentityAddress, parseProvisioningSubmission, signProvisioningResponse, storedProvisioningRequest,
} from './verus/provisioning-requests.mjs';

export const RECOVERY_CHOICES = Object.freeze(['self', 'arcade']);
const QR_TTL_MS = 30 * 60_000;
const MAX_OPEN_REQUESTS = 200;
/** Een aanvraag van de wallet mag hoogstens zoveel ouder of jonger zijn dan onze klok. */
const SUBMISSION_CLOCK_SKEW_S = 60 * 60;

/** Kleine letters, cijfers en een streepje; 3–24 tekens; begint met een letter, eindigt niet op een streepje. */
const NAME_PATTERN = /^[a-z][a-z0-9-]{1,22}[a-z0-9]$/;
const RESERVED_NAMES = new Set(['admin', 'administrator', 'operator', 'support', 'official', 'moderator', 'system', 'root', 'verus', 'vrsc', 'vrsctest', 'test']);

/**
 * Regels voor een naam die wij registreren (strenger dan Verus zelf).
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkName(name) {
  if (typeof name !== 'string' || name.length === 0) return { ok: false, reason: 'Choose a name.' };
  if (/[.@]/.test(name)) return { ok: false, reason: 'A name cannot contain a dot or @.' };
  if (name !== name.toLowerCase()) return { ok: false, reason: 'Use lowercase letters only.' };
  if (name.length < 3 || name.length > 24) return { ok: false, reason: 'A name has 3 to 24 characters.' };
  if (!NAME_PATTERN.test(name) || name.includes('--')) {
    return { ok: false, reason: 'Use letters, digits and single dashes; start with a letter and end with a letter or digit.' };
  }
  if (RESERVED_NAMES.has(name) || name.includes('arcade')) return { ok: false, reason: 'This name is reserved. Choose another one.' };
  return { ok: true };
}

export class ProvisioningError extends Error {
  constructor(code, message, httpStatus) {
    super(message);
    this.name = 'ProvisioningError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const PENDING_STATES = new Set(['requested', 'approved', 'committed', 'registered']);

export class ProvisioningService {
  /**
   * @param {{ store: import('./db/provisioning-repository.mjs').ProvisioningRepository,
   *           verus: import('./verus/requests.mjs').VerusRequests, origin: string,
   *           identityExists: (identityAddress: string) => Promise<boolean>,
   *           now?: () => number, qrTtlMs?: number, maxOpenRequests?: number,
   *           buildRequest?: typeof createProvisioningRequest, signResponse?: typeof signProvisioningResponse }} options
   * `buildRequest` en `signResponse` zijn alleen voor tests (zonder daemon of sleutel).
   */
  constructor({
    store, verus, origin, identityExists, now = () => Date.now(), qrTtlMs = QR_TTL_MS, maxOpenRequests = MAX_OPEN_REQUESTS,
    buildRequest = createProvisioningRequest, signResponse = signProvisioningResponse,
  }) {
    this.buildRequest = buildRequest;
    this.signResponse = signResponse;
    this.store = store;
    this.verus = verus;
    this.origin = origin.replace(/\/+$/, '');
    this.identityExists = identityExists;
    this.now = now;
    this.qrTtlMs = qrTtlMs;
    this.maxOpenRequests = maxOpenRequests;
  }

  get webhookUrl() { return `${this.origin}/api/v1/provisioning/webhook`; }

  infoUri(requestId) { return `${this.webhookUrl}/${requestId}/status`; }

  /** Wat de site over een aanvraag mag tonen (geen getekende bytes, geen aanvraag-JSON). */
  view(row) {
    return {
      requestId: row.requestId,
      status: row.status,
      recovery: row.recovery,
      createdAtMs: row.createdAtMs,
      expiresAtMs: row.expiresAtMs,
      walletUri: row.status === 'open' ? row.walletUri : null,
      name: row.name,
      fullyQualifiedName: row.name ? `${row.name}.${PROVISIONING_PARENT_NAME}@` : null,
      identityAddress: row.identityAddress,
      primaryAddress: row.primaryAddress,
      commitmentTxid: row.commitmentTxid,
      registrationTxid: row.registrationTxid,
      error: row.status === 'failed' ? row.errorDesc : null,
    };
  }

  /** Nieuwe QR met de herstelkeuze van de speler. */
  async createRequest({ recovery }) {
    if (!RECOVERY_CHOICES.includes(recovery)) {
      throw new ProvisioningError('INVALID_RECOVERY', 'Choose who may recover the identity: self or arcade', 400);
    }
    const now = this.now();
    this.store.expireOpen(now);
    if (this.store.countOpen(now) >= this.maxOpenRequests) {
      throw new ProvisioningError('TOO_MANY_OPEN_REQUESTS', 'Too many open name requests; try again later', 429);
    }
    const built = await this.buildRequest(this.verus, { webhookUrl: this.webhookUrl, requestIdHex: randomBytes(20).toString('hex') });
    const row = this.store.createOpen({
      requestId: built.requestId, requestHex: built.requestHex, walletUri: built.walletUri, recovery,
      createdAtMs: now, expiresAtMs: now + this.qrTtlMs,
    });
    return this.view(row);
  }

  getRequest(requestId) {
    this.store.expireOpen(this.now());
    const row = typeof requestId === 'string' ? this.store.get(requestId) : null;
    if (!row) throw new ProvisioningError('PROVISIONING_NOT_FOUND', 'Unknown name request', 404);
    return this.view(row);
  }

  /**
   * De webhook: de aanvraag van Verus Mobile. Geeft het HTTP-antwoord terug.
   * Een ongeldige of onbekende aanvraag krijgt een gewone fout (Mobile toont dan
   * een algemene melding); een geldige aanvraag die we niet kunnen aannemen krijgt
   * een getekend "failed" met de reden, die Mobile aan de speler toont.
   * @returns {Promise<{ httpStatus: number, json: object }>}
   */
  async submit(body) {
    let parsed;
    try {
      parsed = await parseProvisioningSubmission(body);
    } catch (error) {
      if (error instanceof VerusRequestError) return { httpStatus: 400, json: { error: { code: error.code, message: error.message } } };
      throw error;
    }
    const now = this.now();
    this.store.expireOpen(now);
    const row = this.store.get(parsed.challengeId);
    if (!row) return { httpStatus: 404, json: { error: { code: 'PROVISIONING_NOT_FOUND', message: 'Unknown name request' } } };
    const fail = (errorDesc, errorKey = PROVISIONING_ERROR_KEYS.unknown) => this.#respond(parsed.request, row.requestId, { state: 'failed', errorKey, errorDesc });

    // Dezelfde aanvraag opnieuw (Mobile post vóór het ons antwoord controleert): zelfde antwoord.
    if (row.status !== 'open') {
      if (row.name === parsed.name && row.primaryAddress === parsed.signingAddress) return this.#respondFor(row, parsed.request);
      return fail(row.status === 'expired' ? 'This name request has expired. Ask for a new QR code.' : 'This QR code was already used. Ask for a new one.');
    }
    if (parsed.systemId !== TESTNET_SYSTEM_ID || parsed.parent !== PROVISIONING_PARENT_ID) {
      return fail('This QR code is for VRSCTEST names only.');
    }
    if (Math.abs(parsed.createdAt - now / 1000) > SUBMISSION_CLOCK_SKEW_S) return fail('The wallet clock is off; check the time on your phone.');
    const nameCheck = checkName(parsed.name);
    if (!nameCheck.ok) return fail(nameCheck.reason);

    const identityAddress = nativeIdentityAddress(parsed.name);
    if (await this.identityExists(identityAddress)) return fail('This name is already taken. Choose another one.', PROVISIONING_ERROR_KEYS.nameTaken);

    let requested;
    try {
      requested = this.store.markRequested({
        requestId: row.requestId, name: parsed.name, identityAddress, primaryAddress: parsed.signingAddress,
        walletRequestJson: parsed.json, now,
      });
    } catch (error) {
      if (!(error instanceof RepositoryConflictError)) throw error;
      if (error.code === 'NAME_ALREADY_REQUESTED') return fail('Someone already asked for this name. Choose another one.', PROVISIONING_ERROR_KEYS.nameTaken);
      if (error.code === 'ADDRESS_HAS_REQUEST') return fail('This wallet already asked for a name.');
      return fail('This QR code was already used. Ask for a new one.');
    }
    return this.#respondFor(requested, parsed.request);
  }

  /** De info-URI: Mobile vraagt na ±10 minuten de stand (vooral om "failed" te zien). */
  async infoStatus(requestId) {
    const row = typeof requestId === 'string' ? this.store.get(requestId) : null;
    if (!row?.walletRequestJson) throw new ProvisioningError('PROVISIONING_NOT_FOUND', 'Unknown name request', 404);
    return this.#respondFor(row, storedProvisioningRequest(row.walletRequestJson));
  }

  #respondFor(row, request) {
    const common = { identityAddress: row.identityAddress, commitmentTxid: row.commitmentTxid ?? undefined, registrationTxid: row.registrationTxid ?? undefined };
    if (row.status === 'complete') return this.#respond(request, row.requestId, { state: 'complete', ...common });
    if (row.status === 'failed') return this.#respond(request, row.requestId, { state: 'failed', errorKey: row.errorKey ?? undefined, errorDesc: row.errorDesc ?? 'The name could not be registered.', ...common });
    if (PENDING_STATES.has(row.status)) return this.#respond(request, row.requestId, { state: 'pending', ...common });
    throw new ProvisioningError('PROVISIONING_NOT_FOUND', 'Unknown name request', 404);
  }

  async #respond(request, requestId, fields) {
    const json = await this.signResponse(this.verus, {
      request, decisionId: requestId, infoUri: this.infoUri(requestId), ...fields,
    });
    return { httpStatus: 200, json };
  }
}
