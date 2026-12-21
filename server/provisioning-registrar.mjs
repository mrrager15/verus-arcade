/**
 * Fase 9-B stap 2: een goedgekeurde naam echt registreren op VRSCTEST.
 *
 * Alleen een operator-commando gebruikt dit (scripts/operator/provision.mjs, met ACK),
 * en alleen na Simons goedkeuring voor die ene naam. De webserver registreert nooit.
 *
 * Verloop per aanvraag (status in provisioning_requests):
 *   approved   → `registernamecommitment` (de daemon zendt die zelf uit, ±0,0002)
 *   committed  → na 1 bevestiging: `registeridentity` met returntx, de transactie
 *                nakijken (zie checkRegistrationTransaction), dan pas uitzenden
 *   registered → na bevestiging staat de ID op de chain met het adres van de speler
 *   complete
 *
 * Geld komt alleen van één eigen betaaladres (`fundsAddress`, een R-adres in de
 * wallet). De testnet-wallet wordt gedeeld met andere projecten: nooit "*", "R*" of
 * "i*", en nooit het saldo van Arcade@ (dat betaalt de nachtcyclus).
 *
 * Kosten: 80 VRSCTEST per naam met Arcade@ als aanbrenger; daarvan gaat 20 naar
 * Arcade@ (en, als Arcade@ zelf aangebracht werd, 20 naar elke aanbrenger daarboven).
 */
import { RepositoryConflictError } from './db/repository.mjs';
import { PROVISIONING_ERROR_KEYS } from './verus/provisioning-requests.mjs';
import { TESTNET_SYSTEM_ID } from './verus/requests.mjs';

const COIN = 100_000_000;
const sats = (value) => Math.round(Number(value) * COIN);

export const REGISTRATION_FEE_OFFER = 80;
export const REFERRAL_SATS = 20 * COIN;
/** Wat één registratie hoogstens van het betaaladres mag kosten (80 + 0,01 marge). */
export const MAX_REGISTRATION_COST_SATS = sats(80.01);
/** Zoveel moet er op het betaaladres staan vóór we een naam reserveren. */
export const MIN_FUNDS_SATS = sats(80.02);
const MAX_REFERRAL_LEVELS = 3;

export class ProvisioningBlockedError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ProvisioningBlockedError';
    this.code = code;
    this.details = details;
  }
}

/** Wat er op de chain moet komen voor deze aanvraag. */
export function expectedIdentity(row, arcadeId) {
  const authority = row.recovery === 'arcade' ? arcadeId : row.identityAddress;
  return {
    name: row.name,
    parent: TESTNET_SYSTEM_ID,
    identityaddress: row.identityAddress,
    primaryaddresses: [row.primaryAddress],
    minimumsignatures: 1,
    revocationauthority: authority,
    recoveryauthority: authority,
  };
}

const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Kijkt de registratie na vóór ze uitgezonden wordt. Gooit bij elke afwijking.
 * @param {{ decoded: object, prevouts: Array<{ value: number, addresses: string[], commitment?: boolean }>, row: object,
 *           fundsAddress: string, arcadeId: string, commitmentTxid: string }} input
 * @returns {{ costSats: number, referralSats: number, expiryHeight: number|null }}
 */
