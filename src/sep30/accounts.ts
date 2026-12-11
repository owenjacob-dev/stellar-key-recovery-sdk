import {
  FeeBumpTransaction,
  Keypair,
  type Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { forgetRefusedSession, getValidSession } from '../auth/store.js';
import type { Context } from '../config.js';
import { ApiError, SecurityError, ValidationError } from '../errors.js';
import type { ApiResponse, HttpRequest } from '../http.js';
import { base64ToBytes } from '../internal/encoding.js';
import { type Session, type SessionLike, tokenOf } from '../session.js';
import {
  type AuthMethodType,
  assertAccountAddress,
  isAccountAddress,
  isContractAddress,
  normalizeEmail,
  normalizePhoneNumber,
} from '../validation.js';

/** The most identities an account can list, and auth methods an identity can list. */
export const MAX_IDENTITIES = 10;
export const MAX_AUTH_METHODS = 10;

/** One way to prove an identity. */
export interface AuthMethod {
  /**
   * - `stellar_address`: an account (`G...`), proven with SEP-10, or a
   *   contract account (`C...`), proven with SEP-45.
   * - `phone_number`: an E.164 phone number, proven with a code.
   * - `email`: an email address, proven with a code.
   */
  readonly type: AuthMethodType;
  readonly value: string;
  /**
   * For a `phone_number` or `email`: the token that verifying a code for it
   * returned, proving the value is right. Leave it out to use the session
   * that `verifyCode` stored for the value.
   */
  readonly token?: string;
}

/** A person who can recover the account, and the ways they can prove it is them. */
export interface Identity {
  /**
   * Who the identity is, such as `'owner'` or `'sender'`. Free text, stored
   * and echoed back, that does not affect access.
   */
  readonly role?: string;
  /** From 1 to 10 ways to prove the identity. Any one of them is enough. */
  readonly authMethods: readonly AuthMethod[];
}

/**
 * An account as the server has it registered. Auth methods are never
 * returned, so that one identity's details are not revealed to another.
 */
export interface RegisteredAccount {
  /** The account (`G...`). */
  readonly address: string;
  readonly identities: readonly {
    readonly role: string | undefined;
    /** Whether the session used lists this identity. */
    readonly authenticated: boolean;
  }[];
  /**
   * The server's signing keys for this account, created for it alone, newest
   * first. Add the newest as a signer of the account on the network: until
   * then, the server's signatures cannot recover it.
   *
   * SEP-30 lets a server rotate keys, listing the new one first, and asks
   * clients to replace the old key on the account with it. The SDK does not
   * do that for you: `addServerSigner` adds the newest key but leaves older
   * ones on the account, and the signer analysis counts a key it is not told
   * about as one of the account's own. Remove an old key with
   * `skr.stellar.buildRemoveSignersTransaction`, and until then list it in
   * `otherRecoverySigners`. Stellar Key Recovery does not rotate keys.
   */
  readonly signers: readonly { readonly key: string }[];
}

/** A server signature for a transaction. */
export interface ServerSignature {
  /** The server's signing key for the account that signed. */
  readonly signingAddress: string;
  /** The Ed25519 signature of the transaction's hash, base64-encoded. */
  readonly signature: string;
  readonly traceId: string | undefined;
}

export interface OwnerRequest {
  /** The account (`G...`). */
  readonly address: string;
  /**
   * A SEP-10 session for the account itself. Leave it out to use the one
   * `loginWithSep10` stored for the account.
   */
  readonly session?: SessionLike;
  readonly signal?: AbortSignal;
}

export interface IdentitiesRequest extends OwnerRequest {
  readonly identities: readonly Identity[];
}

interface WireAccount {
  address: string;
  identities?: { role?: string; authenticated?: boolean }[];
  signers?: { key: string }[];
}

/**
 * Registers an account with its identities, and returns the server's new
 * signing key for it. Every `phone_number` and `email` needs a verification
 * token (see {@link AuthMethod.token}), so that a mistyped value can never be
 * used to recover the account.
 *
 * @throws {ApiError} `conflict` if the account is already registered
 */
export async function registerAccount(
  ctx: Context,
  request: IdentitiesRequest,
): Promise<RegisteredAccount> {
  assertAccountAddress(request.address, 'address');
  const identities = await identitiesToWire(ctx, request.identities, true);
  const bearer = await ownerBearer(ctx, request);
  const response = await apiAs<WireAccount>(ctx, bearer, {
    method: 'POST',
    url: accountUrl(ctx, request.address),
    json: { identities },
    signal: request.signal,
  });
  return accountFromWire(response.data, response.traceId);
}

/**
 * Replaces all of an account's identities: anything not in `identities` is
 * removed, so send the whole list. A phone number or email the account
 * already lists needs no token; a new one does. The signing key never changes.
 */
export async function updateAccount(
  ctx: Context,
  request: IdentitiesRequest,
): Promise<RegisteredAccount> {
  assertAccountAddress(request.address, 'address');
  const identities = await identitiesToWire(ctx, request.identities, false);
  const bearer = await ownerBearer(ctx, request);
  const response = await apiAs<WireAccount>(ctx, bearer, {
    method: 'PUT',
    url: accountUrl(ctx, request.address),
    json: { identities },
    signal: request.signal,
  });
  return accountFromWire(response.data, response.traceId);
}

/**
 * Returns an account's registration to its owner.
 *
 * @throws {ApiError} `not_found` if the account is not registered (or the session has no access to it)
 */
export async function getAccount(ctx: Context, request: OwnerRequest): Promise<RegisteredAccount> {
  assertAccountAddress(request.address, 'address');
  const bearer = await ownerBearer(ctx, request);
  const response = await apiAs<WireAccount>(ctx, bearer, {
    method: 'GET',
    url: accountUrl(ctx, request.address),
    signal: request.signal,
  });
  return accountFromWire(response.data, response.traceId);
}

/**
 * Deletes an account's registration and its signing key for good, and
 * returns what was deleted. The key stays a signer of the account on the
 * network until a `set_options` operation removes it.
 */
export async function deleteAccount(
  ctx: Context,
  request: OwnerRequest,
): Promise<RegisteredAccount> {
  assertAccountAddress(request.address, 'address');
  const bearer = await ownerBearer(ctx, request);
  const response = await apiAs<WireAccount>(ctx, bearer, {
    method: 'DELETE',
    url: accountUrl(ctx, request.address),
    signal: request.signal,
  });
  return accountFromWire(response.data, response.traceId);
}

/**
 * Lists every account a session gives access to: for an owner's session,
 * their own account; for an identity's session (a phone number, an email, or
 * a `stellar_address`), every account that lists it.
 *
 * It makes one request, without SEP-30's `after` cursor: Stellar Key
 * Recovery answers with every account at once, without pages.
 */
export async function listAccounts(
  ctx: Context,
  request: { readonly session: SessionLike; readonly signal?: AbortSignal },
): Promise<RegisteredAccount[]> {
  // Guards JavaScript callers that leave the request out: there is no stored
  // session to fall back on, as token stores cannot be listed.
  const response = await apiAs<{ accounts?: WireAccount[] }>(ctx, bearerOf(request?.session), {
    method: 'GET',
    url: `${ctx.config.apiUrl}/v1/accounts`,
    signal: request?.signal,
  });
  const accounts = response.data?.accounts;
  if (!Array.isArray(accounts)) {
    throw new ApiError('The account list response has no accounts', {
      code: 'invalid_response',
      status: response.status,
      traceId: response.traceId,
    });
  }
  return accounts.map((account) => accountFromWire(account, response.traceId));
}

export interface SignTransactionRequest {
  /** The account (`G...`) the transaction is for. */
  readonly address: string;
  /** The server's signing key for the account, from its registration's `signers`. */
  readonly signingAddress: string;
  /** The transaction, or its envelope as base64 XDR. Its source and every operation's must be the account. */
  readonly transaction: Transaction | string;
  /** A session for the account's owner or for one of its identities. */
  readonly session: SessionLike;
  readonly signal?: AbortSignal;
}

/**
 * Has the server sign a transaction for an account with its signing key.
 * The signature is checked against the transaction's hash on the configured
 * network before it is returned; add it with `attachServerSignature`.
 *
 * @throws {ValidationError} if the transaction is a fee bump, or has a source other than the account
 * @throws {SecurityError} if the signature does not verify
 */
export async function signTransaction(
  ctx: Context,
  request: SignTransactionRequest,
): Promise<ServerSignature> {
  assertAccountAddress(request.address, 'address');
  assertAccountAddress(request.signingAddress, 'signingAddress');
  const passphrase = ctx.config.networkPassphrase;
  const transaction = readTransaction(request.transaction, passphrase);
  assertTransactionFor(transaction, request.address);

  const response = await apiAs<{ signature?: string; network_passphrase?: string }>(
    ctx,
    bearerOf(request.session),
    {
      method: 'POST',
      url: `${accountUrl(ctx, request.address)}/sign/${encodeURIComponent(request.signingAddress)}`,
      json: { transaction: transaction.toXdr() },
      signal: request.signal,
    },
  );
  const { signature, network_passphrase: signedPassphrase } = response.data ?? {};
  if (signedPassphrase !== passphrase) {
    throw new SecurityError(
      `The server signed for the network "${String(signedPassphrase)}", not "${passphrase}"`,
      {
        code: 'network_mismatch',
        ...(response.traceId !== undefined && { traceId: response.traceId }),
      },
    );
  }
  if (
    typeof signature !== 'string' ||
    !verifySignature(request.signingAddress, transaction.hash(), signature)
  ) {
    throw new SecurityError("The server's signature does not verify against the transaction", {
      code: 'invalid_signature',
      ...(response.traceId !== undefined && { traceId: response.traceId }),
    });
  }
  return { signingAddress: request.signingAddress, signature, traceId: response.traceId };
}

/** Reads a transaction from base64 XDR, refusing fee bumps. */
export function readTransaction(
  transaction: Transaction | string,
  networkPassphrase: string,
): Transaction {
  if (typeof transaction !== 'string') return transaction;
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXdr(transaction, networkPassphrase);
  } catch (cause) {
    throw new ValidationError('transaction is not a valid transaction envelope', {
      code: 'invalid_transaction',
      field: 'transaction',
      cause,
    });
  }
  if (parsed instanceof FeeBumpTransaction) {
    throw new ValidationError(
      'The server does not sign fee bump transactions: have it sign the inner transaction, then wrap that',
      { code: 'invalid_transaction', field: 'transaction' },
    );
  }
  return parsed;
}

