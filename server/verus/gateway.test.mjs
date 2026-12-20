import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { migrate } from '../db/migrate.mjs';
import { ArcadeRepository } from '../db/repository.mjs';
import { EXPIRY_MARGIN_BLOCKS, VerusGateway } from './gateway.mjs';

const IDENTITY = 'i9ARtCeKDBH84LvevYPoMxtZNxfts3c5SN';
const IDENTITY_NAME = 'arcade-storage-poc@';
const EXISTING_KEY = 'iFW67nkXn2L9jikSJezK2jRrP3obtBCvM7';
const NEW_KEY = 'iBd1Kqg2cqUeJbSkhgmqkYR2HMdg3U3BT7';
const RAW_TRANSACTION = '00aa11bb';
const TXID = 'a'.repeat(64);

function setup(handler) {
  const database = new DatabaseSync(':memory:');
  migrate(database);
  const repository = new ArcadeRepository(database);
  const calls = [];
  const rpc = {
    async call(method, params = []) {
      calls.push({ method, params });
      return handler(method, params);
    },
  };
  const gateway = new VerusGateway({
    rpc,
    repository,
    network: 'vrsctest',
    identityName: IDENTITY_NAME,
    identityIAddress: IDENTITY,
  });
  return { database, repository, calls, gateway };
}

function defaultHandler(method) {
  if (method === 'getinfo') return { testnet: true };
  if (method === 'getidentity') {
    return {
      status: 'active',
      txid: 'b'.repeat(64),
      vout: 0,
      identity: {
        identityaddress: IDENTITY,
        contentmultimap: { [EXISTING_KEY]: ['aa'] },
      },
    };
  }
  if (method === 'updateidentity') return RAW_TRANSACTION;
  if (method === 'decoderawtransaction') return { txid: TXID };
  throw new Error(`Unexpected RPC ${method}`);
}

test('gateway is VRSCTEST-only and rejects invalid VDXF input', async () => {
  assert.throws(
    () =>
      new VerusGateway({
        rpc: {},
        repository: {},
        network: 'vrsc',
        identityName: IDENTITY_NAME,
        identityIAddress: IDENTITY,
      }),
    (error) => error.code === 'NETWORK_NOT_ALLOWED',
  );
  const context = setup(defaultHandler);
  await assert.rejects(
    () =>
      context.gateway.prepareIdentityUpdate({
        journalId: 'journal-1',
        operationType: 'round-commitment',
        operationKey: 'operation-1',
        changes: { invalid: ['aa'] },
        now: 1_000,
      }),
    (error) => error.code === 'INVALID_VDXF_KEY',
  );
  context.database.close();
});

test('prepare merges existing identity content and journals signed transaction', async () => {
  const context = setup(defaultHandler);
  const prepared = await context.gateway.prepareIdentityUpdate({
    journalId: 'journal-1',
    operationType: 'round-commitment',
    operationKey: 'operation-1',
    changes: { [NEW_KEY]: ['bb'] },
    now: 1_000,
  });
  assert.equal(prepared.entry.state, 'signed');
  assert.equal(prepared.entry.txid, TXID);
  const updateCall = context.calls.find((call) => call.method === 'updateidentity');
  assert.deepEqual(updateCall.params[0].contentmultimap, {
    [EXISTING_KEY]: ['aa'],
    [NEW_KEY]: ['bb'],
  });
  assert.equal(updateCall.params[1], true);

  const retry = await context.gateway.prepareIdentityUpdate({
    journalId: 'journal-2',
    operationType: 'round-commitment',
    operationKey: 'operation-1',
    changes: { [NEW_KEY]: ['bb'] },
    now: 2_000,
  });
  assert.equal(retry.created, false);
  assert.equal(
    context.calls.filter((call) => call.method === 'updateidentity').length,
    1,
  );
  context.database.close();
});

