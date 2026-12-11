import { StrKey } from '@stellar/stellar-sdk';
import type { SchemeNetworkClient } from '@x402/fetch';
import { ConfigurationError } from './errors.js';
import { type FetchLike, HttpClient, type SdkEvent } from './http.js';
import { abortable } from './internal/abort.js';
import { parseHttpUrl } from './internal/url.js';
import { NETWORKS, type NetworkName, type X402Network } from './networks.js';
import { MemoryTokenStore, type TokenStore } from './session.js';
import type { EntrySigner, PaymentSigner, TransactionSigner } from './signers.js';
import { loadClientDomainAccount, loadServerConfig, type ServerConfig } from './stellar-toml.js';

/** An asset the server accepts payments for codes in. */
export type PaymentAsset = 'XLM' | 'USDC';

/** One way the server offers to be paid for codes. */
export interface PaymentOption {
  readonly asset: PaymentAsset;
  /** The asset's Stellar Asset Contract (`C...`). */
  readonly contractId: string;
  /** The price as a decimal amount of the asset, for display (for example `"0.42"`). */
  readonly amount: string;
  /** The price in the asset's smallest unit (stroops: 10^-7). */
  readonly atomicAmount: string;
  /** The account paid: always the server's signing key. */
  readonly payTo: string;
  readonly network: X402Network;
}

/** What the `confirm` callback is asked to approve before a payment is signed. */
export interface PaymentConfirmation {
  /** The phone number or email address the codes are for. */
  readonly type: 'phone_number' | 'email';
  readonly value: string;
  readonly quantity: number;
  /** The option the SDK is about to pay. */
  readonly option: PaymentOption;
  /** Every option the SDK may pay, in order of preference. */
  readonly options: readonly PaymentOption[];
  /** The account that pays. */
  readonly payer: string;
}

/** How the SDK pays for codes. Each `codes.buy()` call can override these. */
export interface PaymentPreferences {
  /** The assets to pay with, most preferred first. Default: `['XLM', 'USDC']`. */
  readonly preferredAssets?: readonly PaymentAsset[];
  /**
   * The most to pay for one code, in each asset, as a decimal amount. Options
   * above it are refused. Default: `{ XLM: '10', USDC: '1' }`, well above what
   * a code costs (a few cents) and well below what a mistake could cost.
   */
  readonly maxPricePerCode?: Readonly<Partial<Record<PaymentAsset, string>>>;
  /**
   * Called with the price before each payment is signed: show it to the user
   * and resolve `true` to pay or `false` to decline. Without it, the SDK pays
   * any option within `maxPricePerCode`.
   */
  readonly confirm?: (confirmation: PaymentConfirmation) => boolean | Promise<boolean>;
  /**
   * When the payer has no trustline to an asset, or too little of it, try the
   * next acceptable asset instead of failing. Default: `true`.
   */
  readonly fallbackToOtherAssets?: boolean;
}

/**
 * A wallet's own domain, verified in SEP-10 and SEP-45 logins with the
 * `SIGNING_KEY` of its `stellar.toml`. That key belongs on the wallet's
 * server, so these signers usually call the wallet's backend.
 */
export interface ClientDomainConfig {
  /** The wallet's domain, without scheme or path (for example `wallet.example.com`). */
  readonly domain: string;
  /**
   * The `SIGNING_KEY` of the domain's `stellar.toml` (`G...`): the account a
   * challenge must name for the domain before the SDK has it signed. Leave
   * it out to have the SDK read it from
   * `https://<domain>/.well-known/stellar.toml` once; a browser wallet then
   * needs that file to allow cross-origin reads, as SEP-1 asks.
   */
  readonly signingKey?: string;
  /** Signs SEP-10 challenges with the domain's signing key. */
  readonly signTransaction?: TransactionSigner;
  /** Signs SEP-45 challenge entries with the domain's signing key. */
  readonly signAuthEntry?: EntrySigner;
}

/**
 * How to create the x402 scheme that builds payments: an advanced hook, for
 * tests and for payers the built-in scheme cannot sign for, such as contract
 * accounts (`C...`). The payer it is given signs only the authorization of
 * the transfer the SDK approved. Building the payment can be cancelled with
 * the caller's signal, but is not timed: the SDK cannot tell how long the
 * payer takes to sign.
 */
export type PaymentSchemeFactory = (
  payer: PaymentSigner,
  context: { readonly network: X402Network; readonly rpcUrl: string; readonly horizonUrl: string },
) => SchemeNetworkClient;

