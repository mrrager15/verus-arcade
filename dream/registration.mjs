/**
 * V1 opslag-ID: sub-ID's onder dudecoin registreren, met een vormcontrole vóór het uitzenden.
 * Afgeleid van de proef (scripts/dream-proef/registration.mjs), daar live gebruikt voor arcspeler,
 * arcproef1 en arcproef2 (22 dec 2026, blok 1371503 en 1371510).
 *
 * In V1 is dit de voorraad: lege opslag-ID's die als cadeau in een koppel-QR gaan. Een cadeau-ID
 * heeft precies de vorm die Verus Mobile van een cadeau verwacht (spendableKey.js 690–720) en die
 * Zdar gebruikt (operator/mint-subid-cards.cjs `isCard`): één primair adres (de cadeausleutel),
 * één handtekening, intrekken en herstellen bij zichzelf, lege inhoud, geen saldo op de ID.
 *
 * Verloop: `registernamecommitment naam betaaladres "" dudecoin betaaladres` (zendt meteen uit),
 * na 1 bevestiging `registeridentity` met returntx → checkSubIdRegistration → pas dan uitzenden.
 * Alleen betaald van het betaaladres; nooit met een joker als bron.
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
  check(isAddress(primary, R_ADDRESS_VERSION), 'INVALID_PRIMARY', 'The primary address must be a valid R-address');
  check(isAddress(authority, I_ADDRESS_VERSION), 'INVALID_PLAYER', 'The authority must be a valid i-address');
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
 * Wat er op de chain moet komen voor een ID die zichzelf intrekt en herstelt: een cadeau-ID uit de
 * voorraad (primair = de cadeausleutel), of een speler (primair = zijn wallet).
 * @param {{ name: string, primary: string }} input
 */
export function expectedSelfOwnedIdentity({ name, primary }) {
  const identityAddress = subIdAddress(name);
  return expectedSubId({ name, identityAddress, primary, authority: identityAddress });
}

/** De identiteit voor `registeridentity`. @param {ReturnType<typeof expectedSelfOwnedIdentity>} expected */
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
 *           expected: ReturnType<typeof expectedSelfOwnedIdentity>, fundsAddress: string, commitmentTxid: string,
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
