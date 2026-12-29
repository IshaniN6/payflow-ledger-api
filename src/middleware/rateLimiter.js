const rateLimit = require('express-rate-limit');

function createLimiters(rateLimitConfig) {
  const buildHandler = (scope) => (_req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: `Too many ${scope} requests. Please retry after the rate-limit window resets.`,
      },
    });
  };

  const globalLimiter = rateLimit({
    windowMs: rateLimitConfig.windowMs,
    max: rateLimitConfig.maxRequests,
    standardHeaders: true,
    legacyHeaders: false,
    handler: buildHandler('API'),
  });

  const authLimiter = rateLimit({
    windowMs: rateLimitConfig.windowMs,
    max: rateLimitConfig.authMax,
    standardHeaders: true,
    legacyHeaders: false,
    handler: buildHandler('authentication'),
  });

  const transferLimiter = rateLimit({
    windowMs: rateLimitConfig.windowMs,
    max: rateLimitConfig.transferMax,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user ? `user:${req.user.id}` : req.ip),
    handler: buildHandler('transfer'),
  });

  return { globalLimiter, authLimiter, transferLimiter };
}

module.exports = { createLimiters };
