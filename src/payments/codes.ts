import type { PaymentRequirements, SchemeNetworkClient } from '@x402/fetch';
import { CODE_ENDPOINTS } from '../auth/codes.js';
import type {
  Context,
  PaymentAsset,
  PaymentConfirmation,
  PaymentOption,
  PaymentPreferences,
} from '../config.js';
import {
  ApiError,
  ConfigurationError,
  NetworkError,
  PaymentError,
  type PaymentErrorCode,
  type RejectedPaymentOption,
  SecurityError,
  StellarKeyRecoveryError,
  ValidationError,
} from '../errors.js';
import { apiErrorFrom, type FetchLike, parseJson } from '../http.js';
import { base64ToString } from '../internal/encoding.js';
import { parseHttpUrl } from '../internal/url.js';
import { NETWORKS, type X402Network } from '../networks.js';
import type { PaymentSigner } from '../signers.js';
import {
  assertInteger,
  type CodeIdentityType,
  describeValue,
  isAccountAddress,
  isContractAddress,
  normalizeIdentityValue,
} from '../validation.js';
import { type ApprovedTransfer, checkPaymentAuthorization } from './authorization.js';

/** Stellar assets have 7 decimal places. */
const DECIMALS = 7;

type X402Modules = [typeof import('@x402/fetch'), typeof import('@x402/stellar/exact/client')];
let x402Modules: Promise<X402Modules> | undefined;

/**
 * Loads `@x402/fetch` and `@x402/stellar` on first use. `@x402/core` brings
 * zod, several hundred KiB, so bundlers put them in a chunk of their own that
 * only loads when a wallet buys codes.
 */
function loadX402(): Promise<X402Modules> {
  x402Modules ??= Promise.all([import('@x402/fetch'), import('@x402/stellar/exact/client')]).catch(
    (error: unknown) => {
      x402Modules = undefined;
      throw error;
    },
  );
  return x402Modules;
}

export interface QuoteCodesOptions {
  /** `'phone_number'` or `'email'`. */
  readonly type: CodeIdentityType;
  /** The phone number (E.164) or email address the codes are for. */
  readonly value: string;
  /** How many codes, from 1 to 10. Default: 1. */
  readonly quantity?: number;
  readonly signal?: AbortSignal;
}

/** What buying codes costs, as the server offers it now. */
export interface CodesQuote {
  readonly type: CodeIdentityType;
  /** The normalised phone number or email address. */
  readonly value: string;
  readonly quantity: number;
  /** The options the SDK may pay, most preferred first. */
  readonly options: readonly PaymentOption[];
  /** The options the server offered that the SDK refuses, and why. */
  readonly rejected: readonly RejectedPaymentOption[];
  readonly traceId: string | undefined;
}

export interface BuyCodesOptions extends QuoteCodesOptions, PaymentPreferences {
  /** The account that pays, and signs the payment. It need not be the account being protected. */
  readonly payer: PaymentSigner;
}

/** Codes bought, and the payment that bought them. */
export interface CodesPurchase {
  readonly type: CodeIdentityType;
  /** The normalised phone number or email address. */
  readonly value: string;
  /** How many codes were bought. */
  readonly quantity: number;
  readonly payment: {
    readonly asset: PaymentAsset;
    /** The amount paid, as a decimal amount of the asset. */
    readonly amount: string;
    /** The amount paid, in the asset's smallest unit. */
    readonly atomicAmount: string;
    /** The account that paid. */
    readonly payer: string;
    /** The hash of the transaction that settled the payment. */
    readonly transaction: string;
    readonly network: X402Network;
  };
  readonly traceId: string | undefined;
}

interface EvaluatedOption {
  readonly option: PaymentOption;
  readonly requirement: PaymentRequirements;
}

interface Evaluation {
  /** The acceptable options, most preferred first. */
  readonly acceptable: readonly EvaluatedOption[];
  readonly rejected: readonly RejectedPaymentOption[];
}

