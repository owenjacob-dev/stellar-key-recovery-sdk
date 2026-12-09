import { Keypair, Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { SecurityError } from '../../src/index.js';
import { createTestClient } from './helpers/sdk.js';

describe('stellar.toml', () => {
  it('loads the server config once', async () => {
    const { server, skr } = createTestClient();
    const [a, b] = await Promise.all([skr.serverConfig(), skr.serverConfig()]);
    expect(a).toEqual({
      networkPassphrase: Networks.TESTNET,
      signingKey: server.serverKey.publicKey(),
      webAuthEndpoint: 'https://testnet-api.stellar-key-recovery.com/v1/auth/sep10',
      webAuthForContractsEndpoint: 'https://testnet-api.stellar-key-recovery.com/v1/auth/sep45',
      webAuthContractId: server.webAuthContract,
    });
    expect(b).toBe(a);
    expect(server.requests).toHaveLength(1);
  });

  it('refuses a stellar.toml for another network', async () => {
    const { server, skr } = createTestClient();
    server.tomlOverride = server.toml().replace(Networks.TESTNET, Networks.PUBLIC);
    await expect(skr.serverConfig()).rejects.toMatchObject({
      name: 'SecurityError',
      code: 'network_mismatch',
    });
  });

  it('refuses a signing key other than the pinned one', async () => {
    const { skr } = createTestClient({ signingKey: Keypair.random().publicKey() });
    await expect(skr.serverConfig()).rejects.toMatchObject({ code: 'signing_key_mismatch' });
  });

  it('refuses endpoints that are not HTTPS', async () => {
    const { server, skr } = createTestClient();
    server.tomlOverride = server.toml().replace('https://testnet-api', 'http://testnet-api');
    await expect(skr.serverConfig()).rejects.toBeInstanceOf(SecurityError);
  });

  it('retries after a failure', async () => {
    const { server, skr } = createTestClient();
    server.tomlOverride = 'not = [valid';
    await expect(skr.serverConfig()).rejects.toMatchObject({ code: 'invalid_stellar_toml' });
    server.tomlOverride = undefined;
    await expect(skr.serverConfig()).resolves.toMatchObject({
      signingKey: server.serverKey.publicKey(),
    });
  });

  it('fetches nothing when the signing key and contract are both pinned', async () => {
    const signingKey = Keypair.random().publicKey();
    const { server, skr } = createTestClient({
      signingKey,
      webAuthContractId: 'CCA6SGZCJ3KHGTI6WEDRXWXN5DMFGDXWSSJUMDVY53G4WDR7D37PRPAH',
    });
    await expect(skr.serverConfig()).resolves.toMatchObject({
      signingKey,
      webAuthEndpoint: 'https://testnet-api.stellar-key-recovery.com/v1/auth/sep10',
    });
    expect(server.requests).toHaveLength(0);
  });
});
