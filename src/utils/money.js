const { AppError } = require('./errors');

/**
 * Convert a decimal amount (number or numeric string, e.g. "25.50") to exact integer cents.
 * Avoids floating-point rounding bugs in financial ledgers.
 */
function toCents(rawAmount) {
  if (rawAmount === undefined || rawAmount === null || rawAmount === '') {
    throw new AppError(400, 'INVALID_AMOUNT', 'Amount is required.');
  }

  const normalized = typeof rawAmount === 'number' ? rawAmount.toFixed(2) : String(rawAmount).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
    throw new AppError(400, 'INVALID_AMOUNT', 'Amount must be a positive decimal with up to 2 decimal places.');
  }

  const [whole, frac = ''] = normalized.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new AppError(400, 'INVALID_AMOUNT', 'Amount must be greater than zero.');
  }
  return cents;
}

function formatCents(cents) {
  return (Number(cents) / 100).toFixed(2);
}

function normalizeCurrency(raw) {
  const code = String(raw || 'INR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new AppError(400, 'INVALID_CURRENCY', 'Currency must be a 3-letter ISO code (e.g. INR, USD).');
  }
  return code;
}

module.exports = { toCents, formatCents, normalizeCurrency };