interface ResolvedPreferences {
  readonly preferredAssets: readonly PaymentAsset[];
  readonly maxPricePerCode: Readonly<Record<PaymentAsset, string>>;
  readonly confirm: PaymentPreferences['confirm'];
  readonly fallbackToOtherAssets: boolean;
}

/**
 * Asks what buying codes costs, without paying: the options the server
 * offers, checked as `buy` would check them. Prices follow the cost of
 * sending codes, so they differ between countries and move with the price of XLM.
 */
export async function quoteCodes(ctx: Context, options: QuoteCodesOptions): Promise<CodesQuote> {
  const { type, value, quantity } = readRequest(options);
  const preferences = resolvePreferences(ctx, {});
  const server = await ctx.serverConfig(options.signal);
  const endpoint = CODE_ENDPOINTS[type];

  const raw = await ctx.http.send({
    method: 'POST',
    url: `${ctx.config.apiUrl}${endpoint.buy}`,
    json: { [endpoint.field]: value, quantity },
    signal: options.signal,
  });
  if (raw.status === 402) {
    const accepts = decodePaymentRequired(raw.headers.get('PAYMENT-REQUIRED'))?.accepts;
    if (accepts === undefined) {
      throw new ApiError('The API answered 402 without a valid PAYMENT-REQUIRED header', {
        code: 'invalid_response',
        status: 402,
        traceId: raw.traceId,
      });
    }
    const evaluation = evaluateOptions(ctx, server.signingKey, preferences, quantity, accepts);
    return {
      type,
      value,
      quantity,
      options: evaluation.acceptable.map((evaluated) => evaluated.option),
      rejected: evaluation.rejected,
      traceId: raw.traceId,
    };
  }
  throw failureFor(raw.status, raw.text, raw.traceId, undefined);
}

/**
 * Buys one-time codes for a phone number or email address, paying with x402
 * in XLM or USDC. Codes belong to the value, whoever pays; they never expire
 * and are not refunded.
 *
 * Before signing, the SDK checks the server's offer: the payment goes to the
 * server's signing key from `stellar.toml`, on the configured network, in XLM
 * or USDC, for no more than `maxPricePerCode` per code. Then the `confirm`
 * callback, if any, approves the price. The payer then signs only the
 * authorization of that one transfer: the SDK decodes what it is asked to
 * sign, and refuses anything else.
 *
 * The caller's `signal` cancels the purchase. Building the payment through
 * the RPC server is timed like a request (`timeoutMs`), once before the payer
 * signs and once after; the time the payer takes to sign is not counted.
 *
 * An account cannot pay for codes once it needs recovering, so buy them at
 * registration, while the wallet still holds its keys.
 *
 * @throws {PaymentError} when the payment is declined, refused or fails, and
 *   `payment_unknown` when it was sent but its outcome is unknown, as when the
 *   connection drops before the answer: the codes may have been bought
 * @throws {SecurityError} `unexpected_authorization` when the payer is asked
 *   to sign anything but the transfer approved
 */
