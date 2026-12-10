import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  ConfigurationError,
  keypairSigner,
  NetworkError,
  type PaymentConfirmation,
  PaymentError,
  type PaymentSchemeFactory,
  SecurityError,
  StellarKeyRecovery,
  ValidationError,
} from '../../src/index.js';
import { FakeServer, json, USDC, XLM } from './helpers/fake-server.js';
import {
  recordingPayer,
  signingScheme,
  signPayment,
  sleep,
  transferPreimage,
} from './helpers/payments.js';
import { createTestClient } from './helpers/sdk.js';

/** An x402 scheme that "signs" without touching the network, failing for the assets given. */
function fakeScheme(
  failures: Record<string, string> = {},
): PaymentSchemeFactory & { calls: unknown[] } {
  const calls: unknown[] = [];
  const factory: PaymentSchemeFactory = (payer, context) => {
    calls.push(context);
    return {
      scheme: 'exact',
      async createPaymentPayload(x402Version, requirements) {
        const failure = failures[requirements.asset];
        if (failure)
          throw Object.assign(new Error(`${failure} for ${requirements.asset}`), { name: failure });
        return { x402Version, payload: { transaction: `paid-by-${payer.address}` } };
      },
    };
  };
  return Object.assign(factory, { calls });
}

const payer = keypairSigner(Keypair.random(), 'testnet');
const email = 'person@example.com';

function paidRequests(server: FakeServer) {
  return server
    .requestsTo('POST', '/v1/auth/email/codes')
    .filter((r) => r.headers.has('PAYMENT-SIGNATURE'));
}

