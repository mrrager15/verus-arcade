/**
 * V1 opslag-ID per speler (DREAM, Verus Mobile v1.1.1-1): vaste gegevens.
 *
 * Deze map heeft eigen SDK-versies (`package.json`, dezelfde commits als Verus Mobile v1.1.1-1); de
 * app houdt de hare. Ontwerp: werkmap/plan/v1-opslag-id.md (privé). Rollen:
 *   A = de app (`Arcade@`): alleen de naam in het koppelverzoek, nooit een update;
 *   D = de serversleutel (app-instantie): tekent het koppelverzoek en de nachtelijke schrijfactie;
 *   U = de speler; S = zijn opslag-ID(s).
 * D wordt altijd meegegeven door wie deze modules gebruikt; er staat hier geen vaste D.
 *
 * Alleen VRSCTEST.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VRSCTEST_SYSTEM_ID = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
/** `dudecoin` op VRSCTEST: gecentraliseerde token (idregistrationfees 0) waaronder de opslag-ID's komen. */
export const DUDECOIN_ID = 'iFhnaURhtBLFdtGcTwi5GHxpoSpqjKfWmP';
export const PUBLIC_RPC_URL = 'https://api.verustest.net';
/** `Arcade@` op VRSCTEST: de app (A) in elk koppelverzoek. */
export const ARCADE_ID = 'i4hktkkrvYoUfLZpXWQU5hagpnJuFSaNLp';
/** Verus Mobile aanvaardt deeplinks tot 2045 tekens. */
export const MAX_DEEPLINK_CHARS = 2045;
/** Fee van één schrijfactie (alle opslag-ID's samen): hoogstens 0,01 VRSCTEST, alleen van het i-adres van D. */
export const MAX_WRITE_FEE_SATS = 1_000_000;
/** Wat één sub-ID-registratie onder dudecoin hoogstens van het betaaladres mag kosten (gemeten: 0,0201). */
export const MAX_SUBID_REGISTRATION_COST_SATS = 5_000_000;
export const COIN = 100_000_000;
export const sats = (/** @type {number|string} */ value) => Math.round(Number(value) * COIN);

const I_ADDRESS = /^i[1-9A-HJ-NP-Za-km-z]{33}$/;
export const isIAddress = (/** @type {unknown} */ value) => typeof value === 'string' && I_ADDRESS.test(value);

export class DreamError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'DreamError';
    this.code = code;
  }
}

/** @param {unknown} ok @param {string} code @param {string} message @returns {asserts ok} */
export function check(ok, code, message) {
  if (!ok) throw new DreamError(code, message);
}

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Niets aan de daemon tijdens de nachtcyclus: niet tussen 01:00 en 02:30 lokale tijd en niet
 * zolang server/data/daily-cycle.lock bestaat.
 * @param {{ now?: Date, lockPath?: string }} [options]
 */
export function assertDaemonWindow({ now = new Date(), lockPath = path.join(REPO_ROOT, 'server', 'data', 'daily-cycle.lock') } = {}) {
  const minutes = now.getHours() * 60 + now.getMinutes();
  check(!(minutes >= 60 && minutes < 150), 'NIGHT_WINDOW', 'Between 01:00 and 02:30 local time the daemon belongs to the daily cycle');
  check(!fs.existsSync(lockPath), 'DAILY_CYCLE_RUNNING', 'server/data/daily-cycle.lock exists: the daily cycle is running');
}
