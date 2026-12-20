import crypto from 'node:crypto';

import { canonicalJson } from '../canonical-json.mjs';
import { buildResultSet, createInclusionProof } from '../result-set.mjs';
import { definitionPuzzle, hiddenDefinitionHash } from '../round-proof.mjs';
import { storedActionValue, usesGenericRecords } from '../attempt-actions.mjs';
import { gameRules } from '../../shared/games/index.mjs';

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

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

export class RepositoryConflictError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RepositoryConflictError';
    this.code = code;
  }
}

const JOURNAL_TRANSITIONS = Object.freeze({
  planned: new Set(['signed', 'failed']),
  signed: new Set(['submitted', 'uncertain', 'failed']),
  submitted: new Set(['confirmed', 'uncertain', 'failed']),
  uncertain: new Set(['submitted', 'confirmed', 'failed']),
  confirmed: new Set(),
  failed: new Set(),
});

// 'bundle' (fase 5): de actie-bundel, versleuteld naar het adres van de ronde (migratie 011).
const PUBLICATION_KINDS = new Set(['result', 'attestation', 'bundle']);
function checkKind(kind) {
  if (!PUBLICATION_KINDS.has(kind)) throw new Error(`Unknown publication kind: ${kind}`);
  return kind;
}

export class ArcadeRepository {
  constructor(database) {
    this.database = database;
  }

  createSession({ token, chainId, iAddress, friendlyName, now, expiresAt }) {
    if (expiresAt <= now) throw new Error('Session expiry must be after creation');
    this.database
      .prepare(`
        INSERT INTO sessions (
          token_hash, chain_id, player_i_address, friendly_name,
          created_at_ms, expires_at_ms, revoked_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, NULL)
      `)
      .run(
        hashToken(token),
        chainId,
        iAddress,
        friendlyName ?? null,
        now,
        expiresAt,
      );
  }

  resolveSession(token, now) {
    const row = this.database
      .prepare(`
        SELECT chain_id, player_i_address, friendly_name, created_at_ms, expires_at_ms
        FROM sessions
        WHERE token_hash = ?
          AND revoked_at_ms IS NULL
          AND expires_at_ms > ?
      `)
      .get(hashToken(token), now);
    if (!row) return null;
    return {
      user: {
        chain: row.chain_id,
        iAddress: row.player_i_address,
        friendlyName: row.friendly_name,
      },
      createdAt: Number(row.created_at_ms),
      expiresAt: Number(row.expires_at_ms),
    };
  }

  revokeSession(token, now) {
    return (
      this.database
        .prepare(`
          UPDATE sessions
          SET revoked_at_ms = ?
          WHERE token_hash = ? AND revoked_at_ms IS NULL
        `)
        .run(now, hashToken(token)).changes === 1
    );
  }

