import { Keypair } from '@stellar/stellar-sdk';
import type { PaymentRequirements } from '@x402/fetch';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError, type PaymentSigner } from '../../src/index.js';
import type { FakeServer } from './helpers/fake-server.js';
import { recordingPayer, signPayment, sleep } from './helpers/payments.js';
import { createTestClient } from './helpers/sdk.js';

// @x402/stellar's scheme, replaced by one that takes as long as each test says.
const scheme = vi.hoisted(() => ({
  build: undefined as
    | undefined
    | ((payer: PaymentSigner, requirements: PaymentRequirements) => Promise<void>),
  configs: [] as unknown[],
}));

vi.mock('@x402/stellar/exact/client', () => ({
  ExactStellarScheme: class {
    readonly scheme = 'exact';
    private readonly payer: PaymentSigner;
    constructor(payer: PaymentSigner, config: unknown) {
      this.payer = payer;
      scheme.configs.push(config);
    }
    async createPaymentPayload(x402Version: number, requirements: PaymentRequirements) {
      await scheme.build?.(this.payer, requirements);
      return { x402Version, payload: { transaction: 'built' } };
    }
  },
}));

const email = 'person@example.com';
const paidRequests = (server: FakeServer) =>
  server
    .requestsTo('POST', '/v1/auth/email/codes')
    .filter((r) => r.headers.has('PAYMENT-SIGNATURE'));

describe('the built-in payment scheme', () => {
  beforeEach(() => {
    scheme.build = undefined;
    scheme.configs.length = 0;
  });

  it('gets the RPC and Horizon servers, and a payer that signs the payment', async () => {
    const wallet = recordingPayer(Keypair.random().publicKey());
    scheme.build = async (payer, requirements) => void (await signPayment(payer, requirements));
    const { server, skr } = createTestClient();
    await skr.codes.buy({ type: 'email', value: email, payer: wallet });
    expect(scheme.configs).toEqual([
      {
        url: 'https://soroban-testnet.stellar.org',
        horizonUrl: 'https://horizon-testnet.stellar.org',
      },
    ]);
    expect(wallet.entries).toHaveLength(1);
    expect(paidRequests(server)).toHaveLength(1);
  });

  it('times out building a payment that takes too long', async () => {
    const wallet = recordingPayer(Keypair.random().publicKey());
    scheme.build = () => new Promise(() => {});
    const { skr } = createTestClient({ timeoutMs: 100 });
    const error = await skr.codes
      .buy({ type: 'email', value: email, payer: wallet })
      .catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error).toMatchObject({ code: 'timeout' });
    expect(wallet.entries).toEqual([]);
  });

  it('does not count the time the payer takes to sign', async () => {
    const wallet = recordingPayer(Keypair.random().publicKey(), { delayMs: 300 });
    scheme.build = async (payer, requirements) => {
      await sleep(40);
      await signPayment(payer, requirements);
      await sleep(40);
    };
    const { server, skr } = createTestClient({ timeoutMs: 150 });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer: wallet }),
    ).resolves.toMatchObject({ quantity: 1 });
    expect(paidRequests(server)).toHaveLength(1);
  });

  it('times out the stage after signing on its own', async () => {
    const wallet = recordingPayer(Keypair.random().publicKey());
    scheme.build = async (payer, requirements) => {
      await signPayment(payer, requirements);
      await new Promise(() => {});
    };
    const { server, skr } = createTestClient({ timeoutMs: 100 });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer: wallet }),
    ).rejects.toMatchObject({ name: 'NetworkError', code: 'timeout' });
    expect(wallet.entries).toHaveLength(1);
    expect(paidRequests(server)).toHaveLength(0);
  });

  it('does not ask the payer to sign once building has timed out', async () => {
    const wallet = recordingPayer(Keypair.random().publicKey());
    scheme.build = async (payer, requirements) => {
      await sleep(200);
      await signPayment(payer, requirements);
    };
    const { server, skr } = createTestClient({ timeoutMs: 100 });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer: wallet }),
    ).rejects.toMatchObject({ code: 'timeout' });
    await sleep(200);
    expect(wallet.entries).toEqual([]);
    expect(paidRequests(server)).toHaveLength(0);
  });
});