/** Configuration of {@link StellarKeyRecovery}. Only `network` is required. */
export interface StellarKeyRecoveryConfig {
  /** Which deployment to use: `'testnet'` or `'pubnet'`. */
  readonly network: NetworkName;
  /** Overrides the API's base URL, for example for a staging deployment. */
  readonly apiUrl?: string;
  /** Overrides the home domain whose `stellar.toml` the SDK trusts. */
  readonly homeDomain?: string;
  /** The Horizon server used to load accounts and submit transactions. */
  readonly horizonUrl?: string;
  /**
   * The Stellar RPC server used to build x402 payments and to check SEP-45
   * logins: the latest ledger before signing, and a simulation of the signed
   * call before sending it. Defaults to SDF's on testnet; required on pubnet
   * to pay for codes and to log in with SEP-45 (see
   * https://developers.stellar.org/docs/data/apis/rpc/providers).
   */
  readonly rpcUrl?: string;
  /**
   * Pins the server's signing key. The SDK then refuses a `stellar.toml` that
   * lists another one. Pin both this and `webAuthContractId` to skip loading
   * `stellar.toml` altogether.
   */
  readonly signingKey?: string;
  /** Pins the SEP-45 web auth contract, as `signingKey` does the key. */
  readonly webAuthContractId?: string;
  /** Verifies the wallet's own domain in logins. */
  readonly clientDomain?: ClientDomainConfig;
  /** The `fetch` to make requests with. Defaults to the platform's. */
  readonly fetch?: FetchLike;
  /** How long a request may take, in milliseconds. Default: 30 seconds. */
  readonly timeoutMs?: number;
  /** Where sessions are kept between calls. Default: in memory. */
  readonly tokenStore?: TokenStore;
  /** How to pay for codes. */
  readonly payments?: PaymentPreferences;
  /** Receives an event for each request and response, for logging and metrics. */
  readonly onEvent?: (event: SdkEvent) => void;
  /** Allows `http:` URLs, for a server on your own machine. Never enable it in production. */
  readonly allowHttp?: boolean;
  /**
   * Creates the x402 scheme that builds payments. Leave it out to use
   * `@x402/stellar`'s, which pays from `G...` accounts.
   */
  readonly paymentScheme?: PaymentSchemeFactory;
}

/** The configuration in use, after defaults. */
export interface ResolvedConfig {
  readonly network: NetworkName;
  readonly apiUrl: string;
  readonly homeDomain: string;
  readonly networkPassphrase: string;
  readonly horizonUrl: string;
  readonly rpcUrl: string | undefined;
  readonly x402Network: X402Network;
  readonly signingKey: string | undefined;
  readonly webAuthContractId: string | undefined;
  readonly clientDomain: ClientDomainConfig | undefined;
  readonly timeoutMs: number;
  readonly allowHttp: boolean;
  readonly payments: {
    readonly preferredAssets: readonly PaymentAsset[];
    readonly maxPricePerCode: Readonly<Record<PaymentAsset, string>>;
    readonly confirm: PaymentPreferences['confirm'];
    readonly fallbackToOtherAssets: boolean;
  };
  readonly paymentScheme: PaymentSchemeFactory | undefined;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_PRICE_PER_CODE: Readonly<Record<PaymentAsset, string>> = Object.freeze({
  XLM: '10',
  USDC: '1',
});

/** Resolves a configuration against its network's preset, checking every value. */
export function resolveConfig(config: StellarKeyRecoveryConfig): ResolvedConfig {
  if (typeof config !== 'object' || config === null) {
    throw new ConfigurationError('A configuration object is required', { code: 'invalid_config' });
  }
  const preset = NETWORKS[config.network];
  if (preset === undefined) {
    throw new ConfigurationError(
      `network must be 'testnet' or 'pubnet', got ${JSON.stringify(config.network)}`,
      { code: 'invalid_config' },
    );
  }
  const allowHttp = config.allowHttp === true;

  const homeDomain = config.homeDomain ?? preset.homeDomain;
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(homeDomain)) {
    throw new ConfigurationError(
      `homeDomain must be a domain name, got ${JSON.stringify(homeDomain)}`,
      {
        code: 'invalid_config',
      },
    );
  }
  if (config.signingKey !== undefined && !StrKey.isValidEd25519PublicKey(config.signingKey)) {
    throw new ConfigurationError('signingKey must be an account address (G...)', {
      code: 'invalid_config',
    });
  }
  if (config.webAuthContractId !== undefined && !StrKey.isValidContract(config.webAuthContractId)) {
    throw new ConfigurationError('webAuthContractId must be a contract address (C...)', {
      code: 'invalid_config',
    });
  }
  if (
    config.clientDomain !== undefined &&
    !/^[a-z0-9.-]+$/i.test(config.clientDomain.domain ?? '')
  ) {
    throw new ConfigurationError(
      'clientDomain.domain must be a plain domain name, without scheme, port or path',
      {
        code: 'invalid_config',
      },
    );
  }
  if (
    config.clientDomain?.signingKey !== undefined &&
    !StrKey.isValidEd25519PublicKey(config.clientDomain.signingKey)
  ) {
    throw new ConfigurationError('clientDomain.signingKey must be an account address (G...)', {
      code: 'invalid_config',
    });
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ConfigurationError('timeoutMs must be a positive number', { code: 'invalid_config' });
  }

