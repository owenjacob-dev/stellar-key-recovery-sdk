import { Keypair, type Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  keypairSigner,
  type PaymentSchemeFactory,
  RecoveryError,
  type RequestCodeOptions,
  type Session,
  type SignTransactionFunction,
  StellarKeyRecovery,
  ValidationError,
  type VerifyCodeOptions,
} from '../../src/index.js';
import { type FakeServer, json, PASSPHRASE } from './helpers/fake-server.js';
import { createTestClient } from './helpers/sdk.js';

const fakeScheme: PaymentSchemeFactory = (payer) => ({
  scheme: 'exact',
  createPaymentPayload: async (x402Version) => ({
    x402Version,
    payload: { transaction: `paid-by-${payer.address}` },
  }),
});

/** A second device: same server, no stored sessions. */
function newDevice(server: FakeServer): StellarKeyRecovery {
  return new StellarKeyRecovery({
    network: 'testnet',
    fetch: server.fetch,
    paymentScheme: fakeScheme,
  });
}

async function proveEmail(
  target: {
    requestCode(options: RequestCodeOptions): Promise<string>;
    verifyCode(options: VerifyCodeOptions): Promise<Session>;
  },
  server: FakeServer,
  email: string,
) {
  await target.requestCode({ type: 'email', value: email });
  return target.verifyCode({
    type: 'email',
    value: email,
    code: server.sentCodes.get(email) ?? '',
  });
}

