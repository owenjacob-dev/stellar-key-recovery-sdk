import { Account, Keypair, Operation, TransactionBuilder, WebAuth } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { ApiError, keypairSigner, SecurityError, ValidationError } from '../../src/index.js';
import { HOME_DOMAIN, json, PASSPHRASE } from './helpers/fake-server.js';
import { createTestClient } from './helpers/sdk.js';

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
