/**
 * V1 opslag-ID: geld voor de cadeaus uit de voorraad.
 *
 * Verus Mobile eist dat een cadeau eigen munten heeft op de cadeausleutel ("App authorization
 * requires native gift funding outputs", plan.js 301–312). Daarmee betaalt de speler de
 * goedkeuring; van de rest houdt hij een reserve om later de toegang weg te halen, en wat
 * overblijft gaat naar de opslag-ID (funding.js 150–215). Zdar zet er 1 munt op.
 *
 * Eén transactie betaalt elk cadeau-adres precies hetzelfde bedrag, alleen van het betaaladres,
 * met wisselgeld terug naar het betaaladres. Gebouwd met `createrawtransaction` met zelf gekozen
 * invoer (nooit `fundrawtransaction` of `sendcurrency` zonder bron: de testnet-wallet wordt
 * gedeeld), getekend door de daemon, en nagekeken met checkGiftFunding vóór het uitzenden.
 */
import { COIN, VRSCTEST_SYSTEM_ID, check, sats } from './config.mjs';

/** Gedolven munten zijn pas na 100 blokken te besteden; ruim genomen voor alle invoer. */
export const MIN_FUNDING_CONFIRMATIONS = 101;
/** Hoogstens wat een cadeau mag krijgen, en wat de fee van de geldtransactie mag zijn (0,01, zoals elders). */
export const MAX_GIFT_FUNDING_SATS = 100_000_000;
export const MAX_GIFT_FUNDING_FEE_SATS = 1_000_000;

/**
 * De fee die de daemon eist: 0,0001 per eenheid; één eenheid dekt drie uitvoeren, elke uitvoer
 * daarboven kost er één bij (zoals Mobile ze berekent, funding.js `authorizationFee`; op 22 dec
 * weigerde de daemon 0,0001 voor zes uitvoeren met "insufficient fee"). Met één eenheid marge.
 * @param {number} outputCount
 */
export const giftFundingFeeSats = (outputCount) => 10_000 * (2 + Math.max(0, outputCount - 3));

const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
const toCoins = (value) => Number((value / COIN).toFixed(8));

/**
 * Kiest invoer van het betaaladres en bouwt de parameters voor `createrawtransaction`.
 * @param {{ utxos: any[], fundsAddress: string, gifts: Array<{ address: string, sats: number }>, tipHeight: number, feeSats?: number }} input
 *        utxos = `getaddressutxos {addresses:[fundsAddress]}`
 */
export function buildGiftFunding({ utxos, fundsAddress, gifts, tipHeight, feeSats = giftFundingFeeSats(gifts.length + 1) }) {
  check(gifts.length >= 1, 'NO_GIFTS', 'Nothing to fund');
  check(new Set(gifts.map((g) => g.address)).size === gifts.length && !gifts.some((g) => g.address === fundsAddress), 'INVALID_GIFTS', 'Gift addresses must be distinct and differ from the funds address');
  for (const g of gifts) check(Number.isSafeInteger(g.sats) && g.sats > 0 && g.sats <= MAX_GIFT_FUNDING_SATS, 'INVALID_GIFT_AMOUNT', `Unexpected amount for ${g.address}`);
  check(Number.isSafeInteger(feeSats) && feeSats > 0 && feeSats <= MAX_GIFT_FUNDING_FEE_SATS, 'INVALID_FEE', 'Unexpected fee');
  const usable = (utxos ?? [])
    .filter((u) => u.address === fundsAddress && u.isspendable !== 0 && Number(u.satoshis) > 0
      && Number.isSafeInteger(u.height) && u.height > 0 && tipHeight - u.height + 1 >= MIN_FUNDING_CONFIRMATIONS
      && Object.keys(u.currencyvalues ?? {}).every((c) => c === VRSCTEST_SYSTEM_ID))
    .sort((a, b) => b.satoshis - a.satoshis || a.txid.localeCompare(b.txid) || a.outputIndex - b.outputIndex);
  const need = gifts.reduce((sum, g) => sum + g.sats, 0) + feeSats;
  const inputs = [];
  let total = 0;
  for (const u of usable) {
    if (total >= need) break;
    inputs.push({ txid: u.txid, vout: u.outputIndex });
    total += Number(u.satoshis);
  }
  check(total >= need, 'NO_FUNDS', `The funds address has ${toCoins(total)} VRSCTEST in mature outputs; ${toCoins(need)} is needed`);
  const outputs = Object.fromEntries(gifts.map((g) => [g.address, toCoins(g.sats)]));
  const changeSats = total - need;
  if (changeSats > 0) outputs[fundsAddress] = toCoins(changeSats);
  return { inputs, outputs, totalInSats: total, changeSats, feeSats };
}

/**
 * Kijkt de getekende geldtransactie na vóór ze uitgezonden wordt. Gooit bij elke afwijking.
 * @param {{ decoded: any, prevouts: Array<{ txid: string, vout: number, value: number, addresses: string[], identityprimary?: any }>,
 *           fundsAddress: string, gifts: Array<{ address: string, sats: number }>, maxFeeSats?: number }} input
 * @returns {{ feeSats: number, changeSats: number, txid: string }}
 */
export function checkGiftFunding({ decoded, prevouts, fundsAddress, gifts, maxFeeSats = MAX_GIFT_FUNDING_FEE_SATS }) {
  const fail = (/** @type {string} */ message) => check(false, 'FUNDING_CHECK_FAILED', message);
  if (!decoded || !Array.isArray(decoded.vin) || !Array.isArray(decoded.vout)) fail('Not a decoded transaction');
  if (prevouts.length !== decoded.vin.length) fail('Missing input values');
  let inputSats = 0;
  decoded.vin.forEach((input, index) => {
    const prevout = prevouts[index];
    if (prevout.txid !== input.txid || prevout.vout !== input.vout) fail(`Input ${index} does not match its previous output`);
    if (prevout.identityprimary || !sameList(prevout.addresses, [fundsAddress])) fail(`Input ${index} comes from ${JSON.stringify(prevout.addresses)}, not only from the funds address`);
    inputSats += sats(prevout.value);
  });
  const expected = new Map(gifts.map((g) => [g.address, g.sats]));
  const paid = new Set();
  let outputSats = 0;
  let changeSats = 0;
  for (const output of decoded.vout) {
    const script = output.scriptPubKey ?? {};
    const value = sats(output.value);
    outputSats += value;
    if (script.type !== 'pubkeyhash' || !Array.isArray(script.addresses) || script.addresses.length !== 1) fail(`Output ${output.n} is not a plain payment (${script.type})`);
    const address = script.addresses[0];
    if (expected.has(address)) {
      if (paid.has(address)) fail(`${address} is paid twice`);
      if (value !== expected.get(address)) fail(`${address} gets ${value} sats, expected ${expected.get(address)}`);
      paid.add(address);
    } else if (address === fundsAddress) {
      changeSats += value;
    } else {
      fail(`Output ${output.n} pays ${value} sats to ${address}, which is neither a gift nor the funds address`);
    }
  }
  for (const address of expected.keys()) if (!paid.has(address)) fail(`${address} is not paid`);
  const feeSats = inputSats - outputSats;
  if (feeSats <= 0) fail('The transaction pays no fee');
  if (feeSats > maxFeeSats) fail(`The fee would be ${feeSats / COIN} VRSCTEST (at most ${maxFeeSats / COIN})`);
  return { feeSats, changeSats, txid: decoded.txid };
}
