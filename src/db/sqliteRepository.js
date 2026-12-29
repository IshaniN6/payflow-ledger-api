const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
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

class SqliteRepository {
  constructor(sqlitePath) {
    this.sqlitePath = sqlitePath;
    this.db = null;
    this.dialect = 'sqlite';
  }

  async init() {
    if (this.sqlitePath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(this.sqlitePath)), { recursive: true });
    }
    this.db = new DatabaseSync(this.sqlitePath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallets (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
        account_code TEXT NOT NULL UNIQUE,
        currency TEXT NOT NULL DEFAULT 'INR',
        balance_cents INTEGER NOT NULL DEFAULT 0,
        is_system INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'closed')),
        version INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (is_system = 1 OR balance_cents >= 0),
        CHECK (is_system = 1 OR user_id IS NOT NULL)
      );

      CREATE INDEX IF NOT EXISTS idx_wallets_user_id ON wallets(user_id);
      CREATE INDEX IF NOT EXISTS idx_wallets_currency_status ON wallets(currency, status);

      CREATE TABLE IF NOT EXISTS ledger_transactions (
        id TEXT PRIMARY KEY,
        tx_type TEXT NOT NULL CHECK (tx_type IN ('deposit', 'withdrawal', 'transfer')),
        status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'failed', 'reversed')),
        currency TEXT NOT NULL DEFAULT 'INR',
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        source_wallet_id TEXT NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
        dest_wallet_id TEXT NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
        initiated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        description TEXT,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL,
        CHECK (source_wallet_id <> dest_wallet_id)
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_tx_source_created ON ledger_transactions(source_wallet_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ledger_tx_dest_created ON ledger_transactions(dest_wallet_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ledger_entries (
        id TEXT PRIMARY KEY,
        transaction_id TEXT NOT NULL REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
        wallet_id TEXT NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
        entry_type TEXT NOT NULL CHECK (entry_type IN ('DEBIT', 'CREDIT')),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        signed_amount_cents INTEGER NOT NULL,
        balance_after_cents INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        CHECK (
          (entry_type = 'DEBIT' AND signed_amount_cents = -amount_cents) OR
          (entry_type = 'CREDIT' AND signed_amount_cents = amount_cents)
        )
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_entries_wallet_created ON ledger_entries(wallet_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ledger_entries_tx_id ON ledger_entries(transaction_id);

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        request_path TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    const now = new Date().toISOString();
    const insertSys = this.db.prepare(`
      INSERT OR IGNORE INTO wallets (id, user_id, account_code, currency, balance_cents, is_system, status, version, created_at, updated_at)
      VALUES (?, NULL, ?, ?, 0, 1, 'active', 0, ?, ?)
    `);
    insertSys.run('00000000-0000-4000-8000-000000000001', 'SYS-TREASURY-INR', 'INR', now, now);
    insertSys.run('00000000-0000-4000-8000-000000000002', 'SYS-TREASURY-USD', 'USD', now, now);
  }

  async close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  runInTransaction(fn) {
    // BEGIN IMMEDIATE acquires a RESERVED write lock atomically, serializing concurrent writers
    // and eliminating TOCTOU double-spending races.
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error if transaction was already aborted
      }
      throw err;
    }
  }

  _generateAccountCode(currency) {
    const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
    return `PF-${currency}-${suffix}`;
  }

  _ensureTreasuryWallet(currency) {
    const code = `SYS-TREASURY-${currency}`;
    let row = this.db.prepare('SELECT * FROM wallets WHERE account_code = ?').get(code);
    if (!row) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO wallets (id, user_id, account_code, currency, balance_cents, is_system, status, version, created_at, updated_at)
        VALUES (?, NULL, ?, ?, 0, 1, 'active', 0, ?, ?)
      `).run(id, code, currency, now, now);
      row = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(id);
    }
    return row;
  }

  async createUserWithWallet({ email, fullName, passwordHash, role = 'user', currency = 'INR' }) {
    return this.runInTransaction(() => {
      const existing = this.db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
      if (existing) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
      }

      const now = new Date().toISOString();
      const userId = crypto.randomUUID();
      this.db.prepare(`
        INSERT INTO users (id, email, full_name, password_hash, role, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      `).run(userId, email.toLowerCase(), fullName, passwordHash, role, now, now);

      const walletId = crypto.randomUUID();
      const accountCode = this._generateAccountCode(currency);
      this.db.prepare(`
        INSERT INTO wallets (id, user_id, account_code, currency, balance_cents, is_system, status, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, 0, 'active', 0, ?, ?)
      `).run(walletId, userId, accountCode, currency, now, now);

      const wallet = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(walletId);
      return {
        user: { id: userId, email: email.toLowerCase(), fullName, role, createdAt: now },
        wallet: mapWallet(wallet),
      };
    });
  }

  async findUserByEmail(email) {
    const row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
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
    return this.runInTransaction(() => {
      const walletId = crypto.randomUUID();
      const accountCode = this._generateAccountCode(currency);
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO wallets (id, user_id, account_code, currency, balance_cents, is_system, status, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, 0, 'active', 0, ?, ?)
      `).run(walletId, userId, accountCode, currency, now, now);
      return mapWallet(this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(walletId));
    });
  }

  async getWalletsByUser(userId) {
    const rows = this.db.prepare('SELECT * FROM wallets WHERE user_id = ? ORDER BY created_at ASC').all(userId);
    return rows.map(mapWallet);
  }

  async getWalletById(walletId) {
    const row = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(walletId);
    return mapWallet(row);
  }

  _executeMovement({ txType, sourceWalletId, destWalletId, amountCents, initiatedBy, description, idempotencyKey, requestPath }) {
    return this.runInTransaction(() => {
      if (idempotencyKey) {
        const cached = this.db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get(idempotencyKey);
        if (cached) {
          if (cached.user_id !== initiatedBy) {
            throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key is already in use by another user.');
          }
          return { replayed: true, statusCode: cached.status_code, body: JSON.parse(cached.response_body) };
        }
      }

      if (sourceWalletId === destWalletId) {
        throw new AppError(400, 'SELF_TRANSFER', 'Source and destination wallets must be different.');
      }

      const source = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(sourceWalletId);
      const dest = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(destWalletId);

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

      const now = new Date().toISOString();
      const newSourceBalance = Number(source.balance_cents) - amountCents;
      const newDestBalance = Number(dest.balance_cents) + amountCents;

      this.db.prepare(`
        UPDATE wallets
        SET balance_cents = ?, version = version + 1, updated_at = ?
        WHERE id = ?
      `).run(newSourceBalance, now, source.id);

      this.db.prepare(`
        UPDATE wallets
        SET balance_cents = ?, version = version + 1, updated_at = ?
        WHERE id = ?
      `).run(newDestBalance, now, dest.id);

      const txId = crypto.randomUUID();
      this.db.prepare(`
        INSERT INTO ledger_transactions
          (id, tx_type, status, currency, amount_cents, source_wallet_id, dest_wallet_id, initiated_by, description, idempotency_key, created_at)
        VALUES (?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        txId,
        txType,
        source.currency,
        amountCents,
        source.id,
        dest.id,
        initiatedBy,
        description || null,
        idempotencyKey || null,
        now
      );

      const insertEntry = this.db.prepare(`
        INSERT INTO ledger_entries
          (id, transaction_id, wallet_id, entry_type, amount_cents, signed_amount_cents, balance_after_cents, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      // Double-entry: DEBIT source (-amount), CREDIT destination (+amount)
      insertEntry.run(crypto.randomUUID(), txId, source.id, 'DEBIT', amountCents, -amountCents, newSourceBalance, now);
      insertEntry.run(crypto.randomUUID(), txId, dest.id, 'CREDIT', amountCents, amountCents, newDestBalance, now);

      const txRow = this.db.prepare('SELECT * FROM ledger_transactions WHERE id = ?').get(txId);
      const updatedSource = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(source.id);
      const updatedDest = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(dest.id);

      const body = {
        transaction: mapTransaction(txRow),
        sourceWallet: mapWallet(updatedSource),
        destinationWallet: mapWallet(updatedDest),
      };

      if (idempotencyKey) {
        this.db.prepare(`
          INSERT INTO idempotency_keys (key, user_id, request_path, status_code, response_body, created_at)
          VALUES (?, ?, ?, 201, ?, ?)
        `).run(idempotencyKey, initiatedBy, requestPath, JSON.stringify(body), now);
      }

      return { replayed: false, statusCode: 201, body };
    });
  }

  async deposit({ walletId, amountCents, initiatedBy, description, idempotencyKey }) {
    const wallet = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(walletId);
    if (!wallet) throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
    const treasury = this._ensureTreasuryWallet(wallet.currency);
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
    const wallet = this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(walletId);
    if (!wallet) throw new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
    const treasury = this._ensureTreasuryWallet(wallet.currency);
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
    const rows = this.db.prepare(`
      SELECT e.*, t.tx_type, t.description
      FROM ledger_entries e
      JOIN ledger_transactions t ON t.id = e.transaction_id
      WHERE e.wallet_id = ?
      ORDER BY e.created_at DESC, e.rowid DESC
      LIMIT ? OFFSET ?
    `).all(walletId, limit, offset);
    const totalRow = this.db.prepare('SELECT COUNT(*) AS count FROM ledger_entries WHERE wallet_id = ?').get(walletId);
    return { entries: rows.map(mapEntry), total: Number(totalRow.count), limit, offset };
  }

  async getTransactionById(transactionId) {
    const tx = this.db.prepare('SELECT * FROM ledger_transactions WHERE id = ?').get(transactionId);
    if (!tx) return null;
    const entries = this.db.prepare(`
      SELECT e.*, t.tx_type, t.description
      FROM ledger_entries e
      JOIN ledger_transactions t ON t.id = e.transaction_id
      WHERE e.transaction_id = ?
      ORDER BY e.entry_type ASC
    `).all(transactionId);
    return { transaction: mapTransaction(tx), entries: entries.map(mapEntry) };
  }

  async runAudit() {
    const netSumRow = this.db.prepare('SELECT COALESCE(SUM(signed_amount_cents), 0) AS net_sum FROM ledger_entries').get();
    const txCountRow = this.db.prepare('SELECT COUNT(*) AS count FROM ledger_transactions').get();
    const negativeUserWallets = this.db.prepare('SELECT COUNT(*) AS count FROM wallets WHERE is_system = 0 AND balance_cents < 0').get();
    const mismatchedWallets = this.db.prepare(`
      SELECT COUNT(*) AS count FROM (
        SELECT w.id, w.balance_cents, COALESCE(SUM(e.signed_amount_cents), 0) AS ledger_sum
        FROM wallets w
        LEFT JOIN ledger_entries e ON e.wallet_id = w.id
        GROUP BY w.id
        HAVING w.balance_cents <> ledger_sum
      )
    `).get();

    const netSumCents = Number(netSumRow.net_sum);
    return {
      balanced: netSumCents === 0 && Number(mismatchedWallets.count) === 0 && Number(negativeUserWallets.count) === 0,
      netLedgerSumCents: netSumCents,
      totalTransactions: Number(txCountRow.count),
      negativeBalanceUserWallets: Number(negativeUserWallets.count),
      walletBalanceMismatches: Number(mismatchedWallets.count),
      checkedAt: new Date().toISOString(),
    };
  }
}

module.exports = { SqliteRepository };
