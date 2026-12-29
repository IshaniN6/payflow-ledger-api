-- System treasury wallet for external deposits/withdrawals (double-entry counterparty)
INSERT INTO wallets (account_code, currency, balance_cents, is_system, status)
VALUES ('SYS-TREASURY-INR', 'INR', 0, TRUE, 'active')
ON CONFLICT (account_code) DO NOTHING;

INSERT INTO wallets (account_code, currency, balance_cents, is_system, status)
VALUES ('SYS-TREASURY-USD', 'USD', 0, TRUE, 'active')
ON CONFLICT (account_code) DO NOTHING;