describe('codes.quote', () => {
  it('returns the acceptable options in order of preference', async () => {
    const { skr } = createTestClient();
    const quote = await skr.codes.quote({
      type: 'email',
      value: 'Person@Example.com',
      quantity: 3,
    });
    expect(quote.value).toBe(email);
    expect(quote.quantity).toBe(3);
    expect(quote.options).toEqual([
      expect.objectContaining({
        asset: 'XLM',
        contractId: XLM,
        amount: '1.4644581',
        atomicAmount: '14644581',
      }),
      expect.objectContaining({
        asset: 'USDC',
        contractId: USDC,
        amount: '0.18',
        atomicAmount: '1800000',
      }),
    ]);
    expect(quote.rejected).toEqual([]);
    expect(quote.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('lists the options it refuses, and why', async () => {
    const { server, skr } = createTestClient();
    server.prices = [
      { asset: XLM, amount: '4881527', payTo: Keypair.random().publicKey() },
      { asset: USDC, amount: '600000', network: 'stellar:pubnet' },
      { asset: 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE', amount: '1' },
      { asset: USDC, amount: '60000000' },
    ];
    const quote = await skr.codes.quote({ type: 'email', value: email });
    expect(quote.options).toEqual([]);
    expect(quote.rejected.map((option) => option.reason)).toEqual([
      'pay_to_mismatch',
      'network_mismatch',
      'unsupported_asset',
      'price_too_high',
    ]);
  });

  it('reports a value the server refuses', async () => {
    const { server, skr } = createTestClient();
    server.overrides.set('POST /v1/auth/phone/codes', () =>
      json(400, { error: "codes cannot be sent to this phone number's country" }),
    );
    const error = await skr.codes
      .quote({ type: 'phone_number', value: '+447700900123' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.serverMessage).toContain('country');
  });
});

describe('codes.buy', () => {
  it('pays in XLM by default, and returns the settlement', async () => {
    const scheme = fakeScheme();
    const { server, skr } = createTestClient({ paymentScheme: scheme });
    const purchase = await skr.codes.buy({ type: 'email', value: email, quantity: 2, payer });
    expect(purchase).toMatchObject({
      type: 'email',
      value: email,
      quantity: 2,
      payment: {
        asset: 'XLM',
        amount: '0.9763054',
        atomicAmount: '9763054',
        payer: 'GPAYER',
        transaction: 'a'.repeat(64),
        network: 'stellar:testnet',
      },
    });
    expect(server.paidCodes.get(email)).toBe(2);
    expect(scheme.calls[0]).toEqual({
      network: 'stellar:testnet',
      rpcUrl: 'https://soroban-testnet.stellar.org',
      horizonUrl: 'https://horizon-testnet.stellar.org',
    });

    const [paid] = paidRequests(server);
    const payment = JSON.parse(atob(paid?.headers.get('PAYMENT-SIGNATURE') ?? ''));
    expect(payment.accepted.asset).toBe(XLM);
    expect(payment.payload).toEqual({ transaction: `paid-by-${payer.address}` });
  });

  it('pays in the preferred asset', async () => {
    const { server, skr } = createTestClient({ paymentScheme: fakeScheme() });
    const purchase = await skr.codes.buy({
      type: 'email',
      value: email,
      payer,
      preferredAssets: ['USDC', 'XLM'],
    });
    expect(purchase.payment.asset).toBe('USDC');
    expect(paidRequests(server)).toHaveLength(1);
  });

  it('asks confirm before paying, and stops if it declines', async () => {
    const confirm = vi.fn(async (_confirmation: PaymentConfirmation) => false);
    const { server, skr } = createTestClient({
      paymentScheme: fakeScheme(),
      payments: { confirm },
    });
    const error = await skr.codes.buy({ type: 'email', value: email, payer }).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.code).toBe('declined');
    expect(paidRequests(server)).toHaveLength(0);
    expect(confirm).toHaveBeenCalledWith({
      type: 'email',
      value: email,
      quantity: 1,
      payer: payer.address,
      option: expect.objectContaining({ asset: 'XLM', amount: '0.4881527' }),
      options: [
        expect.objectContaining({ asset: 'XLM' }),
        expect.objectContaining({ asset: 'USDC' }),
      ],
    });
  });

  it('pays once confirm approves', async () => {
    const { skr } = createTestClient({ paymentScheme: fakeScheme() });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer, confirm: async () => true }),
    ).resolves.toMatchObject({ quantity: 1 });
  });

  it('refuses to pay more than the maximum price', async () => {
    const { server, skr } = createTestClient({ paymentScheme: fakeScheme() });
    const error = await skr.codes
      .buy({ type: 'email', value: email, payer, maxPricePerCode: { XLM: '0.1', USDC: '0.01' } })
      .catch((e) => e);
    expect(error).toMatchObject({ name: 'PaymentError', code: 'price_too_high' });
    expect(error.rejected).toHaveLength(2);
    expect(paidRequests(server)).toHaveLength(0);
  });

  it('refuses to pay anyone but the server signing key', async () => {
    const { server, skr } = createTestClient({ paymentScheme: fakeScheme() });
    const thief = Keypair.random().publicKey();
    server.prices = server.prices.map((price) => ({ ...price, payTo: thief }));
    await expect(skr.codes.buy({ type: 'email', value: email, payer })).rejects.toMatchObject({
      code: 'pay_to_mismatch',
    });
    expect(paidRequests(server)).toHaveLength(0);
  });

  it('falls back to USDC when the payer cannot pay in XLM', async () => {
    const { server, skr } = createTestClient({
      paymentScheme: fakeScheme({ [XLM]: 'InsufficientBalanceError' }),
    });
    const purchase = await skr.codes.buy({ type: 'email', value: email, payer });
    expect(purchase.payment.asset).toBe('USDC');
    expect(paidRequests(server)).toHaveLength(1);
  });

  it('reports a missing trustline when falling back is off, or impossible', async () => {
    const { skr } = createTestClient({
      paymentScheme: fakeScheme({ [XLM]: 'TrustlineMissingError' }),
    });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer, fallbackToOtherAssets: false }),
    ).rejects.toMatchObject({ code: 'trustline_missing', asset: 'XLM' });

    const both = createTestClient({
      paymentScheme: fakeScheme({
        [XLM]: 'InsufficientBalanceError',
        [USDC]: 'TrustlineMissingError',
      }),
    });
    await expect(both.skr.codes.buy({ type: 'email', value: email, payer })).rejects.toMatchObject({
      code: 'trustline_missing',
      asset: 'USDC',
    });
  });

  it('reports other failures to build the payment', async () => {
    const { skr } = createTestClient({
      paymentScheme: fakeScheme({ [XLM]: 'SimulationFailedError' }),
    });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer, fallbackToOtherAssets: false }),
    ).rejects.toMatchObject({ code: 'payment_failed' });
  });

  it('reports a refused payment with the server reason', async () => {
    const { server, skr } = createTestClient({ paymentScheme: fakeScheme() });
    server.payment = { outcome: 'refused', refusal: 'payment_used' };
    await expect(skr.codes.buy({ type: 'email', value: email, payer })).rejects.toMatchObject({
      code: 'payment_refused',
      serverReason: 'payment_used',
      asset: 'XLM',
    });
  });

  it('falls back when the server finds the funds insufficient', async () => {
    const { server, skr } = createTestClient({ paymentScheme: fakeScheme() });
    server.payment = { outcome: 'refused', refusal: 'insufficient_funds' };
    const error = await skr.codes.buy({ type: 'email', value: email, payer }).catch((e) => e);
    // Both assets were tried: the second refusal is reported.
    expect(error).toMatchObject({ code: 'insufficient_balance', asset: 'USDC' });
    expect(paidRequests(server)).toHaveLength(2);
  });

  it('reports a settlement failure', async () => {
    const { server, skr } = createTestClient({ paymentScheme: fakeScheme() });
    server.payment = { outcome: 'settle_failed', settleError: 'transaction_failed' };
    const error = await skr.codes.buy({ type: 'email', value: email, payer }).catch((e) => e);
    expect(error).toMatchObject({ code: 'settlement_failed', serverReason: 'transaction_failed' });
    expect(error.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('reports codes that cannot be bought now', async () => {
    const { server, skr } = createTestClient({ paymentScheme: fakeScheme() });
    server.payment = { outcome: 'unavailable' };
    await expect(skr.codes.buy({ type: 'email', value: email, payer })).rejects.toMatchObject({
      code: 'unavailable',
    });
    server.overrides.set('POST /v1/auth/email/codes', () => json(503, { error: 'not now' }));
    await expect(skr.codes.quote({ type: 'email', value: email })).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('needs an RPC server to pay on pubnet', async () => {
    const server = new FakeServer();
    const skr = new StellarKeyRecovery({ network: 'pubnet', fetch: server.fetch });
    await expect(skr.codes.buy({ type: 'email', value: email, payer })).rejects.toBeInstanceOf(
      ConfigurationError,
    );
    expect(server.requests).toHaveLength(0);
  });

  it('validates its input', async () => {
    const { skr } = createTestClient({ paymentScheme: fakeScheme() });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer, quantity: 11 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer: {} as never }),
    ).rejects.toMatchObject({
      code: 'invalid_signer',
    });
  });
});

