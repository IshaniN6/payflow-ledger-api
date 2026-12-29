# PayFlow — Concurrency-Aware Transactional Ledger API

A production-style transactional wallet and double-entry ledger REST API built with **Node.js**, **Express.js**, and **PostgreSQL** (with zero-setup **SQLite WAL** support via Node 22's `node:sqlite`).

## Key Engineering Highlights

- **ACID Double-Entry Ledger**: Every deposit, withdrawal, and transfer atomically writes matching `DEBIT` and `CREDIT` rows to an append-only `ledger_entries` journal so `SUM(signed_amount_cents) = 0` always holds.
- **Double-Spending Prevention**:
  - **PostgreSQL** (`src/db/postgresRepository.js`): Explicit `BEGIN`/`COMMIT` sessions with deterministic sorted `SELECT ... FOR UPDATE` row locking (preventing AB-BA deadlocks) and automatic retry on serialization/deadlock errors (`40001`, `40P01`).
  - **SQLite** (`src/db/sqliteRepository.js`): `BEGIN IMMEDIATE` write-locked transactions with WAL mode for zero-setup local development and automated testing.
- **Integer-Cents Arithmetic**: All amounts are stored and computed in integer minor units (`BIGINT` / `INTEGER`) to avoid floating-point rounding drift.
- **Idempotency Keys**: Optional `Idempotency-Key` header prevents duplicate charges during client retries and returns `X-Idempotent-Replay: true` with the original committed transaction payload.
- **Abuse & Burst Protection**: Tiered `express-rate-limit` middleware (`globalLimiter`, `authLimiter`, `transferLimiter`) plus JWT authentication, role-based access control (`requireRole`), and wallet ownership guards (`requireWalletOwnership`).
- **Normalized Schema & Indexes**: Complete relational schema with foreign keys, `CHECK` constraints, and composite indexes in [`db/schema.sql`](db/schema.sql).
- **Postman Suite**: Ready-to-import collection and local environment in [`postman/`](postman/).

## Architecture

```mermaid
flowchart LR
  Client[Client / Postman] --> RL[express-rate-limit<br/>Global / Auth / Transfer]
  RL --> Guards[Route Guards<br/>JWT Auth · RBAC · Ownership]
  Guards --> API[Express REST API<br/>/api/v1/*]
  API --> Repo[Ledger Repository<br/>ACID Transaction + Idempotency]
  Repo --> PG[(PostgreSQL 16<br/>SELECT ... FOR UPDATE)]
  Repo --> SQ[(SQLite WAL<br/>BEGIN IMMEDIATE)]
```

## Quick Start (Zero-Setup SQLite Mode)

```bash
cp .env.example .env
npm install
npm test
npm start
```

The API listens on `http://localhost:3000`.

## Running with PostgreSQL 16 (Docker)

```bash
docker compose up -d
DB_CLIENT=postgres DATABASE_URL=postgresql://payflow:payflow_dev@localhost:5432/payflow npm start
```

## API Endpoints

| Method | Endpoint | Auth / Guard | Description |
|--------|----------|--------------|-------------|
| `GET` | `/health` | Public | Service health & active DB dialect |
| `POST` | `/api/v1/auth/register` | Auth Rate Limit | Create user + initial wallet atomically |
| `POST` | `/api/v1/auth/login` | Auth Rate Limit | Authenticate and receive JWT |
| `GET` | `/api/v1/wallets` | JWT | List authenticated user's wallets |
| `POST` | `/api/v1/wallets` | JWT | Create additional wallet (e.g. `USD`) |
| `GET` | `/api/v1/wallets/:walletId` | JWT + Ownership | Get wallet details & balance |
| `POST` | `/api/v1/wallets/:walletId/deposit` | JWT + Ownership + Transfer RL | Deposit funds (`Idempotency-Key` supported) |
| `POST` | `/api/v1/wallets/:walletId/withdraw` | JWT + Ownership + Transfer RL | Withdraw funds (`Idempotency-Key` supported) |
| `POST` | `/api/v1/transfers` | JWT + Ownership + Transfer RL | ACID peer-to-peer transfer |
| `GET` | `/api/v1/wallets/:walletId/ledger` | JWT + Ownership | Paginated append-only ledger entries |
| `GET` | `/api/v1/transactions/:transactionId` | JWT + Party/Admin | Transaction & double-entry legs |
| `GET` | `/api/v1/admin/audit` | JWT + `admin` Role | Verify global zero-sum ledger invariant |

## Postman Integration Suite

Import both files from `postman/`:
1. `postman/PayFlow_API.postman_collection.json`
2. `postman/PayFlow_Local.postman_environment.json`

Run the collection in order to verify health, registration, funding, transfer, idempotent replay, overdraft rejection, ownership guard enforcement, ledger history, and transaction inspection.
