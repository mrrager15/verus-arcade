/**
 * V1: routes voor "Bewaar automatisch" (opslag-ID per speler).
 *
 *   createStorageApiRouter (onder /api/v1/storage, alleen ingelogd):
 *     POST /pairings        { visibility } → koppel-QR (deeplink) voor de ingelogde speler
 *     GET  /pairings/:id    stand van een eigen koppel-QR
 *     GET  /current         de actieve koppeling, of null
 *     POST /stop            "Stop automatisch bewaren"
 *   createStorageReturnRouter (terugkeeradres voor Verus Mobile, zonder login):
 *     GET  /verus/storage/return?request=<id>&<key>=<base64url>   antwoord van Mobile (redirect) → nakijken
 *     GET  /verus/storage/ontvangen                               landingspagina op de telefoon
 *
 * Het terugkeeradres verwerkt het antwoord meteen: het is getekend door de speler en versleuteld
 * naar het antwoord-adres van precies die QR. Fouten tonen alleen een code.
 */
import express from 'express';

import { STORAGE_DONE_PATH, STORAGE_RETURN_PATH, StorageServiceError } from './storage-service.mjs';
import { GENERIC_RESPONSE_QUERY_KEY } from './verus/requests.mjs';
import { WalletReturnError, parseGenericResponseQuery } from './wallet-return.mjs';

const REQUEST_ID = /^i[1-9A-HJ-NP-Za-km-z]{33}$/;

function bearerToken(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(request.headers.authorization ?? '');
  return match?.[1] ?? null;
}

function sendError(response, error, debug) {
  if (error instanceof StorageServiceError) {
    return response.status(error.status).json({ error: { code: error.code, message: error.message } });
  }
  if (debug) console.error('[arcade] storage error:', error);
  return response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Storage service error' } });
}

/** @param {{ storageService: import('./storage-service.mjs').StoragePairingService, resolveSession: (token: string) => any, debug?: boolean }} options */
export function createStorageApiRouter({ storageService, resolveSession, debug = false }) {
  const router = express.Router();
  router.use(express.json({ limit: '1kb' }));
  router.use((request, response, next) => {
    const token = bearerToken(request);
    const session = token ? resolveSession(token) : null;
    if (!session) return response.status(401).json({ error: { code: 'NOT_AUTHENTICATED', message: 'Authentication required' } });
    request.principal = session.user;
    next();
  });
  router.post('/pairings', async (request, response) => {
    try {
      response.status(201).json(await storageService.createPairing({ player: request.principal.iAddress, visibility: request.body?.visibility ?? 'private' }));
    } catch (error) {
      sendError(response, error, debug);
    }
  });
  router.get('/pairings/:requestId', (request, response) => {
    try {
      response.json(storageService.status({ requestId: request.params.requestId, player: request.principal.iAddress }));
    } catch (error) {
      sendError(response, error, debug);
    }
  });
  router.get('/current', (request, response) => {
    response.json({ pairing: storageService.current({ player: request.principal.iAddress }) });
  });
  router.post('/stop', (request, response) => {
    try {
      response.json(storageService.stop({ player: request.principal.iAddress }));
    } catch (error) {
      sendError(response, error, debug);
    }
  });
  return router;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Landingspagina voor de telefoon. `error` is een foutcode, nooit een boodschap met details. */
export function storageReturnPage({ ok, error = null }) {
  const title = ok ? 'Opslag gekoppeld' : 'Koppeling niet gelukt';
  const hint = ok
    ? 'Verus Arcade bewaart je resultaten en attestaties voortaan automatisch in je opslag-ID. Je kunt dit venster sluiten.'
    : `De server heeft het antwoord niet aanvaard${error ? ` (code ${escapeHtml(error)})` : ''}. Kijk op het scherm waar je speelt.`;
  return `<!doctype html>
<html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Verus Arcade — ${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0f172a;color:#e2e8f0}
main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.5rem;margin:0 0 .75rem}p{line-height:1.5;color:#94a3b8}
.mark{font-size:3rem;line-height:1;margin-bottom:1rem}</style></head>
<body><main><div class="mark">${ok ? '✓' : '✕'}</div><h1>${escapeHtml(title)}</h1><p>${hint}</p></main></body></html>`;
}

/** @param {{ storageService: import('./storage-service.mjs').StoragePairingService, debug?: boolean }} options */
export function createStorageReturnRouter({ storageService, debug = false }) {
  const router = express.Router();
  router.get(STORAGE_RETURN_PATH, async (request, response) => {
    const destination = new URLSearchParams();
    try {
      const query = new URL(request.originalUrl, 'http://callback.invalid').searchParams;
      const requestId = query.get('request') ?? '';
      if (!REQUEST_ID.test(requestId)) throw new WalletReturnError('INVALID_REQUEST_ID', 'Missing pairing request id');
      const responseBytes = parseGenericResponseQuery(query, GENERIC_RESPONSE_QUERY_KEY);
      const result = await storageService.acceptResponse({ requestId, responseBytes });
      if (result.status === 'active') destination.set('ok', '1');
      else destination.set('returnError', result.status === 'rejected' ? 'REJECTED' : String(result.status).toUpperCase());
    } catch (error) {
      const known = error instanceof WalletReturnError || error instanceof StorageServiceError;
      destination.set('returnError', known ? error.code : 'INTERNAL_ERROR');
      if (debug || !known) console.error('[arcade] storage return failed:', error);
    }
    response.set('Cache-Control', 'no-store');
    response.set('Referrer-Policy', 'no-referrer');
    response.redirect(303, `${STORAGE_DONE_PATH}?${destination.toString()}`);
  });
  router.get(STORAGE_DONE_PATH, (request, response) => {
    const ok = request.query.ok === '1';
    const error = typeof request.query.returnError === 'string' ? request.query.returnError.slice(0, 40) : null;
    response.set('Cache-Control', 'no-store');
    response.type('html').send(storageReturnPage({ ok, error }));
  });
  return router;
}