export async function buyCodes(ctx: Context, options: BuyCodesOptions): Promise<CodesPurchase> {
  const { type, value, quantity } = readRequest(options);
  const payer = options.payer;
  if (
    typeof payer !== 'object' ||
    payer === null ||
    typeof payer.address !== 'string' ||
    typeof payer.signAuthEntry !== 'function'
  ) {
    throw new ValidationError('payer must have an address and a signAuthEntry function', {
      code: 'invalid_signer',
      field: 'payer',
    });
  }
  const customScheme = ctx.config.paymentScheme;
  if (
    !isAccountAddress(payer.address) &&
    !(customScheme !== undefined && isContractAddress(payer.address))
  ) {
    throw new ValidationError(
      isContractAddress(payer.address)
        ? 'The payer is a contract account (C...), and the built-in payment scheme pays from G... accounts only: pass a paymentScheme that signs for it'
        : `payer.address must be a Stellar account (G...), got ${describeValue(payer.address)}`,
      { code: 'invalid_signer', field: 'payer' },
    );
  }
  const preferences = resolvePreferences(ctx, options);
  const rpcUrl = ctx.config.rpcUrl;
  if (customScheme === undefined) {
    if (rpcUrl === undefined) {
      throw new ConfigurationError(
        `Paying for codes on ${ctx.config.network} needs a Stellar RPC server: pass rpcUrl (see https://developers.stellar.org/docs/data/apis/rpc/providers)`,
        { code: 'rpc_url_required' },
      );
    }
    // @x402/stellar allows an http: RPC server on testnet only.
    if (ctx.config.network === 'pubnet' && parseHttpUrl(rpcUrl)?.protocol === 'http') {
      throw new ConfigurationError(
        'The built-in payment scheme needs an https: RPC server on pubnet: give rpcUrl an https: URL, or pass a paymentScheme',
        { code: 'invalid_config' },
      );
    }
  }
  const server = await ctx.serverConfig(options.signal);
  const endpoint = CODE_ENDPOINTS[type];
  const url = `${ctx.config.apiUrl}${endpoint.buy}`;
  const body = JSON.stringify({ [endpoint.field]: value, quantity });
  const [
    { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client },
    { ExactStellarScheme },
  ] = await loadX402();

  const excluded = new Set<PaymentAsset>();
  let previousFailure: StellarKeyRecoveryError | undefined;
  for (;;) {
    const state: {
      acceptable: readonly EvaluatedOption[];
      rejected: readonly RejectedPaymentOption[];
      selected: PaymentOption | undefined;
      declined: boolean;
      confirmError: unknown;
      creationError: unknown;
      /** Whether a request carrying the signed payment has gone out. */
      paymentSent: boolean;
    } = {
      acceptable: [],
      rejected: [],
      selected: undefined,
      declined: false,
      confirmError: undefined,
      creationError: undefined,
      paymentSent: false,
    };

    // A custom scheme is not timed: the SDK cannot tell when its payer is signing.
    const deadline = new PaymentDeadline(
      customScheme === undefined ? ctx.config.timeoutMs : undefined,
      options.signal,
    );
    const guarded = guardPayer(payer, deadline, () => {
      const selected = state.selected;
      return (
        selected && {
          contractId: selected.contractId,
          from: payer.address,
          to: selected.payTo,
          amount: BigInt(selected.atomicAmount),
          networkPassphrase: ctx.config.networkPassphrase,
        }
      );
    });
    const scheme = withDeadline(
      customScheme?.(guarded, {
        network: ctx.config.x402Network,
        rpcUrl: rpcUrl ?? '',
        horizonUrl: ctx.config.horizonUrl,
      }) ??
        new ExactStellarScheme(guarded, {
          url: rpcUrl as string,
          horizonUrl: ctx.config.horizonUrl,
        }),
      deadline,
    );
    const client = new x402Client(
      (_version, requirements) => requirements[0] as PaymentRequirements,
    )
      .register(ctx.config.x402Network, scheme)
      // The SDK enforces its own limits, in XLM as well as USDC, in the policy below.
      .setSpendControls(false)
      .registerPolicy((_version, requirements) => {
        const evaluation = evaluateOptions(
          ctx,
          server.signingKey,
          preferences,
          quantity,
          requirements,
        );
        state.rejected = evaluation.rejected;
        state.acceptable = evaluation.acceptable.filter(
          ({ option }) => !excluded.has(option.asset),
        );
        return state.acceptable.map(({ requirement }) => requirement);
      })
      .onBeforePaymentCreation(async ({ selectedRequirements }) => {
        const selected = state.acceptable.find(({ requirement }) =>
          sameRequirement(requirement, selectedRequirements),
        );
        if (selected === undefined) return { abort: true, reason: 'unexpected payment option' };
        state.selected = selected.option;
        if (preferences.confirm === undefined) return;
        const confirmation: PaymentConfirmation = {
          type,
          value,
          quantity,
          option: selected.option,
          options: state.acceptable.map(({ option }) => option),
          payer: payer.address,
        };
        let approved: boolean;
        try {
          approved = (await preferences.confirm(confirmation)) === true;
        } catch (error) {
          state.confirmError = error;
          return { abort: true, reason: 'confirm failed' };
        }
        if (!approved) {
          state.declined = true;
          return { abort: true, reason: 'declined' };
        }
      })
      .onPaymentCreationFailure(async ({ error }) => {
        state.creationError = error;
      });

    // The SDK's own fetch, so payments get its timeout, cancellation and events.
    const fetchForPayments: FetchLike = (input, init) => {
      if (carriesPayment(input, init)) state.paymentSent = true;
      return ctx.http.fetch(input, init);
    };

    let response: Response;
    try {
      response = await wrapFetchWithPayment(fetchForPayments as typeof globalThis.fetch, client)(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body,
          ...(options.signal !== undefined && { signal: options.signal }),
        },
      );
    } catch (error) {
      // Once the payment has gone out, a failure no longer means nothing was bought.
      if (state.paymentSent) {
        throw paymentUnknown(
          state.selected,
          payer.address,
          `no answer came back (${describe(error)})`,
          {
            cause: error,
          },
        );
      }
      if (error instanceof StellarKeyRecoveryError) throw error;
      const asset = state.selected?.asset;
      if (state.declined) {
        throw new PaymentError('The payment was declined', {
          code: 'declined',
          asset,
          cause: error,
        });
      }
      if (state.confirmError !== undefined) {
        throw new PaymentError('The payment was not confirmed: the confirm callback failed', {
          code: 'declined',
          asset,
          cause: state.confirmError,
        });
      }
      if (state.creationError !== undefined) {
        const failure = creationFailure(state.creationError, asset);
        if (canFallBack(failure, state.acceptable, excluded, preferences, asset)) {
          excluded.add(asset as PaymentAsset);
          previousFailure = failure;
          continue;
        }
        throw failure;
      }
      if (state.acceptable.length === 0) {
        // Every option was refused, or was already tried.
        throw previousFailure ?? noAcceptableOption(state.rejected);
      }
      const message = describe(error);
      if (message.startsWith('Failed to parse payment requirements')) {
        throw new ApiError('The API answered 402 without a valid PAYMENT-REQUIRED header', {
          code: 'invalid_response',
          status: 402,
          cause: error,
        });
      }
      if (message.includes('No network/scheme registered')) {
        throw new PaymentError(`The server offers no way to pay on ${ctx.config.x402Network}`, {
          code: 'no_acceptable_option',
          cause: error,
        });
      }
      throw new PaymentError(`The payment failed: ${message}`, {
        code: 'payment_failed',
        asset,
        cause: error,
      });
    }

    const traceId = response.headers.get('X-Trace-Id') ?? undefined;
    // The SDK's fetch has read the body already; a body that still cannot be
    // read must not hide codes that were bought.
    const text = await response.text().catch(() => '');
    const selected = state.selected;
    if (response.status === 200 && selected !== undefined) {
      const bought = (parseJson(text) as { quantity?: unknown } | undefined)?.quantity;
      let settlement: { payer?: string; transaction?: string } | undefined;
      try {
        const header = response.headers.get('PAYMENT-RESPONSE');
        settlement = header ? decodePaymentResponseHeader(header) : undefined;
      } catch {
        settlement = undefined;
      }
      return {
        type,
        value,
        quantity: typeof bought === 'number' ? bought : quantity,
        payment: {
          asset: selected.asset,
          amount: selected.amount,
          atomicAmount: selected.atomicAmount,
          payer: settlement?.payer ?? payer.address,
          transaction: settlement?.transaction ?? '',
          network: ctx.config.x402Network,
        },
        traceId,
      };
    }
    if (response.status === 402) {
      const asset = selected?.asset;
      const settlement = decodeHeader<{ success?: unknown; errorReason?: unknown }>(
        response.headers.get('PAYMENT-RESPONSE'),
      );
      if (settlement !== undefined && settlement.success === false) {
        const reason =
          typeof settlement.errorReason === 'string' ? settlement.errorReason : undefined;
        throw new PaymentError(`The payment could not be settled${reason ? `: ${reason}` : ''}`, {
          code: 'settlement_failed',
          serverReason: reason,
          asset,
          traceId,
        });
      }
      const reason = decodePaymentRequired(response.headers.get('PAYMENT-REQUIRED'))?.error;
      const failure = new PaymentError(
        `The server refused the payment${reason ? `: ${reason}` : ''}`,
        {
          code: reason === 'insufficient_funds' ? 'insufficient_balance' : 'payment_refused',
          serverReason: reason,
          asset,
          traceId,
        },
      );
      if (canFallBack(failure, state.acceptable, excluded, preferences, asset)) {
        excluded.add(asset as PaymentAsset);
        previousFailure = failure;
        continue;
      }
      throw failure;
    }
    // 503 says nothing was bought; any other server failure says nothing either way.
    if (state.paymentSent && response.status >= 500 && response.status !== 503) {
      throw paymentUnknown(
        selected,
        payer.address,
        `the server failed (${response.status}) without saying whether it was settled`,
        { traceId },
      );
    }
    throw failureFor(response.status, text, traceId, selected?.asset);
  }
}

