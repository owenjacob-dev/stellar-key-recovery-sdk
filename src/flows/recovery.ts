import type { Transaction } from '@stellar/stellar-sdk';
import {
  type RequestCodeOptions,
  requestCode,
  type VerifyCodeOptions,
  verifyCode,
} from '../auth/codes.js';
import { loginWithSep10, type Sep10LoginOptions } from '../auth/sep10.js';
import { loginWithSep45, type Sep45LoginOptions } from '../auth/sep45.js';
import type { Context } from '../config.js';
import { ApiError, RecoveryError } from '../errors.js';
import { bytesToHex } from '../internal/encoding.js';
import {
  listAccounts,
  type RegisteredAccount,
  type ServerSignature,
  signTransaction,
} from '../sep30/accounts.js';
import { isSessionExpired, type Session } from '../session.js';
import type { TransactionSigner } from '../signers.js';
import { loadAccount, submitTransaction } from '../stellar/horizon.js';
import {
  attachServerSignature,
  buildRecoveryTransaction,
  dropUnusedSignatures,
  requiredWeight,
  signedWeight,
  signForNetwork,
  type TransactionOptions,
} from '../stellar/transactions.js';
import { assertAccountAddress } from '../validation.js';

/** An account the identities proven can recover. */
export interface RecoverableAccount {
  readonly account: RegisteredAccount;
  /** The sessions that give access to it. */
  readonly sessions: readonly Session[];
}

export interface RecoverOptions extends TransactionOptions {
  /** The account to recover (`G...`). */
  readonly account: string;
  /** The user's new key (`G...`): the wallet generates it, and keeps its secret. */
  readonly newSigner: string;
  /** The new key's weight. Default: the account's high threshold (at least 1). */
  readonly weight?: number;
  /**
   * Signers to remove, such as the lost key. Naming the account itself
   * disables its master key, as when the lost key was the account's own.
   */
  readonly removeSigners?: readonly string[];
  /**
   * Other signers to sign the transaction with after the server, in turn,
   * while the signatures do not yet reach the high threshold.
   */
  readonly additionalSigners?: TransactionSigner | readonly TransactionSigner[];
  /** Submit the transaction once its signatures reach the high threshold. Default: `true`. */
  readonly submit?: boolean;
  readonly signal?: AbortSignal;
}

export interface RecoveryResult {
  /**
   * - `submitted`: the transaction is on the network, and the new key is a signer.
   * - `signed`: its signatures reach the high threshold; it was not submitted (`submit: false`).
   * - `incomplete`: it needs more signatures, worth `requiredWeight - signedWeight`,
   *   such as another recovery server's. Collect them and submit it yourself.
   */
  readonly status: 'submitted' | 'signed' | 'incomplete';
  /** The recovery transaction, with the signatures collected. */
  readonly transaction: Transaction;
  /** The transaction's hash, in hex. */
  readonly hash: string;
  /** The total weight of the valid signatures on the transaction. */
  readonly signedWeight: number;
  /**
   * The weight the transaction needs: the account's high threshold, and at
   * least 1 (its low threshold, if that is higher).
   */
  readonly requiredWeight: number;
  readonly serverSignatures: readonly ServerSignature[];
  /** The ledger the transaction was included in, once submitted. */
  readonly ledger: number | undefined;
}

/**
 * Recovers an account for a user who has lost its key:
 *
 * 1. prove an identity the account lists, with `requestCode` and
 *    `verifyCode`, `loginWithSep10` or `loginWithSep45` (or several),
 * 2. `findAccounts` to list the accounts those identities can recover,
 * 3. `recover` one: the server signs a transaction that adds the user's new
 *    key, and the SDK checks the signature and submits the transaction.
 */
export class AccountRecovery {
  private readonly ctx: Context;
  private readonly held: Session[] = [];

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  /** The sessions proven so far that have not expired. */
  get sessions(): readonly Session[] {
    return this.held.filter((session) => !isSessionExpired(session, 0));
  }

  /** Sends a code to a phone number or email address the account lists. */
  requestCode(options: RequestCodeOptions): Promise<string> {
    return requestCode(this.ctx, options);
  }

  /** Checks the code the user received, and keeps the session it proves. */
  async verifyCode(options: VerifyCodeOptions): Promise<Session> {
    return this.useSession(await verifyCode(this.ctx, options));
  }

  /** Logs in as an account the recovered account lists as a `stellar_address`. */
  async loginWithSep10(options: Sep10LoginOptions): Promise<Session> {
    return this.useSession(await loginWithSep10(this.ctx, options));
  }

  /** Logs in as a contract account the recovered account lists as a `stellar_address`. */
  async loginWithSep45(options: Sep45LoginOptions): Promise<Session> {
    return this.useSession(await loginWithSep45(this.ctx, options));
  }

  /** Adds a session obtained elsewhere. */
  useSession(session: Session): Session {
    const index = this.held.findIndex(
      (held) => held.kind === session.kind && held.subject === session.subject,
    );
    if (index === -1) this.held.push(session);
    else this.held[index] = session;
    return session;
  }

