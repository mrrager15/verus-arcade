import crypto from 'node:crypto';

import { RepositoryConflictError } from '../db/repository.mjs';

export class VerusGatewayError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'VerusGatewayError';
    this.code = code;
  }
}

/**
 * De daemon geeft elke getekende transactie een uiterste blok (±20 blokken). Pas
 * zoveel blokken daarna noemen we haar vervallen, zodat een kleine reorganisatie
 * van de chain het oordeel niet omkeert.
 */
export const EXPIRY_MARGIN_BLOCKS = 3;

/**
 * Netwerkfee van een identity-update. Sinds Verus 1.3 weigert elke node een update
 * zonder fee (`66: insufficient fee`); het minimum is 0,0001 per begonnen 128 bytes
 * contentmultimap, per contentmap-key en per extra hoofdadres
 * (`GetMinRelayFeeByOutputs`, pbaas/reserves.cpp v1.3.0). De bovengrens staat hier
 * vast: 0,01 VRSCTEST per update (akkoord van de eigenaar, 20 dec 2026).
 */
const COIN = 100_000_000;
const FEE_UNIT_SATS = 10_000;
const FEE_MARGIN_UNITS = 2;
export const MAX_IDENTITY_UPDATE_FEE_SATS = 1_000_000;

const compactSize = (n) => (n < 253 ? 1 : n < 65_536 ? 3 : 5);
const toSats = (amount) => Math.round(Number(amount) * COIN);

/** Fee in satoshi voor een update met deze (nieuwe) inhoud. */
export function identityUpdateFeeSats(identity, contentmultimap) {
  const entries = Object.values(contentmultimap);
  let bytes = compactSize(entries.length);
  for (const stored of entries) {
    const values = Array.isArray(stored) ? stored : [stored];
    bytes += 20 + compactSize(values.length);
    for (const value of values) {
      const size = typeof value === 'string' ? value.length / 2 : JSON.stringify(value).length;
      bytes += compactSize(size) + size;
    }
  }
  const units = Math.ceil(bytes / 128)
    + Object.keys(identity.contentmap ?? {}).length
    + Math.max((identity.primaryaddresses?.length ?? 1) - 1, 0)
    + FEE_MARGIN_UNITS;
  return units * FEE_UNIT_SATS;
}

const isUnknownTransaction = (error) => error?.code === -5 || error?.code === 'TX_NOT_FOUND';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function validateVdxfChanges(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new VerusGatewayError('INVALID_CHANGES', 'VDXF changes must be an object');
  }
  for (const [key, values] of Object.entries(changes)) {
    if (!/^i[1-9A-HJ-NP-Za-km-z]{20,40}$/.test(key)) {
      throw new VerusGatewayError('INVALID_VDXF_KEY', `Invalid VDXF key: ${key}`);
    }
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      values.some((value) => typeof value !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(value))
    ) {
      throw new VerusGatewayError(
        'INVALID_VDXF_VALUE',
        `VDXF values for ${key} must be non-empty even-length hex strings`,
      );
    }
  }
}

export class VerusGateway {
  constructor({
    rpc,
    repository,
    network,
    identityName,
    identityIAddress,
    minimumConfirmations = 1,
  }) {
    if (network !== 'vrsctest') {
      throw new VerusGatewayError(
        'NETWORK_NOT_ALLOWED',
        'Verus gateway writes are enabled for VRSCTEST only',
      );
    }
    if (!identityName?.endsWith('@') || !identityIAddress) {
      throw new VerusGatewayError(
        'IDENTITY_REQUIRED',
        'Identity friendly name and i-address are required',
      );
    }
    this.rpc = rpc;
    this.repository = repository;
    this.network = network;
    this.identityName = identityName;
    this.identityIAddress = identityIAddress;
    this.minimumConfirmations = minimumConfirmations;
  }

  async assertVrsctest() {
    const info = await this.rpc.call('getinfo');
    if (info?.testnet !== true) {
      throw new VerusGatewayError(
        'DAEMON_NETWORK_MISMATCH',
        'RPC daemon did not report testnet=true',
      );
    }
    return info;
  }