  createRound({
    id,
    chainId,
    gameId,
    gameVersion,
    roundId,
    commitmentHash,
    privateDefinition,
    opensAt,
    closesAt,
    now,
    // Fase 5: 2 = commitment met het versleuteladres van de ronde (migratie 011).
    commitmentSchema = 1,
  }) {
    if (commitmentSchema !== 1 && commitmentSchema !== 2) throw new Error('Commitment schema must be 1 or 2');
    return inImmediateTransaction(this.database, () => {
      const existing = this.database
        .prepare('SELECT * FROM rounds WHERE id = ?')
        .get(id);
      if (existing) {
        const storedDefinition = this.getRoundPrivateDefinition(id);
        const same =
          existing.chain_id === chainId &&
          existing.game_id === gameId &&
          existing.game_version === gameVersion &&
          existing.round_id === roundId &&
          existing.commitment_hash === commitmentHash &&
          Number(existing.commitment_schema) === commitmentSchema &&
          Number(existing.opens_at_ms) === opensAt &&
          Number(existing.closes_at_ms) === closesAt &&
          JSON.stringify(storedDefinition) === JSON.stringify(privateDefinition ?? null);
        if (!same) {
          throw new RepositoryConflictError(
            'ROUND_DEFINITION_CONFLICT',
            'Round ID was already used for a different definition',
          );
        }
        return { created: false, round: existing };
      }
      this.database
        .prepare(`
          INSERT INTO rounds (
            id, chain_id, game_id, game_version, round_id, mode, status,
            commitment_hash, opens_at_ms, closes_at_ms, created_at_ms, commitment_schema
          ) VALUES (?, ?, ?, ?, ?, 'daily', 'commit_pending', ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          chainId,
          gameId,
          gameVersion,
          roundId,
          commitmentHash,
          opensAt,
          closesAt,
          now,
          commitmentSchema,
        );
      if (privateDefinition) {
        this.database
          .prepare(`
            INSERT INTO round_private_definitions (
              round_record_id, definition_json, created_at_ms
            ) VALUES (?, ?, ?)
          `)
          .run(id, JSON.stringify(privateDefinition), now);
      }
      return { created: true, round: this.getRound(id) };
    });
  }

  openRound({ id, commitmentTxid }) {
    if (!/^[0-9a-f]{64}$/.test(commitmentTxid)) {
      throw new Error('Commitment transaction ID must be 64 lowercase hex characters');
    }
    const updated = this.database
      .prepare(`
        UPDATE rounds
        SET status = 'open', commitment_txid = ?
        WHERE id = ? AND status = 'commit_pending' AND commitment_txid IS NULL
      `)
      .run(commitmentTxid, id);
    if (updated.changes !== 1) {
      throw new RepositoryConflictError(
        'ROUND_STATE_CONFLICT',
        'Round is missing or cannot transition to open',
      );
    }
    return this.getRound(id);
  }

  getRound(id) {
    return this.database.prepare('SELECT * FROM rounds WHERE id = ?').get(id) ?? null;
  }

  /** Alle rondes van een chain, nieuwste opening eerst. Voor het operator-overzicht. */
  listRounds({ chainId, limit = 20 }) {
    return this.database
      .prepare(`
        SELECT *
        FROM rounds
        WHERE chain_id = ?
        ORDER BY opens_at_ms DESC
        LIMIT ?
      `)
      .all(chainId, limit);
  }

  getCurrentRound({ chainId, gameId, gameVersion, now }) {
    return (
      this.database
        .prepare(`
          SELECT *
          FROM rounds
          WHERE chain_id = ?
            AND game_id = ?
            AND game_version = ?
            AND mode = 'daily'
            AND closes_at_ms > ?
            AND status IN ('commit_pending', 'open')
          ORDER BY opens_at_ms ASC
          LIMIT 1
        `)
        .get(chainId, gameId, gameVersion, now) ?? null
    );
  }

  getRoundForAttempt(attempt) {
    return (
      this.database
        .prepare(`
          SELECT *
          FROM rounds
          WHERE chain_id = ?
            AND game_id = ?
            AND game_version = ?
            AND round_id = ?
            AND mode = ?
        `)
        .get(
          attempt.chain_id,
          attempt.game_id,
          attempt.game_version,
          attempt.round_id,
          attempt.mode,
        ) ?? null
    );
  }

  getRoundPrivateDefinition(id) {
    const row = this.database
      .prepare(`
        SELECT definition_json
        FROM round_private_definitions
        WHERE round_record_id = ?
      `)
      .get(id);
    return row ? JSON.parse(row.definition_json) : null;
  }

  getAttemptById(attemptId) {
    return (
      this.database.prepare('SELECT * FROM attempts WHERE id = ?').get(attemptId) ?? null
    );
  }

  getAttemptForPlayer({ attemptId, chainId, playerIAddress }) {
    return (
      this.database
        .prepare(`
          SELECT *
          FROM attempts
          WHERE id = ? AND chain_id = ? AND player_i_address = ?
        `)
        .get(attemptId, chainId, playerIAddress) ?? null
    );
  }

  getDailyAttemptForPlayer({
    chainId,
    playerIAddress,
    gameId,
    gameVersion,
    roundId,
  }) {
    return (
      this.database
        .prepare(`
          SELECT *
          FROM attempts
          WHERE chain_id = ?
            AND player_i_address = ?
            AND game_id = ?
            AND game_version = ?
            AND round_id = ?
            AND mode = 'daily'
        `)
        .get(chainId, playerIAddress, gameId, gameVersion, roundId) ?? null
    );
  }

  listAttemptActions(attemptId) {
    return this.database
      .prepare(`
        SELECT action_id, sequence, canonical_action, response_json, created_at_ms
        FROM attempt_actions
        WHERE attempt_id = ?
        ORDER BY sequence
      `)
      .all(attemptId)
      .map((row) => ({
        actionId: row.action_id,
        sequence: Number(row.sequence),
        action: JSON.parse(row.canonical_action),
        response: JSON.parse(row.response_json),
        createdAt: Number(row.created_at_ms),
      }));
  }

  getAttemptAction({ attemptId, actionId }) {
    const row = this.database
      .prepare(`
        SELECT action_id, sequence, action_hash, response_json
        FROM attempt_actions
        WHERE attempt_id = ? AND action_id = ?
      `)
      .get(attemptId, actionId);
    return row
      ? {
          actionId: row.action_id,
          sequence: Number(row.sequence),
          actionHash: row.action_hash,
          response: JSON.parse(row.response_json),
        }
      : null;
  }

  reserveDailyAttempt({
    attemptId,
    chainId,
    playerIAddress,
    gameId,
    gameVersion,
    roundId,
    friendlyName = null,
    now,
  }) {
    if (
      friendlyName !== null &&
      (typeof friendlyName !== 'string' || friendlyName.length > 128)
    ) {
      throw new Error('Friendly name must be at most 128 characters');
    }
    return inImmediateTransaction(this.database, () => {
      const inserted = this.database
        .prepare(`
          INSERT INTO attempts (
            id, chain_id, player_i_address, game_id, game_version,
            round_id, mode, status, reserved_at_ms, updated_at_ms, friendly_name
          ) VALUES (?, ?, ?, ?, ?, ?, 'daily', 'reserved', ?, ?, ?)
          ON CONFLICT (
            chain_id, player_i_address, game_id, game_version, round_id, mode
          ) DO NOTHING
        `)
        .run(
          attemptId,
          chainId,
          playerIAddress,
          gameId,
          gameVersion,
          roundId,
          now,
          now,
          friendlyName,
        );
      const attempt = this.database
        .prepare(`
          SELECT *
          FROM attempts
          WHERE chain_id = ?
            AND player_i_address = ?
            AND game_id = ?
            AND game_version = ?
            AND round_id = ?
            AND mode = 'daily'
        `)
        .get(chainId, playerIAddress, gameId, gameVersion, roundId);
      return { created: inserted.changes === 1, attempt };
    });
  }

  listRoundAttempts(round) {
    return this.database
      .prepare(`
        SELECT
          a.*,
          COUNT(aa.sequence) AS guesses_used,
          MAX(CASE
            WHEN json_extract(aa.response_json, '$.solved') = 1 THEN 1
            ELSE 0
          END) AS solved
        FROM attempts a
        LEFT JOIN attempt_actions aa ON aa.attempt_id = a.id
        WHERE a.chain_id = ?
          AND a.game_id = ?
          AND a.game_version = ?
          AND a.round_id = ?
          AND a.mode = 'daily'
        GROUP BY a.id
        ORDER BY a.player_i_address
      `)
      .all(
        round.chain_id,
        round.game_id,
        round.game_version,
        round.round_id,
      );
  }

  recordAttemptAction({
    attemptId,
    actionId,
    sequence,
    canonicalAction,
    actionHash,
    response,
    terminal = false,
    resultHash = null,
    now,
  }) {
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      throw new Error('Action sequence must be a positive integer');
    }
    return inImmediateTransaction(this.database, () => {
      const attempt = this.database
        .prepare('SELECT status FROM attempts WHERE id = ?')
        .get(attemptId);
      if (!attempt) {
        throw new RepositoryConflictError(
          'ATTEMPT_NOT_FOUND',
          'Attempt does not exist',
        );
      }
      const existingAction = this.database
        .prepare(`
          SELECT action_id, sequence, action_hash, response_json
          FROM attempt_actions
          WHERE attempt_id = ? AND action_id = ?
        `)
        .get(attemptId, actionId);
      if (existingAction) {
        if (
          Number(existingAction.sequence) === sequence &&
          existingAction.action_hash === actionHash
        ) {
          return {
            replayed: true,
            response: JSON.parse(existingAction.response_json),
          };
        }
        throw new RepositoryConflictError(
          'ACTION_ID_CONFLICT',
          'Action ID was already used with different content',
        );
      }

      if (!['reserved', 'active'].includes(attempt.status)) {
        throw new RepositoryConflictError(
          'ATTEMPT_NOT_ACTIVE',
          `Attempt does not accept actions in status ${attempt.status}`,
        );
      }

      const existingSequence = this.database
        .prepare(`
          SELECT action_id, action_hash
          FROM attempt_actions
          WHERE attempt_id = ? AND sequence = ?
        `)
        .get(attemptId, sequence);
      if (existingSequence) {
        throw new RepositoryConflictError(
          'ACTION_SEQUENCE_CONFLICT',
          'Action sequence was already used',
        );
      }

      const previous = this.database
        .prepare(`
          SELECT COALESCE(MAX(sequence), 0) AS sequence
          FROM attempt_actions
          WHERE attempt_id = ?
        `)
        .get(attemptId);
      const expectedSequence = Number(previous.sequence) + 1;
      if (sequence !== expectedSequence) {
        throw new RepositoryConflictError(
          'ACTION_SEQUENCE_OUT_OF_ORDER',
          `Expected action sequence ${expectedSequence}`,
        );
      }

      const responseJson = JSON.stringify(response);
      this.database
        .prepare(`
          INSERT INTO attempt_actions (
            attempt_id, action_id, sequence, canonical_action,
            action_hash, response_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          attemptId,
          actionId,
          sequence,
          canonicalAction,
          actionHash,
          responseJson,
          now,
        );
      this.database
        .prepare(`
          UPDATE attempts
          SET status = ?,
              updated_at_ms = ?,
              completed_at_ms = CASE WHEN ? THEN ? ELSE completed_at_ms END,
              result_hash = CASE WHEN ? THEN ? ELSE result_hash END
          WHERE id = ?
        `)
        .run(
          terminal ? 'completed' : 'active',
          now,
          terminal ? 1 : 0,
          now,
          terminal ? 1 : 0,
          resultHash,
          attemptId,
        );
      return { replayed: false, response };
    });
  }

  finalizeRoundResults({ roundRecordId, now }) {
    return inImmediateTransaction(this.database, () => {
      const existing = this.getRoundResultSet(roundRecordId);
      if (existing) return { created: false, resultSet: existing };

      const round = this.database
        .prepare('SELECT * FROM rounds WHERE id = ?')
        .get(roundRecordId);
      if (!round) {
        throw new RepositoryConflictError('ROUND_NOT_FOUND', 'Round does not exist');
      }
      if (!['open', 'closed'].includes(round.status) || now < Number(round.closes_at_ms)) {
        throw new RepositoryConflictError(
          'ROUND_NOT_FINALIZABLE',
          'Round must be open and past its close time',
        );
      }

      this.database
        .prepare(`
          UPDATE attempts
          SET status = 'abandoned', updated_at_ms = ?
          WHERE chain_id = ?
            AND game_id = ?
            AND game_version = ?
            AND round_id = ?
            AND mode = 'daily'
            AND status IN ('reserved', 'active')
        `)
        .run(
          now,
          round.chain_id,
          round.game_id,
          round.game_version,
          round.round_id,
        );
      this.database
        .prepare(`UPDATE rounds SET status = 'closed' WHERE id = ? AND status = 'open'`)
        .run(roundRecordId);

      const attempts = this.database
        .prepare(`
          SELECT *
          FROM attempts
          WHERE chain_id = ?
            AND game_id = ?
            AND game_version = ?
            AND round_id = ?
            AND mode = 'daily'
          ORDER BY player_i_address
        `)
        .all(
          round.chain_id,
          round.game_id,
          round.game_version,
          round.round_id,
        );
      const signatures = new Map(
        this.listRoundAttemptSignatures(round).map((signature) => [signature.attemptId, signature]),
      );
      // Fase 8: definitieschema 2 → resultaatschema 3 (elke game, score door de regels nagerekend).
      const definition = this.getRoundPrivateDefinition(roundRecordId);
      const generic = usesGenericRecords(definition);
      const rules = generic ? gameRules(round.game_id, round.game_version) : null;
      const puzzle = generic ? definitionPuzzle(definition) : null;
      const records = attempts.map((attempt) => {
        const signed = signatures.get(attempt.id);
        const actions = this.database
          .prepare(`
            SELECT sequence, canonical_action, response_json
            FROM attempt_actions
            WHERE attempt_id = ?
            ORDER BY sequence
          `)
          .all(attempt.id);
        if (generic) {
          const values = actions.map((action) => ({
            sequence: Number(action.sequence),
            value: storedActionValue(JSON.parse(action.canonical_action)),
          }));
          let state = rules.newState(puzzle);
          for (const { value } of values) state = rules.applyAction(state, value).state;
          const completed = attempt.status === 'completed';
          const solved = completed && rules.score(state).status === 'solved';
          return {
            schemaVersion: 3,
            roundId: round.round_id,
            chainId: round.chain_id,
            gameId: round.game_id,
            gameVersion: round.game_version,
            playerIAddress: attempt.player_i_address,
            status: completed ? (solved ? 'solved' : 'unsolved') : 'abandoned',
            actions: values,
            score: { solved, actionsUsed: values.length },
            playerSignature: signed
              ? { height: signed.signingHeight, signature: signed.nativeSignature }
              : null,
          };
        }
        const guesses = actions.map((action) => {
          const canonicalAction = JSON.parse(action.canonical_action);
          return {
            sequence: Number(action.sequence),
            word: canonicalAction.payload?.word ?? canonicalAction.guess,
          };
        });
        const finalResponse =
          actions.length === 0
            ? null
            : JSON.parse(actions.at(-1).response_json);
        const solved = attempt.status === 'completed' && finalResponse?.solved === true;
        const status =
          attempt.status === 'completed' ? (solved ? 'solved' : 'unsolved') : 'abandoned';
        return {
          schemaVersion: 2,
          roundId: round.round_id,
          chainId: round.chain_id,
          gameId: round.game_id,
          gameVersion: round.game_version,
          playerIAddress: attempt.player_i_address,
          status,
          guesses,
          score: { solved, guessesUsed: guesses.length },
          // Fase 1: handtekening van de speler over zijn invoer, of null.
          playerSignature: signed
            ? { height: signed.signingHeight, signature: signed.nativeSignature }
            : null,
        };
      });
      const built = buildResultSet(records);
      const statusCounts = built.bundle.reduce((counts, record) => {
        counts[record.status]++;
        return counts;
      }, { solved: 0, unsolved: 0, abandoned: 0 });
      this.database
        .prepare(`
          INSERT INTO round_result_sets (
            round_record_id, algorithm, root_sha256, leaf_count, bundle_json,
            bundle_sha256, status_counts_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          roundRecordId,
          built.algorithm,
          built.rootSha256,
          built.leafCount,
          built.bundleJson,
          built.bundleSha256,
          JSON.stringify(statusCounts),
          now,
        );
      const insertRecord = this.database.prepare(`
        INSERT INTO round_result_records (
          round_record_id, attempt_id, leaf_index, sort_key, record_json, leaf_sha256
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const entry of built.entries) {
        const attempt = attempts.find(
          (candidate) => candidate.player_i_address === entry.record.playerIAddress,
        );
        insertRecord.run(
          roundRecordId,
          attempt.id,
          entry.leafIndex,
          entry.sortKey,
          entry.recordJson,
          entry.leafSha256,
        );
      }
      return { created: true, resultSet: this.getRoundResultSet(roundRecordId) };
    });
  }

  getRoundResultSet(roundRecordId) {
    const row = this.database
      .prepare('SELECT * FROM round_result_sets WHERE round_record_id = ?')
      .get(roundRecordId);
    if (!row) return null;
    return {
      roundRecordId: row.round_record_id,
      algorithm: row.algorithm,
      rootSha256: row.root_sha256,
      leafCount: Number(row.leaf_count),
      bundle: JSON.parse(row.bundle_json),
      bundleSha256: row.bundle_sha256,
      statusCounts: JSON.parse(row.status_counts_json),
      resultsTxid: row.results_txid,
      createdAt: Number(row.created_at_ms),
    };
  }

  confirmRoundResults({ roundRecordId, resultsTxid }) {
    if (!/^[0-9a-f]{64}$/.test(resultsTxid)) {
      throw new Error('Results transaction ID must be 64 lowercase hex characters');
    }
    const updated = this.database
      .prepare(`
        UPDATE round_result_sets
        SET results_txid = ?
        WHERE round_record_id = ?
          AND (results_txid IS NULL OR results_txid = ?)
      `)
      .run(resultsTxid, roundRecordId, resultsTxid);
    if (updated.changes !== 1) {
      throw new RepositoryConflictError(
        'RESULT_SET_STATE_CONFLICT',
        'Result set is missing or references a different transaction',
      );
    }
    return this.getRoundResultSet(roundRecordId);
  }

  getResultProof({ roundRecordId, playerIAddress }) {
    const stored = this.getRoundResultSet(roundRecordId);
    if (!stored) return null;
    const built = buildResultSet(stored.bundle);
    if (
      built.rootSha256 !== stored.rootSha256 ||
      built.bundleSha256 !== stored.bundleSha256
    ) {
      throw new Error('Stored result bundle does not match its commitment');
    }
    const index = built.entries.findIndex(
      (entry) => entry.record.playerIAddress === playerIAddress,
    );
    return index === -1 ? null : createInclusionProof(built, index);
  }

  confirmRoundReveal({ roundRecordId, revealTxid, now }) {
    if (!/^[0-9a-f]{64}$/.test(revealTxid)) {
      throw new Error('Reveal transaction ID must be 64 lowercase hex characters');
    }
    return inImmediateTransaction(this.database, () => {
      const existing = this.getRoundReveal(roundRecordId);
      if (existing) {
        if (existing.revealTxid !== revealTxid) {
          throw new RepositoryConflictError(
            'ROUND_REVEAL_CONFLICT',
            'Round reveal already references a different transaction',
          );
        }
        return { created: false, reveal: existing };
      }
      const round = this.database
        .prepare('SELECT * FROM rounds WHERE id = ?')
        .get(roundRecordId);
      const definition = this.getRoundPrivateDefinition(roundRecordId);
      if (
        !round ||
        round.status !== 'closed' ||
        !round.commitment_txid ||
        !definition ||
        hiddenDefinitionHash(definition) !== round.commitment_hash
      ) {
        throw new RepositoryConflictError(
          'ROUND_REVEAL_NOT_CONFIRMABLE',
          'Closed round, commitment receipt, and matching definition are required',
        );
      }
      this.database
        .prepare(`
          INSERT INTO round_reveals (
            round_record_id, definition_json, definition_sha256,
            commitment_txid, reveal_txid, confirmed_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(
          roundRecordId,
          canonicalJson(definition),
          round.commitment_hash,
          round.commitment_txid,
          revealTxid,
          now,
        );
      this.database
        .prepare(`UPDATE rounds SET status = 'revealed' WHERE id = ? AND status = 'closed'`)
        .run(roundRecordId);
      return { created: true, reveal: this.getRoundReveal(roundRecordId) };
    });
  }

  getRoundReveal(roundRecordId) {
    const row = this.database
      .prepare('SELECT * FROM round_reveals WHERE round_record_id = ?')
      .get(roundRecordId);
    return row
      ? {
          roundRecordId: row.round_record_id,
          hiddenDefinition: JSON.parse(row.definition_json),
          hiddenDefinitionSha256: row.definition_sha256,
          commitmentTxid: row.commitment_txid,
          revealTxid: row.reveal_txid,
          confirmedAt: Number(row.confirmed_at_ms),
        }
      : null;
  }

  planChainOperation({
    id,
    operationType,
    operationKey,
    chainId,
    identityIAddress,
    payloadHash,
    now,
  }) {
    return inImmediateTransaction(this.database, () => {
      const inserted = this.database
        .prepare(`
          INSERT INTO transaction_journal (
            id, operation_type, operation_key, chain_id, identity_i_address,
            payload_hash, state, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'planned', ?, ?)
          ON CONFLICT (operation_key) DO NOTHING
        `)
        .run(
          id,
          operationType,
          operationKey,
          chainId,
          identityIAddress,
          payloadHash,
          now,
          now,
        );
      const entry = this.database
        .prepare('SELECT * FROM transaction_journal WHERE operation_key = ?')
        .get(operationKey);
      const sameIntent =
        entry.operation_type === operationType &&
        entry.chain_id === chainId &&
        entry.identity_i_address === identityIAddress &&
        entry.payload_hash === payloadHash;
      if (!sameIntent) {
        throw new RepositoryConflictError(
          'CHAIN_OPERATION_CONFLICT',
          'Operation key was already used for a different chain intent',
        );
      }
      return { created: inserted.changes === 1, entry };
    });
  }

  getChainOperation(operationKey) {
    return (
      this.database
        .prepare('SELECT * FROM transaction_journal WHERE operation_key = ?')
        .get(operationKey) ?? null
    );
  }

  transitionChainOperation({
    operationKey,
    expectedState,
    nextState,
    now,
    txid = null,
    rawTransaction = null,
    errorCode = null,
  }) {
    if (!JOURNAL_TRANSITIONS[expectedState]?.has(nextState)) {
      throw new Error(
        `Invalid journal transition ${expectedState} -> ${nextState}`,
      );
    }
    return inImmediateTransaction(this.database, () => {
      const updated = this.database
        .prepare(`
          UPDATE transaction_journal
          SET state = ?,
              txid = COALESCE(?, txid),
              raw_transaction = COALESCE(?, raw_transaction),
              error_code = ?,
              updated_at_ms = ?
          WHERE operation_key = ? AND state = ?
        `)
        .run(
          nextState,
          txid,
          rawTransaction,
          errorCode,
          now,
          operationKey,
          expectedState,
        );
      if (updated.changes !== 1) {
        const current = this.database
          .prepare(
            'SELECT state FROM transaction_journal WHERE operation_key = ?',
          )
          .get(operationKey);
        throw new RepositoryConflictError(
          current ? 'CHAIN_OPERATION_STATE_CONFLICT' : 'CHAIN_OPERATION_NOT_FOUND',
          current
            ? `Expected ${expectedState}, found ${current.state}`
            : 'Chain operation does not exist',
        );
      }
      return this.database
        .prepare('SELECT * FROM transaction_journal WHERE operation_key = ?')
        .get(operationKey);
    });
  }

  /**
   * Een aantoonbaar vervallen transactie opzij zetten: de rij blijft bestaan
   * (`failed`, `TX_EXPIRED`, met haar ruwe transactie) onder een eigen sleutel, zodat
   * dezelfde operatie opnieuw getekend kan worden. Het bewijs levert de gateway.
   */
  archiveExpiredChainOperation({ operationKey, txid, now }) {
    return inImmediateTransaction(this.database, () => {
      const archivedKey = `${operationKey}:expired:${txid}`;
      const updated = this.database
        .prepare(`
          UPDATE transaction_journal
          SET state = 'failed', error_code = 'TX_EXPIRED', operation_key = ?, updated_at_ms = ?
          WHERE operation_key = ? AND txid = ? AND state IN ('signed', 'submitted', 'uncertain')
        `)
        .run(archivedKey, now, operationKey, txid);
      if (updated.changes !== 1) {
        throw new RepositoryConflictError(
          'CHAIN_OPERATION_STATE_CONFLICT',
          'Only an unconfirmed operation with this transaction can expire',
        );
      }
      return this.getChainOperation(archivedKey);
    });
  }
  // ---------- fase 1: handtekeningverzoeken per poging ----------

  getAttemptSignature(attemptId) {
    const row = this.database
      .prepare('SELECT * FROM attempt_signatures WHERE attempt_id = ?')
      .get(attemptId);
    return row ? mapAttemptSignature(row) : null;
  }

  getAttemptSignatureByRequestId(requestIdHex) {
    const row = this.database
      .prepare('SELECT * FROM attempt_signatures WHERE request_id_hex = ?')
      .get(requestIdHex);
    return row ? mapAttemptSignature(row) : null;
  }

  /** Maakt (of vervangt een verlopen) handtekeningverzoek voor een poging. */
  createAttemptSignature({
    attemptId, requestIdHex, requestHex, requestHashHex, message, walletUri,
    responseMode, createdHeight, expiresHeight, now,
  }) {
    return inImmediateTransaction(this.database, () => {
      const existing = this.getAttemptSignature(attemptId);
      if (existing && existing.status !== 'expired') {
        throw new RepositoryConflictError(
          'ATTEMPT_SIGNATURE_EXISTS',
          'Attempt already has an active signature request',
        );
      }
      if (existing) {
        this.database
          .prepare('DELETE FROM attempt_signatures WHERE attempt_id = ?')
          .run(attemptId);
      }
      this.database
        .prepare(`
          INSERT INTO attempt_signatures (
            attempt_id, request_id_hex, request_hex, request_hash_hex, message, wallet_uri,
            response_mode, status, created_height, expires_height, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        `)
        .run(
          attemptId, requestIdHex, requestHex, requestHashHex, message, walletUri,
          responseMode, createdHeight, expiresHeight, now,
        );
      return this.getAttemptSignature(attemptId);
    });
  }

  markAttemptSignatureExpired(attemptId) {
    this.database
      .prepare("UPDATE attempt_signatures SET status = 'expired' WHERE attempt_id = ? AND status = 'pending'")
      .run(attemptId);
    return this.getAttemptSignature(attemptId);
  }

  /** Slaat een geverifieerde handtekening op. Idempotent voor exact dezelfde handtekening. */
  markAttemptSignatureSigned({ attemptId, signerIAddress, signingHeight, nativeSignature, now }) {
    return inImmediateTransaction(this.database, () => {
      const existing = this.getAttemptSignature(attemptId);
      if (!existing) throw new RepositoryConflictError('ATTEMPT_SIGNATURE_MISSING', 'No signature request for attempt');
      if (existing.status === 'signed') {
        if (existing.nativeSignature === nativeSignature && existing.signerIAddress === signerIAddress) {
          return { created: false, signature: existing };
        }
        throw new RepositoryConflictError(
          'ATTEMPT_SIGNATURE_CONFLICT',
          'Attempt already carries a different signature',
        );
      }
      this.database
        .prepare(`
          UPDATE attempt_signatures
          SET status = 'signed', signed_at_ms = ?, signer_i_address = ?, signing_height = ?, native_signature = ?
          WHERE attempt_id = ?
        `)
        .run(now, signerIAddress, signingHeight, nativeSignature, attemptId);
      return { created: true, signature: this.getAttemptSignature(attemptId) };
    });
  }

  // ── Fase 2: publicaties in het ID van de speler ───────────────────────────

  getPlayerPublication(attemptId, kind = 'result') {
    const row = this.database
      .prepare('SELECT * FROM player_publications WHERE attempt_id = ? AND kind = ?')
      .get(attemptId, checkKind(kind));
    return row ? mapPlayerPublication(row) : null;
  }

  getPlayerPublicationByRequestId(requestIdHex) {
    const row = this.database
      .prepare('SELECT * FROM player_publications WHERE request_id_hex = ?')
      .get(requestIdHex);
    return row ? mapPlayerPublication(row) : null;
  }

  /**
   * Maakt een publicatieverzoek, of vervangt een verlopen of mislukt (mismatch)
   * verzoek. Een lopend verzoek ('pending' of 'receipt') of een afgeronde
   * publicatie blijft staan: nooit stilzwijgend overschrijven.
   */
  createPlayerPublication({
    attemptId, kind = 'result', contentKey, contentKeyFqn, recordJson, recordSha256, requestIdHex, requestHex,
    walletUri, responseMode, createdHeight, expiresHeight, now, encryptToAddress = null,
  }) {
    checkKind(kind);
    // Een bundel is altijd versleuteld naar een adres; resultaat en attestatie nooit.
    if ((kind === 'bundle') !== (typeof encryptToAddress === 'string' && encryptToAddress.length > 0)) {
      throw new Error('Only a bundle publication carries an encryption address');
    }
    return inImmediateTransaction(this.database, () => {
      const existing = this.getPlayerPublication(attemptId, kind);
      if (existing && !['expired', 'mismatch'].includes(existing.status)) {
        throw new RepositoryConflictError(
          'PLAYER_PUBLICATION_EXISTS',
          'Attempt already has an active or completed publication',
        );
      }
      if (existing) {
        this.database.prepare('DELETE FROM player_publications WHERE attempt_id = ? AND kind = ?').run(attemptId, kind);
      }
      this.database
        .prepare(`
          INSERT INTO player_publications (
            attempt_id, kind, content_key, content_key_fqn, record_json, record_sha256, request_id_hex,
            request_hex, wallet_uri, response_mode, status, created_height, expires_height, created_at_ms,
            encrypt_to_address
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
        `)
        .run(
          attemptId, kind, contentKey, contentKeyFqn, recordJson, recordSha256, requestIdHex,
          requestHex, walletUri, responseMode, createdHeight, expiresHeight, now, encryptToAddress,
        );
      return this.getPlayerPublication(attemptId, kind);
    });
  }

  markPlayerPublicationExpired(attemptId, kind = 'result') {
    this.database
      .prepare("UPDATE player_publications SET status = 'expired' WHERE attempt_id = ? AND kind = ? AND status = 'pending'")
      .run(attemptId, checkKind(kind));
    return this.getPlayerPublication(attemptId, kind);
  }

  /** Ontvangstbewijs: de wallet meldt een txid. Nog geen bevestiging. Idempotent voor dezelfde txid. */
  markPlayerPublicationReceipt({ attemptId, kind = 'result', receiptTxid, now }) {
    if (!/^[0-9a-f]{64}$/.test(receiptTxid)) {
      throw new Error('Receipt transaction ID must be 64 lowercase hex characters');
    }
    return inImmediateTransaction(this.database, () => {
      const existing = this.getPlayerPublication(attemptId, kind);
      if (!existing) throw new RepositoryConflictError('PLAYER_PUBLICATION_MISSING', 'No publication request for attempt');
      if (existing.status !== 'pending') {
        if (existing.receiptTxid === receiptTxid) return { created: false, publication: existing };
        throw new RepositoryConflictError(
          'PLAYER_PUBLICATION_CONFLICT',
          'Publication already carries a different receipt or is no longer pending',
        );
      }
      this.database
        .prepare(`
          UPDATE player_publications
          SET status = 'receipt', receipt_txid = ?, receipt_at_ms = ?
          WHERE attempt_id = ? AND kind = ?
        `)
        .run(receiptTxid, now, attemptId, kind);
      return { created: true, publication: this.getPlayerPublication(attemptId, kind) };
    });
  }

  /** Bevestiging na teruglezen van de chain: het record staat er en de hash klopt. */
  markPlayerPublicationPublished({ attemptId, kind = 'result', publishedTxid, publishedHeight, now }) {
    if (!/^[0-9a-f]{64}$/.test(publishedTxid) || !Number.isSafeInteger(publishedHeight) || publishedHeight < 1) {
      throw new Error('Published transaction ID and height are required');
    }
    const updated = this.database
      .prepare(`
        UPDATE player_publications
        SET status = 'published', published_txid = ?, published_height = ?, published_at_ms = ?, last_checked_at_ms = ?
        WHERE attempt_id = ? AND kind = ? AND status = 'receipt'
      `)
      .run(publishedTxid, publishedHeight, now, now, attemptId, checkKind(kind));
    if (updated.changes !== 1) {
      throw new RepositoryConflictError('PLAYER_PUBLICATION_CONFLICT', 'Publication is missing or not awaiting confirmation');
    }
    return this.getPlayerPublication(attemptId, kind);
  }

  /** Het record op de chain wijkt af van wat wij gaven: nooit 'published'. */
  markPlayerPublicationMismatch({ attemptId, kind = 'result', now }) {
    this.database
      .prepare("UPDATE player_publications SET status = 'mismatch', last_checked_at_ms = ? WHERE attempt_id = ? AND kind = ? AND status = 'receipt'")
      .run(now, attemptId, checkKind(kind));
    return this.getPlayerPublication(attemptId, kind);
  }

  /**
   * De wallet meldde een transactie, maar ze kwam nooit in een blok en kan dat ook niet
   * meer. Dan mag er een nieuw verzoek komen; de txid blijft staan als spoor.
   */
  markPlayerPublicationLost({ attemptId, kind = 'result', now }) {
    this.database
      .prepare("UPDATE player_publications SET status = 'expired', last_checked_at_ms = ? WHERE attempt_id = ? AND kind = ? AND status = 'receipt'")
      .run(now, attemptId, checkKind(kind));
    return this.getPlayerPublication(attemptId, kind);
  }

  /**
   * Fase 5: de bundel staat in de ID van de speler, maar het antwoord van de wallet
   * bereikte de server nooit (of te laat). De txid van de chain is dan meteen het
   * ontvangstbewijs én de bevestiging. Alleen vanuit 'pending' of 'expired'.
   */
  markPlayerPublicationFoundOnChain({ attemptId, kind = 'bundle', txid, height, now }) {
    if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isSafeInteger(height) || height < 1) {
      throw new Error('Published transaction ID and height are required');
    }
    const updated = this.database
      .prepare(`
        UPDATE player_publications
        SET status = 'published', receipt_txid = ?, receipt_at_ms = ?,
            published_txid = ?, published_height = ?, published_at_ms = ?, last_checked_at_ms = ?
        WHERE attempt_id = ? AND kind = ? AND status IN ('pending', 'expired')
      `)
      .run(txid, now, txid, height, now, now, attemptId, checkKind(kind));
    if (updated.changes !== 1) {
      throw new RepositoryConflictError('PLAYER_PUBLICATION_CONFLICT', 'Publication is missing or not waiting for the wallet');
    }
    return this.getPlayerPublication(attemptId, kind);
  }

  /** Fase 5: bundels waarvoor nog geen antwoord van de wallet kwam, oudste controle eerst. */
  listPendingBundlePublications({ limit = 50 } = {}) {
    return this.database
      .prepare(`
        SELECT * FROM player_publications
        WHERE status = 'pending' AND kind = 'bundle'
        ORDER BY COALESCE(last_checked_at_ms, 0) ASC, created_at_ms ASC
        LIMIT ?
      `)
      .all(limit)
      .map(mapPlayerPublication);
  }

  /**
   * Fase 5: de spelers van een ronde van wie de server de verzegelde bundel van de chain
   * teruglas ('published') vóór hij de reveal bevestigd zag, met transactie en blokhoogte.
   * Voor het label in het klassement. Een bundel die pas na de reveal is teruggelezen,
   * krijgt hier geen label: of hij op tijd was, zegt alleen de chain (blokhoogtes), en
   * dat rekent de onafhankelijke controle na (shared/independent-bundle.mjs).
   * @returns {Map<string, { txid: string, height: number }>}
   */
  listSealedPlayers(round) {
    const rows = this.database
      .prepare(`
        SELECT a.player_i_address, p.published_txid, p.published_height
        FROM player_publications p
        JOIN attempts a ON a.id = p.attempt_id
        LEFT JOIN round_reveals rr ON rr.round_record_id = ?
        WHERE p.kind = 'bundle' AND p.status = 'published'
          AND (rr.confirmed_at_ms IS NULL OR p.published_at_ms < rr.confirmed_at_ms)
          AND a.chain_id = ? AND a.game_id = ? AND a.game_version = ? AND a.round_id = ? AND a.mode = 'daily'
      `)
      .all(round.id, round.chain_id, round.game_id, round.game_version, round.round_id);
    return new Map(rows.map((row) => [row.player_i_address, { txid: row.published_txid, height: Number(row.published_height) }]));
  }

  touchPlayerPublicationChecked({ attemptId, kind = 'result', now }) {
    this.database
      .prepare('UPDATE player_publications SET last_checked_at_ms = ? WHERE attempt_id = ? AND kind = ?')
      .run(now, attemptId, checkKind(kind));
  }

  /**
   * Publicaties van één speler (alle soorten en pogingen) waarvan de wallet een txid gaf
   * die nog niet bevestigd is. Zolang er één is, faalt een volgende update van dezelfde
   * identiteit met "bad-txns-inputs-spent" (live gezien op 11 nov).
   */
  listUnconfirmedPlayerPublications(playerIAddress) {
    return this.database
      .prepare(`
        SELECT p.* FROM player_publications p
        JOIN attempts a ON a.id = p.attempt_id
        WHERE a.player_i_address = ? AND p.status = 'receipt'
      `)
      .all(playerIAddress)
      .map(mapPlayerPublication);
  }

  /** Publicaties die op bevestiging wachten, oudste controle eerst (voor de reconcile-taak). */
  listPlayerPublicationsAwaitingConfirmation({ limit = 50 } = {}) {
    return this.database
      .prepare(`
        SELECT * FROM player_publications
        WHERE status = 'receipt'
        ORDER BY COALESCE(last_checked_at_ms, 0) ASC, receipt_at_ms ASC
        LIMIT ?
      `)
      .all(limit)
      .map(mapPlayerPublication);
  }

  // ---- Fase 8: game-manifesten ----------------------------------------------

  /** Nieuw of vervangen tekenverzoek voor het manifest van een game-versie (nooit over een getekend manifest). */
  saveGameManifestRequest({ slug, gameVersion, developer, manifest, message, requestIdHex = null, requestHex = null, walletUri = null, expiresHeight = null, now }) {
    return inImmediateTransaction(this.database, () => {
      const existing = this.getGameManifest(slug, gameVersion);
      if (existing?.status === 'signed') {
        throw new RepositoryConflictError('GAME_MANIFEST_SIGNED', 'This game version already has a signed manifest');
      }
      this.database.prepare(`
        INSERT INTO game_manifests (slug, game_version, developer, status, manifest_json, message, request_id_hex, request_hex, wallet_uri, expires_height, signed_json, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT (slug, game_version) DO UPDATE SET
          developer = excluded.developer, status = 'pending', manifest_json = excluded.manifest_json, message = excluded.message,
          request_id_hex = excluded.request_id_hex, request_hex = excluded.request_hex, wallet_uri = excluded.wallet_uri,
          expires_height = excluded.expires_height, signed_json = NULL, updated_at_ms = excluded.updated_at_ms
      `).run(slug, gameVersion, developer, JSON.stringify(manifest), message, requestIdHex, requestHex, walletUri, expiresHeight, now, now);
      return this.getGameManifest(slug, gameVersion);
    });
  }

  markGameManifestSigned({ slug, gameVersion, signed, now }) {
    this.database.prepare(`
      UPDATE game_manifests SET status = 'signed', signed_json = ?, updated_at_ms = ? WHERE slug = ? AND game_version = ?
    `).run(JSON.stringify(signed), now, slug, gameVersion);
    return this.getGameManifest(slug, gameVersion);
  }

  getGameManifest(slug, gameVersion) {
    const row = this.database.prepare('SELECT * FROM game_manifests WHERE slug = ? AND game_version = ?').get(slug, gameVersion);
    return row ? mapGameManifest(row) : null;
  }

  getGameManifestByRequest(requestIdHex) {
    const row = this.database.prepare('SELECT * FROM game_manifests WHERE request_id_hex = ?').get(requestIdHex);
    return row ? mapGameManifest(row) : null;
  }

  listGameManifests() {
    return this.database.prepare('SELECT * FROM game_manifests ORDER BY slug, game_version').all().map(mapGameManifest);
  }

  // ---- Fase 2b: attestaties ------------------------------------------------

  getAttestation({ playerIAddress, roundRecordId }) {
    const row = this.database
      .prepare('SELECT * FROM attestations WHERE player_i_address = ? AND round_record_id = ?')
      .get(playerIAddress, roundRecordId);
    return row ? mapAttestation(row) : null;
  }

  listRoundAttestations(roundRecordId) {
    return this.database
      .prepare('SELECT * FROM attestations WHERE round_record_id = ? ORDER BY player_i_address')
      .all(roundRecordId)
      .map(mapAttestation);
  }

  /** Alle attestaties van een speler voor één spel, oudste ronde eerst. */
  listPlayerAttestations({ chainId, gameId, gameVersion, playerIAddress }) {
    return this.database
      .prepare(`
        SELECT a.*
        FROM attestations a
        JOIN rounds r ON r.id = a.round_record_id
        WHERE a.chain_id = ? AND a.game_id = ? AND a.game_version = ? AND a.player_i_address = ?
        ORDER BY r.opens_at_ms
      `)
      .all(chainId, gameId, gameVersion, playerIAddress)
      .map(mapAttestation);
  }

  /** Alle attestaties van een speler over alle games, oudste ronde eerst (bij gelijke start: op ronde-ID). */
  listPlayerAttestationsAllGames({ chainId, playerIAddress }) {
    return this.database
      .prepare(`
        SELECT a.*
        FROM attestations a
        JOIN rounds r ON r.id = a.round_record_id
        WHERE a.chain_id = ? AND a.player_i_address = ?
        ORDER BY r.opens_at_ms, r.round_id
      `)
      .all(chainId, playerIAddress)
      .map(mapAttestation);
  }

  /** Slaat een attestatie op. Weigert een tweede voor dezelfde speler en ronde. */
  insertAttestation(attestation) {
    try {
      this.database
        .prepare(`
          INSERT INTO attestations (
            player_i_address, round_record_id, attempt_id, chain_id, game_id, game_version,
            schema_version, descriptor_json, root, prev_root, streak, rounds, solved,
            signature_json, signature_height, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          attestation.playerIAddress, attestation.roundRecordId, attestation.attemptId,
          attestation.chainId, attestation.gameId, attestation.gameVersion,
          attestation.schemaVersion, JSON.stringify(attestation.descriptor), attestation.root,
          attestation.prevRoot ?? null, attestation.streak, attestation.rounds, attestation.solved,
          JSON.stringify(attestation.signaturedata), attestation.signatureHeight, attestation.now,
        );
    } catch (error) {
      if (/UNIQUE|PRIMARY KEY/.test(error.message)) {
        throw new RepositoryConflictError('ATTESTATION_EXISTS', 'Attestation already exists for this player and round');
      }
      throw error;
    }
    return this.getAttestation(attestation);
  }

  /** Alle handtekeningen van een ronde, voor het resultaatrecord. */
  listRoundAttemptSignatures(round) {
    return this.database
      .prepare(`
        SELECT s.*
        FROM attempt_signatures s
        JOIN attempts a ON a.id = s.attempt_id
        WHERE a.chain_id = ? AND a.game_id = ? AND a.game_version = ? AND a.round_id = ? AND a.mode = 'daily'
          AND s.status = 'signed'
      `)
      .all(round.chain_id, round.game_id, round.game_version, round.round_id)
      .map(mapAttemptSignature);
  }
}

function mapAttestation(row) {
  return {
    playerIAddress: row.player_i_address,
    roundRecordId: row.round_record_id,
    attemptId: row.attempt_id,
    chainId: row.chain_id,
    gameId: row.game_id,
    gameVersion: row.game_version,
    schemaVersion: Number(row.schema_version),
    descriptor: JSON.parse(row.descriptor_json),
    root: row.root,
    prevRoot: row.prev_root,
    streak: Number(row.streak),
    rounds: Number(row.rounds),
    solved: Number(row.solved),
    signaturedata: JSON.parse(row.signature_json),
    signatureHeight: Number(row.signature_height),
    createdAt: Number(row.created_at_ms),
  };
}

function mapPlayerPublication(row) {
  return {
    attemptId: row.attempt_id,
    kind: row.kind ?? 'result',
    contentKey: row.content_key,
    contentKeyFqn: row.content_key_fqn,
    recordJson: row.record_json,
    recordSha256: row.record_sha256,
    requestIdHex: row.request_id_hex,
    requestHex: row.request_hex,
    walletUri: row.wallet_uri,
    responseMode: row.response_mode,
    status: row.status,
    createdHeight: Number(row.created_height),
    expiresHeight: Number(row.expires_height),
    createdAtMs: Number(row.created_at_ms),
    receiptTxid: row.receipt_txid ?? null,
    receiptAtMs: row.receipt_at_ms == null ? null : Number(row.receipt_at_ms),
    publishedTxid: row.published_txid ?? null,
    publishedHeight: row.published_height == null ? null : Number(row.published_height),
    publishedAtMs: row.published_at_ms == null ? null : Number(row.published_at_ms),
    lastCheckedAtMs: row.last_checked_at_ms == null ? null : Number(row.last_checked_at_ms),
    encryptToAddress: row.encrypt_to_address ?? null,
  };
}

function mapAttemptSignature(row) {
  return {
    attemptId: row.attempt_id,
    requestIdHex: row.request_id_hex,
    requestHex: row.request_hex,
    requestHashHex: row.request_hash_hex,
    message: row.message,
    walletUri: row.wallet_uri,
    responseMode: row.response_mode,
    status: row.status,
    createdHeight: Number(row.created_height),
    expiresHeight: Number(row.expires_height),
    createdAt: Number(row.created_at_ms),
    signedAt: row.signed_at_ms == null ? null : Number(row.signed_at_ms),
    signerIAddress: row.signer_i_address ?? null,
    signingHeight: row.signing_height == null ? null : Number(row.signing_height),
    nativeSignature: row.native_signature ?? null,
  };
}

function mapGameManifest(row) {
  return {
    slug: row.slug,
    gameVersion: row.game_version,
    developer: row.developer,
    status: row.status,
    manifest: JSON.parse(row.manifest_json),
    message: row.message,
    requestIdHex: row.request_id_hex ?? null,
    requestHex: row.request_hex ?? null,
    walletUri: row.wallet_uri ?? null,
    expiresHeight: row.expires_height === null ? null : Number(row.expires_height),
    signed: row.signed_json ? JSON.parse(row.signed_json) : null,
    createdAt: Number(row.created_at_ms),
    updatedAt: Number(row.updated_at_ms),
  };
}
