import {
  Account,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  WebAuth,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { ApiError, keypairSigner, SecurityError, ValidationError } from '../../src/index.js';
import {
  type FakeServer,
  HOME_DOMAIN,
  json,
  PASSPHRASE,
  randomBytes,
} from './helpers/fake-server.js';
import { createTestClient } from './helpers/sdk.js';

const DOMAIN = 'wallet.example.com';

/** A SEP-43 wallet for a key, recording the address it is asked to sign as each time. */
function wallet(key = Keypair.random()) {
  const inner = keypairSigner(key, 'testnet');
  const askedFor: (string | undefined)[] = [];
  return {
    key,
    askedFor,
    signTransaction: (xdr: string, opts?: { networkPassphrase?: string; address?: string }) => {
      askedFor.push(opts?.address);
      return inner.signTransaction(xdr, opts);
    },
  };
}

/**
 * A challenge for an account, signed by the server's key, with the given
 * client_domain operations.
 */
function challengeWith(
  server: FakeServer,
  account: string,
  clientDomainOperations: readonly { domain: string; source: string }[],
): Response {
  const now = Math.floor(Date.now() / 1000);
  const builder = new TransactionBuilder(new Account(server.serverKey.publicKey(), '-1'), {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE,
    timebounds: { minTime: now, maxTime: now + 300 },
  })
    .addOperation(
      Operation.manageData({
        name: `${HOME_DOMAIN} auth`,
        value: btoa(String.fromCharCode(...randomBytes(48))),
        source: account,
      }),
    )
    .addOperation(
      Operation.manageData({
        name: 'web_auth_domain',
        value: 'testnet-api.stellar-key-recovery.com',
        source: server.serverKey.publicKey(),
      }),
    );
  for (const { domain, source } of clientDomainOperations) {
    builder.addOperation(Operation.manageData({ name: 'client_domain', value: domain, source }));
  }
  const tx = builder.build();
  tx.sign(server.serverKey);
  return json(200, { transaction: tx.toXdr(), network_passphrase: PASSPHRASE });
}

describe('loginWithSep10', () => {
  it('logs in with a Keypair, and reuses the session', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const session = await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    expect(session).toMatchObject({ kind: 'sep10', subject: owner.publicKey() });
    expect(session.expiresAt).toBeGreaterThan(Date.now());

    const again = await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    expect(again).toEqual(session);
    expect(server.requestsTo('GET', '/v1/auth/sep10')).toHaveLength(1);
    expect(await skr.auth.getSession('sep10', owner.publicKey())).toEqual(session);

    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner, reuse: false });
    expect(server.requestsTo('GET', '/v1/auth/sep10')).toHaveLength(2);
  });

  it('logs in with a SEP-43 wallet signer', async () => {
    const { skr } = createTestClient();
    const owner = Keypair.random();
    const wallet = keypairSigner(owner, 'testnet');
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: wallet }),
    ).resolves.toMatchObject({
      subject: owner.publicKey(),
    });
  });

  it('logs in a multisig account with several signers', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const cosigner = Keypair.random();
    server.createAccount(owner.publicKey(), {
      thresholds: { low: 2, medium: 2, high: 2 },
      signers: { [cosigner.publicKey()]: 1 },
    });
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      reason: 'threshold_not_met',
    });
    await expect(
      skr.auth.loginWithSep10({
        account: owner.publicKey(),
        signer: [owner, cosigner],
        reuse: false,
      }),
    ).resolves.toMatchObject({ kind: 'sep10' });
  });

  it('refuses a challenge not signed by the server key', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    server.overrides.set('GET /v1/auth/sep10', () =>
      json(200, {
        transaction: WebAuth.buildChallengeTx(
          Keypair.random(),
          owner.publicKey(),
          HOME_DOMAIN,
          300,
          PASSPHRASE,
          'testnet-api.stellar-key-recovery.com',
        ),
        network_passphrase: PASSPHRASE,
      }),
    );
    const error = await skr.auth
      .loginWithSep10({ account: owner.publicKey(), signer: owner })
      .catch((e) => e);
    expect(error).toBeInstanceOf(SecurityError);
    expect(error.code).toBe('invalid_challenge');
    expect(server.requestsTo('POST', '/v1/auth/sep10')).toHaveLength(0);
  });

  it('refuses a challenge for another account or network', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    server.overrides.set('GET /v1/auth/sep10', () =>
      json(200, {
        transaction: WebAuth.buildChallengeTx(
          server.serverKey,
          Keypair.random().publicKey(),
          HOME_DOMAIN,
          300,
          PASSPHRASE,
          'testnet-api.stellar-key-recovery.com',
        ),
        network_passphrase: PASSPHRASE,
      }),
    );
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner }),
    ).rejects.toMatchObject({
      code: 'invalid_challenge',
    });
    server.overrides.set('GET /v1/auth/sep10', () =>
      json(200, { transaction: 'x', network_passphrase: 'Other' }),
    );
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner }),
    ).rejects.toMatchObject({
      code: 'network_mismatch',
    });
  });

  it('refuses a wallet that signs a different transaction', async () => {
    const { skr } = createTestClient();
    const owner = Keypair.random();
    const malicious = async () => {
      const tx = new TransactionBuilder(new Account(owner.publicKey(), '1'), {
        fee: '100',
        networkPassphrase: PASSPHRASE,
      })
        .addOperation(Operation.setOptions({ masterWeight: 0 }))
        .setTimeout(30)
        .build();
      tx.sign(owner);
      return { signedTxXdr: tx.toXdr() };
    };
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: malicious }),
    ).rejects.toMatchObject({
      name: 'SecurityError',
      code: 'signer_modified_transaction',
    });
  });

  it('reports a wallet that refuses to sign', async () => {
    const { skr } = createTestClient();
    const owner = Keypair.random();
    const refusing = async () => ({ signedTxXdr: '', error: { message: 'User declined' } });
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: refusing }),
    ).rejects.toMatchObject({
      code: 'signing_failed',
      message: expect.stringContaining('User declined'),
    });
  });

  it('validates its input', async () => {
    const { skr } = createTestClient();
    await expect(
      skr.auth.loginWithSep10({ account: 'nope', signer: Keypair.random() }),
    ).rejects.toBeInstanceOf(ValidationError);
    const owner = Keypair.random();
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner, memo: 'abc' }),
    ).rejects.toMatchObject({ code: 'invalid_memo' });
  });

  it.each([
    '007',
    '00',
    '',
    ' 1',
    '-1',
    '1.5',
    '1e3',
    '18446744073709551616',
    '99999999999999999999',
    '123456789012345678901',
  ])(
    'refuses the memo %j, which is not a canonical ID memo, before asking for a challenge',
    async (memo) => {
      const { server, skr } = createTestClient();
      const owner = Keypair.random();
      await expect(
        skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner, memo }),
      ).rejects.toMatchObject({ name: 'ValidationError', code: 'invalid_memo', field: 'memo' });
      expect(server.requests).toHaveLength(0);
    },
  );

  it.each(['0', '7', '18446744073709551615'])('logs in with the ID memo %s', async (memo) => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner, memo }),
    ).resolves.toMatchObject({ kind: 'sep10', subject: `${owner.publicKey()}:${memo}` });
    const challenge = server.requestsTo('GET', '/v1/auth/sep10')[0];
    expect(new URL(challenge?.url ?? '').searchParams.get('memo')).toBe(memo);
  });

  it('surfaces the reason the server refused the challenge', async () => {
    const { server, skr } = createTestClient();
    server.overrides.set('POST /v1/auth/sep10', () =>
      json(
        400,
        { error: 'challenge expired', reason: 'challenge_expired' },
        { 'X-Trace-Id': 'f'.repeat(32) },
      ),
    );
    const owner = Keypair.random();
    const error = await skr.auth
      .loginWithSep10({ account: owner.publicKey(), signer: owner })
      .catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ reason: 'challenge_expired', traceId: 'f'.repeat(32) });
  });
});

