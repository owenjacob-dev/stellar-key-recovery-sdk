import { Asset } from '@stellar/stellar-sdk';
import { getUsdcAddress } from '@x402/stellar';
import { describe, expect, it } from 'vitest';
import { NETWORKS } from '../../src/index.js';

describe('NETWORKS', () => {
  it.each(['testnet', 'pubnet'] as const)(
    'pins the %s asset contracts the x402 scheme uses',
    (name) => {
      const preset = NETWORKS[name];
      expect(preset.assets.XLM).toBe(Asset.native().contractId(preset.networkPassphrase));
      expect(preset.assets.USDC).toBe(getUsdcAddress(preset.x402Network));
    },
  );

  it('is frozen', () => {
    expect(Object.isFrozen(NETWORKS)).toBe(true);
    expect(Object.isFrozen(NETWORKS.testnet)).toBe(true);
  });
});