describe('setting up and recovering an account', () => {
  it('protects an account with an email address, then recovers it on a new device', async () => {
    const { server, skr } = createTestClient({ paymentScheme: fakeScheme });
    const owner = Keypair.random();
    server.createAccount(owner.publicKey());
    const email = 'person@example.com';

    // Setup, on the wallet that holds the key.
    const setup = skr.setup({
      account: owner.publicKey(),
      signer: keypairSigner(owner, 'testnet'),
    });
    const purchase = await setup.buyCodes({ type: 'email', value: email, quantity: 3 });
    expect(purchase.quantity).toBe(3);
    await proveEmail(setup, server, email);
    const registration = await setup.register({
      identities: [{ role: 'owner', authMethods: [{ type: 'email', value: email }] }],
    });
    const signingKey = registration.signers[0]?.key as string;

    const added = await setup.addServerSigner();
    expect(added.signingKey).toBe(signingKey);
    expect(added.submitted?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(added.analysis).toMatchObject({ ownerCanReachHigh: true, singleServerCanRecover: true });
    expect(server.ledger.get(owner.publicKey())?.signers.get(signingKey)).toBe(1);
    // Nothing to do the second time.
    expect((await setup.addServerSigner()).submitted).toBeUndefined();

    // Recovery, on a new device, after the key is lost.
    const device = newDevice(server);
    const recovery = device.recovery();
    await proveEmail(recovery, server, email);
    const found = await recovery.findAccounts();
    expect(found.map(({ account }) => account.address)).toEqual([owner.publicKey()]);
    expect(found[0]?.account.signers).toEqual([{ key: signingKey }]);

    const newKey = Keypair.random();
    const result = await recovery.recover({
      account: owner.publicKey(),
      newSigner: newKey.publicKey(),
      removeSigners: [owner.publicKey()],
    });
    expect(result).toMatchObject({ status: 'submitted', signedWeight: 1, requiredWeight: 1 });
    expect(result.serverSignatures.map((s) => s.signingAddress)).toEqual([signingKey]);
    const ledger = server.ledger.get(owner.publicKey());
    expect(ledger?.signers.get(newKey.publicKey())).toBe(1);
    expect(ledger?.signers.get(owner.publicKey())).toBe(0);

    // The new key controls the account: it can log in as it.
    await expect(
      device.auth.loginWithSep10({ account: owner.publicKey(), signer: newKey }),
    ).resolves.toMatchObject({
      kind: 'sep10',
    });
  });

  it('recovers with a SEP-10 identity, under raised thresholds', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const friend = Keypair.random();
    server.createAccount(owner.publicKey());
    const setup = skr.setup({ account: owner.publicKey(), signer: owner });
    await setup.register({
      identities: [
        { role: 'friend', authMethods: [{ type: 'stellar_address', value: friend.publicKey() }] },
      ],
    });
    const added = await setup.addServerSigner({
      masterWeight: 10,
      thresholds: { low: 10, medium: 10, high: 10 },
    });
    expect(server.ledger.get(owner.publicKey())).toMatchObject({
      thresholds: { low: 10, medium: 10, high: 10 },
    });
    expect(server.ledger.get(owner.publicKey())?.signers.get(added.signingKey)).toBe(10);

    const recovery = newDevice(server).recovery();
    await recovery.loginWithSep10({ account: friend.publicKey(), signer: friend });
    const newKey = Keypair.random();
    const result = await recovery.recover({
      account: owner.publicKey(),
      newSigner: newKey.publicKey(),
    });
    expect(result).toMatchObject({ status: 'submitted', signedWeight: 10, requiredWeight: 10 });
    expect(server.ledger.get(owner.publicKey())?.signers.get(newKey.publicKey())).toBe(10);
  });

  it('returns an incomplete recovery when the server alone cannot reach the threshold', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const cosigner = Keypair.random();
    const email = 'person@example.com';
    server.createAccount(owner.publicKey(), {
      thresholds: { low: 10, medium: 10, high: 10 },
      signers: { [owner.publicKey()]: 10, [cosigner.publicKey()]: 5 },
    });
    server.paidCodes.set(email, 2);
    const setup = skr.setup({ account: owner.publicKey(), signer: owner });
    await proveEmail(setup, server, email);
    await setup.register({ identities: [{ authMethods: [{ type: 'email', value: email }] }] });
    await setup.addServerSigner({ weight: 5, otherRecoverySigners: [cosigner.publicKey()] });

    const recovery = newDevice(server).recovery();
    await proveEmail(recovery, server, email);
    const newKey = Keypair.random().publicKey();
    const incomplete = await recovery.recover({ account: owner.publicKey(), newSigner: newKey });
    expect(incomplete).toMatchObject({ status: 'incomplete', signedWeight: 5, requiredWeight: 10 });
    expect(server.requestsTo('POST', '/transactions')).toHaveLength(1);

    const signed = await recovery.recover({
      account: owner.publicKey(),
      newSigner: newKey,
      additionalSigners: [cosigner],
      submit: false,
    });
    expect(signed).toMatchObject({ status: 'signed', signedWeight: 10 });
    const done = await recovery.recover({
      account: owner.publicKey(),
      newSigner: newKey,
      additionalSigners: cosigner,
    });
    expect(done.status).toBe('submitted');
  });

  it('explains why an account cannot be recovered', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const friend = Keypair.random();
    server.createAccount(owner.publicKey());
    const recovery = skr.recovery();
    await expect(recovery.findAccounts()).rejects.toMatchObject({ code: 'no_identity' });

    await recovery.loginWithSep10({ account: friend.publicKey(), signer: friend });
    await expect(
      recovery.recover({ account: owner.publicKey(), newSigner: Keypair.random().publicKey() }),
    ).rejects.toMatchObject({ name: 'RecoveryError', code: 'no_access' });

    // Registered, but the server's key was never added as a signer.
    await skr.setup({ account: owner.publicKey(), signer: owner }).register({
      identities: [{ authMethods: [{ type: 'stellar_address', value: friend.publicKey() }] }],
    });
    const error = await recovery
      .recover({ account: owner.publicKey(), newSigner: Keypair.random().publicKey() })
      .catch((e) => e);
    expect(error).toBeInstanceOf(RecoveryError);
    expect(error.code).toBe('server_not_signer');
  });

  it('reports sessions the server no longer accepts', async () => {
    const { server, skr } = createTestClient();
    const recovery = skr.recovery();
    recovery.useSession({
      token: 'revoked',
      kind: 'email',
      subject: 'person@example.com',
      expiresAt: undefined,
    });
    server.overrides.set('GET /v1/accounts', () => json(401, { error: 'unauthorized' }));
    await expect(recovery.findAccounts()).rejects.toMatchObject({ code: 'session_expired' });
    expect(recovery.sessions).toEqual([]);
    await expect(recovery.findAccounts()).rejects.toMatchObject({ code: 'no_identity' });
  });

  it('needs a payer to buy codes when the signer cannot pay', async () => {
    const { skr } = createTestClient();
    const owner = Keypair.random();
    const setup = skr.setup({ account: owner.publicKey(), signer: owner });
    await expect(setup.buyCodes({ type: 'email', value: 'person@example.com' })).rejects.toThrow(
      ValidationError,
    );
  });
});