  const payments = config.payments ?? {};
  const preferredAssets = payments.preferredAssets ?? ['XLM', 'USDC'];
  if (
    preferredAssets.length === 0 ||
    preferredAssets.some((asset) => asset !== 'XLM' && asset !== 'USDC')
  ) {
    throw new ConfigurationError("payments.preferredAssets must list 'XLM' and/or 'USDC'", {
      code: 'invalid_config',
    });
  }
  const maxPricePerCode = { ...DEFAULT_MAX_PRICE_PER_CODE, ...payments.maxPricePerCode };
  for (const [asset, price] of Object.entries(maxPricePerCode)) {
    if (!/^\d+(\.\d{1,7})?$/.test(price)) {
      throw new ConfigurationError(
        `payments.maxPricePerCode.${asset} must be a decimal amount, got ${price}`,
        {
          code: 'invalid_config',
        },
      );
    }
  }

  return {
    network: preset.name,
    apiUrl: url(config.apiUrl ?? preset.apiUrl, 'apiUrl', allowHttp),
    homeDomain,
    networkPassphrase: preset.networkPassphrase,
    horizonUrl: url(config.horizonUrl ?? preset.horizonUrl, 'horizonUrl', allowHttp),
    rpcUrl: config.rpcUrl !== undefined ? url(config.rpcUrl, 'rpcUrl', allowHttp) : preset.rpcUrl,
    x402Network: preset.x402Network,
    signingKey: config.signingKey,
    webAuthContractId: config.webAuthContractId,
    clientDomain: config.clientDomain,
    timeoutMs,
    allowHttp,
    payments: {
      preferredAssets: [...new Set(preferredAssets)],
      maxPricePerCode,
      confirm: payments.confirm,
      fallbackToOtherAssets: payments.fallbackToOtherAssets ?? true,
    },
    paymentScheme: config.paymentScheme,
  };
}

function url(value: string, name: string, allowHttp: boolean): string {
  const parsed = typeof value === 'string' ? parseHttpUrl(value) : undefined;
  if (parsed === undefined) {
    throw new ConfigurationError(`${name} is not a URL: ${JSON.stringify(value)}`, {
      code: 'invalid_config',
    });
  }
  if (parsed.protocol !== 'https' && !allowHttp) {
    throw new ConfigurationError(`${name} must be an https: URL, got ${value}`, {
      code: 'invalid_config',
    });
  }
  return value.replace(/\/+$/, '');
}

/** State shared by the parts of a client. */
export interface Context {
  readonly config: ResolvedConfig;
  readonly http: HttpClient;
  readonly tokens: TokenStore;
  /** The server's `stellar.toml` values, loaded once and kept. */
  serverConfig(signal?: AbortSignal): Promise<ServerConfig>;
  /**
   * The client domain's account: `clientDomain.signingKey`, or the
   * `SIGNING_KEY` of the domain's `stellar.toml`, loaded once and kept.
   *
   * @throws {ConfigurationError} if no client domain is configured
   */
  clientDomainAccount(signal?: AbortSignal): Promise<string>;
}

export function createContext(config: StellarKeyRecoveryConfig): Context {
  const resolved = resolveConfig(config);
  const http = new HttpClient({
    fetch: config.fetch,
    timeoutMs: resolved.timeoutMs,
    onEvent: config.onEvent,
  });
  const serverConfig = shared(() => loadServerConfig(http, resolved, undefined));
  const clientDomainAccount = shared(async () => {
    const clientDomain = resolved.clientDomain;
    if (clientDomain === undefined) {
      throw new ConfigurationError('No clientDomain is configured', { code: 'invalid_config' });
    }
    return (
      clientDomain.signingKey ??
      loadClientDomainAccount(http, clientDomain.domain, resolved.allowHttp, undefined)
    );
  });
  return {
    config: resolved,
    http,
    tokens: config.tokenStore ?? new MemoryTokenStore(),
    serverConfig: (signal) =>
      abortable(serverConfig(), signal, "Loading the server's stellar.toml"),
    clientDomainAccount: (signal) =>
      abortable(clientDomainAccount(), signal, "Loading the client domain's stellar.toml"),
  };
}

/**
 * Runs a load once and shares it. It runs without any caller's signal, as
 * every caller shares it: a caller that cancels stops only its own wait. A
 * failure is forgotten, so that the next call tries again.
 */
function shared<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    if (pending === undefined) {
      const started = load();
      pending = started;
      started.catch(() => {
        if (pending === started) pending = undefined;
      });
    }
    return pending;
  };
}