/** Checks that a transaction's source, and every operation's, is the account, as the server requires. */
export function assertTransactionFor(transaction: Transaction, address: string): void {
  if (transaction.source !== address) {
    throw new ValidationError("The transaction's source must be the account", {
      code: 'invalid_transaction',
      field: 'transaction',
    });
  }
  for (const operation of transaction.operations) {
    if (operation.source !== undefined && operation.source !== address) {
      throw new ValidationError("Every operation's source must be unset or the account", {
        code: 'invalid_transaction',
        field: 'transaction',
      });
    }
  }
}

/** Whether a base64 signature is a valid Ed25519 signature of `data` by `publicKey`. */
export function verifySignature(publicKey: string, data: Uint8Array, signature: string): boolean {
  try {
    return Keypair.fromPublicKey(publicKey).verify(data, base64ToBytes(signature));
  } catch {
    return false;
  }
}

function accountUrl(ctx: Context, address: string): string {
  return `${ctx.config.apiUrl}/v1/accounts/${encodeURIComponent(address)}`;
}

/** A token to send, and its session when there is one the SDK may have stored. */
interface Bearer {
  readonly token: string;
  readonly session: Session | undefined;
}

async function ownerBearer(ctx: Context, request: OwnerRequest): Promise<Bearer> {
  if (request.session !== undefined) return bearerOf(request.session);
  const session = await getValidSession(ctx, 'sep10', request.address);
  if (session === undefined) {
    throw new ValidationError(
      'No session for the account: log in as it with SEP-10 first (auth.loginWithSep10), or pass session',
      { code: 'session_required', field: 'session' },
    );
  }
  return { token: session.token, session };
}