/**
 * Bounds building a payment. The caller's signal cancels it, and with a
 * timeout, each stage of it may take that long: the one before the payer
 * signs, and the one after. The time the payer takes to sign is not counted.
 * Once building has stopped, the payer is not asked to sign, and a signature
 * it still returns is not used.
 */
class PaymentDeadline {
  private readonly timeoutMs: number | undefined;
  private readonly signal: AbortSignal | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped: NetworkError | undefined;
  private onStop: ((error: NetworkError) => void) | undefined;

  constructor(timeoutMs: number | undefined, signal: AbortSignal | undefined) {
    this.timeoutMs = timeoutMs;
    this.signal = signal;
  }

  /** Runs `build`, failing early if the signal aborts or a stage takes too long. */
  async run<T>(build: () => Promise<T>): Promise<T> {
    if (this.signal?.aborted) this.stop(aborted());
    this.check();
    const stop = new Promise<never>((_, reject) => {
      this.onStop = reject;
    });
    const onAbort = (): void => this.stop(aborted());
    this.signal?.addEventListener('abort', onAbort, { once: true });
    this.startStage();
    try {
      return await Promise.race([build(), stop]);
    } finally {
      clearTimeout(this.timer);
      this.signal?.removeEventListener('abort', onAbort);
      this.onStop = undefined;
    }
  }

