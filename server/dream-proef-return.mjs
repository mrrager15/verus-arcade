/**
 * Proef opslag-ID (DREAM, alleen VRSCTEST): terugkeeradres voor het antwoord van Verus Mobile
 * op de koppel-QR van `scripts/dream-proef/proef.mjs pairing-qr`.
 *
 * Zonder HTTPS opent Mobile de browser van de telefoon op de responseURI uit de QR, met het
 * antwoord erachter als `?<GENERIC_RESPONSE_DEEPLINK-key>=<base64url>` (Mobile v1.1.1-1,
 * deliverGenericResponse.js; andere query-parameters blijven staan). Deze route bewaart die tekst
 * alleen, ongelezen, in `server/data/dream-proef/inbox/` en stuurt de telefoon naar een
 * landingspagina. Ontsleutelen en nakijken doet `proef.mjs read-response` met de eigen SDK-versie
 * van de proef; de server laadt daarvoor niets nieuws.
 *
 * Het antwoord is door de speler getekend en naar ons antwoord-adres versleuteld: zonder het geheim
 * in `server/data/dream-proef/` is het onleesbaar. De route aanvaardt alleen iets zolang er een
 * koppelverzoek open is (`pairing-request.json` met `expiresAt` in de toekomst), bewaart hetzelfde
 * antwoord één keer en hooguit {@link MAX_INBOX_FILES} antwoorden.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';

import { GENERIC_RESPONSE_QUERY_KEY } from './verus/requests.mjs';
import { WalletReturnError, parseGenericResponseQuery } from './wallet-return.mjs';

export const DREAM_PROEF_RETURN_PATH = '/verus/dream-proef/return';
export const DREAM_PROEF_DONE_PATH = '/verus/dream-proef/ontvangen';
export const MAX_INBOX_FILES = 20;
/** Een antwoord op de koppel-QR is ±1 KB; ruim daarboven is het geen antwoord. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** Naam van een bewaard antwoord: tijdstip (UTC) en 4 willekeurige bytes; sorteert op tijd. */
export const INBOX_FILE_PATTERN = /^\d{8}T\d{6}Z-[0-9a-f]{8}\.txt$/;

/** Zelfde map als `scripts/dream-proef/config.mjs` (`ARCADE_DREAM_DATA_DIR` of `server/data/dream-proef`). */
export function defaultDreamProefDataDir(env = process.env) {
  return env.ARCADE_DREAM_DATA_DIR
    ? path.resolve(env.ARCADE_DREAM_DATA_DIR)
    : path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'dream-proef');
}

/** Is er een koppelverzoek open? Gooit WalletReturnError als dat niet zo is. */
function assertPairingOpen(dataDir, nowMs) {
  let stored;
  try {
    stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'pairing-request.json'), 'utf8'));
  } catch {
    throw new WalletReturnError('NO_PAIRING_OPEN', 'No pairing request is open');
  }
  const expiresAt = typeof stored?.expiresAt === 'string' ? Date.parse(stored.expiresAt) : NaN;
  if (!Number.isFinite(expiresAt)) throw new WalletReturnError('NO_PAIRING_OPEN', 'No pairing request is open');
  if (expiresAt <= nowMs) throw new WalletReturnError('PAIRING_EXPIRED', 'The pairing request has expired');
}

function inboxStamp(nowMs) {
  return new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Bewaart het antwoord uit de query van de redirect (ongelezen). Geeft de bestandsnaam terug
 * (`stored: false` als precies dit antwoord er al was). Gooit WalletReturnError.
 * @param {{ dataDir: string, query: URLSearchParams, nowMs?: number }} input
 */
export function storeDreamProefResponse({ dataDir, query, nowMs = Date.now() }) {
  assertPairingOpen(dataDir, nowMs);
  const bytes = parseGenericResponseQuery(query, GENERIC_RESPONSE_QUERY_KEY);
  if (bytes.length > MAX_RESPONSE_BYTES) throw new WalletReturnError('INVALID_CALLBACK', 'Unexpected response size');
  const text = `${bytes.toString('base64url')}\n`;
  const inbox = path.join(dataDir, 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const existing = fs.readdirSync(inbox).filter((name) => INBOX_FILE_PATTERN.test(name));
  // Mobile kan opnieuw afleveren en een browser kan herladen: hetzelfde antwoord één keer bewaren.
  const same = existing.find((name) => fs.readFileSync(path.join(inbox, name), 'utf8') === text);
  if (same) return { file: same, stored: false };
  if (existing.length >= MAX_INBOX_FILES) throw new WalletReturnError('INBOX_FULL', 'Too many stored responses');
  const name = `${inboxStamp(nowMs)}-${randomBytes(4).toString('hex')}.txt`;
  fs.writeFileSync(path.join(inbox, name), text, { flag: 'wx', mode: 0o600 });
  return { file: name, stored: true };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Landingspagina voor de telefoon. `error` is een foutcode, nooit een boodschap met details. */
export function dreamProefReturnPage({ ok, error = null }) {
  const title = ok ? 'Koppeling ontvangen' : 'Koppeling niet bewaard';
  const hint = ok
    ? 'Het antwoord van je wallet is bewaard op de server; daar wordt het gelezen en nagekeken. Je kunt dit venster sluiten.'
    : `De server heeft het antwoord niet bewaard${error ? ` (code ${escapeHtml(error)})` : ''}.`;
  return `<!doctype html>
<html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Verus Arcade — ${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0f172a;color:#e2e8f0}
main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.5rem;margin:0 0 .75rem}p{line-height:1.5;color:#94a3b8}
.mark{font-size:3rem;line-height:1;margin-bottom:1rem}</style></head>
<body><main><div class="mark">${ok ? '✓' : '✕'}</div><h1>${escapeHtml(title)}</h1><p>${hint}</p></main></body></html>`;
}

/**
 * Express-router met het terugkeeradres en de landingspagina.
 * @param {{ dataDir?: string, now?: () => number, debug?: boolean }} [options]
 */
export function createDreamProefRouter({ dataDir = defaultDreamProefDataDir(), now = Date.now, debug = false } = {}) {
  const router = express.Router();
  router.get(DREAM_PROEF_RETURN_PATH, (request, response) => {
    const destination = new URLSearchParams();
    try {
      const query = new URL(request.originalUrl, 'http://callback.invalid').searchParams;
      const { file, stored } = storeDreamProefResponse({ dataDir, query, nowMs: now() });
      if (stored) console.log(`[arcade] dream-proef: antwoord van de wallet bewaard (inbox/${file})`);
      destination.set('ok', '1');
    } catch (error) {
      destination.set('returnError', error instanceof WalletReturnError ? error.code : 'INTERNAL_ERROR');
      if (debug || !(error instanceof WalletReturnError)) console.error('[arcade] dream-proef return failed:', error);
    }
    response.set('Cache-Control', 'no-store');
    response.set('Referrer-Policy', 'no-referrer');
    response.redirect(303, `${DREAM_PROEF_DONE_PATH}?${destination.toString()}`);
  });
  router.get(DREAM_PROEF_DONE_PATH, (request, response) => {
    const ok = request.query.ok === '1';
    const error = typeof request.query.returnError === 'string' ? request.query.returnError.slice(0, 40) : null;
    response.set('Cache-Control', 'no-store');
    response.type('html').send(dreamProefReturnPage({ ok, error }));
  });
  return router;
}
