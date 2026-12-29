const crypto = require('node:crypto');
const { Pool } = require('pg');
const { AppError } = require('../utils/errors');
const { formatCents } = require('../utils/money');

function mapWallet(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    accountCode: row.account_code,
    currency: row.currency,
    balanceCents: Number(row.balance_cents),
    balance: formatCents(row.balance_cents),
    isSystem: Boolean(row.is_system),
    status: row.status,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTransaction(row) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.tx_type,
    status: row.status,
    currency: row.currency,
    amountCents: Number(row.amount_cents),
    amount: formatCents(row.amount_cents),
    sourceWalletId: row.source_wallet_id,
    destWalletId: row.dest_wallet_id,
    initiatedBy: row.initiated_by,
    description: row.description,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
  };
}

function mapEntry(row) {
  return {
    id: row.id,
    transactionId: row.transaction_id,
    walletId: row.wallet_id,
    entryType: row.entry_type,
    amountCents: Number(row.amount_cents),
    amount: formatCents(row.amount_cents),
    signedAmountCents: Number(row.signed_amount_cents),
    balanceAfterCents: Number(row.balance_after_cents),
    balanceAfter: formatCents(row.balance_after_cents),
    txType: row.tx_type,
    description: row.description,
    createdAt: row.created_at,
  };
}

class PostgresRepository {
  constructor(connectionString) {
    this.pool = new Pool({ connectionString, max: 20 });
    this.dialect = 'postgres';
  }

  async init() {
    await this.pool.query('SELECT 1');
  }

  async close() {
    await this.pool.end();
  }