  /** @throws {NetworkError} if building the payment has stopped */
  check(): void {
    if (this.stopped !== undefined) throw this.stopped;
  }

  /** Stops the clock, while the payer signs. */
  pause(): void {
    clearTimeout(this.timer);
  }

  /** Starts the clock for a stage. */
  startStage(): void {
    clearTimeout(this.timer);
    const timeoutMs = this.timeoutMs;
    if (timeoutMs === undefined || this.stopped !== undefined || this.onStop === undefined) return;
    this.timer = setTimeout(() => {
      this.stop(
        new NetworkError(`Building the payment took longer than ${timeoutMs} ms`, {
          code: 'timeout',
        }),
      );
    }, timeoutMs);
  }

  private stop(error: NetworkError): void {
    if (this.stopped !== undefined) return;
    this.stopped = error;
    clearTimeout(this.timer);
    this.onStop?.(error);
  }
}

function aborted(): NetworkError {
  return new NetworkError('Building the payment was aborted', { code: 'aborted' });
}

/** A scheme whose payment building `deadline` bounds. */
function withDeadline(scheme: SchemeNetworkClient, deadline: PaymentDeadline): SchemeNetworkClient {
  return {
    scheme: scheme.scheme,
    ...(scheme.schemeHooks !== undefined && { schemeHooks: scheme.schemeHooks }),
    ...(scheme.findDefaultAsset !== undefined && {
      findDefaultAsset: scheme.findDefaultAsset.bind(scheme),
    }),
    createPaymentPayload: (x402Version, requirements, context) =>
      deadline.run(() => scheme.createPaymentPayload(x402Version, requirements, context)),
  };
}

