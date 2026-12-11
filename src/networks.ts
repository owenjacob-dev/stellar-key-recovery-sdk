import { Networks } from '@stellar/stellar-sdk';

/** The networks Stellar Key Recovery runs on. Each is a separate deployment with its own keys and database. */
export type NetworkName = 'testnet' | 'pubnet';

/** The x402 (CAIP-2) identifier of a Stellar network. */
export type X402Network = 'stellar:testnet' | 'stellar:pubnet';

/** The endpoints and identifiers of one Stellar Key Recovery deployment. */
export interface NetworkPreset {
  readonly name: NetworkName;
  /** The base URL of the Stellar Key Recovery API. */
  readonly apiUrl: string;
  /** The home domain whose `stellar.toml` lists the server's signing key and auth endpoints. */
  readonly homeDomain: string;
  /** The Stellar network passphrase. */
  readonly networkPassphrase: string;
  /** The Horizon server used to load accounts and submit transactions. */
  readonly horizonUrl: string;
  /**
   * The Stellar RPC server used to build x402 payments and to check SEP-45
   * challenges. There is no default on pubnet: pass `rpcUrl` to pay for codes
   * or log in with SEP-45 there.
   */
  readonly rpcUrl: string | undefined;
  /** The x402 (CAIP-2) identifier of the network. */
  readonly x402Network: X402Network;
  /** The Stellar Asset Contracts of the assets the server accepts for codes. */
  readonly assets: Readonly<{ XLM: string; USDC: string }>;
}

/** The published Stellar Key Recovery deployments. Build and test against testnet first. */
export const NETWORKS: Readonly<Record<NetworkName, NetworkPreset>> = Object.freeze({
  testnet: Object.freeze({
    name: 'testnet',
    apiUrl: 'https://testnet-api.stellar-key-recovery.com',
    homeDomain: 'testnet.stellar-key-recovery.com',
    networkPassphrase: Networks.TESTNET,
    horizonUrl: 'https://horizon-testnet.stellar.org',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    x402Network: 'stellar:testnet',
    assets: Object.freeze({
      XLM: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      USDC: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    }),
  }),
  pubnet: Object.freeze({
    name: 'pubnet',
    apiUrl: 'https://api.stellar-key-recovery.com',
    homeDomain: 'stellar-key-recovery.com',
    networkPassphrase: Networks.PUBLIC,
    horizonUrl: 'https://horizon.stellar.org',
    rpcUrl: undefined,
    x402Network: 'stellar:pubnet',
    assets: Object.freeze({
      XLM: 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
      USDC: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    }),
  }),
});