  async prepareIdentityUpdate({
    journalId,
    operationType,
    operationKey,
    changes,
    now,
  }) {
    validateVdxfChanges(changes);
    await this.assertVrsctest();
    const current = await this.rpc.call('getidentity', [this.identityIAddress]);
    if (current?.status !== 'active') {
      throw new VerusGatewayError('IDENTITY_NOT_ACTIVE', 'Identity is not active');
    }
    if (current.identity?.identityaddress !== this.identityIAddress) {
      throw new VerusGatewayError(
        'IDENTITY_MISMATCH',
        'RPC returned a different identity than requested',
      );
    }

    const contentmultimap = structuredClone(
      current.identity.contentmultimap ?? {},
    );
    for (const [key, values] of Object.entries(changes)) {
      contentmultimap[key] = [...values];
    }
    const intent = {
      identityIAddress: this.identityIAddress,
      baseTxid: current.txid ?? null,
      baseVout: current.vout ?? null,
      contentmultimap,
    };
    const payloadHash = sha256(JSON.stringify(intent));
    // Fee en saldo nakijken vóór er iets in het journaal komt: te weinig saldo mag een
    // operatie niet als mislukt achterlaten.
    const funding = this.repository.getChainOperation(operationKey)
      ? null
      : await this.#planFee(current.identity, contentmultimap);
    const planned = this.repository.planChainOperation({
      id: journalId,
      operationType,
      operationKey,
      chainId: this.network,
      identityIAddress: this.identityIAddress,
      payloadHash,
      now,
    });
    if (!planned.created) {
      return { created: false, entry: planned.entry };
    }

    try {
      const rawTransaction = await this.rpc.call('updateidentity', [
        { name: this.identityName, contentmultimap },
        true, // alleen tekenen, niet uitzenden
        false,
        funding.feeSats / COIN,
        this.identityIAddress, // fee en wisselgeld: alleen het saldo van de operator-ID zelf
      ]);
      if (
        typeof rawTransaction !== 'string' ||
        !/^(?:[0-9a-f]{2})+$/i.test(rawTransaction)
      ) {
        throw new VerusGatewayError(
          'INVALID_SIGNED_TRANSACTION',
          'updateidentity returntx did not return transaction hex',
        );
      }
      const decoded = await this.rpc.call('decoderawtransaction', [
        rawTransaction,
      ]);
      this.#assertFee({ decoded, current, funding });
      const entry = this.repository.transitionChainOperation({
        operationKey,
        expectedState: 'planned',
        nextState: 'signed',
        rawTransaction,
        txid: decoded.txid ?? null,
        now,
      });
      return { created: true, entry };
    } catch (error) {
      if (error instanceof RepositoryConflictError) throw error;
      this.repository.transitionChainOperation({
        operationKey,
        expectedState: 'planned',
        nextState: 'failed',
        errorCode: error.code ?? 'SIGNING_FAILED',
        now,
      });
      throw error;
    }
  }

