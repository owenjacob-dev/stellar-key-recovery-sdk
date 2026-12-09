import { StellarKeyRecovery, type StellarKeyRecoveryConfig } from '../../../src/index.js';
import { FakeServer } from './fake-server.js';

/** A client for the testnet preset, talking to a fresh fake server. */
export function createTestClient(config: Partial<StellarKeyRecoveryConfig> = {}): {
  server: FakeServer;
  skr: StellarKeyRecovery;
} {
  const server = new FakeServer();
  const skr = new StellarKeyRecovery({ network: 'testnet', fetch: server.fetch, ...config });
  return { server, skr };
}
