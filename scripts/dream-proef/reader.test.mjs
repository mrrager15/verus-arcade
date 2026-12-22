/**
 * Tests voor stap 7 van de proef: de lezer (alleen de publieke node). De RPC is hier
 * nagebootst met de vorm die api.verustest.net teruggeeft (22 dec 2026 nagekeken op
 * `getidentitieswithrevocation` voor daringmoon.VRSCTEST@: platte identiteiten met txout).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { replyKeyFromSecret } from './channel-crypto.mjs';
import { findStorage, readAsOutsiderAndOwner, storageValues } from './reader.mjs';
import { buildProefRecords, privateValue, proefKeyId, publicValue } from './record.mjs';

const U = 'i46DSxQV6VwA6xZYvcVrAdENrZCVi3Gc8g';
const D = 'iE7rc89WmMJ6XhMpMXxUhrsxVW5ApeSkky';
const D_KEY = 'RGdVo4cBqYP4ecB5UbtmFdnJa5DTpjxLgG';
const U_KEY = 'RPF3kHiKWHQ3TsMDTP4vxrhP54wsoudmVs';
const S1 = 'iBVPuwnBtcbYgkK8edqSVofPMnDJBGrd9a';
const S2 = 'iRDM52Uxpgcm57G9MP8DTmgKMdtWYN9tun';
const OTHER = 'i9ARtCeKDBH84LvevYPoMxtZNxfts3c5SN';
const day = '2026-12-23';
const keyId = proefKeyId(day);
const LATER_KEY = proefKeyId('2026-12-24');
const channel = replyKeyFromSecret('77'.repeat(32));

const identity = (id, primaries, revocation = U) => ({ identityaddress: id, name: id.slice(0, 6), primaryaddresses: primaries, revocationauthority: revocation, recoveryauthority: revocation, txout: { txid: '11'.repeat(32), voutnum: 0 } });

async function chain() {
  const records = await buildProefRecords({ day, player: U, signRoot: async () => Buffer.alloc(65, 1).toString('base64') });
  const content = {
    [S1]: { [keyId]: [privateValue(channel.address, records.privateBytes)] },
    [S2]: { [keyId]: [publicValue(records.publicBytes)] },
  };
  // Actuele stand (getidentity) en de index van getidentitieswithrevocation, die elke ID toont
  // zoals ze bij de registratie was (live gezien op VRSCTEST, 22 dec): nog zonder de sleutel van D.
  const MOVED = 'i7udJmFmxtZPk3FBPsBmnmtdrJheYpZJkP';
  const current = {
    [U]: identity(U, [U_KEY]),
    // getidentity toont alleen de laatste update (hier: een latere dag); getidentitycontent alles.
    [S1]: { ...identity(S1, [U_KEY, D_KEY]), contentmultimap: { [LATER_KEY]: [publicValue(new Uint8Array([1]))] } },
    [S2]: { ...identity(S2, [D_KEY, U_KEY]), contentmultimap: { [LATER_KEY]: [publicValue(new Uint8Array([2]))] } },
    [OTHER]: identity(OTHER, [U_KEY]), // na "Remove app access": D staat er niet meer op
    [MOVED]: identity(MOVED, [U_KEY, D_KEY], OTHER), // intrekrecht intussen bij een ander
  };
  const calls = [];
  const rpc = async (method, params) => {
    calls.push(method);
    if (method === 'getidentity' && params[0] === D) return { identity: { identityaddress: D, primaryaddresses: [D_KEY] } };
    if (method === 'getidentity' && params[0] === 'speler.VRSCTEST@') return { identity: { identityaddress: U } };
    if (method === 'getidentity' && current[params[0]]) return { identity: current[params[0]], txid: 'aa'.repeat(32), blockheight: 1371500 };
    if (method === 'getidentitycontent' && content[params[0]]) {
      const all = { ...current[params[0]].contentmultimap, ...content[params[0]] };
      return { identity: { ...current[params[0]], contentmultimap: all }, txid: 'aa'.repeat(32), blockheight: 1371500, fromheight: 0, toheight: 1371500 };
    }
    if (method === 'getidentitieswithrevocation') {
      return [
        identity(U, [U_KEY]), // de speler zelf
        identity(S1, [U_KEY]), // registratie: D kwam er pas bij het koppelen bij
        identity(S2, [U_KEY]),
        identity(OTHER, [U_KEY, D_KEY]),
        identity(MOVED, [U_KEY, D_KEY]),
      ];
    }
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, records, calls };
}

test('lezer: vindt precies de opslag-ID\'s met de sleutel van D en U als intrekautoriteit', async () => {
  const { rpc, calls } = await chain();
  const found = await findStorage({ rpc, userId: U, delegateId: D });
  assert.deepEqual(found.storage.map((s) => s.id), [S1, S2]);
  assert.deepEqual(found.delegateKeys, [D_KEY]);
  assert.ok(calls.every((m) => ['getidentity', 'getidentitieswithrevocation'].includes(m)), 'alleen publieke leesaanroepen');
  const byName = await findStorage({ rpc, userId: 'speler.VRSCTEST@', delegateId: D });
  assert.equal(byName.userId, U);
});

test('lezer: S2 leesbaar voor iedereen, S1 alleen met de sleutel van het kanaal, ook na een latere schrijfactie', async () => {
  const { rpc, records, calls } = await chain();
  const [s1] = (await storageValues({ rpc, id: S1, keyId })).values;
  const [s2] = (await storageValues({ rpc, id: S2, keyId })).values;
  const one = readAsOutsiderAndOwner(s1, channel.ivk);
  assert.equal(one.outsider.readable, false);
  assert.equal(one.outsider.reason, 'NEEDS_KEY');
  assert.equal(one.owner.readable, true);
  assert.deepEqual(one.owner.record, records.privateRecord);
  const two = readAsOutsiderAndOwner(s2);
  assert.equal(two.outsider.visibility, 'public');
  assert.deepEqual(two.outsider.record, records.publicRecord);
  const wrongKey = readAsOutsiderAndOwner(s1, replyKeyFromSecret('88'.repeat(32)).ivk);
  assert.equal(wrongKey.owner.readable, false);
  assert.ok(calls.includes('getidentitycontent'), 'oudere dagen komen uit de geschiedenis');
});
