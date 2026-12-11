import type { Transaction } from '@stellar/stellar-sdk';
import {
  type RequestCodeOptions,
  requestCode,
  type VerifyCodeOptions,
  verifyCode,
} from '../auth/codes.js';
import { sep10Login } from '../auth/sep10.js';
import type { Context } from '../config.js';
import { ApiError, HorizonError, ValidationError } from '../errors.js';
import {
  type BuyCodesOptions,
  buyCodes,
  type CodesPurchase,
  type CodesQuote,
  type QuoteCodesOptions,
  quoteCodes,
} from '../payments/codes.js';
import {
  deleteAccount,
  getAccount,
  type Identity,
  type RegisteredAccount,
  registerAccount,
  updateAccount,
} from '../sep30/accounts.js';
import type { Session } from '../session.js';
import type { PaymentSigner, TransactionSigner } from '../signers.js';
import {
  type AccountState,
  loadAccount,
  type SubmittedTransaction,
  submitTransaction,
} from '../stellar/horizon.js';
import {
  buildAddSignersTransaction,
  buildRemoveSignersTransaction,
  type SignerAnalysis,
  signForNetwork,
  type Thresholds,
  type TransactionOptions,
} from '../stellar/transactions.js';
import { assertAccountAddress } from '../validation.js';

export interface RecoverySetupOptions {
  /** The account to protect (`G...`). It must exist on the network to add the server's key. */
  readonly account: string;
  /**
   * Signs for the account: its SEP-10 logins and the transaction that adds
   * the server's key. Its weight must reach the account's high threshold.
   */
  readonly signer: TransactionSigner | readonly TransactionSigner[];
  /**
   * Pays for codes. Default: `signer`, when it can also sign authorization
   * entries (as {@link keypairSigner} can).
   */
  readonly payer?: PaymentSigner;
}

export interface AddServerSignerOptions extends TransactionOptions {
  /**
   * The weight of the server's key (1 to 255). Default: the account's high
   * threshold (at least 1), so that this server can recover the account on
   * its own. With two recovery servers, give each a weight that reaches the
   * threshold only together.
   */
  readonly weight?: number;
  /** A new weight for the master key. Default: unchanged. */
  readonly masterWeight?: number;
  /** New thresholds. Default: unchanged. */
  readonly thresholds?: Partial<Thresholds>;
  /**
   * Keys of other recovery servers already among the account's signers, and
   * older keys of this one after a key rotation. Any signer not listed counts
   * as one of the account's own keys.
   */
  readonly otherRecoverySigners?: readonly string[];
  /** Build the transaction even if the owner would be locked out, or recovery could never succeed. */
  readonly allowUnsafe?: boolean;
  /** The registration, if you have it; otherwise it is fetched. */
  readonly registration?: RegisteredAccount;
  readonly signal?: AbortSignal;
}

export interface UnregisterOptions extends TransactionOptions {
  /**
   * Keys of other recovery servers that stay among the account's signers.
   * List them: any signer not listed counts as one of the account's own keys.
   */
  readonly otherRecoverySigners?: readonly string[];
  /** Remove the server's key even if the account's own keys would no longer reach its high threshold. */
  readonly allowUnsafe?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Sets up recovery for an account, one step at a time, so that a wallet can
 * show its own screens between them:
 *
 * 1. `buyCodes` for each phone number and email the account will list (the
 *    account cannot pay for codes once it needs recovering, so buy some for
 *    later recoveries too),
 * 2. `requestCode` and `verifyCode` for each of them,
 * 3. `register` the account's identities (it logs in first if needed, and
 *    uses the sessions `verifyCode` stored as proof of each value),
 * 4. `addServerSigner`, which adds the server's key as a signer of the account.
 */
export class RecoverySetup {
  /** The account being protected. */
  readonly account: string;
  private readonly ctx: Context;
  private readonly signer: TransactionSigner | readonly TransactionSigner[];
  private readonly payer: PaymentSigner | undefined;

  constructor(ctx: Context, options: RecoverySetupOptions) {
    assertAccountAddress(options.account, 'account');
    this.ctx = ctx;
    this.account = options.account;
    this.signer = options.signer;
    this.payer = options.payer ?? asPaymentSigner(options.signer);
  }