export function checkRegistrationTransaction({ decoded, prevouts, row, fundsAddress, arcadeId, commitmentTxid }) {
  const fail = (message) => { throw new ProvisioningBlockedError('REGISTRATION_CHECK_FAILED', message); };
  if (!decoded || !Array.isArray(decoded.vin) || !Array.isArray(decoded.vout)) fail('Not a decoded transaction');
  if (prevouts.length !== decoded.vin.length) fail('Missing input values');
  // Precies één invoer is de reserveringsuitvoer zelf (`commitmenthash`). Het wisselgeld van de
  // reservering komt uit dezelfde transactie en wordt vaak meteen mee besteed (zo ook bij de
  // registratie van mrrager.VRSCTEST@); dat mag, zolang het van het betaaladres komt.
  const commitmentInputs = decoded.vin.filter((input, index) => input.txid === commitmentTxid && prevouts[index]?.commitment === true);
  if (commitmentInputs.length !== 1) fail('The registration must spend the name commitment exactly once');
  if (prevouts.some((prevout, index) => prevout.commitment === true && decoded.vin[index].txid !== commitmentTxid)) fail('The registration spends another name commitment');
  let inputSats = 0;
  for (const prevout of prevouts) {
    if (!sameList(prevout.addresses, [fundsAddress])) fail(`An input comes from another address than the funds address: ${JSON.stringify(prevout.addresses)}`);
    inputSats += sats(prevout.value);
  }
  const expected = expectedIdentity(row, arcadeId);
  let identityOutputs = 0;
  let reservationOutputs = 0;
  let changeSats = 0;
  const referrals = [];
  for (const output of decoded.vout) {
    const script = output.scriptPubKey ?? {};
    const value = sats(output.value);
    if (script.identityprimary) {
      identityOutputs += 1;
      const id = script.identityprimary;
      for (const key of ['name', 'parent', 'identityaddress', 'minimumsignatures', 'revocationauthority', 'recoveryauthority']) {
        if (id[key] !== expected[key]) fail(`Identity ${key} is ${JSON.stringify(id[key])}, expected ${JSON.stringify(expected[key])}`);
      }
      if (!sameList(id.primaryaddresses, expected.primaryaddresses)) fail(`Identity primary addresses are ${JSON.stringify(id.primaryaddresses)}`);
      if ((id.flags ?? 0) !== 0) fail(`Identity flags are ${id.flags}`);
      if (Object.keys(id.contentmultimap ?? {}).length || Object.keys(id.contentmap ?? {}).length) fail('The identity must start empty');
      if (value !== 0) fail('The identity output must carry no coins');
    } else if (script.identityreservation) {
      reservationOutputs += 1;
      const reservation = script.identityreservation;
      if (reservation.name !== row.name || reservation.nameid !== row.identityAddress || reservation.referral !== arcadeId) {
        fail(`The name reservation is for ${reservation.name} / ${reservation.nameid} with referral ${reservation.referral}`);
      }
      if (value !== 0) fail('The reservation output must carry no coins');
    } else if (script.type === 'pubkeyhash' && sameList(script.addresses, [fundsAddress])) {
      changeSats += value;
    } else if (sameList(script.addresses, [script.addresses?.[0]]) && /^i/.test(script.addresses?.[0] ?? '') && value === REFERRAL_SATS) {
      referrals.push(script.addresses[0]);
    } else {
      fail(`Unexpected output ${output.n}: ${value} sats to ${JSON.stringify(script.addresses)} (${script.type})`);
    }
  }
  if (identityOutputs !== 1 || reservationOutputs !== 1) fail('Expected exactly one identity and one reservation output');
  if (referrals[0] !== arcadeId || referrals.length > MAX_REFERRAL_LEVELS) fail(`Referral outputs go to ${JSON.stringify(referrals)}`);
  const costSats = inputSats - changeSats;
  if (costSats > MAX_REGISTRATION_COST_SATS) fail(`The registration would cost ${costSats / COIN} VRSCTEST (at most ${MAX_REGISTRATION_COST_SATS / COIN})`);
  return { costSats, referralSats: referrals.length * REFERRAL_SATS, expiryHeight: Number.isSafeInteger(decoded.expiryheight) ? decoded.expiryheight : null };
}

export class ProvisioningRegistrar {
  /**
   * @param {{ store: import('./db/provisioning-repository.mjs').ProvisioningRepository,
   *           rpc: (method: string, params?: unknown[]) => Promise<any>,
   *           arcadeId: string, fundsAddress: string, now?: () => number,
   *           sleep?: (ms: number) => Promise<void>, pollMs?: number, log?: (line: string) => void }} options
   */
  constructor({ store, rpc, arcadeId, fundsAddress, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 15_000, log = () => {} }) {
    this.store = store;
    this.rpc = rpc;
    this.arcadeId = arcadeId;
    this.fundsAddress = fundsAddress;
    this.now = now;
    this.sleep = sleep;
    this.pollMs = pollMs;
    this.log = log;
  }