  /** Lists the accounts the identities proven can recover, with each one's server signing keys. */
  async findAccounts(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<RecoverableAccount[]> {
    const sessions = this.sessions;
    if (sessions.length === 0) {
      throw new RecoveryError(
        'Prove an identity first: verify a code, or log in with SEP-10 or SEP-45',
        {
          code: 'no_identity',
        },
      );
    }
    const found = new Map<string, { account: RegisteredAccount; sessions: Session[] }>();
    let rejected: ApiError | undefined;
    let accepted = 0;
    for (const session of sessions) {
      let accounts: RegisteredAccount[];
      try {
        accounts = await listAccounts(this.ctx, {
          session,
          ...(options.signal && { signal: options.signal }),
        });
      } catch (error) {
        // An expired or revoked session proves nothing: skip it, and drop it.
        if (error instanceof ApiError && error.code === 'unauthorized') {
          rejected = error;
          const index = this.held.indexOf(session);
          if (index !== -1) this.held.splice(index, 1);
          continue;
        }
        throw error;
      }
      accepted++;
      for (const account of accounts) {
        const entry = found.get(account.address);
        if (entry === undefined) found.set(account.address, { account, sessions: [session] });
        else entry.sessions.push(session);
      }
    }
    if (accepted === 0 && rejected !== undefined) {
      throw new RecoveryError(
        'Every session proven has expired or was refused: prove an identity again',
        {
          code: 'session_expired',
          cause: rejected,
          ...(rejected.traceId !== undefined && { traceId: rejected.traceId }),
        },
      );
    }
    return [...found.values()];
  }

  /**
   * Recovers an account: builds a transaction that adds `newSigner`, has the
   * server sign it with its keys that are signers of the account, checks each
   * signature, adds `additionalSigners`' signatures, and, once they reach the
   * account's high threshold, submits it. It collects signatures only until
   * they reach the threshold, as the network refuses a transaction with more
   * than it needs.
   *
   * @throws {RecoveryError} `no_access` if no identity proven gives access to
   *   the account, or `server_not_signer` if the server's key is not a signer
   *   of the account on the network
   */
  async recover(options: RecoverOptions): Promise<RecoveryResult> {
    assertAccountAddress(options.account, 'account');
    const signal = options.signal !== undefined ? { signal: options.signal } : {};
    const recoverable = (await this.findAccounts(signal)).find(
      ({ account }) => account.address === options.account,
    );
    if (recoverable === undefined) {
      throw new RecoveryError('None of the identities proven can recover this account', {
        code: 'no_access',
      });
    }

    const account = await loadAccount(this.ctx, options.account, options.signal);
    const serverKeys = recoverable.account.signers
      .map((signer) => signer.key)
      .filter((key) => account.signers.some((signer) => signer.key === key && signer.weight > 0));
    if (serverKeys.length === 0) {
      throw new RecoveryError(
        "The server's signing key is not a signer of the account on the network, so it cannot recover it",
        { code: 'server_not_signer' },
      );
    }

    const passphrase = this.ctx.config.networkPassphrase;
    let transaction = buildRecoveryTransaction(
      {
        account,
        newSigner: options.newSigner,
        ...(options.weight !== undefined && { weight: options.weight }),
        ...(options.removeSigners !== undefined && { removeSigners: options.removeSigners }),
        ...(options.fee !== undefined && { fee: options.fee }),
        ...(options.timeoutSeconds !== undefined && { timeoutSeconds: options.timeoutSeconds }),
      },
      passphrase,
    );

    const session = recoverable.sessions[0] as Session;
    const needed = requiredWeight(account);
    const reached = (): boolean => signedWeight(transaction, account).weight >= needed;
    const serverSignatures: ServerSignature[] = [];
    for (const signingAddress of serverKeys) {
      if (reached()) break;
      const signature = await signTransaction(this.ctx, {
        address: options.account,
        signingAddress,
        transaction,
        session,
        ...signal,
      });
      attachServerSignature(transaction, signature);
      serverSignatures.push(signature);
    }
    if (options.additionalSigners !== undefined && !reached()) {
      transaction = await signForNetwork(
        transaction,
        options.additionalSigners,
        account,
        passphrase,
      );
    }

    const weight = dropUnusedSignatures(transaction, account, needed);
    const complete = weight >= needed;
    const result = {
      transaction,
      hash: bytesToHex(transaction.hash()),
      signedWeight: weight,
      requiredWeight: needed,
      serverSignatures,
    };
    if (!complete) return { ...result, status: 'incomplete', ledger: undefined };
    if (options.submit === false) return { ...result, status: 'signed', ledger: undefined };
    const submitted = await submitTransaction(this.ctx, transaction, options.signal);
    return { ...result, hash: submitted.hash, status: 'submitted', ledger: submitted.ledger };
  }
}
