/**
 * Proef opslag-ID (DREAM, Verus Mobile v1.1.1-1): vaste gegevens en veiligheidsregels.
 *
 * Plan: werkmap/plan/proef-opslag-id.md (privé). Rollen:
 *   A  = Arcade@ (alleen de naam in het verzoek; krijgt nooit een update van de proef)
 *   D  = testspeler-2.VRSCTEST@ (serversleutel; tekent het koppelverzoek en de schrijfactie)
 *   U  = de speler (nieuwe naam via "kies je naam")
 *   S1 = opslag-ID privé, S2 = opslag-ID openbaar (sub-ID's onder dudecoin)
 *
 * Alleen VRSCTEST. Geheimen (antwoord-sleutel, leessleutel van het kanaal) staan
 * alleen in server/data/dream-proef/ (gitignored), nooit in de werkmap of in uitvoer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VRSCTEST_SYSTEM_ID = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
export const ARCADE_ID = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp';
export const DELEGATE_ID = 'iE7rc89WmMJ6XhMpMXxUhrsxVW5ApeSkky';
export const DELEGATE_NAME = 'testspeler-2.VRSCTEST@';
export const DUDECOIN_ID = 'iFhnaURhtBLFdtGcTwi5GHxpoSpqjKfWmP';
export const FUNDS_ADDRESS = 'RY5NisSCqYwBeicK1bVvvLCYAQkmvj2JHJ';
export const PUBLIC_RPC_URL = 'https://api.verustest.net';

/** Verus Mobile aanvaardt deeplinks tot 2045 tekens. */
export const MAX_DEEPLINK_CHARS = 2045;
/** Fee van één schrijfactie (S1 + S2 samen): hoogstens 0,01 VRSCTEST, alleen van het i-adres van D. */
export const MAX_WRITE_FEE_SATS = 1_000_000;
/** Wat één sub-ID-registratie onder dudecoin hoogstens van het betaaladres mag kosten (Zdar betaalde 0,02). */
export const MAX_SUBID_REGISTRATION_COST_SATS = 5_000_000;

export const COIN = 100_000_000;
export const sats = (/** @type {number|string} */ value) => Math.round(Number(value) * COIN);

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..', '..');

/** Map met de geheimen en de toestand van de proef (gitignored, zoals de rest van server/data). */
export function dataDir(env = process.env) {
  return env.ARCADE_DREAM_DATA_DIR ? path.resolve(env.ARCADE_DREAM_DATA_DIR) : path.join(REPO_ROOT, 'server', 'data', 'dream-proef');
}

export class ProefError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'ProefError';
    this.code = code;
  }
}

/** @param {unknown} ok @param {string} code @param {string} message @returns {asserts ok} */
export function check(ok, code, message) {
  if (!ok) throw new ProefError(code, message);
}

/**
 * Niets aan de daemon tijdens de nachtcyclus: niet tussen 01:00 en 02:30 lokale tijd
 * en niet zolang server/data/daily-cycle.lock bestaat.
 * @param {{ now?: Date, lockPath?: string }} [options]
 */
export function assertDaemonWindow({ now = new Date(), lockPath = path.join(REPO_ROOT, 'server', 'data', 'daily-cycle.lock') } = {}) {
  const minutes = now.getHours() * 60 + now.getMinutes();
  check(!(minutes >= 60 && minutes < 150), 'NIGHT_WINDOW', 'Between 01:00 and 02:30 local time the daemon belongs to the daily cycle');
  check(!fs.existsSync(lockPath), 'DAILY_CYCLE_RUNNING', 'server/data/daily-cycle.lock exists: the daily cycle is running');
}

/** Schrijft een JSON-bestand in de proefmap, alleen leesbaar voor de eigenaar waar het OS dat kent. */
export function writePrivateJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function readJsonIfExists(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return null;
    throw error;
  }
}
