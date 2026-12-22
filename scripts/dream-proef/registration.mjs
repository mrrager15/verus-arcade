/**
 * Proef opslag-ID, stap 6: de speler U en de opslag-ID's S1 en S2 registreren als sub-ID onder
 * dudecoin. Eerst U, dan S1 en S2 met U als autoriteit.
 *
 * Alleen na Simons uitdrukkelijke "ja" per naam, en alleen betaald van het betaaladres
 * (`RY5Nis…`), nooit met een joker als bron.
 *   - U (de speler, beslissing 22 dec 14:29): primair = het R-adres van Simons Mobile-wallet, één
 *     handtekening, intrekken en herstellen = zichzelf, lege inhoud, saldo 0. Zelfde vorm als
 *     behaveskull.dudecoin (Zdar), het voorbeeld in de tests.
 *   - S1/S2, de vorm die Verus Mobile eist van een opslag-ID (plan.js 551–600): primair = een
 *     R-adres van de wallet (dat van U), één handtekening, intrekken en herstellen = U, lege
 *     inhoud, saldo 0.
 *
 * Verloop (zoals server/provisioning-registrar.mjs, maar met dudecoin als parent en zonder
 * aanbrenger):
 *   1. `registernamecommitment naam R-adres-van-U "" dudecoin betaaladres` (zendt meteen uit, ±0,0002)
 *   2. na 1 bevestiging: `registeridentity` met returntx → checkSubIdRegistration → pas dan uitzenden
 *
 * De controle is nagekeken op een echte registratie onder dudecoin (behaveskull, Zdar,
 * blok 1356422; fixtures/dudecoin-subid-registration.json): ID-uitvoer, reservering,
 * een registratiefee-uitvoer van 0 naar dudecoin, wisselgeld naar de betaler; ±0,02 kosten.
 */
import * as P from 'verus-typescript-primitives';

import { COIN, DUDECOIN_ID, MAX_SUBID_REGISTRATION_COST_SATS, VRSCTEST_SYSTEM_ID, check, sats } from './config.mjs';

const NAME = /^[a-z0-9][a-z0-9-]{1,30}$/;
const R_ADDRESS_VERSION = 60;
const I_ADDRESS_VERSION = 102;
const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);

/** Geldig base58check-adres met deze versie (R = 60, i = 102)? */
function isAddress(value, version) {
  try {
    const decoded = P.fromBase58Check(String(value ?? ''));
    return decoded.version === version && decoded.hash.length === 20;
  } catch {
    return false;
  }
}

/** i-adres van `naam.dudecoin.VRSCTEST@`, zoals de daemon het afleidt (nagekeken op behaveskull). @param {string} name */
export function subIdAddress(name) {
  check(NAME.test(name ?? ''), 'INVALID_NAME', 'Use a short lowercase name (letters, digits, dash)');
  return P.nameAndParentAddrToIAddr(name, DUDECOIN_ID);
}

/** @param {{ name: string, identityAddress: string, primary: string, authority: string }} input */
function expectedSubId({ name, identityAddress, primary, authority }) {
  check(isAddress(primary, R_ADDRESS_VERSION), 'INVALID_PRIMARY', 'The primary address must be a valid R-address of the player');
  check(isAddress(authority, I_ADDRESS_VERSION), 'INVALID_PLAYER', 'The authority must be the i-address of the player');
  check(identityAddress === subIdAddress(name), 'WRONG_IDENTITY_ADDRESS', `${name}.dudecoin has i-address ${subIdAddress(name)}, not ${identityAddress}`);
  return {
    name,
    parent: DUDECOIN_ID,
    identityaddress: identityAddress,
    systemid: VRSCTEST_SYSTEM_ID,
    primaryaddresses: [primary],
    minimumsignatures: 1,
    revocationauthority: authority,
    recoveryauthority: authority,
  };
}