describe('turning recovery off', () => {
  it("removes the server's key from the account, then deletes the registration", async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const friend = Keypair.random().publicKey();
    server.createAccount(owner.publicKey());
    const setup = skr.setup({ account: owner.publicKey(), signer: owner });
    const registration = await setup.register({
      identities: [{ role: 'friend', authMethods: [{ type: 'stellar_address', value: friend }] }],
    });
    const signingKey = registration.signers[0]?.key as string;
    await setup.addServerSigner();
    expect(server.ledger.get(owner.publicKey())?.signers.get(signingKey)).toBe(1);

    const { deleted, submitted } = await setup.unregister();
    expect(deleted.address).toBe(owner.publicKey());
    expect(submitted?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(server.ledger.get(owner.publicKey())?.signers.has(signingKey)).toBe(false);
    expect(server.registrations.has(owner.publicKey())).toBe(false);
    // The key went before the registration.
    const order = server.requests
      .filter((r) => r.method !== 'GET')
      .map((r) => `${r.method} ${new URL(r.url).pathname}`);
    expect(order.indexOf(`DELETE /v1/accounts/${owner.publicKey()}`)).toBeGreaterThan(
      order.lastIndexOf('POST /transactions'),
    );

    await expect(setup.unregister()).rejects.toMatchObject({ name: 'ApiError', code: 'not_found' });
  });

  it("only deletes the registration when the server's key is not a signer, or the account is not on the network", async () => {
    const { server, skr } = createTestClient();
    for (const onNetwork of [true, false]) {
      const owner = Keypair.random();
      if (onNetwork) server.createAccount(owner.publicKey());
      const setup = skr.setup({ account: owner.publicKey(), signer: owner });
      await setup.register({
        identities: [
          { authMethods: [{ type: 'stellar_address', value: Keypair.random().publicKey() }] },
        ],
      });
      const transactions = server.requestsTo('POST', '/transactions').length;
      const { submitted } = await setup.unregister();
      expect(submitted).toBeUndefined();
      expect(server.requestsTo('POST', '/transactions')).toHaveLength(transactions);
      expect(server.registrations.has(owner.publicKey())).toBe(false);
    }
  });
});

/** A SEP-43 wallet holding `key`, recording the address it is asked to sign as. */
function wallet(key: Keypair, asked: (string | undefined)[] = []): SignTransactionFunction {
  return async (xdr, opts) => {
    asked.push(opts?.address);
    const transaction = TransactionBuilder.fromXdr(xdr, PASSPHRASE) as Transaction;
    transaction.sign(key);
    return { signedTxXdr: transaction.toXdr(), signerAddress: key.publicKey() };
  };
}

/** An account registered on the fake server, whose signing key is a signer at weight 1. */
function registered(server: FakeServer, options: Parameters<FakeServer['createAccount']>[1] = {}) {
  const owner = Keypair.random();
  const friend = Keypair.random();
  const signingKey = Keypair.random();
  server.createAccount(owner.publicKey(), options);
  server.registrations.set(owner.publicKey(), {
    identities: [
      {
        role: 'friend',
        auth_methods: [{ type: 'stellar_address', value: friend.publicKey() }],
      },
    ],
    signingKey,
  });
  server.ledger.get(owner.publicKey())?.signers.set(signingKey.publicKey(), 1);
  return { owner, friend, signingKey };
}

describe('collecting only the signatures the network counts', () => {
  it("asks one server when its signature is enough, though another's key is a signer too", async () => {
    const { server } = createTestClient();
    const { owner, friend, signingKey } = registered(server);
    // The server is rotating its key: the old one is still a signer, and can still sign.
    const previous = Keypair.random();
    const registration = server.registrations.get(owner.publicKey());
    if (registration) registration.previousKeys = [previous];
    server.ledger.get(owner.publicKey())?.signers.set(previous.publicKey(), 1);

    const recovery = newDevice(server).recovery();
    await recovery.loginWithSep10({ account: friend.publicKey(), signer: friend });
    const result = await recovery.recover({
      account: owner.publicKey(),
      newSigner: Keypair.random().publicKey(),
    });
    expect(result).toMatchObject({ status: 'submitted', signedWeight: 1, requiredWeight: 1 });
    expect(result.serverSignatures.map((s) => s.signingAddress)).toEqual([signingKey.publicKey()]);
    expect(result.transaction.signatures).toHaveLength(1);
    expect(server.requests.filter((r) => r.url.includes('/sign/'))).toHaveLength(1);
  });

  it('asks additional signers only for the weight the server lacks', async () => {
    const { server } = createTestClient();
    const cosigner = Keypair.random();
    const { owner, friend } = registered(server, {
      thresholds: { low: 0, medium: 0, high: 2 },
      signers: { [cosigner.publicKey()]: 1 },
    });
    const asked: (string | undefined)[] = [];
    const recovery = newDevice(server).recovery();
    await recovery.loginWithSep10({ account: friend.publicKey(), signer: friend });
    const result = await recovery.recover({
      account: owner.publicKey(),
      newSigner: Keypair.random().publicKey(),
      additionalSigners: [cosigner, wallet(Keypair.random(), asked)],
    });
    expect(result).toMatchObject({ status: 'submitted', signedWeight: 2, requiredWeight: 2 });
    expect(result.transaction.signatures).toHaveLength(2);
    expect(asked).toEqual([]);
  });

  it('asks no additional signer when the server is enough', async () => {
    const { server } = createTestClient();
    const { owner, friend } = registered(server);
    const asked: (string | undefined)[] = [];
    const recovery = newDevice(server).recovery();
    await recovery.loginWithSep10({ account: friend.publicKey(), signer: friend });
    const result = await recovery.recover({
      account: owner.publicKey(),
      newSigner: Keypair.random().publicKey(),
      additionalSigners: wallet(Keypair.random(), asked),
    });
    expect(result.status).toBe('submitted');
    expect(asked).toEqual([]);
  });

  it('signs a setup change with only as many of its signers as the account needs', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const cosigner = Keypair.random();
    server.createAccount(owner.publicKey(), {
      thresholds: { low: 1, medium: 1, high: 1 },
      signers: { [cosigner.publicKey()]: 1 },
    });
    const asked: (string | undefined)[] = [];
    const setup = skr.setup({
      account: owner.publicKey(),
      signer: [owner, wallet(cosigner, asked)],
    });
    const registration = await setup.register({
      identities: [
        {
          role: 'friend',
          authMethods: [{ type: 'stellar_address', value: Keypair.random().publicKey() }],
        },
      ],
    });
    // The SEP-10 challenge goes to every signer, and names no key to the one that names none.
    expect(asked).toEqual([undefined]);

    const added = await setup.addServerSigner({ registration });
    expect(added.submitted?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(asked).toEqual([undefined]);
  });
});

