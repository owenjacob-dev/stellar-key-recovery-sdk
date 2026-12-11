import type { FeeBumpTransaction, Transaction } from '@stellar/stellar-sdk';
import {
  type RequestCodeOptions,
  requestCode,
  type VerifyCodeOptions,
  verifyCode,
} from './auth/codes.js';
import { loginWithSep10, type Sep10LoginOptions } from './auth/sep10.js';
import { loginWithSep45, type Sep45LoginOptions } from './auth/sep45.js';
import { forgetSession, getValidSession } from './auth/store.js';
import {
  type Context,
  createContext,
  type ResolvedConfig,
  type StellarKeyRecoveryConfig,
} from './config.js';
import { AccountRecovery } from './flows/recovery.js';
import { RecoverySetup, type RecoverySetupOptions } from './flows/setup.js';
import {
  type BuyCodesOptions,
  buyCodes,
  type CodesPurchase,
  type CodesQuote,
  type QuoteCodesOptions,
  quoteCodes,
} from './payments/codes.js';
import {
  deleteAccount,
  getAccount,
  type IdentitiesRequest,
  listAccounts,
  type OwnerRequest,
  type RegisteredAccount,
  registerAccount,
  type ServerSignature,
  type SignTransactionRequest,
  signTransaction,
  updateAccount,
} from './sep30/accounts.js';
import type { Session, SessionKind, SessionLike } from './session.js';
import {
  type AccountState,
  loadAccount,
  type SubmittedTransaction,
  submitTransaction,
} from './stellar/horizon.js';
import {
  type AddSignersOptions,
  attachServerSignature,
  buildAddSignersTransaction,
  buildRecoveryTransaction,
  buildRemoveSignersTransaction,
  type RecoveryTransactionOptions,
  type RemoveSignersOptions,
  type SignerAnalysis,
  signedWeight,
} from './stellar/transactions.js';
import type { ServerConfig } from './stellar-toml.js';
import { normalizeEmail, normalizePhoneNumber } from './validation.js';

/** Logging in: SEP-10, SEP-45 and one-time codes. */
export interface AuthApi {
  /**
   * Logs in as a Stellar account (`G...`) with SEP-10. The challenge is
   * checked before anything signs it, and the client domain's key signs only
   * a challenge that asks for it.
   */
  loginWithSep10(options: Sep10LoginOptions): Promise<Session>;
  /**
   * Logs in as a contract account (`C...`) with SEP-45. The entries are
   * checked before anything signs them, and the call they authorize is
   * simulated through Stellar RPC before they are sent: on pubnet, pass
   * `rpcUrl`.
   */
  loginWithSep45(options: Sep45LoginOptions): Promise<Session>;
  /** Sends a one-time code to a phone number or email address with a prepaid code. */
  requestCode(options: RequestCodeOptions): Promise<string>;
  /** Checks a one-time code, and returns and stores a session for the phone number or email address. */
  verifyCode(options: VerifyCodeOptions): Promise<Session>;
  /** Returns the stored session for a subject, if it has not expired. */
  getSession(kind: SessionKind, subject: string): Promise<Session | undefined>;
  /** Forgets the stored session for a subject. */
  logout(kind: SessionKind, subject: string): Promise<void>;
}

/** Buying one-time codes with x402. */
export interface CodesApi {
  /** Asks what buying codes costs, without paying. */
  quote(options: QuoteCodesOptions): Promise<CodesQuote>;
  /** Buys codes for a phone number or email address. */
  buy(options: BuyCodesOptions): Promise<CodesPurchase>;
}

/** SEP-30: registrations, and the server's signatures. */
export interface AccountsApi {
  /** Registers an account with its identities. Needs the account's SEP-10 session. */
  register(request: IdentitiesRequest): Promise<RegisteredAccount>;
  /** Replaces an account's identities. Needs the account's SEP-10 session. */
  update(request: IdentitiesRequest): Promise<RegisteredAccount>;
  /** Returns an account's registration. Needs the account's SEP-10 session. */
  get(request: OwnerRequest): Promise<RegisteredAccount>;
  /** Deletes an account's registration and signing key. Needs the account's SEP-10 session. */
  delete(request: OwnerRequest): Promise<RegisteredAccount>;
  /**
   * Lists the accounts a session gives access to, in one request: the SDK
   * does not page with SEP-30's `after`, as Stellar Key Recovery answers with
   * every account at once.
   */
  list(request: {
    readonly session: SessionLike;
    readonly signal?: AbortSignal;
  }): Promise<RegisteredAccount[]>;
  /** Has the server sign a transaction for an account, and checks the signature. */
  sign(request: SignTransactionRequest): Promise<ServerSignature>;
}