describe('loginWithSep10 with a client domain', () => {
  it('signs as the client domain when the server verifies it, loading its key once', async () => {
    const domain = wallet();
    const { server, skr } = createTestClient({
      clientDomain: { domain: DOMAIN, signTransaction: domain.signTransaction },
    });
    server.verifiedClientDomains.set(DOMAIN, domain.key.publicKey());
    server.stellarTomls.set(DOMAIN, `SIGNING_KEY="${domain.key.publicKey()}"\n`);
    const owner = Keypair.random();

    // The server refuses the challenge unless the domain's key signed it.
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner }),
    ).resolves.toMatchObject({ kind: 'sep10' });
    expect(domain.askedFor).toEqual([domain.key.publicKey()]);
    const challenge = server.requestsTo('GET', '/v1/auth/sep10')[0];
    expect(new URL(challenge?.url ?? '').searchParams.get('client_domain')).toBe(DOMAIN);

    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner, reuse: false });
    expect(domain.askedFor).toHaveLength(2);
    const tomls = server.requests.filter((r) => new URL(r.url).host === DOMAIN);
    expect(tomls).toHaveLength(1);
  });

  it("uses a pinned key without loading the domain's stellar.toml", async () => {
    const domain = wallet();
    const { server, skr } = createTestClient({
      clientDomain: {
        domain: DOMAIN,
        signingKey: domain.key.publicKey(),
        signTransaction: domain.signTransaction,
      },
    });
    server.verifiedClientDomains.set(DOMAIN, domain.key.publicKey());
    const owner = Keypair.random();
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner }),
    ).resolves.toMatchObject({ kind: 'sep10' });
    expect(domain.askedFor).toEqual([domain.key.publicKey()]);
    expect(server.requests.filter((r) => new URL(r.url).host === DOMAIN)).toHaveLength(0);
  });

  it('logs in without signing as the domain when the server ignores it', async () => {
    const domain = wallet();
    const { server, skr } = createTestClient({
      clientDomain: { domain: DOMAIN, signTransaction: domain.signTransaction },
    });
    server.stellarTomls.set(DOMAIN, `SIGNING_KEY="${domain.key.publicKey()}"\n`);
    const owner = Keypair.random();
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner }),
    ).resolves.toMatchObject({ kind: 'sep10' });
    expect(domain.askedFor).toEqual([]);
  });

  it.each([
    [
      "is for another account than the domain's",
      (_domainKey: string) => [{ domain: DOMAIN, source: Keypair.random().publicKey() }],
      /client_domain operation is for G[A-Z0-9]{55}, not the client domain's account/,
    ],
    [
      'names another domain',
      (domainKey: string) => [{ domain: 'other.example.com', source: domainKey }],
      /client_domain operation names "other.example.com", not "wallet.example.com"/,
    ],
    [
      'comes twice',
      (domainKey: string) => [
        { domain: DOMAIN, source: domainKey },
        { domain: DOMAIN, source: domainKey },
      ],
      /more than one client_domain operation/,
    ],
  ])(
    'refuses a client_domain operation that %s, before anything signs',
    async (_name, operations, message) => {
      const domain = wallet();
      const owner = wallet();
      const { server, skr } = createTestClient({
        clientDomain: { domain: DOMAIN, signTransaction: domain.signTransaction },
      });
      server.stellarTomls.set(DOMAIN, `SIGNING_KEY="${domain.key.publicKey()}"\n`);
      server.overrides.set('GET /v1/auth/sep10', () =>
        challengeWith(server, owner.key.publicKey(), operations(domain.key.publicKey())),
      );
      await expect(
        skr.auth.loginWithSep10({ account: owner.key.publicKey(), signer: owner }),
      ).rejects.toMatchObject({
        name: 'SecurityError',
        code: 'invalid_challenge',
        message: expect.stringMatching(message),
      });
      expect(owner.askedFor).toEqual([]);
      expect(domain.askedFor).toEqual([]);
      expect(server.requestsTo('POST', '/v1/auth/sep10')).toHaveLength(0);
    },
  );

  it('refuses a client_domain operation when no client domain was asked for', async () => {
    const { server, skr } = createTestClient();
    const owner = wallet();
    server.overrides.set('GET /v1/auth/sep10', () =>
      challengeWith(server, owner.key.publicKey(), [
        { domain: DOMAIN, source: Keypair.random().publicKey() },
      ]),
    );
    await expect(
      skr.auth.loginWithSep10({ account: owner.key.publicKey(), signer: owner }),
    ).rejects.toMatchObject({
      code: 'invalid_challenge',
      message: expect.stringContaining('verifies a client domain, but none was asked for'),
    });
    expect(owner.askedFor).toEqual([]);
  });

  it('accepts a challenge built for the client domain the way the server builds it', async () => {
    const domain = wallet();
    const owner = wallet();
    const { server, skr } = createTestClient({
      clientDomain: { domain: DOMAIN, signTransaction: domain.signTransaction },
    });
    server.verifiedClientDomains.set(DOMAIN, domain.key.publicKey());
    server.stellarTomls.set(DOMAIN, `SIGNING_KEY="${domain.key.publicKey()}"\n`);
    await expect(
      skr.auth.loginWithSep10({ account: owner.key.publicKey(), signer: owner }),
    ).resolves.toMatchObject({ kind: 'sep10' });
    expect(owner.askedFor).toEqual([owner.key.publicKey()]);
    expect(domain.askedFor).toEqual([domain.key.publicKey()]);
  });

  it('needs signTransaction to sign as the client domain', async () => {
    const { server, skr } = createTestClient({
      clientDomain: { domain: DOMAIN, signAuthEntry: Keypair.random() },
    });
    const owner = Keypair.random();
    await expect(
      skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner }),
    ).rejects.toMatchObject({ name: 'ConfigurationError', code: 'invalid_config' });
    expect(server.requests).toHaveLength(0);
  });
});
