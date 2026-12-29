const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const { createLimiters } = require('./middleware/rateLimiter');
const { createRouteGuards } = require('./middleware/routeGuards');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { AppError } = require('./utils/errors');
const { toCents, normalizeCurrency } = require('./utils/money');

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function createApp({ config, repository }) {
  const app = express();
  const limiters = createLimiters(config.rateLimit);
  const guards = createRouteGuards(config.jwtSecret, repository);

  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));
  app.use(limiters.globalLimiter);

  const signToken = (user) =>
    jwt.sign({ sub: user.id, email: user.email, role: user.role }, config.jwtSecret, {
      expiresIn: config.jwtExpiresIn,
    });

  // Health probe
  app.get('/health', (_req, res) => {
    res.json({
      service: 'payflow-ledger-api',
      status: 'ok',
      dialect: repository.dialect,
      timestamp: new Date().toISOString(),
    });
  });

  // Auth routes
  app.post(
    '/api/v1/auth/register',
    limiters.authLimiter,
    asyncHandler(async (req, res) => {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const fullName = String(req.body?.fullName || '').trim();
      const password = String(req.body?.password || '');
      const currency = normalizeCurrency(req.body?.currency || 'INR');

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new AppError(400, 'INVALID_EMAIL', 'Please provide a valid email address.');
      }
      if (fullName.length < 2) {
        throw new AppError(400, 'INVALID_NAME', 'Full name must be at least 2 characters.');
      }
      if (password.length < 8) {
        throw new AppError(400, 'WEAK_PASSWORD', 'Password must be at least 8 characters long.');
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const { user, wallet } = await repository.createUserWithWallet({
        email,
        fullName,
        passwordHash,
        role: 'user',
        currency,
      });

      res.status(201).json({
        token: signToken(user),
        user,
        wallet,
      });
    })
  );

  app.post(
    '/api/v1/auth/login',
    limiters.authLimiter,
    asyncHandler(async (req, res) => {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!email || !password) {
        throw new AppError(400, 'MISSING_CREDENTIALS', 'Email and password are required.');
      }

      const user = await repository.findUserByEmail(email);
      if (!user || !user.isActive) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      }

      const matches = await bcrypt.compare(password, user.passwordHash);
      if (!matches) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      }

      res.json({
        token: signToken(user),
        user: { id: user.id, email: user.email, fullName: user.fullName, role: user.role },
      });
    })
  );

  // Wallet routes
  app.get(
    '/api/v1/wallets',
    guards.requireAuth,
    asyncHandler(async (req, res) => {
      const wallets = await repository.getWalletsByUser(req.user.id);
      res.json({ wallets });
    })
  );

  app.post(
    '/api/v1/wallets',
    guards.requireAuth,
    asyncHandler(async (req, res) => {
      const currency = normalizeCurrency(req.body?.currency || 'INR');
      const wallet = await repository.createWallet({ userId: req.user.id, currency });
      res.status(201).json({ wallet });
    })
  );

  app.get(
    '/api/v1/wallets/:walletId',
    guards.requireAuth,
    guards.requireWalletOwnership('walletId'),
    (req, res) => {
      res.json({ wallet: req.wallet });
    }
  );

  app.post(
    '/api/v1/wallets/:walletId/deposit',
    guards.requireAuth,
    limiters.transferLimiter,
    guards.requireWalletOwnership('walletId'),
    guards.parseOptionalIdempotencyKey,
    asyncHandler(async (req, res) => {
      const amountCents = toCents(req.body?.amount);
      const description = req.body?.description ? String(req.body.description).slice(0, 280) : undefined;
      const result = await repository.deposit({
        walletId: req.wallet.id,
        amountCents,
        initiatedBy: req.user.id,
        description,
        idempotencyKey: req.idempotencyKey,
      });
      if (result.replayed) res.setHeader('X-Idempotent-Replay', 'true');
      res.status(result.statusCode).json(result.body);
    })
  );

  app.post(
    '/api/v1/wallets/:walletId/withdraw',
    guards.requireAuth,
    limiters.transferLimiter,
    guards.requireWalletOwnership('walletId'),
    guards.parseOptionalIdempotencyKey,
    asyncHandler(async (req, res) => {
      const amountCents = toCents(req.body?.amount);
      const description = req.body?.description ? String(req.body.description).slice(0, 280) : undefined;
      const result = await repository.withdraw({
        walletId: req.wallet.id,
        amountCents,
        initiatedBy: req.user.id,
        description,
        idempotencyKey: req.idempotencyKey,
      });
      if (result.replayed) res.setHeader('X-Idempotent-Replay', 'true');
      res.status(result.statusCode).json(result.body);
    })
  );

  app.get(
    '/api/v1/wallets/:walletId/ledger',
    guards.requireAuth,
    guards.requireWalletOwnership('walletId'),
    asyncHandler(async (req, res) => {
      const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 200);
      const offset = Math.max(Number(req.query.offset || 0), 0);
      const data = await repository.getWalletLedger({ walletId: req.wallet.id, limit, offset });
      res.json(data);
    })
  );

  // Concurrent-safe transfer route
  app.post(
    '/api/v1/transfers',
    guards.requireAuth,
    limiters.transferLimiter,
    guards.requireWalletOwnership('sourceWalletId'),
    guards.parseOptionalIdempotencyKey,
    asyncHandler(async (req, res) => {
      const { destinationWalletId } = req.body || {};
      if (!destinationWalletId) {
        throw new AppError(400, 'MISSING_DESTINATION_WALLET', 'destinationWalletId is required.');
      }
      const amountCents = toCents(req.body?.amount);
      const description = req.body?.description ? String(req.body.description).slice(0, 280) : undefined;
      const result = await repository.transfer({
        sourceWalletId: req.wallet.id,
        destWalletId: String(destinationWalletId),
        amountCents,
        initiatedBy: req.user.id,
        description,
        idempotencyKey: req.idempotencyKey,
      });
      if (result.replayed) res.setHeader('X-Idempotent-Replay', 'true');
      res.status(result.statusCode).json(result.body);
    })
  );

  app.get(
    '/api/v1/transactions/:transactionId',
    guards.requireAuth,
    asyncHandler(async (req, res) => {
      const data = await repository.getTransactionById(req.params.transactionId);
      if (!data) {
        throw new AppError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found.');
      }
      if (req.user.role !== 'admin') {
        const [src, dst] = await Promise.all([
          repository.getWalletById(data.transaction.sourceWalletId),
          repository.getWalletById(data.transaction.destWalletId),
        ]);
        const ownsEither = (src && src.userId === req.user.id) || (dst && dst.userId === req.user.id);
        if (!ownsEither) {
          throw new AppError(403, 'FORBIDDEN', 'You do not have access to this transaction.');
        }
      }
      res.json(data);
    })
  );

  // Admin-only double-entry audit route
  app.get(
    '/api/v1/admin/audit',
    guards.requireAuth,
    guards.requireRole('admin'),
    asyncHandler(async (_req, res) => {
      const audit = await repository.runAudit();
      res.json({ audit });
    })
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
