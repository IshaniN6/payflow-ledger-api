const jwt = require('jsonwebtoken');
const { AppError } = require('../utils/errors');

function createRouteGuards(jwtSecret, repository) {
  function requireAuth(req, _res, next) {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Bearer Authorization header.'));
    }

    try {
      const payload = jwt.verify(token, jwtSecret);
      req.user = { id: payload.sub, email: payload.email, role: payload.role };
      return next();
    } catch {
      return next(new AppError(401, 'INVALID_TOKEN', 'Access token is invalid or expired.'));
    }
  }

  function requireRole(...allowedRoles) {
    return (req, _res, next) => {
      if (!req.user) {
        return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required.'));
      }
      if (!allowedRoles.includes(req.user.role)) {
        return next(new AppError(403, 'FORBIDDEN', 'Insufficient role permissions for this resource.'));
      }
      return next();
    };
  }

  function requireWalletOwnership(paramName = 'walletId') {
    return async (req, _res, next) => {
      try {
        const walletId = req.params[paramName] || req.body?.sourceWalletId;
        if (!walletId) {
          return next(new AppError(400, 'MISSING_WALLET_ID', 'Wallet ID is required.'));
        }
        const wallet = await repository.getWalletById(walletId);
        if (!wallet) {
          return next(new AppError(404, 'WALLET_NOT_FOUND', 'Wallet not found.'));
        }
        if (req.user.role !== 'admin' && wallet.userId !== req.user.id) {
          return next(new AppError(403, 'WALLET_ACCESS_DENIED', 'You do not have permission to access this wallet.'));
        }
        req.wallet = wallet;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  function parseOptionalIdempotencyKey(req, _res, next) {
    const key = req.headers['idempotency-key'];
    if (key !== undefined) {
      const trimmed = String(key).trim();
      if (!trimmed || trimmed.length > 128) {
        return next(new AppError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 1-128 characters.'));
      }
      req.idempotencyKey = trimmed;
    }
    return next();
  }

  function requireIdempotencyKey(req, _res, next) {
    const key = String(req.headers['idempotency-key'] || '').trim();
    if (!key || key.length > 128) {
      return next(new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'A valid Idempotency-Key header (1-128 chars) is required.'));
    }
    req.idempotencyKey = key;
    return next();
  }

  return {
    requireAuth,
    requireRole,
    requireWalletOwnership,
    parseOptionalIdempotencyKey,
    requireIdempotencyKey,
  };
}

module.exports = { createRouteGuards };