  async runInTransaction(fn, maxRetries = 3) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        // Retry serialization failure (40001) or deadlock detected (40P01)
        if ((err.code === '40001' || err.code === '40P01') && attempt < maxRetries) {
          continue;
        }
        throw err;
      } finally {
        client.release();
      }
    }
  }

  _generateAccountCode(currency) {
    return `PF-${currency}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  }

  async _ensureTreasuryWallet(client, currency) {
    const code = `SYS-TREASURY-${currency}`;
    const existing = await client.query('SELECT * FROM wallets WHERE account_code = $1', [code]);
    if (existing.rows[0]) return existing.rows[0];
    const created = await client.query(
      `INSERT INTO wallets (account_code, currency, balance_cents, is_system, status)
       VALUES ($1, $2, 0, TRUE, 'active')
       ON CONFLICT (account_code) DO UPDATE SET account_code = EXCLUDED.account_code
       RETURNING *`,
      [code, currency]
    );
    return created.rows[0];
  }

  async createUserWithWallet({ email, fullName, passwordHash, role = 'user', currency = 'INR' }) {
    return this.runInTransaction(async (client) => {
      const existing = await client.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase()]);
      if (existing.rows[0]) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
      }

      const userRes = await client.query(
        `INSERT INTO users (email, full_name, password_hash, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, full_name, role, created_at`,
        [email.toLowerCase(), fullName, passwordHash, role]
      );
      const user = userRes.rows[0];

      const walletRes = await client.query(
        `INSERT INTO wallets (user_id, account_code, currency, balance_cents, is_system, status)
         VALUES ($1, $2, $3, 0, FALSE, 'active')
         RETURNING *`,
        [user.id, this._generateAccountCode(currency), currency]
      );

      return {
        user: { id: user.id, email: user.email, fullName: user.full_name, role: user.role, createdAt: user.created_at },
        wallet: mapWallet(walletRes.rows[0]),
      };
    });
  }

  async findUserByEmail(email) {
    const res = await this.pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      fullName: row.full_name,
      passwordHash: row.password_hash,
      role: row.role,
      isActive: Boolean(row.is_active),
    };
  }

  async createWallet({ userId, currency = 'INR' }) {
    const res = await this.pool.query(
      `INSERT INTO wallets (user_id, account_code, currency, balance_cents, is_system, status)
       VALUES ($1, $2, $3, 0, FALSE, 'active')
       RETURNING *`,
      [userId, this._generateAccountCode(currency), currency]
    );
    return mapWallet(res.rows[0]);
  }

  async getWalletsByUser(userId) {
    const res = await this.pool.query('SELECT * FROM wallets WHERE user_id = $1 ORDER BY created_at ASC', [userId]);
    return res.rows.map(mapWallet);
  }

  async getWalletById(walletId) {
    const res = await this.pool.query('SELECT * FROM wallets WHERE id = $1', [walletId]);
    return mapWallet(res.rows[0]);
  }

  async _executeMovement({ txType, sourceWalletId, destWalletId, amountCents, initiatedBy, description, idempotencyKey, requestPath }) {
    return this.runInTransaction(async (client) => {
      if (idempotencyKey) {
        const cached = await client.query('SELECT * FROM idempotency_keys WHERE key = $1', [idempotencyKey]);
        if (cached.rows[0]) {
          if (cached.rows[0].user_id !== initiatedBy) {
            throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key is already in use by another user.');
          }
          return { replayed: true, statusCode: cached.rows[0].status_code, body: cached.rows[0].response_body };
        }
      }

      if (sourceWalletId === destWalletId) {
        throw new AppError(400, 'SELF_TRANSFER', 'Source and destination wallets must be different.');
      }

      // Deterministic lock ordering prevents AB-BA deadlocks during concurrent bidirectional transfers.
      const orderedIds = [sourceWalletId, destWalletId].sort();
      const locked = await client.query(
        'SELECT * FROM wallets WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE',
        [orderedIds]
      );
      const walletMap = new Map(locked.rows.map((w) => [w.id, w]));
      const source = walletMap.get(sourceWalletId);
      const dest = walletMap.get(destWalletId);

      if (!source || !dest) {
        throw new AppError(404, 'WALLET_NOT_FOUND', 'One or both wallets were not found.');
      }
      if (source.status !== 'active' || dest.status !== 'active') {
        throw new AppError(403, 'WALLET_INACTIVE', 'Both wallets must be active to transact.');
      }
      if (source.currency !== dest.currency) {
        throw new AppError(400, 'CURRENCY_MISMATCH', `Currency mismatch: ${source.currency} vs ${dest.currency}.`);
      }
      if (!source.is_system && Number(source.balance_cents) < amountCents) {
        throw new AppError(422, 'INSUFFICIENT_FUNDS', 'Insufficient balance in source wallet.', {
          available: formatCents(source.balance_cents),
          requested: formatCents(amountCents),
          currency: source.currency,
        });
      }

      const newSourceBalance = Number(source.balance_cents) - amountCents;
      const newDestBalance = Number(dest.balance_cents) + amountCents;

      const updatedSourceRes = await client.query(
        `UPDATE wallets SET balance_cents = $1, version = version + 1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [newSourceBalance, source.id]
      );
      const updatedDestRes = await client.query(
        `UPDATE wallets SET balance_cents = $1, version = version + 1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [newDestBalance, dest.id]
      );

      const txRes = await client.query(
        `INSERT INTO ledger_transactions
           (tx_type, status, currency, amount_cents, source_wallet_id, dest_wallet_id, initiated_by, description, idempotency_key)
         VALUES ($1, 'completed', $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [txType, source.currency, amountCents, source.id, dest.id, initiatedBy, description || null, idempotencyKey || null]
      );
      const tx = txRes.rows[0];

      await client.query(
        `INSERT INTO ledger_entries
           (transaction_id, wallet_id, entry_type, amount_cents, signed_amount_cents, balance_after_cents)
         VALUES
           ($1, $2, 'DEBIT', $4, $5, $6),
           ($1, $3, 'CREDIT', $4, $4, $7)`,
        [tx.id, source.id, dest.id, amountCents, -amountCents, newSourceBalance, newDestBalance]
      );

      const body = {
        transaction: mapTransaction(tx),
        sourceWallet: mapWallet(updatedSourceRes.rows[0]),
        destinationWallet: mapWallet(updatedDestRes.rows[0]),
      };

      if (idempotencyKey) {
        await client.query(
          `INSERT INTO idempotency_keys (key, user_id, request_path, status_code, response_body)
           VALUES ($1, $2, $3, 201, $4::jsonb)`,
          [idempotencyKey, initiatedBy, requestPath, JSON.stringify(body)]
        );
      }

      return { replayed: false, statusCode: 201, body };
    });
  }

  async deposit({ walletId, amountCents, initiatedBy, description, idempotencyKey }) {
    const wallet = await this.getWalletById(walletId);
    if (!wallet) throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
    const treasury = await this.runInTransaction((client) => this._ensureTreasuryWallet(client, wallet.currency));
    return this._executeMovement({
      txType: 'deposit',
      sourceWalletId: treasury.id,
      destWalletId: walletId,
      amountCents,
      initiatedBy,
      description: description || 'Wallet deposit',
      idempotencyKey,
      requestPath: `/api/v1/wallets/${walletId}/deposit`,
    });
  }

  async withdraw({ walletId, amountCents, initiatedBy, description, idempotencyKey }) {
    const wallet = await this.getWalletById(walletId);
    if (!wallet) throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
    const treasury = await this.runInTransaction((client) => this._ensureTreasuryWallet(client, wallet.currency));
    return this._executeMovement({
      txType: 'withdrawal',
      sourceWalletId: walletId,
      destWalletId: treasury.id,
      amountCents,
      initiatedBy,
      description: description || 'Wallet withdrawal',
      idempotencyKey,
      requestPath: `/api/v1/wallets/${walletId}/withdraw`,
    });
  }

  async transfer({ sourceWalletId, destWalletId, amountCents, initiatedBy, description, idempotencyKey }) {
    return this._executeMovement({
      txType: 'transfer',
      sourceWalletId,
      destWalletId,
      amountCents,
      initiatedBy,
      description: description || 'Peer-to-peer wallet transfer',
      idempotencyKey,
      requestPath: '/api/v1/transfers',
    });
  }

  async getWalletLedger({ walletId, limit = 50, offset = 0 }) {
    const res = await this.pool.query(
      `SELECT e.*, t.tx_type, t.description
       FROM ledger_entries e
       JOIN ledger_transactions t ON t.id = e.transaction_id
       WHERE e.wallet_id = $1
       ORDER BY e.created_at DESC
       LIMIT $2 OFFSET $3`,
      [walletId, limit, offset]
    );
    const totalRes = await this.pool.query('SELECT COUNT(*) AS count FROM ledger_entries WHERE wallet_id = $1', [walletId]);
    return { entries: res.rows.map(mapEntry), total: Number(totalRes.rows[0].count), limit, offset };
  }

  async getTransactionById(transactionId) {
    const txRes = await this.pool.query('SELECT * FROM ledger_transactions WHERE id = $1', [transactionId]);
    if (!txRes.rows[0]) return null;
    const entriesRes = await this.pool.query(
      `SELECT e.*, t.tx_type, t.description
       FROM ledger_entries e
       JOIN ledger_transactions t ON t.id = e.transaction_id
       WHERE e.transaction_id = $1
       ORDER BY e.entry_type ASC`,
      [transactionId]
    );
    return { transaction: mapTransaction(txRes.rows[0]), entries: entriesRes.rows.map(mapEntry) };
  }

  async runAudit() {
    const [sumRes, txRes, negRes, mismatchRes] = await Promise.all([
      this.pool.query('SELECT COALESCE(SUM(signed_amount_cents), 0) AS net_sum FROM ledger_entries'),
      this.pool.query('SELECT COUNT(*) AS count FROM ledger_transactions'),
      this.pool.query('SELECT COUNT(*) AS count FROM wallets WHERE is_system = FALSE AND balance_cents < 0'),
      this.pool.query(`
        SELECT COUNT(*) AS count FROM (
          SELECT w.id, w.balance_cents, COALESCE(SUM(e.signed_amount_cents), 0) AS ledger_sum
          FROM wallets w
          LEFT JOIN ledger_entries e ON e.wallet_id = w.id
          GROUP BY w.id
          HAVING w.balance_cents <> COALESCE(SUM(e.signed_amount_cents), 0)
        ) t
      `),
    ]);
    const netSumCents = Number(sumRes.rows[0].net_sum);
    return {
      balanced: netSumCents === 0 && Number(mismatchRes.rows[0].count) === 0 && Number(negRes.rows[0].count) === 0,
      netLedgerSumCents: netSumCents,
      totalTransactions: Number(txRes.rows[0].count),
      negativeBalanceUserWallets: Number(negRes.rows[0].count),
      walletBalanceMismatches: Number(mismatchRes.rows[0].count),
      checkedAt: new Date().toISOString(),
    };
  }
}

module.exports = { PostgresRepository };