/**
 * Wat er op de chain moet komen voor een opslag-ID (S1, S2): U is primair en autoriteit.
 * @param {{ name: string, identityAddress?: string, playerPrimary: string, playerId: string }} input
 */
export function expectedStorageIdentity({ name, identityAddress = subIdAddress(name), playerPrimary, playerId }) {
  check(playerId !== identityAddress, 'INVALID_PLAYER', 'A storage identity cannot be its own player: use expectedPlayerIdentity');
  return expectedSubId({ name, identityAddress, primary: playerPrimary, authority: playerId });
}

/**
 * Wat er op de chain moet komen voor de speler U zelf: primair = het R-adres van de wallet,
 * intrekken en herstellen = zichzelf.
 * @param {{ name: string, primary: string }} input
 */
export function expectedPlayerIdentity({ name, primary }) {
  const identityAddress = subIdAddress(name);
  return expectedSubId({ name, identityAddress, primary, authority: identityAddress });
}

/** De identiteit voor `registeridentity`. @param {ReturnType<typeof expectedStorageIdentity>} expected */
export const registrationIdentity = (expected) => ({
  name: expected.name,
  parent: expected.parent,
  primaryaddresses: expected.primaryaddresses,
  minimumsignatures: 1,
  revocationauthority: expected.revocationauthority,
  recoveryauthority: expected.recoveryauthority,
});

/**
 * Kijkt de registratie na vóór ze uitgezonden wordt. Gooit bij elke afwijking.
 * @param {{ decoded: any, prevouts: Array<{ txid?: string, vout?: number, value: number, addresses: string[], commitment?: boolean }>,
 *           expected: ReturnType<typeof expectedStorageIdentity>, fundsAddress: string, commitmentTxid: string,
 *           maxCostSats?: number }} input
 */
