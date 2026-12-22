/**
 * V1 opslag-ID: de cadeausleutel van een cadeau-ID uit de voorraad terugvinden.
 *
 * De voorraadpartijen (scripts/operator/storage-gifts.mjs) staan als privébestanden in
 * server/data/storage-gifts/<partij>.json, met per cadeau de naam, het i-adres, het adres van de
 * cadeausleutel en de entropie. Deze module zoekt de entropie van één cadeau-ID op en kijkt na dat
 * ze nog bij het bewaarde adres hoort. De entropie gaat alleen naar het koppelverzoek; ze wordt
 * nooit gelogd of getoond.
 */
import fs from 'node:fs';
import path from 'node:path';

import { DUDECOIN_ID, check } from './config.mjs';
import { giftKeyFromEntropy } from './gift-key.mjs';

/**
 * @param {string} dir                 map met de partijen
 * @param {string} identityAddress     de cadeau-ID
 * @returns {{ entropyHex: string, giftAddress: string, name: string }}
 */
export function findGiftKey(dir, identityAddress) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[0-9a-f]{16}\.json$/.test(f)) : [];
  for (const file of files) {
    const batch = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (batch.format !== 'arcade-storage-gift-batch' || batch.version !== 1 || batch.parent !== DUDECOIN_ID) continue;
    const gift = (batch.gifts ?? []).find((g) => g.identityAddress === identityAddress);
    if (!gift) continue;
    check(giftKeyFromEntropy(gift.entropy).address === gift.giftAddress, 'GIFT_KEY_MISMATCH', `The stored key of ${gift.name} does not match its address`);
    return { entropyHex: gift.entropy, giftAddress: gift.giftAddress, name: gift.name };
  }
  check(false, 'GIFT_KEY_NOT_FOUND', `No stored key for gift ${identityAddress}`);
  throw new Error('unreachable');
}
