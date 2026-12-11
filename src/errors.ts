/**
 * Every error the SDK throws is a {@link StellarKeyRecoveryError}. Its `code`
 * is stable and machine-readable; its subclass says where the failure came
 * from, so a wallet can handle them with `instanceof`:
 *
 * - {@link ApiError}: the Stellar Key Recovery API answered with an error.
 * - {@link NetworkError}: the request did not complete (offline, timeout, aborted).
 * - {@link ValidationError}: the SDK refused the input before sending anything.
 * - {@link SecurityError}: a response failed one of the SDK's security checks.
 * - {@link PaymentError}: buying codes with x402 failed.
 * - {@link HorizonError}: Horizon refused a request or a transaction.
 * - {@link RpcError}: Stellar RPC refused a request.
 * - {@link RecoveryError}: an account could not be recovered as asked.
 * - {@link ConfigurationError}: the SDK is not configured for what was asked.
 */
export class StellarKeyRecoveryError extends Error {
  override readonly name: string = 'StellarKeyRecoveryError';
  /** A stable, machine-readable code for the failure. */
  readonly code: string;
  /**
   * The `X-Trace-Id` of the API response behind the failure, when there was
   * one. Keep it with your record of the request and quote it when reporting a
   * problem to the service.
   */
  readonly traceId: string | undefined;

  constructor(message: string, options: { code: string; traceId?: string; cause?: unknown }) {
    super(message);
    this.code = options.code;
    this.traceId = options.traceId;
    if (options.cause !== undefined) {
      // Assigned rather than passed to super() for engines without `Error` cause support.
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
  }
}

/** Codes of {@link ApiError}, derived from the response status. */
export type ApiErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'payment_required'
  | 'not_found'
  | 'conflict'
  | 'payload_too_large'
  | 'rate_limited'
  | 'server_error'
  | 'unavailable'
  | 'http_error'
  | 'invalid_response';

/** Why `POST /v1/auth/sep10` refused a signed challenge. */
export type Sep10FailureReason =
  | 'invalid_challenge'
  | 'challenge_not_found'
  | 'challenge_expired'
  | 'challenge_mismatch'
  | 'unsupported_home_domain'
  | 'invalid_account'
  | 'invalid_signatures'
  | 'threshold_not_met';

/** Why `POST /v1/auth/sep45` refused signed authorization entries. */
export type Sep45FailureReason =
  | 'invalid_challenge'
  | 'challenge_not_found'
  | 'challenge_expired'
  | 'challenge_mismatch'
  | 'unsupported_home_domain'
  | 'authorization_failed'
  | 'unexpected_effects';

/**
 * The API answered with an error status. `code` follows the status (see
 * {@link ApiErrorCode}); `serverMessage` is the API's own `error` message, and
 * `reason` says which check a signed SEP-10 or SEP-45 challenge failed.
 *
 * The API answers 404 both for accounts that are not registered and for
 * accounts the token has no access to, on purpose: the two cannot be told apart.
 */
export class ApiError extends StellarKeyRecoveryError {
  override readonly name: string = 'ApiError';
  declare readonly code: ApiErrorCode;
  /** The HTTP status of the response. */
  readonly status: number;
  /** The `error` message from the response body, if it had one. */
  readonly serverMessage: string | undefined;
  /** For a refused SEP-10 or SEP-45 challenge, the check it failed. */
  readonly reason: Sep10FailureReason | Sep45FailureReason | undefined;

  constructor(
    message: string,
    options: {
      code: ApiErrorCode;
      status: number;
      serverMessage?: string | undefined;
      reason?: string | undefined;
      traceId?: string | undefined;
      cause?: unknown;
    },
  ) {
    super(message, {
      code: options.code,
      ...(options.traceId !== undefined && { traceId: options.traceId }),
      ...(options.cause !== undefined && { cause: options.cause }),
    });
    this.status = options.status;
    this.serverMessage = options.serverMessage;
    this.reason = options.reason as Sep10FailureReason | Sep45FailureReason | undefined;
  }
}

/** Codes of {@link NetworkError}. */
export type NetworkErrorCode = 'network_error' | 'timeout' | 'aborted';

/**
 * A request did not complete: the network failed, the SDK's timeout passed,
 * or the caller's `AbortSignal` fired. Whether the server acted on it is unknown.
 */
export class NetworkError extends StellarKeyRecoveryError {
  override readonly name: string = 'NetworkError';
  declare readonly code: NetworkErrorCode;

  constructor(message: string, options: { code: NetworkErrorCode; cause?: unknown }) {
    super(message, options);
  }
}

/**
 * The SDK refused its input before sending anything: a malformed phone
 * number, email, code or address, an identity list the API would refuse, or a
 * signer configuration that would lock the account's owner out.
 */
export class ValidationError extends StellarKeyRecoveryError {
  override readonly name: string = 'ValidationError';
  /** The input the problem is in, when there is one. */
  readonly field: string | undefined;