export function checkSubIdRegistration({ decoded, prevouts, expected, fundsAddress, commitmentTxid, maxCostSats = MAX_SUBID_REGISTRATION_COST_SATS }) {
  const fail = (/** @type {string} */ message) => check(false, 'REGISTRATION_CHECK_FAILED', message);
  if (!decoded || !Array.isArray(decoded.vin) || !Array.isArray(decoded.vout)) fail('Not a decoded transaction');
  if (prevouts.length !== decoded.vin.length) fail('Missing input values');
  const commitmentInputs = decoded.vin.filter((input, index) => input.txid === commitmentTxid && prevouts[index]?.commitment === true);
  if (commitmentInputs.length !== 1) fail('The registration must spend the name commitment exactly once');
  if (prevouts.some((p, i) => p.commitment === true && decoded.vin[i].txid !== commitmentTxid)) fail('The registration spends another name commitment');
  let inputSats = 0;
  for (const prevout of prevouts) {
    if (!sameList(prevout.addresses, [fundsAddress])) fail(`An input comes from ${JSON.stringify(prevout.addresses)}, not from the funds address`);
    inputSats += sats(prevout.value);
  }

  let identityAddress = null;
  let identityOutputs = 0;
  let reservationOutputs = 0;
  let feeOutputs = 0;
  let changeSats = 0;
  for (const output of decoded.vout) {
    const script = output.scriptPubKey ?? {};
    const value = sats(output.value);
    if (script.identityprimary) {
      identityOutputs += 1;
      const id = script.identityprimary;
      for (const key of ['name', 'parent', 'systemid', 'minimumsignatures', 'revocationauthority', 'recoveryauthority']) {
        if (id[key] !== expected[key]) fail(`Identity ${key} is ${JSON.stringify(id[key])}, expected ${JSON.stringify(expected[key])}`);
      }
      if (id.identityaddress !== expected.identityaddress) fail(`Identity address is ${id.identityaddress}, expected ${expected.identityaddress}`);
      if (!sameList(id.primaryaddresses, expected.primaryaddresses)) fail(`Primary addresses are ${JSON.stringify(id.primaryaddresses)}`);
      if ((id.flags ?? 0) !== 0) fail(`Identity flags are ${id.flags}`);
      if (id.privateaddress) fail('The new identity must not get a private address here');
      if (Object.keys(id.contentmultimap ?? {}).length || Object.keys(id.contentmap ?? {}).length) fail('The new identity must start empty');
      if (value !== 0) fail('The identity output must carry no coins');
      identityAddress = id.identityaddress;
    } else if (script.identityreservation) {
      reservationOutputs += 1;
      const r = script.identityreservation;
      if (r.name !== expected.name || r.parent !== DUDECOIN_ID || (r.referral ?? '') !== '') fail(`The reservation is for ${r.name} under ${r.parent} with referral ${r.referral}`);
      if (value !== 0) fail('The reservation output must carry no coins');
      if (identityAddress && r.nameid !== identityAddress) fail('The reservation and the identity differ');
    } else if (script.reserveoutput && sameList(script.addresses, [DUDECOIN_ID])) {
      // Registratiefee van dudecoin (idregistrationfees 0): hoogstens één uitvoer, zonder waarde.
      feeOutputs += 1;
      const values = Object.values(script.reserveoutput.currencyvalues ?? {});
      if (value !== 0 || values.some((v) => Number(v) !== 0)) fail('The dudecoin fee output must be zero (idregistrationfees 0)');
    } else if (script.type === 'pubkeyhash' && sameList(script.addresses, [fundsAddress])) {
      changeSats += value;
    } else {
      fail(`Unexpected output ${output.n}: ${value} sats to ${JSON.stringify(script.addresses)} (${script.type})`);
    }
  }
  if (identityOutputs !== 1 || reservationOutputs !== 1) fail('Expected exactly one identity and one reservation output');
  if (feeOutputs > 1) fail('More than one fee output to dudecoin');
  const reservation = decoded.vout.find((o) => o.scriptPubKey?.identityreservation)?.scriptPubKey.identityreservation;
  if (reservation.nameid !== identityAddress) fail('The reservation and the identity differ');
  const costSats = inputSats - changeSats;
  if (costSats > maxCostSats) fail(`The registration would cost ${costSats / COIN} VRSCTEST (at most ${maxCostSats / COIN})`);
  return { costSats, identityAddress, expiryHeight: Number.isSafeInteger(decoded.expiryheight) ? decoded.expiryheight : null };
}

/**
 * Vooraf, zonder iets uit te zenden: naam vrij, dudecoin laat registreren zonder fee of
 * aanbrenger, en het betaaladres heeft genoeg.
 * @param {{ currency: any, existing: any|null, fundsSats: number }} input  `getcurrency dudecoin`,
 *        `getidentity naam.dudecoin.VRSCTEST@` (null als die niet bestaat), saldo van het betaaladres
 */
export function checkRegistrationPreconditions({ currency, existing, fundsSats }) {
  check(currency?.currencyid === DUDECOIN_ID && currency?.systemid === VRSCTEST_SYSTEM_ID, 'WRONG_PARENT', 'dudecoin is not the expected VRSCTEST currency');
  check(Number(currency.idregistrationfees) === 0 && Number(currency.idreferrallevels ?? 0) === 0, 'PARENT_FEES', 'dudecoin now asks a registration fee or referrals');
  // Optie 2 (ID_ISSUANCE) = alleen de eigenaar van de currency mag namen uitgeven.
  check((Number(currency.options) & 2) === 0, 'PARENT_CLOSED', 'dudecoin only lets its owner issue identities');
  check(existing === null, 'NAME_TAKEN', 'This name already exists under dudecoin');
  check(fundsSats >= MAX_SUBID_REGISTRATION_COST_SATS, 'NO_FUNDS', `The funds address has ${fundsSats / COIN} VRSCTEST; at least ${MAX_SUBID_REGISTRATION_COST_SATS / COIN} is needed`);
  return { ok: true };
}