/**
 * The payer as the scheme gets it: it signs only the approved transfer, not
 * once building the payment has stopped, and keeps the wallet's `this`.
 */
function guardPayer(
  payer: PaymentSigner,
  deadline: PaymentDeadline,
  approved: () => ApprovedTransfer | undefined,
): PaymentSigner {
  return {
    address: payer.address,
    signAuthEntry: async (authEntry, opts) => {
      const transfer = approved();
      if (transfer === undefined) {
        throw new SecurityError('The payer was asked to sign before a payment was approved', {
          code: 'unexpected_authorization',
        });
      }
      checkPaymentAuthorization(authEntry, transfer);
      deadline.check();
      deadline.pause();
      try {
        // Called as a method, so that a wallet object that uses `this` works.
        const signed = await payer.signAuthEntry(authEntry, opts);
        deadline.check();
        return signed;
      } finally {
        deadline.startStage();
      }
    },
  };
}

/** Whether a request carries an x402 payment. */
function carriesPayment(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  const has = (headers: unknown): boolean =>
    typeof (headers as Headers | undefined)?.has === 'function' &&
    (headers as Headers).has('PAYMENT-SIGNATURE');
  if (typeof input === 'object' && 'headers' in input && has(input.headers)) return true;
  return (
    init?.headers !== undefined && typeof Headers !== 'undefined' && has(new Headers(init.headers))
  );
}

