const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const { SqliteRepository } = require('../src/db/sqliteRepository');
const { createApp } = require('../src/app');

async function startTestServer(rateLimitOverrides = {}) {
  const repository = new SqliteRepository(':memory:');
  await repository.init();

  const config = {
    jwtSecret: 'test-secret-key',
    jwtExpiresIn: '1h',
    rateLimit: {
      windowMs: 60_000,
      maxRequests: 500,
      authMax: 100,
      transferMax: 200,
      ...rateLimitOverrides,
    },
  };

  const app = createApp({ config, repository });
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    baseUrl,
    repository,
    close: () =>
      new Promise((resolve) => {
        server.close(async () => {
          await repository.close();
          resolve();
        });
      }),
  };
}

async function jsonReq(baseUrl, path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, headers: res.headers, data };
}

test('PayFlow prevents double-spending under 20 concurrent transfers and preserves double-entry invariant', async () => {
  const ctx = await startTestServer();
  try {
    const aliceReg = await jsonReq(ctx.baseUrl, '/api/v1/auth/register', {
      method: 'POST',
      body: { fullName: 'Alice Test', email: 'alice@test.dev', password: 'Password#123', currency: 'INR' },
    });
    assert.equal(aliceReg.status, 201);

    const bobReg = await jsonReq(ctx.baseUrl, '/api/v1/auth/register', {
      method: 'POST',
      body: { fullName: 'Bob Test', email: 'bob@test.dev', password: 'Password#123', currency: 'INR' },
    });
    assert.equal(bobReg.status, 201);

    // Fund Alice with 100.00 INR
    const dep = await jsonReq(ctx.baseUrl, `/api/v1/wallets/${aliceReg.data.wallet.id}/deposit`, {
      method: 'POST',
      token: aliceReg.data.token,
      body: { amount: '100.00', description: 'Opening deposit' },
    });
    assert.equal(dep.status, 201);
    assert.equal(dep.data.destinationWallet.balance, '100.00');

    // Fire 20 simultaneous transfers of 25.00 INR each (500.00 total attempted against 100.00 balance)
    const burst = Array.from({ length: 20 }, (_, i) =>
      jsonReq(ctx.baseUrl, '/api/v1/transfers', {
        method: 'POST',
        token: aliceReg.data.token,
        body: {
          sourceWalletId: aliceReg.data.wallet.id,
          destinationWalletId: bobReg.data.wallet.id,
          amount: '25.00',
          description: `Concurrent attempt #${i + 1}`,
        },
      })
    );

    const results = await Promise.all(burst);
    const succeeded = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 422 && r.data.error.code === 'INSUFFICIENT_FUNDS');

    assert.equal(succeeded.length, 4, `Expected exactly 4 transfers to succeed, got ${succeeded.length}`);
    assert.equal(rejected.length, 16, `Expected exactly 16 insufficient-funds rejections, got ${rejected.length}`);

    const aliceAfter = await jsonReq(ctx.baseUrl, `/api/v1/wallets/${aliceReg.data.wallet.id}`, {
      token: aliceReg.data.token,
    });
    const bobAfter = await jsonReq(ctx.baseUrl, `/api/v1/wallets/${bobReg.data.wallet.id}`, {
      token: bobReg.data.token,
    });

    assert.equal(aliceAfter.data.wallet.balance, '0.00');
    assert.equal(bobAfter.data.wallet.balance, '100.00');

    const audit = await ctx.repository.runAudit();
    assert.equal(audit.balanced, true);
    assert.equal(audit.netLedgerSumCents, 0);
    assert.equal(audit.negativeBalanceUserWallets, 0);
    assert.equal(audit.walletBalanceMismatches, 0);
  } finally {
    await ctx.close();
  }
});

