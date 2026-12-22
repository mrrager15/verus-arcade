/**
 * V1: opslag van de opslag-ID per speler ("Bewaar automatisch"). Zie migratie 013 en het ontwerp
 * (werkmap/plan/v1-opslag-id.md, privé).
 *
 *   voorraad (storage_gifts)      lege opslag-ID's die als cadeau in een koppel-QR gaan
 *   koppelingen (storage_pairings) één rij per koppel-QR, daarna de koppeling zelf
 *   schrijfacties (storage_writes + storage_record_writes) per nacht, per partij, per poging
 *
 * De services beslissen wat mag; deze laag bewaakt de overgangen en de unieke grenzen. Elke
 * overgang weigert met een RepositoryConflictError als de rij niet (meer) in de verwachte staat
 * is, zodat twee processen nooit dezelfde stap doen. `channel_ivk` (de leessleutel van het kanaal)
 * verlaat deze laag alleen via `channelIvk` in een koppeling; ze wordt nooit gelogd.
 */
import { RepositoryConflictError } from './repository.mjs';

function inImmediateTransaction(database, operation) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function giftFromRow(row) {
  if (!row) return null;
  return {
    identityAddress: row.identity_address,
    name: row.name,
    parent: row.parent,
    giftPrimaryAddress: row.gift_primary_address,
    status: row.status,
    commitmentTxid: row.commitment_txid ?? null,
    registrationTxid: row.registration_txid ?? null,
    registeredHeight: row.registered_height ?? null,
    reservedRequestId: row.reserved_request_id ?? null,
    reservedUntilMs: row.reserved_until_ms ?? null,
    claimedBy: row.claimed_by ?? null,
    claimedAtMs: row.claimed_at_ms ?? null,
    retiredReason: row.retired_reason ?? null,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function pairingFromRow(row) {
  if (!row) return null;
  return {
    requestId: row.request_id,
    player: row.player_i_address,
    visibility: row.visibility,
    delegate: row.delegate_i_address,
    giftIdentityAddress: row.gift_identity_address ?? null,
    requestHex: row.request_hex,
    walletUri: row.wallet_uri,
    status: row.status,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    responseHex: row.response_hex ?? null,
    answeredAtMs: row.answered_at_ms ?? null,
    storage: row.storage_i_address ?? null,
    channelAddress: row.channel_address ?? null,
    channelIvk: row.channel_ivk ?? null,
    activatedAtMs: row.activated_at_ms ?? null,
    stoppedAtMs: row.stopped_at_ms ?? null,
    stopReason: row.stop_reason ?? null,
    failureReason: row.failure_reason ?? null,
    updatedAtMs: row.updated_at_ms,
  };
}

function writeFromRow(row) {
  if (!row) return null;
  return {
    night: row.night,
    batch: row.batch,
    attempt: row.attempt,
    status: row.status,
    delegate: row.delegate_i_address,
    txid: row.txid ?? null,
    signedHex: row.signed_hex ?? null,
    expiryHeight: row.expiry_height ?? null,
    feeSats: row.fee_sats ?? null,
    confirmedHeight: row.confirmed_height ?? null,
    error: row.error ?? null,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function recordFromRow(row) {
  return {
    player: row.player_i_address,
    roundId: row.round_id,
    kind: row.kind,
    storage: row.storage_i_address,
    requestId: row.request_id,
    keyId: row.key_id,
    visibility: row.visibility,
    recordSha256: row.record_sha256,
    night: row.night,
    batch: row.batch,
    attempt: row.attempt,
    status: row.status,
  };
}

export class StorageRepository {
  /** @param {import('node:sqlite').DatabaseSync} database */
  constructor(database) {
    this.database = database;
  }

  // ---------------------------------------------------------------- voorraad

  /** Naamreservering uitgezonden voor een nieuwe opslag-ID. */
  addCommittedGift({ identityAddress, name, parent, giftPrimaryAddress, commitmentTxid, now }) {
    this.database.prepare(`
      INSERT INTO storage_gifts (identity_address, name, parent, gift_primary_address, status, commitment_txid, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, 'committed', ?, ?, ?)
    `).run(identityAddress, name, parent, giftPrimaryAddress, commitmentTxid, now, now);
    return this.getGift(identityAddress);
  }

  getGift(identityAddress) {
    return giftFromRow(this.database.prepare('SELECT * FROM storage_gifts WHERE identity_address = ?').get(identityAddress));
  }

  /** @param {string[]} [statuses] */
  listGifts(statuses) {
    if (!statuses) return this.database.prepare('SELECT * FROM storage_gifts ORDER BY created_at_ms').all().map(giftFromRow);
    const marks = statuses.map(() => '?').join(', ');
    return this.database.prepare(`SELECT * FROM storage_gifts WHERE status IN (${marks}) ORDER BY created_at_ms`).all(...statuses).map(giftFromRow);
  }

  /** Aantal per status, bv. `{ available: 8, reserved: 1 }`. */
  countGifts() {
    return Object.fromEntries(this.database.prepare('SELECT status, COUNT(*) AS n FROM storage_gifts GROUP BY status').all().map((r) => [r.status, Number(r.n)]));
  }

  #giftTransition(identityAddress, from, apply) {
    return inImmediateTransaction(this.database, () => {
      const gift = this.getGift(identityAddress);
      if (!gift) throw new RepositoryConflictError('GIFT_NOT_FOUND', 'Unknown storage gift');
      if (!from.includes(gift.status)) throw new RepositoryConflictError('GIFT_STATE_CONFLICT', `Gift is ${gift.status}, expected ${from.join(' or ')}`);
      apply(gift);
      return this.getGift(identityAddress);
    });
  }

  /** Committed → available: geregistreerd en bevestigd. */
  markGiftAvailable({ identityAddress, registrationTxid, registeredHeight, now }) {
    return this.#giftTransition(identityAddress, ['committed'], () => {
      this.database.prepare(`
        UPDATE storage_gifts SET status = 'available', registration_txid = ?, registered_height = ?, updated_at_ms = ?
        WHERE identity_address = ?
      `).run(registrationTxid, registeredHeight, now, identityAddress);
    });
  }

  /**
   * Reserveert de oudste beschikbare opslag-ID voor een koppel-QR, tot `untilMs`. Eerst gaan
   * reserveringen waarvan de tijd om is terug naar de voorraad. Geeft null als er niets meer is.
   */
  reserveGift({ requestId, untilMs, now }) {
    return inImmediateTransaction(this.database, () => {
      this.#releaseExpired(now);
      const row = this.database.prepare("SELECT identity_address FROM storage_gifts WHERE status = 'available' ORDER BY created_at_ms, identity_address LIMIT 1").get();
      if (!row) return null;
      this.database.prepare(`
        UPDATE storage_gifts SET status = 'reserved', reserved_request_id = ?, reserved_until_ms = ?, updated_at_ms = ?
        WHERE identity_address = ? AND status = 'available'
      `).run(requestId, untilMs, now, row.identity_address);
      return this.getGift(row.identity_address);
    });
  }

  #releaseExpired(now) {
    return Number(this.database.prepare(`
      UPDATE storage_gifts SET status = 'available', reserved_request_id = NULL, reserved_until_ms = NULL, updated_at_ms = ?
      WHERE status = 'reserved' AND reserved_until_ms <= ?
    `).run(now, now).changes);
  }

  /** Reserveringen waarvan de tijd om is → terug naar de voorraad. Geeft het aantal. */
  releaseExpiredReservations(now) {
    return inImmediateTransaction(this.database, () => this.#releaseExpired(now));
  }

  /** De reservering van deze koppel-QR vervalt meteen (de speler nam het cadeau niet). Geeft het cadeau terug, of null. */
  releaseReservation({ requestId, now }) {
    return inImmediateTransaction(this.database, () => {
      const row = this.database.prepare("SELECT identity_address FROM storage_gifts WHERE status = 'reserved' AND reserved_request_id = ?").get(requestId);
      if (!row) return null;
      this.database.prepare(`
        UPDATE storage_gifts SET status = 'available', reserved_request_id = NULL, reserved_until_ms = NULL, updated_at_ms = ?
        WHERE identity_address = ?
      `).run(now, row.identity_address);
      return this.getGift(row.identity_address);
    });
  }

  /** Op de chain opgeëist (primair is nu een sleutel van de speler). Mag vanuit available of reserved. */
  markGiftClaimed({ identityAddress, claimedBy, now }) {
    return this.#giftTransition(identityAddress, ['available', 'reserved'], () => {
      this.database.prepare(`
        UPDATE storage_gifts SET status = 'claimed', reserved_request_id = NULL, reserved_until_ms = NULL, claimed_by = ?, claimed_at_ms = ?, updated_at_ms = ?
        WHERE identity_address = ?
      `).run(claimedBy, now, now, identityAddress);
    });
  }

  /** Niet meer te gebruiken (reden verplicht). */
  retireGift({ identityAddress, reason, now }) {
    if (!reason) throw new RepositoryConflictError('GIFT_REASON_REQUIRED', 'A reason is required');
    return this.#giftTransition(identityAddress, ['committed', 'available', 'reserved'], () => {
      this.database.prepare(`
        UPDATE storage_gifts SET status = 'retired', reserved_request_id = NULL, reserved_until_ms = NULL, retired_reason = ?, updated_at_ms = ?
        WHERE identity_address = ?
      `).run(reason, now, identityAddress);
    });
  }

  // ------------------------------------------------------------- koppelingen

  /**
   * Een nieuwe koppel-QR. Een vorige open QR van dezelfde speler vervalt eerst (één open QR per
   * speler); een actieve koppeling blijft staan tot de nieuwe actief wordt.
   */
  createPairing({ requestId, player, visibility, delegate, giftIdentityAddress = null, requestHex, walletUri, createdAtMs, expiresAtMs }) {
    return inImmediateTransaction(this.database, () => {
      this.database.prepare("UPDATE storage_pairings SET status = 'expired', updated_at_ms = ? WHERE player_i_address = ? AND status = 'open'").run(createdAtMs, player);
      this.database.prepare(`
        INSERT INTO storage_pairings (request_id, player_i_address, visibility, delegate_i_address, gift_identity_address, request_hex, wallet_uri, status, created_at_ms, expires_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
      `).run(requestId, player, visibility, delegate, giftIdentityAddress, requestHex, walletUri, createdAtMs, expiresAtMs, createdAtMs);
      return this.getPairing(requestId);
    });
  }

  getPairing(requestId) {
    return pairingFromRow(this.database.prepare('SELECT * FROM storage_pairings WHERE request_id = ?').get(requestId));
  }

  openPairingForPlayer(player) {
    return pairingFromRow(this.database.prepare("SELECT * FROM storage_pairings WHERE player_i_address = ? AND status = 'open'").get(player));
  }

  activePairingForPlayer(player) {
    return pairingFromRow(this.database.prepare("SELECT * FROM storage_pairings WHERE player_i_address = ? AND status = 'active'").get(player));
  }

  activePairingForStorage(storage) {
    return pairingFromRow(this.database.prepare("SELECT * FROM storage_pairings WHERE storage_i_address = ? AND status = 'active'").get(storage));
  }

  /** Alle actieve koppelingen, oudste eerst (de nachtelijke schrijver). */
  activePairings() {
    return this.database.prepare("SELECT * FROM storage_pairings WHERE status = 'active' ORDER BY activated_at_ms, request_id").all().map(pairingFromRow);
  }

  #openPairing(requestId, now) {
    const pairing = this.getPairing(requestId);
    if (!pairing) throw new RepositoryConflictError('PAIRING_NOT_FOUND', 'Unknown pairing request');
    if (pairing.status !== 'open') throw new RepositoryConflictError('PAIRING_NOT_OPEN', `Pairing is ${pairing.status}`);
    if (pairing.expiresAtMs <= now) throw new RepositoryConflictError('PAIRING_EXPIRED', 'This pairing request has expired');
    return pairing;
  }

  /**
   * Open → active: het antwoord is nagekeken en de opslag-ID heeft de sleutel van D. Een vorige
   * actieve koppeling van dezelfde speler stopt ("vervangen"). Een andere speler mag dezelfde
   * opslag-ID niet actief hebben.
   */
  activatePairing({ requestId, responseHex, storage, channelAddress, channelIvk, now }) {
    return inImmediateTransaction(this.database, () => {
      const pairing = this.#openPairing(requestId, now);
      const other = this.activePairingForStorage(storage);
      if (other && other.player !== pairing.player) throw new RepositoryConflictError('STORAGE_IN_USE', 'This storage identity is linked to another player');
      this.database.prepare(`
        UPDATE storage_pairings SET status = 'stopped', stopped_at_ms = ?, stop_reason = 'replaced', updated_at_ms = ?
        WHERE player_i_address = ? AND status = 'active'
      `).run(now, now, pairing.player);
      this.database.prepare(`
        UPDATE storage_pairings
        SET status = 'active', response_hex = ?, answered_at_ms = ?, storage_i_address = ?, channel_address = ?, channel_ivk = ?, activated_at_ms = ?, updated_at_ms = ?
        WHERE request_id = ?
      `).run(responseHex, now, storage, channelAddress, channelIvk, now, now, requestId);
      return this.getPairing(requestId);
    });
  }

  /** Open → rejected: de speler weigerde in Mobile (geldig antwoord zonder opslag). */
  rejectPairing({ requestId, responseHex, now }) {
    return inImmediateTransaction(this.database, () => {
      this.#openPairing(requestId, now);
      this.database.prepare("UPDATE storage_pairings SET status = 'rejected', response_hex = ?, answered_at_ms = ?, updated_at_ms = ? WHERE request_id = ?")
        .run(responseHex, now, now, requestId);
      return this.getPairing(requestId);
    });
  }

  /** Open → failed: het antwoord klopte niet (reden verplicht). */
  failPairing({ requestId, reason, responseHex = null, now }) {
    if (!reason) throw new RepositoryConflictError('PAIRING_REASON_REQUIRED', 'A reason is required');
    return inImmediateTransaction(this.database, () => {
      const pairing = this.getPairing(requestId);
      if (!pairing) throw new RepositoryConflictError('PAIRING_NOT_FOUND', 'Unknown pairing request');
      if (pairing.status !== 'open') throw new RepositoryConflictError('PAIRING_NOT_OPEN', `Pairing is ${pairing.status}`);
      this.database.prepare("UPDATE storage_pairings SET status = 'failed', failure_reason = ?, response_hex = ?, answered_at_ms = ?, updated_at_ms = ? WHERE request_id = ?")
        .run(reason, responseHex, now, now, requestId);
      return this.getPairing(requestId);
    });
  }

  /** Active → stopped (door de speler, of de sleutel van D staat niet meer op de opslag-ID). */
  stopPairing({ requestId, reason, now }) {
    if (!reason) throw new RepositoryConflictError('PAIRING_REASON_REQUIRED', 'A reason is required');
    return inImmediateTransaction(this.database, () => {
      const pairing = this.getPairing(requestId);
      if (!pairing) throw new RepositoryConflictError('PAIRING_NOT_FOUND', 'Unknown pairing request');
      if (pairing.status !== 'active') throw new RepositoryConflictError('PAIRING_NOT_ACTIVE', `Pairing is ${pairing.status}`);
      this.database.prepare("UPDATE storage_pairings SET status = 'stopped', stopped_at_ms = ?, stop_reason = ?, updated_at_ms = ? WHERE request_id = ?")
        .run(now, reason, now, requestId);
      return this.getPairing(requestId);
    });
  }

  /** Open QR's waarvan de tijd om is → expired. Geeft het aantal. */
  expireOpenPairings(now) {
    return Number(this.database.prepare("UPDATE storage_pairings SET status = 'expired', updated_at_ms = ? WHERE status = 'open' AND expires_at_ms <= ?").run(now, now).changes);
  }

  // ----------------------------------------------------------- schrijfacties

  getWrite(night, batch, attempt) {
    return writeFromRow(this.database.prepare('SELECT * FROM storage_writes WHERE night = ? AND batch = ? AND attempt = ?').get(night, batch, attempt));
  }

  /** Alle pogingen van een nacht, in volgorde. */
  writesForNight(night) {
    return this.database.prepare('SELECT * FROM storage_writes WHERE night = ? ORDER BY batch, attempt').all(night).map(writeFromRow);
  }

  /** De records van een poging. */
  recordsOfWrite(night, batch, attempt) {
    return this.database.prepare('SELECT * FROM storage_record_writes WHERE night = ? AND batch = ? AND attempt = ? ORDER BY player_i_address, round_id, kind')
      .all(night, batch, attempt).map(recordFromRow);
  }

  /** Het record (speler, ronde, soort) als het al met succes of in een lopende poging geschreven is. */
  writtenRecord(player, roundId, kind) {
    const row = this.database.prepare("SELECT * FROM storage_record_writes WHERE player_i_address = ? AND round_id = ? AND kind = ? AND status <> 'dropped'").get(player, roundId, kind);
    return row ? recordFromRow(row) : null;
  }

  /**
   * Een nieuwe poging plannen, met haar records. Weigert (RepositoryConflictError) als een record
   * al met succes of in een lopende poging geschreven is.
   * @param {{ night: string, batch: number, attempt: number, delegate: string, now: number,
   *   records: Array<{ player: string, roundId: string, kind: 'result'|'attestation', storage: string, requestId: string,
   *                    keyId: string, visibility: 'private'|'public', recordSha256: string }> }} input
   */
  planWrite({ night, batch, attempt, delegate, records, now }) {
    if (!records.length) throw new RepositoryConflictError('WRITE_EMPTY', 'A write needs at least one record');
    return inImmediateTransaction(this.database, () => {
      for (const r of records) {
        if (this.writtenRecord(r.player, r.roundId, r.kind)) throw new RepositoryConflictError('RECORD_ALREADY_WRITTEN', `${r.kind} of ${r.roundId} for ${r.player} is already written`);
      }
      this.database.prepare(`
        INSERT INTO storage_writes (night, batch, attempt, status, delegate_i_address, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, 'planned', ?, ?, ?)
      `).run(night, batch, attempt, delegate, now, now);
      const insert = this.database.prepare(`
        INSERT INTO storage_record_writes (player_i_address, round_id, kind, storage_i_address, request_id, key_id, visibility, record_sha256, night, batch, attempt, status, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `);
      for (const r of records) insert.run(r.player, r.roundId, r.kind, r.storage, r.requestId, r.keyId, r.visibility, r.recordSha256, night, batch, attempt, now, now);
      return this.getWrite(night, batch, attempt);
    });
  }

  #writeTransition({ night, batch, attempt }, from, to, fields, recordStatus, now) {
    const columns = { txid: 'txid', signedHex: 'signed_hex', expiryHeight: 'expiry_height', feeSats: 'fee_sats', confirmedHeight: 'confirmed_height', error: 'error' };
    const sets = ['status = ?', 'updated_at_ms = ?'];
    const values = [to, now];
    for (const [key, value] of Object.entries(fields)) {
      if (!Object.hasOwn(columns, key)) throw new Error(`Unknown write field ${key}`);
      sets.push(`${columns[key]} = ?`);
      values.push(value ?? null);
    }
    return inImmediateTransaction(this.database, () => {
      const write = this.getWrite(night, batch, attempt);
      if (!write) throw new RepositoryConflictError('WRITE_NOT_FOUND', 'Unknown storage write');
      if (!from.includes(write.status)) throw new RepositoryConflictError('WRITE_STATE_CONFLICT', `Write is ${write.status}, expected ${from.join(' or ')}`);
      this.database.prepare(`UPDATE storage_writes SET ${sets.join(', ')} WHERE night = ? AND batch = ? AND attempt = ?`).run(...values, night, batch, attempt);
      if (recordStatus) {
        this.database.prepare('UPDATE storage_record_writes SET status = ?, updated_at_ms = ? WHERE night = ? AND batch = ? AND attempt = ?')
          .run(recordStatus, now, night, batch, attempt);
      }
      return this.getWrite(night, batch, attempt);
    });
  }

  /** Planned → signed: gebouwd, getekend en nagekeken (nog niet uitgezonden). */
  markWriteSigned(key, { txid, signedHex, expiryHeight, feeSats, now }) {
    return this.#writeTransition(key, ['planned'], 'signed', { txid, signedHex, expiryHeight, feeSats }, null, now);
  }

  /** Signed → submitted: uitgezonden. */
  markWriteSubmitted(key, { now }) {
    return this.#writeTransition(key, ['signed'], 'submitted', {}, null, now);
  }

  /** Submitted → confirmed: in een blok; de records zijn dan geschreven. */
  confirmWrite(key, { confirmedHeight, now }) {
    return this.#writeTransition(key, ['submitted'], 'confirmed', { confirmedHeight }, 'confirmed', now);
  }

  /** Signed of submitted → expired: vervallen zonder bevestiging; de records mogen opnieuw. */
  expireWrite(key, { error = null, now }) {
    return this.#writeTransition(key, ['signed', 'submitted'], 'expired', { error }, 'dropped', now);
  }

  /** Planned, signed of submitted → failed (reden verplicht); de records mogen opnieuw. */
  failWrite(key, { error, now }) {
    if (!error) throw new RepositoryConflictError('WRITE_REASON_REQUIRED', 'A reason is required');
    return this.#writeTransition(key, ['planned', 'signed', 'submitted'], 'failed', { error }, 'dropped', now);
  }
}
