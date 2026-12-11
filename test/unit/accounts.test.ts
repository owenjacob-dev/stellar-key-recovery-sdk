import { Account, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { ApiError, SecurityError, ValidationError } from '../../src/index.js';
import { json, makeToken, PASSPHRASE } from './helpers/fake-server.js';
import { createTestClient } from './helpers/sdk.js';

async function verifiedEmail(
  skr: ReturnType<typeof createTestClient>['skr'],
  server: ReturnType<typeof createTestClient>['server'],
  email: string,
) {
  server.paidCodes.set(email, 1);
  await skr.auth.requestCode({ type: 'email', value: email });
  return skr.auth.verifyCode({
    type: 'email',
    value: email,
    code: server.sentCodes.get(email) as string,
  });
}

describe('accounts', () => {
  it('registers an account, filling in verification tokens from stored sessions', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const friend = Keypair.random().publicKey();
    await verifiedEmail(skr, server, 'person@example.com');
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });

    const registration = await skr.accounts.register({
      address: owner.publicKey(),
      identities: [
        { role: 'owner', authMethods: [{ type: 'email', value: 'Person@Example.com' }] },
        { role: 'friend', authMethods: [{ type: 'stellar_address', value: friend }] },
      ],
    });
    expect(registration.address).toBe(owner.publicKey());
    expect(registration.identities).toEqual([
      { role: 'owner', authenticated: false },
      { role: 'friend', authenticated: false },
    ]);
    expect(registration.signers).toHaveLength(1);

    const body = JSON.parse(
      server.requestsTo('POST', `/v1/accounts/${owner.publicKey()}`)[0]?.body ?? '',
    );
    expect(body.identities[0].auth_methods[0]).toEqual({
      type: 'email',
      value: 'person@example.com',
      token: expect.any(String),
    });
    expect(body.identities[1]).toEqual({
      role: 'friend',
      auth_methods: [{ type: 'stellar_address', value: friend }],
    });

    await expect(skr.accounts.get({ address: owner.publicKey() })).resolves.toEqual(registration);
  });

  it('needs a verification token for every phone number and email it registers', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    const error = await skr.accounts
      .register({
        address: owner.publicKey(),
        identities: [{ authMethods: [{ type: 'email', value: 'unverified@example.com' }] }],
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({
      code: 'verification_required',
      field: 'identities[0].authMethods[0]',
    });
    expect(error.message).not.toContain('unverified@example.com');
    expect(server.requestsTo('POST', `/v1/accounts/${owner.publicKey()}`)).toHaveLength(0);
  });

  it('updates identities without tokens for values already listed', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const session = await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    await verifiedEmail(skr, server, 'person@example.com');
    await skr.accounts.register({
      address: owner.publicKey(),
      identities: [{ authMethods: [{ type: 'email', value: 'person@example.com' }] }],
    });
    await skr.auth.logout('email', 'person@example.com');
    const friend = Keypair.random().publicKey();
    await skr.accounts.update({
      address: owner.publicKey(),
      session,
      identities: [
        { authMethods: [{ type: 'email', value: 'person@example.com' }] },
        { role: 'friend', authMethods: [{ type: 'stellar_address', value: friend }] },
      ],
    });
    const body = JSON.parse(
      server.requestsTo('PUT', `/v1/accounts/${owner.publicKey()}`)[0]?.body ?? '',
    );
    expect(body.identities[0].auth_methods[0]).toEqual({
      type: 'email',
      value: 'person@example.com',
    });
  });

  it.each([
    [[], /from 1 to 10 identities/],
    [
      Array.from({ length: 11 }, () => ({
        authMethods: [{ type: 'stellar_address', value: Keypair.random().publicKey() }],
      })),
      /from 1 to 10/,
    ],
    [[{ authMethods: [] }], /from 1 to 10 auth methods/],
    [
      [{ authMethods: [{ type: 'stellar_address', value: 'MABC' }] }],
      /account \(G\.\.\.\) or a contract account/,
    ],
    [[{ authMethods: [{ type: 'fax', value: '1' }] }], /type must be/],
    [[{ authMethods: [{ type: 'phone_number', value: '555', token: 't' }] }], /E\.164/],
  ])('refuses invalid identities (%#)', async (identities, message) => {
    const { skr } = createTestClient();
    const owner = Keypair.random();
    await expect(
      skr.accounts.register({
        address: owner.publicKey(),
        session: 'token',
        identities: identities as never,
      }),
    ).rejects.toThrow(message);
  });

  it('refuses an identity that lists a method twice', async () => {
    const { skr } = createTestClient();
    const friend = Keypair.random().publicKey();
    await expect(
      skr.accounts.register({
        address: Keypair.random().publicKey(),
        session: 'token',
        identities: [
          {
            authMethods: [
              { type: 'stellar_address', value: friend },
              { type: 'stellar_address', value: friend },
            ],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'duplicate_auth_method' });
  });

  it('needs a session for the account', async () => {
    const { skr } = createTestClient();
    await expect(skr.accounts.get({ address: Keypair.random().publicKey() })).rejects.toMatchObject(
      {
        code: 'session_required',
      },
    );
  });

  it('reports an account already registered', async () => {
    const { skr } = createTestClient();
    const owner = Keypair.random();
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    const identities = [
      { authMethods: [{ type: 'stellar_address' as const, value: Keypair.random().publicKey() }] },
    ];
    await skr.accounts.register({ address: owner.publicKey(), identities });
    await expect(
      skr.accounts.register({ address: owner.publicKey(), identities }),
    ).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
  });

  it('deletes a registration', async () => {
    const { skr } = createTestClient();
    const owner = Keypair.random();
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    const identities = [
      { authMethods: [{ type: 'stellar_address' as const, value: Keypair.random().publicKey() }] },
    ];
    const registration = await skr.accounts.register({ address: owner.publicKey(), identities });
    await expect(skr.accounts.delete({ address: owner.publicKey() })).resolves.toEqual(
      registration,
    );
    await expect(skr.accounts.get({ address: owner.publicKey() })).rejects.toBeInstanceOf(ApiError);
  });
});

describe('accounts.sign', () => {
  async function registered() {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    const registration = await skr.accounts.register({
      address: owner.publicKey(),
      identities: [
        { authMethods: [{ type: 'stellar_address', value: Keypair.random().publicKey() }] },
      ],
    });
    const transaction = new TransactionBuilder(new Account(owner.publicKey(), '100'), {
      fee: '100',
      networkPassphrase: PASSPHRASE,
    })
      .addOperation(
        Operation.setOptions({
          signer: { ed25519PublicKey: Keypair.random().publicKey(), weight: 1 },
        }),
      )
      .setTimeout(300)
      .build();
    const signingAddress = registration.signers[0]?.key as string;
    return { server, skr, owner, signingAddress, transaction, token: makeToken(owner.publicKey()) };
  }

  it('returns a signature it has checked', async () => {
    const { skr, owner, signingAddress, transaction, token } = await registered();
    const signature = await skr.accounts.sign({
      address: owner.publicKey(),
      signingAddress,
      transaction,
      session: token,
    });
    expect(signature.signingAddress).toBe(signingAddress);
    expect(
      Keypair.fromPublicKey(signingAddress).verify(
        transaction.hash(),
        Uint8Array.from(atob(signature.signature), (c) => c.charCodeAt(0)),
      ),
    ).toBe(true);
  });

  it('refuses a signature that does not verify, or is for another network', async () => {
    const { server, skr, owner, signingAddress, transaction, token } = await registered();
    const path = `POST /v1/accounts/${owner.publicKey()}/sign/${signingAddress}`;
    server.overrides.set(path, () =>
      json(200, { signature: btoa('x'.repeat(64)), network_passphrase: PASSPHRASE }),
    );
    await expect(
      skr.accounts.sign({
        address: owner.publicKey(),
        signingAddress,
        transaction,
        session: token,
      }),
    ).rejects.toMatchObject({ name: 'SecurityError', code: 'invalid_signature' });
    server.overrides.set(path, () =>
      json(200, { signature: btoa('x'.repeat(64)), network_passphrase: 'Other' }),
    );
    await expect(
      skr.accounts.sign({
        address: owner.publicKey(),
        signingAddress,
        transaction,
        session: token,
      }),
    ).rejects.toBeInstanceOf(SecurityError);
  });

  it('refuses transactions the server would refuse, before sending them', async () => {
    const { server, skr, owner, signingAddress, token } = await registered();
    const other = Keypair.random().publicKey();
    const foreign = new TransactionBuilder(new Account(other, '1'), {
      fee: '100',
      networkPassphrase: PASSPHRASE,
    })
      .addOperation(Operation.setOptions({ masterWeight: 1 }))
      .setTimeout(30)
      .build();
    await expect(
      skr.accounts.sign({
        address: owner.publicKey(),
        signingAddress,
        transaction: foreign,
        session: token,
      }),
    ).rejects.toMatchObject({ code: 'invalid_transaction' });
    const mixed = new TransactionBuilder(new Account(owner.publicKey(), '1'), {
      fee: '100',
      networkPassphrase: PASSPHRASE,
    })
      .addOperation(Operation.setOptions({ masterWeight: 1, source: other }))
      .setTimeout(30)
      .build();
    await expect(
      skr.accounts.sign({
        address: owner.publicKey(),
        signingAddress,
        transaction: mixed.toXdr(),
        session: token,
      }),
    ).rejects.toMatchObject({ code: 'invalid_transaction' });
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      Keypair.random(),
      '200',
      mixed,
      PASSPHRASE,
    );
    await expect(
      skr.accounts.sign({
        address: owner.publicKey(),
        signingAddress,
        transaction: feeBump.toXdr(),
        session: token,
      }),
    ).rejects.toThrow(/fee bump/);
    expect(server.requests.filter((r) => r.url.includes('/sign/'))).toHaveLength(0);
  });
});

describe('accounts.list', () => {
  it('lists the accounts a session gives access to', async () => {
    const { server, skr } = createTestClient();
    const owner = Keypair.random();
    const session = await verifiedEmail(skr, server, 'person@example.com');
    await skr.auth.loginWithSep10({ account: owner.publicKey(), signer: owner });
    await skr.accounts.register({
      address: owner.publicKey(),
      identities: [
        { role: 'owner', authMethods: [{ type: 'email', value: 'person@example.com' }] },
      ],
    });

    const accounts = await skr.accounts.list({ session });
    expect(accounts.map((account) => account.address)).toEqual([owner.publicKey()]);
  });

  it('refuses a missing session, even from JavaScript callers that leave out the request', async () => {
    const { server, skr } = createTestClient();
    await expect(skr.accounts.list(undefined as never)).rejects.toMatchObject({
      name: 'ValidationError',
      code: 'session_required',
    });
    await expect(skr.accounts.list({} as never)).rejects.toBeInstanceOf(ValidationError);
    expect(server.requests).toHaveLength(0);
  });
});
