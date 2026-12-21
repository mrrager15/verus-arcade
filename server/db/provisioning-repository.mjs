/**
 * Fase 9-B: opslag van naamaanvragen ("kies je naam"). Zie migratie 012.
 *
 * Eén rij per QR. De service beslist wat mag; deze laag bewaakt alleen de
 * overgangen en de unieke grenzen (één lopende aanvraag per naam en per R-adres).
 */
import { RepositoryConflictError } from './repository.mjs';

const ACTIVE = "status NOT IN ('failed', 'expired')";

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

function fromRow(row) {
  if (!row) return null;
  return {
    requestId: row.request_id,
    requestHex: row.request_hex,
    walletUri: row.wallet_uri,
    recovery: row.recovery,
    status: row.status,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    name: row.name ?? null,
    identityAddress: row.identity_address ?? null,
    primaryAddress: row.primary_address ?? null,
    walletRequestJson: row.wallet_request_json ?? null,
    requestedAtMs: row.requested_at_ms ?? null,
    approvedAtMs: row.approved_at_ms ?? null,
    commitmentJson: row.commitment_json ?? null,
    commitmentTxid: row.commitment_txid ?? null,
    registrationTxid: row.registration_txid ?? null,
    registeredHeight: row.registered_height ?? null,
    completedAtMs: row.completed_at_ms ?? null,
    errorKey: row.error_key ?? null,
    errorDesc: row.error_desc ?? null,
    updatedAtMs: row.updated_at_ms,
  };
}

export class ProvisioningRepository {
  /** @param {import('node:sqlite').DatabaseSync} database */
  constructor(database) {
    this.database = database;
  }

  /** Een nieuwe QR, nog zonder aanvraag. */
  createOpen({ requestId, requestHex, walletUri, recovery, createdAtMs, expiresAtMs }) {
    this.database.prepare(`
      INSERT INTO provisioning_requests (request_id, request_hex, wallet_uri, recovery, status, created_at_ms, expires_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, 'open', ?, ?, ?)
    `).run(requestId, requestHex, walletUri, recovery, createdAtMs, expiresAtMs, createdAtMs);
    return this.get(requestId);
  }

  get(requestId) {
    return fromRow(this.database.prepare('SELECT * FROM provisioning_requests WHERE request_id = ?').get(requestId));
  }

  /** Lopende aanvraag (niet mislukt of verlopen) voor deze ID, als die er is. */
  activeForIdentity(identityAddress) {
    return fromRow(this.database.prepare(`SELECT * FROM provisioning_requests WHERE identity_address = ? AND ${ACTIVE}`).get(identityAddress));
  }

  /** Lopende aanvraag (niet mislukt of verlopen) van dit R-adres, als die er is. */
  activeForAddress(primaryAddress) {
    return fromRow(this.database.prepare(`SELECT * FROM provisioning_requests WHERE primary_address = ? AND ${ACTIVE}`).get(primaryAddress));
  }

  countOpen(now) {
    return Number(this.database.prepare("SELECT COUNT(*) AS n FROM provisioning_requests WHERE status = 'open' AND expires_at_ms > ?").get(now).n);
  }

  /** Alle rijen met een van deze statussen, oudste eerst. */
  list(statuses) {
    const marks = statuses.map(() => '?').join(', ');
    return this.database.prepare(`SELECT * FROM provisioning_requests WHERE status IN (${marks}) ORDER BY created_at_ms`).all(...statuses).map(fromRow);
  }

  /** Open QR's waarvan de tijd om is → expired. Geeft het aantal terug. */
  expireOpen(now) {
    return Number(this.database.prepare("UPDATE provisioning_requests SET status = 'expired', updated_at_ms = ? WHERE status = 'open' AND expires_at_ms <= ?").run(now, now).changes);
  }

  /**
   * Stap 2: één overgang van `from` naar `to`, met extra kolommen. Weigert als de
   * rij niet (meer) in `from` staat, zodat twee processen niet dezelfde stap doen.
   * @param {string} requestId
   * @param {string|string[]} from
   * @param {'approved'|'committed'|'registered'|'complete'|'failed'} to
   * @param {{ approvedAtMs?: number, commitmentJson?: string, commitmentTxid?: string|null, registrationTxid?: string|null,
   *           registeredHeight?: number, completedAtMs?: number, errorKey?: string|null, errorDesc?: string|null }} fields
   * @param {number} now
   */
  transition(requestId, from, to, fields, now) {
    const allowed = Array.isArray(from) ? from : [from];
    const columns = {
      approvedAtMs: 'approved_at_ms', commitmentJson: 'commitment_json', commitmentTxid: 'commitment_txid',
      registrationTxid: 'registration_txid', registeredHeight: 'registered_height', completedAtMs: 'completed_at_ms',
      errorKey: 'error_key', errorDesc: 'error_desc',
    };
    const sets = ['status = ?', 'updated_at_ms = ?'];
    const values = [to, now];
    for (const [key, value] of Object.entries(fields)) {
      if (!Object.hasOwn(columns, key)) throw new Error(`Unknown provisioning field ${key}`);
      sets.push(`${columns[key]} = ?`);
      values.push(value ?? null);
    }
    return inImmediateTransaction(this.database, () => {
      const row = this.get(requestId);
      if (!row) throw new RepositoryConflictError('PROVISIONING_NOT_FOUND', 'Unknown provisioning request');
      if (!allowed.includes(row.status)) {
        throw new RepositoryConflictError('PROVISIONING_STATE_CONFLICT', `Request is ${row.status}, expected ${allowed.join(' or ')}`);
      }
      this.database.prepare(`UPDATE provisioning_requests SET ${sets.join(', ')} WHERE request_id = ?`).run(...values, requestId);
      return this.get(requestId);
    });
  }

  /**
   * Open → requested. Weigert met een RepositoryConflictError als de QR niet meer
   * open is, of als de naam of het R-adres al een lopende aanvraag heeft.
   */
  markRequested({ requestId, name, identityAddress, primaryAddress, walletRequestJson, now }) {
    return inImmediateTransaction(this.database, () => {
      const row = this.get(requestId);
      if (!row) throw new RepositoryConflictError('PROVISIONING_NOT_FOUND', 'Unknown provisioning request');
      if (row.status !== 'open' || row.expiresAtMs <= now) {
        throw new RepositoryConflictError('PROVISIONING_NOT_OPEN', 'This request was already used or has expired');
      }
      if (this.activeForIdentity(identityAddress)) {
        throw new RepositoryConflictError('NAME_ALREADY_REQUESTED', 'This name was already requested');
      }
      if (this.activeForAddress(primaryAddress)) {
        throw new RepositoryConflictError('ADDRESS_HAS_REQUEST', 'This wallet address already has a name request');
      }
      this.database.prepare(`
        UPDATE provisioning_requests
        SET status = 'requested', name = ?, identity_address = ?, primary_address = ?, wallet_request_json = ?,
            requested_at_ms = ?, updated_at_ms = ?
        WHERE request_id = ? AND status = 'open'
      `).run(name, identityAddress, primaryAddress, walletRequestJson, now, now, requestId);
      return this.get(requestId);
    });
  }
}