describe('signers that hold other keys', () => {
  it('asks a SEP-43 signer to sign as the key it names', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const cosigner = Keypair.random();
    server.createAccount(owner.publicKey(), {
      thresholds: { low: 2, medium: 2, high: 2 },
      signers: { [cosigner.publicKey()]: 1 },
    });
    const asked: (string | undefined)[] = [];
    const ownerAsked: (string | undefined)[] = [];
    await skr.auth.loginWithSep10({
      account: owner.publicKey(),
      signer: [
        { address: owner.publicKey(), signTransaction: wallet(owner, ownerAsked) },
        { address: cosigner.publicKey(), signTransaction: wallet(cosigner, asked) },
      ],
    });
    expect(ownerAsked).toEqual([owner.publicKey()]);
    expect(asked).toEqual([cosigner.publicKey()]);
  });

  it('names the account to a lone signer', async () => {
    const { skr } = createTestClient();
    const owner = Keypair.random();
    const asked: (string | undefined)[] = [];
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: wallet(owner, asked) });
    expect(asked).toEqual([owner.publicKey()]);
  });
});

describe('sessions the server refuses', () => {
  async function registeredSetup() {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    server.createAccount(owner.publicKey());
    const setup = skr.setup({ account: owner.publicKey(), signer: owner });
    await setup.register({
      identities: [
        {
          role: 'friend',
          authMethods: [{ type: 'stellar_address', value: Keypair.random().publicKey() }],
        },
      ],
    });
    const challenges = () => server.requestsTo('GET', '/v1/auth/sep10').length;
    return { server, skr, owner, setup, challenges, path: `/v1/accounts/${owner.publicKey()}` };
  }

  it('logs in again when the server refuses the session the setup reused', async () => {
    const { server, owner, setup, challenges, path } = await registeredSetup();
    expect(challenges()).toBe(1);
    // As after the server revoked its tokens: the device still thinks the session valid.
    server.overrides.set(`GET ${path}`, () => {
      server.overrides.delete(`GET ${path}`);
      return json(401, { error: 'unauthorized' });
    });
    await expect(setup.registration()).resolves.toMatchObject({ address: owner.publicKey() });
    expect(challenges()).toBe(2);
  });

  it('logs in again only once', async () => {
    const { server, setup, challenges, path } = await registeredSetup();
    server.overrides.set(`GET ${path}`, () => json(401, { error: 'unauthorized' }));
    await expect(setup.registration()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(challenges()).toBe(2);
  });

  it('forgets a stored session the server refuses, but not a newer one', async () => {
    const { server, skr, owner, challenges, path } = await registeredSetup();
    const stored = await skr.auth.getSession('sep10', owner.publicKey());
    expect(stored).toBeDefined();

    const stale: Session = {
      token: 'stale',
      kind: 'sep10',
      subject: owner.publicKey(),
      expiresAt: undefined,
    };
    await expect(
      skr.accounts.get({ address: owner.publicKey(), session: stale }),
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(await skr.auth.getSession('sep10', owner.publicKey())).toEqual(stored);

    server.overrides.set(`GET ${path}`, () => json(401, { error: 'unauthorized' }));
    await expect(skr.accounts.get({ address: owner.publicKey() })).rejects.toMatchObject({
      code: 'unauthorized',
    });
    expect(await skr.auth.getSession('sep10', owner.publicKey())).toBeUndefined();
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    expect(challenges()).toBe(2);
  });
});