/** Stellar helpers: accounts, transactions and signatures, on the configured network. */
export interface StellarApi {
  /** Loads an account's sequence number, thresholds and signers from Horizon. */
  loadAccount(address: string, signal?: AbortSignal): Promise<AccountState>;
  /** Submits a signed transaction to Horizon. */
  submitTransaction(
    transaction: Transaction | FeeBumpTransaction,
    signal?: AbortSignal,
  ): Promise<SubmittedTransaction>;
  /** Builds a transaction that adds recovery servers' keys as signers, and analyses the result. */
  buildAddSignersTransaction(options: AddSignersOptions): {
    transaction: Transaction;
    analysis: SignerAnalysis;
  };
  /** Builds a transaction that adds a new key to an account, and removes signers. */
  buildRecoveryTransaction(options: RecoveryTransactionOptions): Transaction;
  /** Builds a transaction that removes signers, such as a deleted registration's key, and analyses the result. */
  buildRemoveSignersTransaction(options: RemoveSignersOptions): {
    transaction: Transaction;
    analysis: SignerAnalysis;
  };
  /** Adds a server's signature to a transaction, after checking it. */
  attachServerSignature(
    transaction: Transaction,
    signature: { readonly signingAddress: string; readonly signature: string },
  ): Transaction;
  /** Sums the weights of the account's signers that have signed a transaction. */
  signedWeight(
    transaction: Transaction,
    account: AccountState,
  ): { weight: number; signers: string[] };
}

/**
 * The Stellar Key Recovery SDK: SEP-30 account recovery for wallets, with
 * SEP-10 and SEP-45 logins, phone and email verification, and codes paid for
 * with x402.
 *
 * ```ts
 * const skr = new StellarKeyRecovery({ network: 'testnet' });
 * ```
 *
 * Use {@link StellarKeyRecovery.setup} to protect an account and
 * {@link StellarKeyRecovery.recovery} to recover one; the `auth`, `codes`,
 * `accounts` and `stellar` namespaces give each API call on its own.
 */
export class StellarKeyRecovery {
  /** The configuration in use, after defaults. */
  readonly config: ResolvedConfig;
  readonly auth: AuthApi;
  readonly codes: CodesApi;
  readonly accounts: AccountsApi;
  readonly stellar: StellarApi;
  private readonly ctx: Context;

  constructor(config: StellarKeyRecoveryConfig) {
    const ctx = createContext(config);
    this.ctx = ctx;
    this.config = ctx.config;
    const passphrase = ctx.config.networkPassphrase;

    this.auth = Object.freeze({
      loginWithSep10: (options: Sep10LoginOptions) => loginWithSep10(ctx, options),
      loginWithSep45: (options: Sep45LoginOptions) => loginWithSep45(ctx, options),
      requestCode: (options: RequestCodeOptions) => requestCode(ctx, options),
      verifyCode: (options: VerifyCodeOptions) => verifyCode(ctx, options),
      getSession: async (kind: SessionKind, subject: string) =>
        getValidSession(ctx, kind, normalizeSubject(kind, subject)),
      logout: async (kind: SessionKind, subject: string) =>
        forgetSession(ctx, kind, normalizeSubject(kind, subject)),
    });
    this.codes = Object.freeze({
      quote: (options: QuoteCodesOptions) => quoteCodes(ctx, options),
      buy: (options: BuyCodesOptions) => buyCodes(ctx, options),
    });
    this.accounts = Object.freeze({
      register: (request: IdentitiesRequest) => registerAccount(ctx, request),
      update: (request: IdentitiesRequest) => updateAccount(ctx, request),
      get: (request: OwnerRequest) => getAccount(ctx, request),
      delete: (request: OwnerRequest) => deleteAccount(ctx, request),
      list: (request: { readonly session: SessionLike; readonly signal?: AbortSignal }) =>
        listAccounts(ctx, request),
      sign: (request: SignTransactionRequest) => signTransaction(ctx, request),
    });
    this.stellar = Object.freeze({
      loadAccount: (address: string, signal?: AbortSignal) => loadAccount(ctx, address, signal),
      submitTransaction: (transaction: Transaction | FeeBumpTransaction, signal?: AbortSignal) =>
        submitTransaction(ctx, transaction, signal),
      buildAddSignersTransaction: (options: AddSignersOptions) =>
        buildAddSignersTransaction(options, passphrase),
      buildRecoveryTransaction: (options: RecoveryTransactionOptions) =>
        buildRecoveryTransaction(options, passphrase),
      buildRemoveSignersTransaction: (options: RemoveSignersOptions) =>
        buildRemoveSignersTransaction(options, passphrase),
      attachServerSignature,
      signedWeight,
    });
  }

  /** Starts setting up recovery for an account. */
  setup(options: RecoverySetupOptions): RecoverySetup {
    return new RecoverySetup(this.ctx, options);
  }

  /** Starts recovering an account. */
  recovery(): AccountRecovery {
    return new AccountRecovery(this.ctx);
  }

  /** The server's signing key and auth endpoints, from its `stellar.toml` (loaded once). */
  serverConfig(signal?: AbortSignal): Promise<ServerConfig> {
    return this.ctx.serverConfig(signal);
  }
}

function normalizeSubject(kind: SessionKind, subject: string): string {
  if (kind === 'phone_number') return normalizePhoneNumber(subject);
  if (kind === 'email') return normalizeEmail(subject);
  return subject;
}