function bearerOf(session: SessionLike | undefined): Bearer {
  const token = session === undefined ? undefined : tokenOf(session);
  if (typeof token !== 'string' || token === '') {
    throw new ValidationError(
      'A session is required: pass the Session that a login or verifyCode returned',
      { code: 'session_required', field: 'session' },
    );
  }
  return { token, session: typeof session === 'object' ? session : undefined };
}

/**
 * Sends a request with a session's token. A stored session the server
 * refuses (401) is forgotten, so that the next login signs a new challenge
 * instead of returning it again.
 */
async function apiAs<T>(
  ctx: Context,
  bearer: Bearer,
  request: Omit<HttpRequest, 'token'>,
): Promise<ApiResponse<T>> {
  try {
    return await ctx.http.api<T>({ ...request, token: bearer.token });
  } catch (error) {
    if (error instanceof ApiError && error.code === 'unauthorized' && bearer.session) {
      await forgetRefusedSession(ctx, bearer.session);
    }
    throw error;
  }
}

/**
 * Validates and normalises identities, and converts them to the API's
 * format, filling in verification tokens from stored sessions.
 */
async function identitiesToWire(
  ctx: Context,
  identities: readonly Identity[],
  requireTokens: boolean,
): Promise<
  { role?: string; auth_methods: { type: AuthMethodType; value: string; token?: string }[] }[]