test('submission timeout becomes uncertain and later reconciles confirmed', async () => {
  let transactionVisible = false;
  const context = setup((method) => {
    if (['getinfo', 'getidentity', 'updateidentity', 'decoderawtransaction'].includes(method)) {
      return defaultHandler(method);
    }
    if (method === 'sendrawtransaction') {
      const error = new Error('Connection closed after submission');
      error.code = 'RPC_TIMEOUT';
      error.submissionUncertain = true;
      throw error;
    }
    if (method === 'getrawtransaction') {
      if (!transactionVisible) {
        const error = new Error('Not found');
        error.code = -5;
        throw error;
      }
      return { txid: TXID, confirmations: 2 };
    }
    throw new Error(`Unexpected RPC ${method}`);
  });
  await context.gateway.prepareIdentityUpdate({
    journalId: 'journal-1',
    operationType: 'round-commitment',
    operationKey: 'operation-1',
    changes: { [NEW_KEY]: ['bb'] },
    now: 1_000,
  });
  const submission = await context.gateway.submit({
    operationKey: 'operation-1',
    now: 2_000,
  });
  assert.equal(submission.entry.state, 'uncertain');
  assert.equal(
    (
      await context.gateway.reconcile({
        operationKey: 'operation-1',
        now: 3_000,
      })
    ).confirmed,
    false,
  );
  transactionVisible = true;
  const reconciled = await context.gateway.reconcile({
    operationKey: 'operation-1',
    now: 4_000,
  });
  assert.equal(reconciled.confirmed, true);
  assert.equal(reconciled.entry.state, 'confirmed');
  context.database.close();
});

// ---------- vervallen transacties (20 dec 2026) ----------

const BASE_TXID = 'b'.repeat(64);
const EXPIRY = 1_000;

/** Daemon waarvan de tip, het bestaan van de tx en de stand van de ID instelbaar zijn. */
function expirySetup({ decoded = {} } = {}) {
  const chain = { tip: EXPIRY - 20, known: false, identityTxid: BASE_TXID, sendError: null, signed: 0 };
  const context = setup((method) => {
    if (method === 'getinfo') return { testnet: true, blocks: chain.tip };
    if (method === 'getidentity') return { ...defaultHandler(method), txid: chain.identityTxid };
    if (method === 'updateidentity') { chain.signed += 1; return chain.signed === 1 ? RAW_TRANSACTION : '00cc22dd'; }
    if (method === 'decoderawtransaction') {
      return {
        txid: chain.signed === 1 ? TXID : 'c'.repeat(64),
        expiryheight: EXPIRY,
        vin: [{ txid: BASE_TXID, vout: 0 }],
        ...decoded,
      };
    }
    if (method === 'sendrawtransaction') {
      if (chain.sendError) throw chain.sendError;
      return chain.signed === 1 ? TXID : 'c'.repeat(64);
    }
    if (method === 'getrawtransaction') {
      if (chain.known) return { txid: TXID, confirmations: 1 };
      throw Object.assign(new Error('No information available about transaction'), { code: -5 });
    }
    throw new Error(`Unexpected RPC ${method}`);
  });
  const prepare = (journalId) => context.gateway.prepareIdentityUpdate({
    journalId, operationType: 'round-results', operationKey: 'operation-1', changes: { [NEW_KEY]: ['bb'] }, now: 1_000,
  });
  return { ...context, chain, prepare };
}