describe('what the payer signs', () => {
  it('has the payer sign the transfer approved', async () => {
    const wallet = recordingPayer(Keypair.random().publicKey());
    const { server, skr } = createTestClient({ paymentScheme: signingScheme() });
    await skr.codes.buy({ type: 'email', value: email, payer: wallet });
    const offer = { asset: XLM, payTo: server.serverKey.publicKey(), amount: '4881527' };
    expect(wallet.entries).toEqual([transferPreimage(offer, wallet.address)]);
    expect(paidRequests(server)).toHaveLength(1);
  });

  it('refuses to let the payer sign a payment to anyone else', async () => {
    const wallet = recordingPayer(Keypair.random().publicKey());
    const attacker = Keypair.random().publicKey();
    const { server, skr } = createTestClient({
      paymentScheme: signingScheme((offer, from) =>
        transferPreimage({ ...offer, payTo: attacker }, from),
      ),
    });
    const error = await skr.codes
      .buy({ type: 'email', value: email, payer: wallet })
      .catch((e) => e);
    expect(error).toBeInstanceOf(SecurityError);
    expect(error).toMatchObject({ code: 'unexpected_authorization' });
    expect(wallet.entries).toEqual([]);
    expect(paidRequests(server)).toHaveLength(0);
  });

  it("calls the wallet's signAuthEntry as a method, though the scheme does not", async () => {
    class Wallet {
      readonly address = Keypair.random().publicKey();
      #signed = 0;
      async signAuthEntry(entry: string) {
        this.#signed += 1;
        return { signedAuthEntry: `${this.#signed}:${entry.length}`, signerAddress: this.address };
      }
    }
    const { skr } = createTestClient({ paymentScheme: signingScheme() });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer: new Wallet() }),
    ).resolves.toMatchObject({ quantity: 1 });
  });

  it('needs a paymentScheme for a contract account to pay', async () => {
    const contractPayer = recordingPayer(StrKey.encodeContract(new Uint8Array(32).fill(7)));
    const { server, skr } = createTestClient();
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer: contractPayer }),
    ).rejects.toMatchObject({
      name: 'ValidationError',
      code: 'invalid_signer',
      message: expect.stringMatching(/contract account/),
    });
    expect(server.requests).toHaveLength(0);

    const custom = createTestClient({ paymentScheme: fakeScheme() });
    await expect(
      custom.skr.codes.buy({ type: 'email', value: email, payer: contractPayer }),
    ).resolves.toMatchObject({ quantity: 1 });
  });

  it('refuses an http: RPC server on pubnet, which the built-in scheme cannot use', async () => {
    const server = new FakeServer();
    const skr = new StellarKeyRecovery({
      network: 'pubnet',
      fetch: server.fetch,
      allowHttp: true,
      rpcUrl: 'http://localhost:8000/rpc',
    });
    await expect(skr.codes.buy({ type: 'email', value: email, payer })).rejects.toMatchObject({
      name: 'ConfigurationError',
      code: 'invalid_config',
    });
    expect(server.requests).toHaveLength(0);
  });
});

