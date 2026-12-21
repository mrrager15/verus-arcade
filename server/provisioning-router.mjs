/**
 * Fase 9-B: routes voor "kies je naam", onder /api/v1/provisioning.
 *
 *   POST /requests                 site: nieuwe QR, body { recovery: 'self'|'arcade' }
 *   GET  /requests/:id             site: stand van een aanvraag
 *   POST /webhook                  Verus Mobile: de aanvraag (LoginConsentProvisioningRequest als JSON)
 *   GET  /webhook/:id/status       Verus Mobile: info-URI, getekende stand
 *
 * Geen sessie nodig: wie nog geen VerusID heeft, kan niet inloggen. De webhook
 * vertrouwt alleen de handtekening van de wallet en de QR die wij maakten.
 */
import express from 'express';

import { ProvisioningError } from './provisioning-service.mjs';
import { VerusRequestError } from './verus/requests.mjs';

const ID_PATTERN = /^i[1-9A-HJ-NP-Za-km-z]{33}$/;

export function createProvisioningRouter({ provisioningService }) {
  const router = express.Router();
  router.use(express.json({ limit: '16kb' }));

  router.post('/requests', async (request, response, next) => {
    try {
      response.set('Cache-Control', 'no-store');
      response.status(201).json(await provisioningService.createRequest({ recovery: request.body?.recovery }));
    } catch (error) { next(error); }
  });

  router.get('/requests/:requestId', (request, response, next) => {
    try {
      response.set('Cache-Control', 'no-store');
      response.json(provisioningService.getRequest(ID_PATTERN.test(request.params.requestId) ? request.params.requestId : null));
    } catch (error) { next(error); }
  });

  router.post('/webhook', async (request, response, next) => {
    try {
      const { httpStatus, json } = await provisioningService.submit(request.body);
      response.set('Cache-Control', 'no-store');
      response.status(httpStatus).json(json);
    } catch (error) { next(error); }
  });

  router.get('/webhook/:requestId/status', async (request, response, next) => {
    try {
      const { httpStatus, json } = await provisioningService.infoStatus(ID_PATTERN.test(request.params.requestId) ? request.params.requestId : null);
      response.set('Cache-Control', 'no-store');
      response.status(httpStatus).json(json);
    } catch (error) { next(error); }
  });

  // Geen details van de chain of de sleutel naar buiten: alleen een code.
  router.use((error, _request, response, next) => {
    if (error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large') {
      return response.status(400).json({ error: { code: 'INVALID_BODY', message: 'Send a JSON body' } });
    }
    if (error instanceof ProvisioningError) {
      return response.status(error.httpStatus).json({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof VerusRequestError) {
      const status = error.code === 'CHAIN_UNAVAILABLE' || error.code === 'SERVICE_UNAVAILABLE' ? 503 : 400;
      return response.status(status).json({ error: { code: error.code, message: error.message } });
    }
    return next(error);
  });

  return router;
}
