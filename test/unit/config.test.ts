import { Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { createContext, resolveConfig } from '../../src/config.js';
import { ConfigurationError, StellarKeyRecovery } from '../../src/index.js';
import { FakeServer } from './helpers/fake-server.js';

describe('resolveConfig', () => {
  it('fills in the testnet preset', () => {
    const config = resolveConfig({ network: 'testnet' });
    expect(config).toMatchObject({
      network: 'testnet',
      apiUrl: 'https://testnet-api.stellar-key-recovery.com',
      homeDomain: 'testnet.stellar-key-recovery.com',
      networkPassphrase: Networks.TESTNET,
      horizonUrl: 'https://horizon-testnet.stellar.org',
      rpcUrl: 'https://soroban-testnet.stellar.org',
      x402Network: 'stellar:testnet',
      timeoutMs: 30_000,
      allowHttp: false,
      payments: {
        preferredAssets: ['XLM', 'USDC'],
        maxPricePerCode: { XLM: '10', USDC: '1' },
        fallbackToOtherAssets: true,
      },
    });
  });

  it('fills in the pubnet preset, with no default RPC server', () => {
    const config = resolveConfig({ network: 'pubnet' });
    expect(config).toMatchObject({
      apiUrl: 'https://api.stellar-key-recovery.com',
      homeDomain: 'stellar-key-recovery.com',
      networkPassphrase: Networks.PUBLIC,
      horizonUrl: 'https://horizon.stellar.org',
      x402Network: 'stellar:pubnet',
    });
    expect(config.rpcUrl).toBeUndefined();
  });

  it('applies overrides and trims trailing slashes', () => {
    const config = resolveConfig({
      network: 'pubnet',
      rpcUrl: 'https://rpc.example.com/',
      horizonUrl: 'https://horizon.example.com//',
      payments: { preferredAssets: ['USDC'], maxPricePerCode: { USDC: '0.5' } },
    });
    expect(config.rpcUrl).toBe('https://rpc.example.com');
    expect(config.horizonUrl).toBe('https://horizon.example.com');
    expect(config.payments.preferredAssets).toEqual(['USDC']);
    expect(config.payments.maxPricePerCode).toEqual({ XLM: '10', USDC: '0.5' });
  });

  it.each([
    [{ network: 'mainnet' }, /network must be/],
    [{ network: 'testnet', apiUrl: 'http://example.com' }, /https/],
    [{ network: 'testnet', apiUrl: 'not a url' }, /not a URL/],
    [{ network: 'testnet', homeDomain: 'https://example.com' }, /homeDomain/],
    [{ network: 'testnet', signingKey: 'GABC' }, /signingKey/],
    [{ network: 'testnet', webAuthContractId: 'GABC' }, /webAuthContractId/],
    [
      { network: 'testnet', clientDomain: { domain: 'https://wallet.example.com' } },
      /clientDomain/,
    ],
    [{ network: 'testnet', timeoutMs: 0 }, /timeoutMs/],
    [{ network: 'testnet', payments: { preferredAssets: ['BTC'] } }, /preferredAssets/],
    [{ network: 'testnet', payments: { maxPricePerCode: { XLM: 'ten' } } }, /maxPricePerCode/],
  ])('refuses %j', (config, message) => {
    expect(() => resolveConfig(config as never)).toThrow(ConfigurationError);
    expect(() => resolveConfig(config as never)).toThrow(message);
  });

  it('allows http: URLs only with allowHttp', () => {
    expect(
      resolveConfig({ network: 'testnet', apiUrl: 'http://localhost:8080', allowHttp: true })
        .apiUrl,
    ).toBe('http://localhost:8080');
  });

  it('is exposed, resolved, on the client', () => {
    const skr = new StellarKeyRecovery({ network: 'testnet' });
    expect(skr.config.network).toBe('testnet');
    expect(Object.isFrozen(skr.auth)).toBe(true);
  });
});

describe('serverConfig', () => {
  it("loads stellar.toml once, and one caller's abort fails no other", async () => {
    const server = new FakeServer();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ctx = createContext({
      network: 'testnet',
      fetch: async (input, init) => {
        await held;
        return server.fetch(input, init);
      },
    });
    const controller = new AbortController();
    const first = ctx.serverConfig(controller.signal);
    const second = ctx.serverConfig();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'NetworkError', code: 'aborted' });
    release();
    await expect(second).resolves.toMatchObject({ signingKey: server.serverKey.publicKey() });
    await expect(ctx.serverConfig()).resolves.toMatchObject({
      signingKey: server.serverKey.publicKey(),
    });
    expect(server.requests).toHaveLength(1);
  });
});