test('PayFlow enforces idempotency replay and route guards (auth, ownership, RBAC)', async () => {
  const ctx = await startTestServer();
  try {
    // Missing token rejected
    const unauth = await jsonReq(ctx.baseUrl, '/api/v1/wallets');
    assert.equal(unauth.status, 401);

    const alice = await jsonReq(ctx.baseUrl, '/api/v1/auth/register', {
      method: 'POST',
      body: { fullName: 'Alice Guard', email: 'ag@test.dev', password: 'Password#123' },
    });
    const bob = await jsonReq(ctx.baseUrl, '/api/v1/auth/register', {
      method: 'POST',
      body: { fullName: 'Bob Guard', email: 'bg@test.dev', password: 'Password#123' },
    });

    // Cross-wallet ownership guard blocks Bob reading Alice's wallet
    const forbidden = await jsonReq(ctx.baseUrl, `/api/v1/wallets/${alice.data.wallet.id}`, {
      token: bob.data.token,
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.data.error.code, 'WALLET_ACCESS_DENIED');

    // Non-admin blocked from audit endpoint
    const nonAdminAudit = await jsonReq(ctx.baseUrl, '/api/v1/admin/audit', { token: alice.data.token });
    assert.equal(nonAdminAudit.status, 403);

    // Seed admin and verify audit works
    const adminHash = await bcrypt.hash('AdminPass#123', 10);
    await ctx.repository.createUserWithWallet({
      email: 'admin@test.dev',
      fullName: 'PayFlow Admin',
      passwordHash: adminHash,
      role: 'admin',
    });
    const adminLogin = await jsonReq(ctx.baseUrl, '/api/v1/auth/login', {
      method: 'POST',
      body: { email: 'admin@test.dev', password: 'AdminPass#123' },
    });
    assert.equal(adminLogin.status, 200);
    const adminAudit = await jsonReq(ctx.baseUrl, '/api/v1/admin/audit', { token: adminLogin.data.token });
    assert.equal(adminAudit.status, 200);
    assert.equal(adminAudit.data.audit.balanced, true);

    // Deposit + idempotent transfer replay
    await jsonReq(ctx.baseUrl, `/api/v1/wallets/${alice.data.wallet.id}/deposit`, {
      method: 'POST',
      token: alice.data.token,
      body: { amount: '500.00' },
    });

    const first = await jsonReq(ctx.baseUrl, '/api/v1/transfers', {
      method: 'POST',
      token: alice.data.token,
      headers: { 'Idempotency-Key': 'idem-key-123' },
      body: {
        sourceWalletId: alice.data.wallet.id,
        destinationWalletId: bob.data.wallet.id,
        amount: '150.00',
      },
    });
    const replay = await jsonReq(ctx.baseUrl, '/api/v1/transfers', {
      method: 'POST',
      token: alice.data.token,
      headers: { 'Idempotency-Key': 'idem-key-123' },
      body: {
        sourceWalletId: alice.data.wallet.id,
        destinationWalletId: bob.data.wallet.id,
        amount: '150.00',
      },
    });

    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('x-idempotent-replay'), 'true');
    assert.equal(replay.data.transaction.id, first.data.transaction.id);
    assert.equal(replay.data.sourceWallet.balance, '350.00');

    const ledger = await jsonReq(ctx.baseUrl, `/api/v1/wallets/${alice.data.wallet.id}/ledger`, {
      token: alice.data.token,
    });
    assert.equal(ledger.status, 200);
    assert.equal(ledger.data.total, 2);
  } finally {
    await ctx.close();
  }
});

test('PayFlow enforces express-rate-limit under burst traffic', async () => {
  const ctx = await startTestServer({ maxRequests: 5 });
  try {
    const statuses = [];
    for (let i = 0; i < 7; i++) {
      const res = await jsonReq(ctx.baseUrl, '/health');
      statuses.push(res.status);
    }
    assert.equal(statuses.slice(0, 5).every((s) => s === 200), true);
    assert.equal(statuses[5], 429);
    assert.equal(statuses[6], 429);
  } finally {
    await ctx.close();
  }
});

test('PayFlow handles bidirectional concurrent transfers without deadlock', async () => {
  const ctx = await startTestServer();
  try {
    const a = await jsonReq(ctx.baseUrl, '/api/v1/auth/register', {
      method: 'POST',
      body: { fullName: 'User A', email: 'a@test.dev', password: 'Password#123' },
    });
    const b = await jsonReq(ctx.baseUrl, '/api/v1/auth/register', {
      method: 'POST',
      body: { fullName: 'User B', email: 'b@test.dev', password: 'Password#123' },
    });

    await jsonReq(ctx.baseUrl, `/api/v1/wallets/${a.data.wallet.id}/deposit`, {
      method: 'POST',
      token: a.data.token,
      body: { amount: '500.00' },
    });
    await jsonReq(ctx.baseUrl, `/api/v1/wallets/${b.data.wallet.id}/deposit`, {
      method: 'POST',
      token: b.data.token,
      body: { amount: '500.00' },
    });

    const ops = [];
    for (let i = 0; i < 10; i++) {
      ops.push(
        jsonReq(ctx.baseUrl, '/api/v1/transfers', {
          method: 'POST',
          token: a.data.token,
          body: { sourceWalletId: a.data.wallet.id, destinationWalletId: b.data.wallet.id, amount: '10.00' },
        })
      );
      ops.push(
        jsonReq(ctx.baseUrl, '/api/v1/transfers', {
          method: 'POST',
          token: b.data.token,
          body: { sourceWalletId: b.data.wallet.id, destinationWalletId: a.data.wallet.id, amount: '10.00' },
        })
      );
    }

    const res = await Promise.all(ops);
    assert.equal(res.every((r) => r.status === 201), true);

    const aFinal = await jsonReq(ctx.baseUrl, `/api/v1/wallets/${a.data.wallet.id}`, { token: a.data.token });
    const bFinal = await jsonReq(ctx.baseUrl, `/api/v1/wallets/${b.data.wallet.id}`, { token: b.data.token });
    assert.equal(aFinal.data.wallet.balance, '500.00');
    assert.equal(bFinal.data.wallet.balance, '500.00');

    const audit = await ctx.repository.runAudit();
    assert.equal(audit.balanced, true);
  } finally {
    await ctx.close();
  }
});