  constructor(message: string, options: { code: string; field?: string; cause?: unknown }) {
    super(message, options);
    this.field = options.field;
  }
}

/**
 * A response failed one of the SDK's security checks, so the SDK stopped
 * rather than sign or send anything: a challenge not signed by the server's
 * key, a network passphrase other than the configured one, a signature that
 * does not verify, a `stellar.toml` that does not match pinned values, or a
 * payment authorization other than the transfer approved
 * (`unexpected_authorization`). Treat it as a possible attack, not a
 * transient failure.
 */
export class SecurityError extends StellarKeyRecoveryError {
  override readonly name: string = 'SecurityError';
}

/** Codes of {@link PaymentError}. */
export type PaymentErrorCode =
  /** The wallet's `confirm` callback declined the payment. */
  | 'declined'
  /** The server offered no option the SDK may pay: see `rejected` for why. */
  | 'no_acceptable_option'
  /** An option asked for payment to an account other than the server's signing key. */
  | 'pay_to_mismatch'
  /** Every acceptable option costs more than the configured maximum. */
  | 'price_too_high'
  /** The payer holds too little of the asset. */
  | 'insufficient_balance'
  /** The payer has no trustline to the asset. */
  | 'trustline_missing'
  /** The payment could not be built or signed. */
  | 'payment_failed'
  /** The server refused the payment before settling it; see `serverReason`. */
  | 'payment_refused'
  /** The payment could not be settled on the network; see `serverReason`. */
  | 'settlement_failed'
  /** Codes cannot be bought now (503); nothing was bought. Retry later. */
  | 'unavailable'
  /**
   * The payment was signed and sent, but its outcome is unknown: no answer
   * came back (a timeout, a cancellation or a lost connection), or the
   * server failed after receiving it. The codes may have been bought, so
   * check the payer's account for the transfer in `payment` before paying again.
   */
  | 'payment_unknown';

/** A payment the SDK signed and sent without learning whether it was settled. */
export interface SentPayment {
  /** `XLM` or `USDC`. */
  readonly asset: string;
  /** As a decimal amount of the asset. */
  readonly amount: string;
  /** In the asset's smallest unit. */
  readonly atomicAmount: string;
  /** The account it pays: the server's signing key. */
  readonly payTo: string;
  /** The account that pays. */
  readonly payer: string;
  readonly network: string;
}

/** An option the server offered that the SDK did not accept, and why. */
export interface RejectedPaymentOption {
  readonly asset: string;
  readonly amount: string;
  readonly payTo: string;
  readonly network: string;
  readonly reason:
    | 'pay_to_mismatch'
    | 'network_mismatch'
    | 'unsupported_asset'
    | 'price_too_high'
    | 'invalid';
}

/**
 * Buying codes failed, and nothing was bought: `code` says why. After
 * `settlement_failed` the payment was signed but did not settle on the
 * network; buy again with a new payment. If funds ever seem to have moved
 * without codes, report it with the `traceId`.
 */
export class PaymentError extends StellarKeyRecoveryError {
  override readonly name: string = 'PaymentError';
  declare readonly code: PaymentErrorCode;
  /** The x402 error reason the server gave (for example `insufficient_funds`), if any. */
  readonly serverReason: string | undefined;
  /** The asset involved (`XLM` or `USDC`), if known. */
  readonly asset: string | undefined;
  /** The options the server offered that the SDK did not accept. */
  readonly rejected: readonly RejectedPaymentOption[];
  /** For `payment_unknown`: the payment that was sent. */
  readonly payment: SentPayment | undefined;

  constructor(
    message: string,
    options: {
      code: PaymentErrorCode;
      serverReason?: string | undefined;
      asset?: string | undefined;
      rejected?: readonly RejectedPaymentOption[];
      payment?: SentPayment | undefined;
      traceId?: string | undefined;
      cause?: unknown;
    },
  ) {
    super(message, {
      code: options.code,
      ...(options.traceId !== undefined && { traceId: options.traceId }),
      ...(options.cause !== undefined && { cause: options.cause }),
    });
    this.serverReason = options.serverReason;
    this.asset = options.asset;
    this.rejected = options.rejected ?? [];
    this.payment = options.payment;
  }
}

/** Codes of {@link HorizonError}. */
export type HorizonErrorCode =
  | 'account_not_found'
  | 'transaction_failed'
  | 'timeout'
  | 'horizon_error'
  | 'invalid_response';

/**
 * Horizon refused a request or a transaction. For a failed transaction,
 * `resultCodes` holds Horizon's result codes, such as `tx_bad_auth`. A
 * `timeout` means Horizon did not answer in time: the transaction may still
 * succeed, so check its `hash` before building another.
 */
export class HorizonError extends StellarKeyRecoveryError {
  override readonly name: string = 'HorizonError';
  declare readonly code: HorizonErrorCode;
  /** The HTTP status of Horizon's response. */
  readonly status: number;
  /** For a failed transaction, the transaction's and its operations' result codes. */
  readonly resultCodes: { transaction?: string; operations?: string[] } | undefined;

  constructor(
    message: string,
    options: {
      code: HorizonErrorCode;
      status: number;
      resultCodes?: { transaction?: string; operations?: string[] } | undefined;
      cause?: unknown;
    },
  ) {
    super(message, options);
    this.status = options.status;
    this.resultCodes = options.resultCodes;
  }
}

/** Codes of {@link RpcError}. */
export type RpcErrorCode = 'rpc_error' | 'invalid_response';

/**
 * Stellar RPC refused a request, or answered with something the SDK cannot
 * read. The SDK uses RPC to check SEP-45 challenges before it signs and sends
 * them (the latest ledger, and a simulation of the call they authorize).
 */
export class RpcError extends StellarKeyRecoveryError {
  override readonly name: string = 'RpcError';
  declare readonly code: RpcErrorCode;
  /** The HTTP status of the RPC server's response. */
  readonly status: number;

  constructor(message: string, options: { code: RpcErrorCode; status: number; cause?: unknown }) {
    super(message, options);
    this.status = options.status;
  }
}

/**
 * An account could not be recovered as asked: the identities proven give no
 * access to it, the server's key is not one of its signers on the network, or
 * the signatures collected do not reach its high threshold.
 */
export class RecoveryError extends StellarKeyRecoveryError {
  override readonly name: string = 'RecoveryError';
}

/** The SDK is not configured for what was asked, such as paying on pubnet without an RPC URL. */
export class ConfigurationError extends StellarKeyRecoveryError {
  override readonly name: string = 'ConfigurationError';
}