> {
  if (!Array.isArray(identities) || identities.length === 0 || identities.length > MAX_IDENTITIES) {
    throw new ValidationError(`identities must list from 1 to ${MAX_IDENTITIES} identities`, {
      code: 'invalid_identities',
      field: 'identities',
    });
  }
  const wire = [];
  for (const [i, identity] of identities.entries()) {
    const field = `identities[${i}]`;
    const methods = identity?.authMethods;
    if (!Array.isArray(methods) || methods.length === 0 || methods.length > MAX_AUTH_METHODS) {
      throw new ValidationError(
        `${field}.authMethods must list from 1 to ${MAX_AUTH_METHODS} auth methods`,
        {
          code: 'invalid_identities',
          field: `${field}.authMethods`,
        },
      );
    }
    if (identity.role !== undefined && typeof identity.role !== 'string') {
      throw new ValidationError(`${field}.role must be a string`, {
        code: 'invalid_identities',
        field: `${field}.role`,
      });
    }
    const seen = new Set<string>();
    const authMethods = [];
    for (const [j, method] of methods.entries()) {
      const methodField = `${field}.authMethods[${j}]`;
      const value = normalizeAuthMethodValue(method, methodField);
      const key = `${method.type}:${value}`;
      if (seen.has(key)) {
        throw new ValidationError(`${methodField} repeats an auth method of the same identity`, {
          code: 'duplicate_auth_method',
          field: methodField,
        });
      }
      seen.add(key);
      let token = method.token;
      if (token === undefined && method.type !== 'stellar_address') {
        token = (await getValidSession(ctx, method.type, value))?.token;
      }
      if (token === undefined && requireTokens && method.type !== 'stellar_address') {
        throw new ValidationError(
          `${methodField} needs a verification token: verify a code for it first (auth.verifyCode), or pass its token`,
          { code: 'verification_required', field: methodField },
        );
      }
      authMethods.push({
        type: method.type,
        value,
        ...(token !== undefined && method.type !== 'stellar_address' && { token }),
      });
    }
    wire.push({
      ...(identity.role !== undefined && { role: identity.role }),
      auth_methods: authMethods,
    });
  }
  return wire;
}

function normalizeAuthMethodValue(method: AuthMethod, field: string): string {
  switch (method?.type) {
    case 'stellar_address':
      if (!isAccountAddress(method.value) && !isContractAddress(method.value)) {
        throw new ValidationError(
          `${field} must be an account (G...) or a contract account (C...)`,
          {
            code: 'invalid_address',
            field,
          },
        );
      }
      return method.value;
    case 'phone_number':
      return withField(() => normalizePhoneNumber(method.value), field);
    case 'email':
      return withField(() => normalizeEmail(method.value), field);
    default:
      throw new ValidationError(
        `${field}.type must be 'stellar_address', 'phone_number' or 'email'`,
        {
          code: 'invalid_auth_method',
          field,
        },
      );
  }
}

function withField(normalize: () => string, field: string): string {
  try {
    return normalize();
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new ValidationError(`${field}: ${error.message}`, {
        code: error.code,
        field,
        cause: error,
      });
    }
    throw error;
  }
}

function accountFromWire(
  account: WireAccount | undefined,
  traceId: string | undefined,
): RegisteredAccount {
  if (typeof account?.address !== 'string') {
    throw new ApiError('The account response has no address', {
      code: 'invalid_response',
      status: 200,
      traceId,
    });
  }
  return {
    address: account.address,
    identities: (account.identities ?? []).map((identity) => ({
      role: typeof identity?.role === 'string' ? identity.role : undefined,
      authenticated: identity?.authenticated === true,
    })),
    signers: (account.signers ?? [])
      .filter((signer) => typeof signer?.key === 'string')
      .map((signer) => ({ key: signer.key })),
  };
}