  /** Fee voor deze inhoud, binnen de grens en gedekt door het saldo op de operator-ID zelf. */
  async #planFee(identity, contentmultimap) {
    const feeSats = identityUpdateFeeSats(identity, contentmultimap);
    if (feeSats > MAX_IDENTITY_UPDATE_FEE_SATS) {
      throw new VerusGatewayError(
        'FEE_LIMIT_EXCEEDED',
        `Identity update needs a fee of ${feeSats / COIN}, above the limit of ${MAX_IDENTITY_UPDATE_FEE_SATS / COIN}`,
      );
    }
    const unspent = await this.rpc.call('getaddressutxos', [{ addresses: [this.identityIAddress] }]);
    const coins = new Map(
      (unspent ?? [])
        .filter((utxo) => Number(utxo.isspendable) === 1 && utxo.satoshis > 0)
        .map((utxo) => [`${utxo.txid}:${utxo.outputIndex}`, utxo.satoshis]),
    );
    const available = [...coins.values()].reduce((sum, sats) => sum + sats, 0);
    if (available < feeSats) {
      throw new VerusGatewayError(
        'FEE_FUNDS_INSUFFICIENT',
        `${this.identityName} holds ${available / COIN} on its i-address; the network fee is ${feeSats / COIN}`,
      );
    }
    return { feeSats, coins };
  }

  /**
   * De getekende transactie mag niets anders doen dan de ID bijwerken en de fee betalen:
   * alleen de ID-uitvoer en munten van de ID erin, al het wisselgeld terug naar de ID.
   */
  #assertFee({ decoded, current, funding }) {
    const reject = (reason) => {
      throw new VerusGatewayError('UNEXPECTED_TRANSACTION', `Signed identity update rejected: ${reason}`);
    };
    let inputSats = 0;
    for (const input of decoded?.vin ?? []) {
      if (input.txid === current.txid && input.vout === current.vout) continue; // de ID zelf, waarde 0
      const sats = funding.coins.get(`${input.txid}:${input.vout}`);
      if (sats === undefined) reject('it spends a coin that is not on the operator identity');
      inputSats += sats;
    }
    let outputSats = 0;
    for (const output of decoded?.vout ?? []) {
      const sats = output.valueSat ?? toSats(output.value);
      if (sats === 0) continue;
      const addresses = output.scriptPubKey?.addresses ?? [];
      if (addresses.length !== 1 || addresses[0] !== this.identityIAddress) reject('it pays another address');
      outputSats += sats;
    }
    const paid = inputSats - outputSats;
    if (paid !== funding.feeSats) reject(`its fee is ${paid / COIN} instead of ${funding.feeSats / COIN}`);
  }

  /**
   * Is deze onbevestigde transactie aantoonbaar vervallen? Alleen aanroepen nadat de
   * daemon zei dat hij haar niet kent. Voorwaarden: haar uiterste blok ligt ruim achter
   * de tip, en de identity-uitvoer die ze wilde besteden is nog altijd de huidige. Dan
   * kan ze nooit meer bevestigen, en wordt haar journaalrij opzij gezet.
   * Kwam er intussen een andere update, dan is dat iets voor een mens: fout.
   */
  async #archiveIfExpired({ entry, info, now }) {
    if (!entry.raw_transaction || !entry.txid || !Number.isSafeInteger(info.blocks)) return null;
    const decoded = await this.rpc.call('decoderawtransaction', [entry.raw_transaction]);
    const expiryHeight = decoded?.expiryheight;
    if (!Number.isSafeInteger(expiryHeight) || expiryHeight <= 0) return null;
    if (info.blocks < expiryHeight + EXPIRY_MARGIN_BLOCKS) return null;
    const current = await this.rpc.call('getidentity', [this.identityIAddress]);
    const spendsCurrent = (decoded.vin ?? []).some(
      (input) => input.txid === current?.txid && input.vout === current?.vout,
    );
    if (!spendsCurrent) {
      throw new VerusGatewayError(
        'EXPIRED_TRANSACTION_CONFLICT',
        `Transaction ${entry.txid} expired, but the identity has been updated since`,
      );
    }
    const archived = this.repository.archiveExpiredChainOperation({
      operationKey: entry.operation_key,
      txid: entry.txid,
      now,
    });
    return { expired: { txid: entry.txid, expiryHeight, tip: info.blocks }, entry: archived };
  }

  async #isUnknown(txid) {
    try {
      await this.rpc.call('getrawtransaction', [txid, 1]);
      return false;
    } catch (error) {
      if (isUnknownTransaction(error)) return true;
      throw error;
    }
  }

  async submit({ operationKey, now }) {
    const info = await this.assertVrsctest();
    const entry = this.repository.getChainOperation(operationKey);
    if (!entry) {
      throw new VerusGatewayError(
        'CHAIN_OPERATION_NOT_FOUND',
        'Chain operation does not exist',
      );
    }
    if (entry.state !== 'signed') {
      return { submitted: false, entry };
    }
    try {
      const txid = await this.rpc.call('sendrawtransaction', [
        entry.raw_transaction,
      ]);
      return {
        submitted: true,
        entry: this.repository.transitionChainOperation({
          operationKey,
          expectedState: 'signed',
          nextState: 'submitted',
          txid,
          now,
        }),
      };
    } catch (error) {
      if (error.submissionUncertain !== true) {
        // Getekend maar te laat uitgezonden (bv. de pc stond uit): dan opnieuw laten tekenen.
        const expired = entry.txid && (await this.#isUnknown(entry.txid))
          ? await this.#archiveIfExpired({ entry, info, now })
          : null;
        if (expired) return { submitted: false, ...expired };
        throw error;
      }
      return {
        submitted: false,
        entry: this.repository.transitionChainOperation({
          operationKey,
          expectedState: 'signed',
          nextState: 'uncertain',
          txid: entry.txid,
          errorCode: error.code ?? 'RPC_SUBMISSION_UNCERTAIN',
          now,
        }),
      };
    }
  }

  /**
   * `confirmed`, nog niet, of `expired` (met `confirmed: false`): dan is de rij opzij
   * gezet en moet dezelfde operatie opnieuw voorbereid worden.
   */
  async reconcile({ operationKey, now }) {
    const info = await this.assertVrsctest();
    const entry = this.repository.getChainOperation(operationKey);
    if (!entry) {
      throw new VerusGatewayError(
        'CHAIN_OPERATION_NOT_FOUND',
        'Chain operation does not exist',
      );
    }
    if (entry.state === 'confirmed') return { confirmed: true, entry };
    if (!['submitted', 'uncertain'].includes(entry.state) || !entry.txid) {
      return { confirmed: false, entry };
    }
    try {
      const transaction = await this.rpc.call('getrawtransaction', [
        entry.txid,
        1,
      ]);
      if ((transaction.confirmations ?? 0) < this.minimumConfirmations) {
        return { confirmed: false, entry };
      }
      return {
        confirmed: true,
        entry: this.repository.transitionChainOperation({
          operationKey,
          expectedState: entry.state,
          nextState: 'confirmed',
          txid: entry.txid,
          now,
        }),
      };
    } catch (error) {
      if (!isUnknownTransaction(error)) throw error;
      const expired = await this.#archiveIfExpired({ entry, info, now });
      return { confirmed: false, entry, ...expired };
    }
  }
}