  /** Logs in as the account with SEP-10, reusing a stored session that is still valid. */
  async login(
    options: { readonly reuse?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<Session> {
    return (await this.sep10Login(options)).session;
  }

  /** What buying codes costs, without paying. */
  quoteCodes(options: QuoteCodesOptions): Promise<CodesQuote> {
    return quoteCodes(this.ctx, options);
  }

  /** Buys codes for a phone number or email address, paid by `payer`. */
  async buyCodes(
    options: Omit<BuyCodesOptions, 'payer'> & { readonly payer?: PaymentSigner },
  ): Promise<CodesPurchase> {
    const payer = options.payer ?? this.payer;
    if (payer === undefined) {
      throw new ValidationError(
        'A payer is needed to buy codes: pass payer, here or when setting up',
        {
          code: 'payer_required',
          field: 'payer',
        },
      );
    }
    return buyCodes(this.ctx, { ...options, payer });
  }

  /** Sends a code to a phone number or email address, which must have a prepaid code. */
  requestCode(options: RequestCodeOptions): Promise<string> {
    return requestCode(this.ctx, options);
  }

  /** Checks the code the user received, and stores the session that proves the value. */
  verifyCode(options: VerifyCodeOptions): Promise<Session> {
    return verifyCode(this.ctx, options);
  }

  /** Registers the account with its identities, and returns its registration with the server's signing key. */
  async register(options: {
    readonly identities: readonly Identity[];
    readonly signal?: AbortSignal;
  }): Promise<RegisteredAccount> {
    return this.asOwner(options, (session) =>
      registerAccount(this.ctx, {
        address: this.account,
        identities: options.identities,
        session,
        ...signalOf(options),
      }),
    );
  }

  /** Replaces the account's identities with the ones given. */
  async update(options: {
    readonly identities: readonly Identity[];
    readonly signal?: AbortSignal;
  }): Promise<RegisteredAccount> {
    return this.asOwner(options, (session) =>
      updateAccount(this.ctx, {
        address: this.account,
        identities: options.identities,
        session,
        ...signalOf(options),
      }),
    );
  }

  /** Returns the account's registration. */
  async registration(options: { readonly signal?: AbortSignal } = {}): Promise<RegisteredAccount> {
    return this.asOwner(options, (session) =>
      getAccount(this.ctx, { address: this.account, session, ...signalOf(options) }),
    );
  }

  /**
   * Builds the transaction that adds the server's signing key as a signer of
   * the account, and analyses what the account's signers can do afterwards.
   */
  async buildAddServerSignerTransaction(
    options: AddServerSignerOptions = {},
  ): Promise<{ transaction: Transaction; analysis: SignerAnalysis; signingKey: string }> {
    const { transaction, analysis, signingKey } = await this.prepareAddServerSigner(options);
    return { transaction, analysis, signingKey };
  }

  /**
   * Adds the server's signing key as a signer of the account: builds the
   * transaction, has `signer` sign it, and submits it. Submits nothing if the
   * key is already a signer of that weight and nothing else is to change.
   */
  async addServerSigner(options: AddServerSignerOptions = {}): Promise<{
    submitted: SubmittedTransaction | undefined;
    analysis: SignerAnalysis;
    signingKey: string;
  }> {
    const { transaction, analysis, signingKey, alreadyDone, account } =
      await this.prepareAddServerSigner(options);
    if (alreadyDone) return { submitted: undefined, analysis, signingKey };
    const signed = await signForNetwork(
      transaction,
      this.signer,
      account,
      this.ctx.config.networkPassphrase,
      this.account,
    );
    const submitted = await submitTransaction(this.ctx, signed, options.signal);
    return { submitted, analysis, signingKey };
  }

  /**
   * Turns recovery off for the account. It removes the server's key from the
   * account's signers, with a transaction that `signer` signs, then deletes
   * the registration and the key. The key goes first, so that the server can
   * no longer sign for the account even if the deletion fails: call it again
   * to finish. If the key is not a signer, or the account is not on the
   * network, only the registration is deleted.
   */
  async unregister(options: UnregisterOptions = {}): Promise<{
    deleted: RegisteredAccount;
    submitted: SubmittedTransaction | undefined;
  }> {
    const registration = await this.registration(signalOf(options));
    const account = await loadAccount(this.ctx, this.account, options.signal).catch(
      (error: unknown) => {
        if (error instanceof HorizonError && error.code === 'account_not_found') return undefined;
        throw error;
      },
    );
    const keys = registration.signers
      .map((signer) => signer.key)
      .filter((key) => account?.signers.some((s) => s.key === key && s.weight > 0));
    let submitted: SubmittedTransaction | undefined;
    if (account !== undefined && keys.length > 0) {
      const { transaction } = buildRemoveSignersTransaction(
        {
          account,
          keys,
          ...(options.otherRecoverySigners !== undefined && {
            otherRecoverySigners: options.otherRecoverySigners,
          }),
          ...(options.allowUnsafe !== undefined && { allowUnsafe: options.allowUnsafe }),
          ...(options.fee !== undefined && { fee: options.fee }),
          ...(options.timeoutSeconds !== undefined && { timeoutSeconds: options.timeoutSeconds }),
        },
        this.ctx.config.networkPassphrase,
      );
      const signed = await signForNetwork(
        transaction,
        this.signer,
        account,
        this.ctx.config.networkPassphrase,
        this.account,
      );
      submitted = await submitTransaction(this.ctx, signed, options.signal);
    }
    const deleted = await this.asOwner(options, (session) =>
      deleteAccount(this.ctx, { address: this.account, session, ...signalOf(options) }),
    );
    return { deleted, submitted };
  }

  /**
   * Runs a request as the account's owner. If the server refuses a stored
   * session (revoked, or expired before the device's clock says), it logs in
   * again with a new challenge and tries once more.
   */
  private async asOwner<T>(
    options: { readonly signal?: AbortSignal },
    run: (session: Session) => Promise<T>,
  ): Promise<T> {
    const { session, reused } = await this.sep10Login(signalOf(options));
    try {
      return await run(session);
    } catch (error) {
      if (!reused || !(error instanceof ApiError && error.code === 'unauthorized')) throw error;
      return run((await this.sep10Login({ ...signalOf(options), reuse: false })).session);
    }
  }

  private sep10Login(options: {
    readonly reuse?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{ session: Session; reused: boolean }> {
    return sep10Login(this.ctx, {
      account: this.account,
      signer: this.signer,
      ...(options.reuse !== undefined && { reuse: options.reuse }),
      ...(options.signal !== undefined && { signal: options.signal }),
    });
  }

  private async prepareAddServerSigner(options: AddServerSignerOptions): Promise<{
    transaction: Transaction;
    analysis: SignerAnalysis;
    signingKey: string;
    alreadyDone: boolean;
    account: AccountState;
  }> {
    const registration = options.registration ?? (await this.registration(signalOf(options)));
    const signingKey = registration.signers[0]?.key;
    if (signingKey === undefined) {
      throw new ValidationError('The registration has no signing key', {
        code: 'no_signing_key',
        field: 'registration',
      });
    }
    const account = await loadAccount(this.ctx, this.account, options.signal);
    const weight =
      options.weight ?? Math.max(options.thresholds?.high ?? account.thresholds.high, 1);
    const { transaction, analysis } = buildAddSignersTransaction(
      {
        account,
        signers: [{ key: signingKey, weight }],
        ...(options.masterWeight !== undefined && { masterWeight: options.masterWeight }),
        ...(options.thresholds !== undefined && { thresholds: options.thresholds }),
        ...(options.otherRecoverySigners !== undefined && {
          otherRecoverySigners: options.otherRecoverySigners,
        }),
        ...(options.allowUnsafe !== undefined && { allowUnsafe: options.allowUnsafe }),
        ...(options.fee !== undefined && { fee: options.fee }),
        ...(options.timeoutSeconds !== undefined && { timeoutSeconds: options.timeoutSeconds }),
      },
      this.ctx.config.networkPassphrase,
    );
    const alreadyDone =
      transaction.operations.length === 1 &&
      account.signers.some((signer) => signer.key === signingKey && signer.weight === weight);
    return { transaction, analysis, signingKey, alreadyDone, account };
  }
}

function asPaymentSigner(signer: RecoverySetupOptions['signer']): PaymentSigner | undefined {
  const candidate = Array.isArray(signer) ? undefined : (signer as Partial<PaymentSigner>);
  return candidate !== undefined &&
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof candidate.address === 'string' &&
    typeof candidate.signAuthEntry === 'function'
    ? (candidate as PaymentSigner)
    : undefined;
}

function signalOf(options: { readonly signal?: AbortSignal }): { signal?: AbortSignal } {
  return options.signal !== undefined ? { signal: options.signal } : {};
}
