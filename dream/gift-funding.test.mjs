/** Tests voor het geld van de cadeaus: invoer alleen van het betaaladres, elk cadeau precies het bedrag. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildGiftFunding, checkGiftFunding, giftFundingFeeSats, MIN_FUNDING_CONFIRMATIONS } from './gift-funding.mjs';

const FUNDS = 'RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ';
const OTHER = 'RPF3kWdJ5LW2B9v4nddcTRiRfv6ZvudmVs';
const G1 = 'RHh1agK7rhBRWchJKcFJUdVMPVxJvwFHYa';
const G2 = 'RGdVo4cBqYP4ecB5UbtmFdnJa5DTpjxLgG';
const TIP = 1_371_700;
const utxo = (txid, outputIndex, satoshis, height, extra = {}) => ({ address: FUNDS, txid, outputIndex, satoshis, height, isspendable: 1, ...extra });
const gifts = [{ address: G1, sats: 5_000_000 }, { address: G2, sats: 5_000_000 }];

test('cadeaugeld bouwen: alleen rijpe, gewone munten van het betaaladres; wisselgeld terug', () => {
  const utxos = [
    utxo('aa', 0, 4_000_000, TIP - 200),
    utxo('bb', 1, 2_000_000_000, TIP - 5), // te jong (gedolven munten: pas na 100 blokken)
    utxo('cc', 0, 8_000_000, TIP - MIN_FUNDING_CONFIRMATIONS + 1),
    utxo('dd', 2, 9_000_000, TIP - 300, { currencyvalues: { iFhnaURhtBLFdtGcTwi5GHxpoSpqjKfWmP: 1 } }), // andere currency
    { ...utxo('ee', 0, 50_000_000, TIP - 300), address: OTHER }, // ander adres
  ];
  const built = buildGiftFunding({ utxos, fundsAddress: FUNDS, gifts, tipHeight: TIP });
  assert.deepEqual(built.inputs, [{ txid: 'cc', vout: 0 }, { txid: 'aa', vout: 0 }]);
  assert.equal(built.feeSats, 20_000, 'drie uitvoeren: één eenheid + één marge');
  assert.deepEqual(built.outputs, { [G1]: 0.05, [G2]: 0.05, [FUNDS]: 0.0198 });
  assert.equal(built.changeSats, 1_980_000);
  assert.equal(giftFundingFeeSats(6), 50_000, 'vijf cadeaus + wisselgeld: 0,0005');
  assert.throws(() => buildGiftFunding({ utxos: utxos.slice(0, 1), fundsAddress: FUNDS, gifts, tipHeight: TIP }), { code: 'NO_FUNDS' });
  assert.throws(() => buildGiftFunding({ utxos, fundsAddress: FUNDS, gifts: [...gifts, gifts[0]], tipHeight: TIP }), { code: 'INVALID_GIFTS' });
  assert.throws(() => buildGiftFunding({ utxos, fundsAddress: FUNDS, gifts: [{ address: FUNDS, sats: 1 }], tipHeight: TIP }), { code: 'INVALID_GIFTS' });
  assert.throws(() => buildGiftFunding({ utxos, fundsAddress: FUNDS, gifts: [{ address: G1, sats: 200_000_000 }], tipHeight: TIP }), { code: 'INVALID_GIFT_AMOUNT' });
});

function signedFunding() {
  const decoded = {
    txid: 'ff'.repeat(32),
    vin: [{ txid: 'cc', vout: 0 }, { txid: 'aa', vout: 0 }],
    vout: [
      { n: 0, value: 0.05, scriptPubKey: { type: 'pubkeyhash', addresses: [G1] } },
      { n: 1, value: 0.05, scriptPubKey: { type: 'pubkeyhash', addresses: [G2] } },
      { n: 2, value: 0.0199, scriptPubKey: { type: 'pubkeyhash', addresses: [FUNDS] } },
    ],
  };
  const prevouts = [{ txid: 'cc', vout: 0, value: 0.08, addresses: [FUNDS] }, { txid: 'aa', vout: 0, value: 0.04, addresses: [FUNDS] }];
  return { decoded, prevouts, fundsAddress: FUNDS, gifts: structuredClone(gifts) };
}

test('cadeaugeld nakijken: de verwachte transactie past, fee 0,0001', () => {
  const result = checkGiftFunding(signedFunding());
  assert.equal(result.feeSats, 10_000);
  assert.equal(result.changeSats, 1_990_000);
});

test('cadeaugeld nakijken: elke afwijking wordt geweigerd', () => {
  const refuse = (mutate, pattern) => {
    const i = signedFunding();
    mutate(i);
    assert.throws(() => checkGiftFunding(i), (e) => e.code === 'FUNDING_CHECK_FAILED' && pattern.test(e.message), pattern.toString());
  };
  refuse((i) => { i.prevouts[1].addresses = [OTHER]; }, /not only from the funds address/);
  refuse((i) => { i.prevouts[0].identityprimary = { name: 'x' }; }, /not only from the funds address/);
  refuse((i) => { i.decoded.vout[0].value = 0.06; i.prevouts[0].value = 0.09; }, /gets 6000000 sats/);
  refuse((i) => { i.decoded.vout[2].scriptPubKey.addresses = [OTHER]; }, /neither a gift nor the funds address/);
  refuse((i) => { i.decoded.vout.splice(1, 1); i.decoded.vout[1].value += 0.05; }, /is not paid/);
  refuse((i) => { i.decoded.vout.push({ n: 3, value: 0.05, scriptPubKey: { type: 'pubkeyhash', addresses: [G1] } }); i.prevouts[0].value += 0.05; }, /paid twice/);
  refuse((i) => { i.decoded.vout[2].value = 0.0099; i.prevouts[0].value += 1; }, /fee would be/);
  refuse((i) => { i.decoded.vout[2].value = 0.02; }, /pays no fee/);
  refuse((i) => { i.decoded.vout[2].scriptPubKey = { type: 'cryptocondition', addresses: [FUNDS] }; }, /not a plain payment/);
});