  #requireFunds() {
    if (!/^R[1-9A-HJ-NP-Za-km-z]{33}$/.test(this.fundsAddress ?? '')) {
      throw new ProvisioningBlockedError('NO_FUNDS_ADDRESS', 'Configure the funds address (an R-address in the wallet) first');
    }
  }

  /** Saldo op het betaaladres (ook onbevestigd: dat geeft de wallet als wisselgeld terug). */
  async fundsSats() {
    this.#requireFunds();
    const utxos = await this.rpc('listunspent', [0, 9_999_999, [this.fundsAddress]]);
    return utxos.filter((u) => u.address === this.fundsAddress && u.spendable !== false).reduce((sum, u) => sum + sats(u.amount), 0);
  }

  async #identityOnChain(identityAddress) {
    try {
      return await this.rpc('getidentity', [identityAddress]);
    } catch (error) {
      if (error?.code === -5) return null;
      throw error;
    }
  }

  async #transaction(txid) {
    try {
      return await this.rpc('getrawtransaction', [txid, 1]);
    } catch (error) {
      if (error?.code === -5) return null;
      throw error;
    }
  }

  /** Requested → approved: Simon keurde deze naam goed. */
  approve(requestId) {
    return this.store.transition(requestId, 'requested', 'approved', { approvedAtMs: this.now() }, this.now());
  }

  /** Weigeren: Mobile ziet de reden via de info-URI. Alleen vóór er iets uitgezonden is. */
  reject(requestId, reason) {
    return this.store.transition(requestId, ['requested', 'approved'], 'failed', { errorKey: PROVISIONING_ERROR_KEYS.unknown, errorDesc: reason }, this.now());
  }

  /**
   * Brengt één aanvraag zo ver mogelijk. Wacht hoogstens `maxWaitMs` op bevestigingen.
   * @returns {Promise<{ outcome: 'complete'|'pending'|'failed', row: object, steps: object[] }>}
   */
  async advance(requestId, { maxWaitMs = 600_000 } = {}) {
    const deadline = this.now() + maxWaitMs;
    const steps = [];
    for (;;) {
      const row = this.store.get(requestId);
      if (!row) throw new ProvisioningBlockedError('PROVISIONING_NOT_FOUND', 'Unknown name request');
      if (row.status === 'complete') return { outcome: 'complete', row, steps };
      if (row.status === 'failed') return { outcome: 'failed', row, steps };
      if (row.status === 'approved') { steps.push(await this.#commit(row)); continue; }
      let progressed = null;
      if (row.status === 'committed') progressed = await this.#register(row);
      else if (row.status === 'registered') progressed = await this.#confirm(row);
      else throw new ProvisioningBlockedError('PROVISIONING_NOT_APPROVED', `Request is ${row.status}; approve it first`);
      if (progressed) { steps.push(progressed); continue; }
      if (this.now() >= deadline) return { outcome: 'pending', row: this.store.get(requestId), steps };
      await this.sleep(this.pollMs);
    }
  }

  async #commit(row) {
    if (await this.#identityOnChain(row.identityAddress)) {
      this.store.transition(row.requestId, 'approved', 'failed', { errorKey: PROVISIONING_ERROR_KEYS.nameTaken, errorDesc: 'This name was taken by someone else in the meantime.' }, this.now());
      return { action: 'commit', taken: true };
    }
    const funds = await this.fundsSats();
    if (funds < MIN_FUNDS_SATS) {
      throw new ProvisioningBlockedError('FUNDS_INSUFFICIENT', `The funds address holds ${funds / COIN} VRSCTEST; a name needs ${MIN_FUNDS_SATS / COIN}`);
    }
    // De daemon zendt de reservering zelf uit; bewaar het zout meteen.
    const result = await this.rpc('registernamecommitment', [row.name, this.fundsAddress, this.arcadeId, '', this.fundsAddress]);
    const reservation = result?.namereservation;
    const commitment = { txid: result?.txid, namereservation: reservation, fundsAddress: this.fundsAddress };
    this.store.transition(row.requestId, 'approved', 'committed', { commitmentJson: JSON.stringify(commitment), commitmentTxid: result?.txid ?? null }, this.now());
    if (!/^[0-9a-f]{64}$/.test(result?.txid ?? '') || reservation?.nameid !== row.identityAddress || reservation?.name !== row.name || reservation?.referral !== this.arcadeId) {
      // Nooit het zout tonen: wie naam en zout kent, kan de reservering gebruiken.
      throw new ProvisioningBlockedError('COMMITMENT_MISMATCH', 'The daemon returned an unexpected name commitment', {
        txid: result?.txid ?? null, name: reservation?.name ?? null, nameid: reservation?.nameid ?? null, referral: reservation?.referral ?? null,
      });
    }
    // Het uiterste blok onthouden: vervalt de reservering, dan maken we een nieuwe.
    const sent = await this.#transaction(result.txid);
    if (Number.isSafeInteger(sent?.expiryheight)) {
      this.store.transition(row.requestId, 'committed', 'committed', { commitmentJson: JSON.stringify({ ...commitment, expiryHeight: sent.expiryheight }) }, this.now());
    }
    this.log(`reservering ${row.name}: ${result.txid}`);
    return { action: 'commit', txid: result.txid };
  }

  async #register(row) {
    this.#requireFunds();
    const commitment = JSON.parse(row.commitmentJson);
    const tx = await this.#transaction(row.commitmentTxid);
    if (!tx) {
      const tip = (await this.rpc('getblockcount')) ?? 0;
      const expired = Number.isSafeInteger(commitment.expiryHeight) ? tip > commitment.expiryHeight : false;
      if (!expired) return null;
      this.store.transition(row.requestId, 'committed', 'approved', { commitmentJson: null, commitmentTxid: null }, this.now());
      return { action: 'commit-expired', txid: row.commitmentTxid };
    }
    if (!(tx.confirmations >= 1)) {
      if (!Number.isSafeInteger(commitment.expiryHeight) && Number.isSafeInteger(tx.expiryheight)) {
        this.store.transition(row.requestId, 'committed', 'committed', { commitmentJson: JSON.stringify({ ...commitment, expiryHeight: tx.expiryheight }) }, this.now());
      }
      return null;
    }
    const expected = expectedIdentity(row, this.arcadeId);
    const identity = {
      name: row.name, primaryaddresses: expected.primaryaddresses, minimumsignatures: 1,
      revocationauthority: expected.revocationauthority, recoveryauthority: expected.recoveryauthority,
    };
    const hex = await this.rpc('registeridentity', [{ txid: row.commitmentTxid, namereservation: commitment.namereservation, identity }, true, REGISTRATION_FEE_OFFER, this.fundsAddress]);
    if (typeof hex !== 'string' || !/^[0-9a-f]+$/.test(hex)) throw new ProvisioningBlockedError('REGISTRATION_NOT_BUILT', 'The daemon did not return a transaction');
    const decoded = await this.rpc('decoderawtransaction', [hex]);
    const prevouts = [];
    for (const input of decoded.vin ?? []) {
      const previous = await this.#transaction(input.txid);
      const out = previous?.vout?.[input.vout];
      if (!out) throw new ProvisioningBlockedError('REGISTRATION_CHECK_FAILED', `Input ${input.txid}:${input.vout} is unknown`);
      prevouts.push({ value: out.value, addresses: out.scriptPubKey?.addresses ?? [], commitment: Boolean(out.scriptPubKey?.commitmenthash) });
    }
    const checked = checkRegistrationTransaction({ decoded, prevouts, row, fundsAddress: this.fundsAddress, arcadeId: this.arcadeId, commitmentTxid: row.commitmentTxid });
    const txid = await this.rpc('sendrawtransaction', [hex]);
    this.store.transition(row.requestId, 'committed', 'registered', {
      registrationTxid: txid, commitmentJson: JSON.stringify({ ...commitment, registration: { txid, expiryHeight: checked.expiryHeight, costSats: checked.costSats, referralSats: checked.referralSats } }),
    }, this.now());
    this.log(`registratie ${row.name}: ${txid} (${checked.costSats / COIN} VRSCTEST, waarvan ${checked.referralSats / COIN} naar aanbrengers)`);
    return { action: 'register', txid, costSats: checked.costSats, referralSats: checked.referralSats };
  }

  async #confirm(row) {
    const onChain = await this.#identityOnChain(row.identityAddress);
    const expected = expectedIdentity(row, this.arcadeId);
    if (onChain?.identity) {
      const id = onChain.identity;
      const matches = sameList(id.primaryaddresses, expected.primaryaddresses) && id.revocationauthority === expected.revocationauthority
        && id.recoveryauthority === expected.recoveryauthority && id.parent === TESTNET_SYSTEM_ID;
      if (!matches) {
        // Iemand anders won de naam: wij betaalden niets (de transactie kan dan niet bevestigd zijn).
        this.store.transition(row.requestId, 'registered', 'failed', { errorKey: PROVISIONING_ERROR_KEYS.nameTaken, errorDesc: 'This name was taken by someone else.' }, this.now());
        return { action: 'confirm', taken: true };
      }
      // Pas klaar als de registratie zelf in een blok staat: getidentity kan ook wat in de mempool zit tonen.
      const registration = await this.#transaction(row.registrationTxid);
      if (!(registration?.confirmations >= 1)) return null;
      this.store.transition(row.requestId, 'registered', 'complete', { registeredHeight: registration.height ?? onChain.blockheight ?? null, completedAtMs: this.now() }, this.now());
      this.log(`klaar: ${row.name}.VRSCTEST@ (${row.identityAddress})`);
      return { action: 'confirm', height: onChain.blockheight ?? null };
    }
    const tx = await this.#transaction(row.registrationTxid);
    if (tx) return null;
    const registration = JSON.parse(row.commitmentJson).registration ?? {};
    const tip = (await this.rpc('getblockcount')) ?? 0;
    if (!Number.isSafeInteger(registration.expiryHeight) || tip <= registration.expiryHeight) return null;
    // Vervallen zonder opgenomen te worden: dezelfde reservering opnieuw gebruiken.
    this.store.transition(row.requestId, 'registered', 'committed', { registrationTxid: null }, this.now());
    return { action: 'register-expired', txid: row.registrationTxid };
  }
}

/** Voor het operator-script: is dit een conflict in de opslag (iemand anders deed de stap al)? */
export const isStateConflict = (error) => error instanceof RepositoryConflictError && error.code === 'PROVISIONING_STATE_CONFLICT';