test('vervallen: pas ruim na het uiterste blok, met behoud van de oude rij, en daarna opnieuw te maken', async () => {
  const { database, repository, gateway, chain, prepare } = expirySetup();
  await prepare('journal-1');
  await gateway.submit({ operationKey: 'operation-1', now: 2_000 });

  for (const tip of [EXPIRY - 1, EXPIRY, EXPIRY + EXPIRY_MARGIN_BLOCKS - 1]) {
    chain.tip = tip;
    const waiting = await gateway.reconcile({ operationKey: 'operation-1', now: 3_000 });
    assert.equal(waiting.confirmed, false);
    assert.equal(waiting.expired, undefined, `nog niet vervallen op blok ${tip}`);
    assert.equal(repository.getChainOperation('operation-1').state, 'submitted');
  }

  chain.tip = EXPIRY + EXPIRY_MARGIN_BLOCKS;
  const result = await gateway.reconcile({ operationKey: 'operation-1', now: 4_000 });
  assert.equal(result.confirmed, false);
  assert.deepEqual(result.expired, { txid: TXID, expiryHeight: EXPIRY, tip: EXPIRY + EXPIRY_MARGIN_BLOCKS });
  assert.equal(repository.getChainOperation('operation-1'), null);
  const archived = repository.getChainOperation(`operation-1:expired:${TXID}`);
  assert.equal(archived.state, 'failed');
  assert.equal(archived.error_code, 'TX_EXPIRED');
  assert.equal(archived.raw_transaction, RAW_TRANSACTION);

  const again = await prepare('journal-2');
  assert.equal(again.created, true);
  assert.equal(again.entry.state, 'signed');
  assert.equal(again.entry.txid, 'c'.repeat(64));
  assert.equal((await gateway.submit({ operationKey: 'operation-1', now: 5_000 })).entry.state, 'submitted');
  assert.equal(database.prepare('SELECT count(*) AS n FROM transaction_journal').get().n, 2);
  database.close();
});

test('vervallen: een bevestigde transactie of een transactie zonder uiterste blok blijft zoals ze is', async () => {
  const confirmed = expirySetup();
  await confirmed.prepare('journal-1');
  await confirmed.gateway.submit({ operationKey: 'operation-1', now: 2_000 });
  confirmed.chain.tip = EXPIRY + 500;
  confirmed.chain.known = true;
  assert.equal((await confirmed.gateway.reconcile({ operationKey: 'operation-1', now: 3_000 })).confirmed, true);
  assert.equal(confirmed.repository.getChainOperation('operation-1').state, 'confirmed');
  confirmed.database.close();

  for (const expiryheight of [0, undefined]) {
    const open = expirySetup({ decoded: { expiryheight } });
    await open.prepare('journal-1');
    await open.gateway.submit({ operationKey: 'operation-1', now: 2_000 });
    open.chain.tip = EXPIRY + 500;
    const result = await open.gateway.reconcile({ operationKey: 'operation-1', now: 3_000 });
    assert.equal(result.expired, undefined);
    assert.equal(open.repository.getChainOperation('operation-1').state, 'submitted');
    open.database.close();
  }
});

test('vervallen: is de ID intussen gewijzigd, dan stopt de gateway zonder iets te veranderen', async () => {
  const { database, repository, gateway, chain, prepare } = expirySetup();
  await prepare('journal-1');
  await gateway.submit({ operationKey: 'operation-1', now: 2_000 });
  chain.tip = EXPIRY + 500;
  chain.identityTxid = 'd'.repeat(64);
  await assert.rejects(
    () => gateway.reconcile({ operationKey: 'operation-1', now: 3_000 }),
    (error) => error.code === 'EXPIRED_TRANSACTION_CONFLICT',
  );
  assert.equal(repository.getChainOperation('operation-1').state, 'submitted');
  database.close();
});

test('vervallen: getekend maar te laat uitgezonden wordt ook opzij gezet; een andere weigering niet', async () => {
  const { database, repository, gateway, chain, prepare } = expirySetup();
  await prepare('journal-1');
  chain.sendError = Object.assign(new Error('tx-expired'), { code: -26 });
  await assert.rejects(() => gateway.submit({ operationKey: 'operation-1', now: 2_000 }), /tx-expired/);
  assert.equal(repository.getChainOperation('operation-1').state, 'signed');

  chain.tip = EXPIRY + 500;
  const late = await gateway.submit({ operationKey: 'operation-1', now: 3_000 });
  assert.equal(late.submitted, false);
  assert.equal(late.expired.txid, TXID);
  assert.equal(repository.getChainOperation('operation-1'), null);
  database.close();
});
