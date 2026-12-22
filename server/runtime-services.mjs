import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { AttemptSignatureService } from './attempt-signature-service.mjs';
import { DailyService } from './daily-service.mjs';
import { PlayerPublicationService } from './player-publication-service.mjs';
import { AttestationService } from './attestation-service.mjs';
import { GameManifestService } from './game-manifest-service.mjs';
import { ProvisioningService } from './provisioning-service.mjs';
import { ProvisioningRepository } from './db/provisioning-repository.mjs';
import { StorageRepository } from './db/storage-repository.mjs';
import { StoragePairingService } from './storage-service.mjs';
import { localDaemon } from '../dream/daemon.mjs';
import { migrate } from './db/migrate.mjs';
import { ArcadeRepository } from './db/repository.mjs';
import { VerusRequestError, createVerusRequestsFromEnv, parseConf } from './verus/requests.mjs';
import { VerusRpcClient } from './verus/rpc-client.mjs';

/**
 * Bouwt de wallet-request-laag (fase 1+) uit de omgeving. Geeft null als de
 * service-identiteit niet geconfigureerd is: de app draait dan zonder
 * handtekeningverzoeken, precies zoals v1.
 */
function walletRequestOptions({ repository, runtime, env }) {
  if (!env.ARCADE_SERVICE_ID || !env.ARCADE_SERVICE_WIF) return null;
  const confText = env.VERUS_RPC_URL ? undefined : fs.readFileSync(runtime.confPath, 'utf8');
  const verusRequests = createVerusRequestsFromEnv({ env, confText });
  const responseMode = (env.WALLET_RESPONSE_MODE ?? 'redirect').trim();
  if (!['redirect', 'post'].includes(responseMode)) {
    throw new Error('WALLET_RESPONSE_MODE must be redirect or post');
  }
  const ttlBlocks = Number(env.REQUEST_TTL_BLOCKS ?? 60);
  if (!Number.isSafeInteger(ttlBlocks) || ttlBlocks < 1 || ttlBlocks > 10_000) {
    throw new Error('REQUEST_TTL_BLOCKS must be an integer between 1 and 10000');
  }
  return { repository, verusRequests, origin: runtime.origin, responseMode, ttlBlocks };
}

export function createAttemptSignatureService({ repository, runtime, env = process.env }) {
  const options = walletRequestOptions({ repository, runtime, env });
  return options ? new AttemptSignatureService(options) : null;
}

/** Fase 2: zelfde schakelaars als fase 1; één gedeelde VerusRequests-instantie is niet nodig. */
export function createPlayerPublicationService({ repository, runtime, env = process.env }) {
  const options = walletRequestOptions({ repository, runtime, env });
  return options ? new PlayerPublicationService(options) : null;
}

/**
 * Fase 9-B: bestaat deze ID al op de chain? Via onze eigen RPC-client, want alleen
 * die onderscheidt "niet gevonden" (-5) van een storing. Een storing is nooit "vrij".
 */
function identityExistsFromEnv({ runtime, env }) {
  let call;
  if (env.VERUS_RPC_URL) {
    // Publieke RPC zonder inlog: de fout staat gewoon in het JSON-antwoord.
    call = async (method, params) => {
      const reply = await (await fetch(env.VERUS_RPC_URL, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ jsonrpc: '1.0', id: 1, method, params }) })).json();
      if (reply?.error) throw Object.assign(new Error('RPC error'), { code: reply.error.code });
      return reply?.result;
    };
  } else {
    const conf = parseConf(fs.readFileSync(runtime.confPath, 'utf8'));
    const client = new VerusRpcClient({ url: `http://${conf.rpchost ?? '127.0.0.1'}:${conf.rpcport}`, username: conf.rpcuser, password: conf.rpcpassword });
    call = (method, params) => client.call(method, params);
  }
  return async (identityAddress) => {
    try {
      const reply = await call('getidentity', [identityAddress]);
      return reply?.identity?.identityaddress === identityAddress;
    } catch (error) {
      if (error?.code === -5) return false;
      throw new VerusRequestError('CHAIN_UNAVAILABLE', 'The chain service could not say whether this name exists.');
    }
  };
}

/** Fase 9-B: "kies je naam"; zelfde schakelaars als de andere wallet-verzoeken. */
export function createProvisioningService({ repository, database, runtime, env = process.env, playerPublicationService = null }) {
  const options = walletRequestOptions({ repository, runtime, env });
  if (!options) return null;
  return new ProvisioningService({
    store: new ProvisioningRepository(database),
    verus: playerPublicationService?.verus ?? options.verusRequests,
    origin: options.origin,
    identityExists: identityExistsFromEnv({ runtime, env }),
  });
}

/** D op VRSCTEST zolang er geen eigen serversleutel is: testspeler-2.VRSCTEST@ (zoals in de proef). */
const DEFAULT_STORAGE_DELEGATE = 'iE7rc89WmMJ6XhMpMXxUhrsxVW5ApeSkky';

/**
 * V1: "Bewaar automatisch" (opslag-ID per speler). Alleen op VRSCTEST, met de eigen daemon (lezen en
 * tekenen, nooit uitzenden). Uit met ARCADE_STORAGE=off. De SDK van deze dienst staat in dream/.
 */
export function createStorageService({ database, databasePath, runtime, env = process.env }) {
  if (!runtime || runtime.network !== 'vrsctest' || env.ARCADE_STORAGE === 'off') return null;
  return new StoragePairingService({
    store: new StorageRepository(database),
    daemon: localDaemon({ respectNightWindow: false }),
    delegateId: env.ARCADE_STORAGE_DELEGATE ?? DEFAULT_STORAGE_DELEGATE,
    origin: runtime.origin,
    dataDir: path.dirname(databasePath),
  });
}

export function createRuntimeServices({
  databasePath = process.env.ARCADE_DATABASE_PATH ??
    path.resolve('server', 'data', 'arcade.sqlite'),
  runtime = null,
  env = process.env,
} = {}) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  database.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(database);
  const repository = new ArcadeRepository(database);
  const attemptSignatureService = runtime
    ? createAttemptSignatureService({ repository, runtime, env })
    : null;
  const playerPublicationService = runtime
    ? createPlayerPublicationService({ repository, runtime, env })
    : null;
  // Fase 2b: zelfde wallet-laag (service-ID) voor het controleren van attestaties.
  const attestationService = playerPublicationService
    ? new AttestationService({ repository, verusRequests: playerPublicationService.verus })
    : null;
  // Fase 8: manifesten van games (zelfde wallet-laag).
  const manifestOptions = runtime ? walletRequestOptions({ repository, runtime, env }) : null;
  const gameManifestService = manifestOptions ? new GameManifestService(manifestOptions) : null;
  const provisioningService = runtime
    ? createProvisioningService({ repository, database, runtime, env, playerPublicationService })
    : null;
  const storageService = createStorageService({ database, databasePath, runtime, env });
  return {
    database,
    repository,
    dailyService: new DailyService({ repository }),
    attemptSignatureService,
    playerPublicationService,
    attestationService,
    gameManifestService,
    provisioningService,
    storageService,
    close() {
      database.close();
    },
  };
}