describe('cancelling a purchase', () => {
  it('stops building the payment as soon as the signal aborts', async () => {
    const controller = new AbortController();
    const { skr } = createTestClient({
      paymentScheme: signingScheme(undefined, () => {
        controller.abort();
        return new Promise(() => {});
      }),
    });
    const error = await skr.codes
      .buy({ type: 'email', value: email, payer, signal: controller.signal })
      .catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error).toMatchObject({ code: 'aborted' });
  });

  it('does not ask the payer to sign once cancelled', async () => {
    const controller = new AbortController();
    const wallet = recordingPayer(Keypair.random().publicKey());
    const { server, skr } = createTestClient({
      paymentScheme: signingScheme(undefined, async () => {
        controller.abort();
        await sleep(20);
      }),
    });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer: wallet, signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'aborted' });
    await sleep(40);
    expect(wallet.entries).toEqual([]);
    expect(paidRequests(server)).toHaveLength(0);
  });

  it('keeps a signature that comes back after cancelling from the scheme', async () => {
    const controller = new AbortController();
    const wallet = recordingPayer(Keypair.random().publicKey(), {
      onSign: () => controller.abort(),
      delayMs: 20,
    });
    const received: string[] = [];
    const { server, skr } = createTestClient({
      paymentScheme: (guarded) => ({
        scheme: 'exact',
        async createPaymentPayload(x402Version, requirements) {
          received.push(await signPayment(guarded, requirements));
          return { x402Version, payload: { transaction: 'signed' } };
        },
      }),
    });
    await expect(
      skr.codes.buy({ type: 'email', value: email, payer: wallet, signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'aborted' });
    await sleep(40);
    expect(wallet.entries).toHaveLength(1);
    expect(received).toEqual([]);
    expect(paidRequests(server)).toHaveLength(0);
  });
});

describe('a payment whose outcome is unknown', () => {
  /** A client whose paid request gets `answer` instead of reaching the server. */
  function clientWherePaidRequest(answer: () => Promise<Response>) {
    const server = new FakeServer();
    const skr = new StellarKeyRecovery({
      network: 'testnet',
      paymentScheme: fakeScheme(),
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.headers.has('PAYMENT-SIGNATURE')) return answer();
        return server.fetch(request);
      },
    });
    return { server, skr };
  }

  it('reports a payment sent without an answer, with what was paid', async () => {
    const { server, skr } = clientWherePaidRequest(() =>
      Promise.reject(new TypeError('Network request failed')),
    );
    const error = await skr.codes.buy({ type: 'email', value: email, payer }).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error).toMatchObject({
      code: 'payment_unknown',
      asset: 'XLM',
      payment: {
        asset: 'XLM',
        amount: '0.4881527',
        atomicAmount: '4881527',
        payTo: server.serverKey.publicKey(),
        payer: payer.address,
        network: 'stellar:testnet',
      },
    });
    expect(error.cause).toBeInstanceOf(NetworkError);
  });

  it('reports a server failure after the payment went out', async () => {
    const { skr } = clientWherePaidRequest(async () =>
      json(500, { error: 'internal error' }, { 'X-Trace-Id': 'f'.repeat(32) }),
    );
    await expect(skr.codes.buy({ type: 'email', value: email, payer })).rejects.toMatchObject({
      name: 'PaymentError',
      code: 'payment_unknown',
      traceId: 'f'.repeat(32),
    });
  });

  it('knows nothing was bought when the server says so, or the payment never went out', async () => {
    const { skr } = clientWherePaidRequest(async () => json(503, { error: 'not now' }));
    await expect(skr.codes.buy({ type: 'email', value: email, payer })).rejects.toMatchObject({
      code: 'unavailable',
    });

    const offline = new StellarKeyRecovery({
      network: 'testnet',
      paymentScheme: fakeScheme(),
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith('/codes')) throw new TypeError('Network request failed');
        return new FakeServer().fetch(request);
      },
    });
    await expect(offline.codes.buy({ type: 'email', value: email, payer })).rejects.toBeInstanceOf(
      NetworkError,
    );
  });
});