function paymentUnknown(
  selected: PaymentOption | undefined,
  payer: string,
  why: string,
  extra: { readonly cause?: unknown; readonly traceId?: string | undefined },
): PaymentError {
  return new PaymentError(
    `The payment was sent, but ${why}: the codes may have been bought. Check the payer's account before paying again`,
    {
      code: 'payment_unknown',
      asset: selected?.asset,
      payment: selected && {
        asset: selected.asset,
        amount: selected.amount,
        atomicAmount: selected.atomicAmount,
        payTo: selected.payTo,
        payer,
        network: selected.network,
      },
      ...(extra.traceId !== undefined && { traceId: extra.traceId }),
      ...(extra.cause !== undefined && { cause: extra.cause }),
    },
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readRequest(options: QuoteCodesOptions): {
  type: CodeIdentityType;
  value: string;
  quantity: number;
} {
  if (options.type !== 'phone_number' && options.type !== 'email') {
    throw new ValidationError("type must be 'phone_number' or 'email'", {
      code: 'invalid_type',
      field: 'type',
    });
  }
  const quantity = options.quantity ?? 1;
  assertInteger(quantity, 'quantity', 1, 10);
  return {
    type: options.type,
    value: normalizeIdentityValue(options.type, options.value),
    quantity,
  };
}

function resolvePreferences(ctx: Context, overrides: PaymentPreferences): ResolvedPreferences {
  const defaults = ctx.config.payments;
  const preferredAssets = overrides.preferredAssets ?? defaults.preferredAssets;
  if (
    preferredAssets.length === 0 ||
    preferredAssets.some((asset) => asset !== 'XLM' && asset !== 'USDC')
  ) {
    throw new ValidationError("preferredAssets must list 'XLM' and/or 'USDC'", {
      code: 'invalid_preferred_assets',
      field: 'preferredAssets',
    });
  }
  const maxPricePerCode = { ...defaults.maxPricePerCode, ...overrides.maxPricePerCode };
  for (const [asset, price] of Object.entries(maxPricePerCode)) {
    if (!/^\d+(\.\d{1,7})?$/.test(price)) {
      throw new ValidationError(`maxPricePerCode.${asset} must be a decimal amount, got ${price}`, {
        code: 'invalid_max_price',
        field: 'maxPricePerCode',
      });
    }
  }
  return {
    preferredAssets: [...new Set(preferredAssets)],
    maxPricePerCode,
    confirm: overrides.confirm ?? defaults.confirm,
    fallbackToOtherAssets: overrides.fallbackToOtherAssets ?? defaults.fallbackToOtherAssets,
  };
}

/**
 * Checks the options a 402 offers: the exact scheme, on the configured
 * network, paid to the server's signing key, in XLM or USDC, within the
 * price limit. Returns the acceptable ones in order of preference.
 */
function evaluateOptions(
  ctx: Context,
  signingKey: string,
  preferences: ResolvedPreferences,
  quantity: number,
  requirements: readonly PaymentRequirements[],
): Evaluation {
  const assets = NETWORKS[ctx.config.network].assets;
  const acceptable: EvaluatedOption[] = [];
  const rejected: RejectedPaymentOption[] = [];
  for (const requirement of requirements) {
    const base = {
      asset: String(requirement?.asset),
      amount: String(requirement?.amount),
      payTo: String(requirement?.payTo),
      network: String(requirement?.network),
    };
    const asset: PaymentAsset | undefined =
      requirement?.asset === assets.XLM
        ? 'XLM'
        : requirement?.asset === assets.USDC
          ? 'USDC'
          : undefined;
    let reason: RejectedPaymentOption['reason'] | undefined;
    if (
      requirement?.scheme !== 'exact' ||
      typeof requirement.amount !== 'string' ||
      !/^[1-9]\d*$/.test(requirement.amount)
    ) {
      reason = 'invalid';
    } else if (requirement.network !== ctx.config.x402Network) {
      reason = 'network_mismatch';
    } else if (requirement.payTo !== signingKey) {
      reason = 'pay_to_mismatch';
    } else if (asset === undefined || !preferences.preferredAssets.includes(asset)) {
      reason = 'unsupported_asset';
    } else if (
      BigInt(requirement.amount) >
      toAtomic(preferences.maxPricePerCode[asset]) * BigInt(quantity)
    ) {
      reason = 'price_too_high';
    }
    if (reason !== undefined || asset === undefined) {
      rejected.push({ ...base, reason: reason ?? 'unsupported_asset' });
      continue;
    }
    acceptable.push({
      requirement,
      option: {
        asset,
        contractId: requirement.asset,
        amount: formatAtomic(BigInt(requirement.amount)),
        atomicAmount: requirement.amount,
        payTo: requirement.payTo,
        network: ctx.config.x402Network,
      },
    });
  }
  acceptable.sort(
    (a, b) =>
      preferences.preferredAssets.indexOf(a.option.asset) -
      preferences.preferredAssets.indexOf(b.option.asset),
  );
  return { acceptable, rejected };
}

function noAcceptableOption(rejected: readonly RejectedPaymentOption[]): PaymentError {
  let code: PaymentErrorCode = 'no_acceptable_option';
  let message = 'The server offered no payment option the SDK may pay';
  if (rejected.length > 0 && rejected.every((option) => option.reason === 'pay_to_mismatch')) {
    code = 'pay_to_mismatch';
    message =
      'The server asked for payment to an account other than its signing key, so the SDK refused to pay';
  } else if (rejected.some((option) => option.reason === 'price_too_high')) {
    code = 'price_too_high';
    message = 'Every acceptable payment option costs more than maxPricePerCode allows';
  }
  return new PaymentError(message, { code, rejected });
}

function creationFailure(error: unknown, asset: PaymentAsset | undefined): StellarKeyRecoveryError {
  // The SDK's own errors, from its checks of what the payer signs or its deadline.
  if (error instanceof StellarKeyRecoveryError) return error;
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  // Matched by name: @x402/stellar's CommonJS entry points each carry their own copies of these classes.
  if (name === 'TrustlineMissingError') {
    return new PaymentError(`The payment cannot be made: ${message}`, {
      code: 'trustline_missing',
      asset,
      cause: error,
    });
  }
  if (name === 'InsufficientBalanceError') {
    return new PaymentError(`The payment cannot be made: ${message}`, {
      code: 'insufficient_balance',
      asset,
      cause: error,
    });
  }
  return new PaymentError(`The payment could not be built or signed: ${message}`, {
    code: 'payment_failed',
    asset,
    cause: error,
  });
}

function canFallBack(
  failure: StellarKeyRecoveryError,
  acceptable: readonly EvaluatedOption[],
  excluded: ReadonlySet<PaymentAsset>,
  preferences: ResolvedPreferences,
  asset: PaymentAsset | undefined,
): boolean {
  return (
    preferences.fallbackToOtherAssets &&
    asset !== undefined &&
    (failure.code === 'trustline_missing' || failure.code === 'insufficient_balance') &&
    acceptable.some(({ option }) => option.asset !== asset && !excluded.has(option.asset))
  );
}

function failureFor(
  status: number,
  text: string,
  traceId: string | undefined,
  asset: PaymentAsset | undefined,
): StellarKeyRecoveryError {
  if (status === 503) {
    return new PaymentError('Codes cannot be bought now; nothing was bought. Retry later', {
      code: 'unavailable',
      asset,
      traceId,
    });
  }
  if (status >= 200 && status < 300) {
    return new ApiError(`The API answered ${status} where a payment was expected`, {
      code: 'invalid_response',
      status,
      traceId,
    });
  }
  return apiErrorFrom(status, parseJson(text), traceId);
}

function sameRequirement(a: PaymentRequirements, b: PaymentRequirements): boolean {
  return (
    a === b ||
    (a.scheme === b.scheme &&
      a.network === b.network &&
      a.asset === b.asset &&
      a.amount === b.amount &&
      a.payTo === b.payTo)
  );
}

function decodeHeader<T>(header: string | null): T | undefined {
  if (!header) return undefined;
  try {
    const parsed: unknown = JSON.parse(base64ToString(header));
    return typeof parsed === 'object' && parsed !== null ? (parsed as T) : undefined;
  } catch {
    return undefined;
  }
}

function decodePaymentRequired(
  header: string | null,
): { accepts: PaymentRequirements[]; error: string | undefined } | undefined {
  const decoded = decodeHeader<{ x402Version?: unknown; accepts?: unknown; error?: unknown }>(
    header,
  );
  if (decoded === undefined || decoded.x402Version !== 2 || !Array.isArray(decoded.accepts))
    return undefined;
  return {
    accepts: decoded.accepts as PaymentRequirements[],
    error: typeof decoded.error === 'string' ? decoded.error : undefined,
  };
}

/** Converts a decimal amount (`"1.5"`) to the smallest unit (`15000000n`). */
export function toAtomic(amount: string): bigint {
  const [whole = '0', fraction = ''] = amount.split('.');
  return (
    BigInt(whole) * 10n ** BigInt(DECIMALS) +
    BigInt(fraction.padEnd(DECIMALS, '0').slice(0, DECIMALS) || '0')
  );
}

/** Converts an amount in the smallest unit (`4881527n`) to a decimal amount (`"0.4881527"`). */
export function formatAtomic(amount: bigint): string {
  const scale = 10n ** BigInt(DECIMALS);
  const whole = amount / scale;
  const fraction = (amount % scale).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}
