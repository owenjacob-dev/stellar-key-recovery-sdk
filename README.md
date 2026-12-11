# stellar-key-recovery-sdk

A TypeScript SDK for wallets that integrate [Stellar Key Recovery](https://stellar-key-recovery.com), a [SEP-30](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0030.md) recovery server. Your users register identities, such as a phone number, an email address or another Stellar account. If they lose their key, they prove one of those identities, and the server signs a transaction that gives them a new key.

The SDK covers the whole integration:

- **Setting up recovery.** Verify phone numbers and emails, register identities, and add the server's key as a signer. Before anything is built, the SDK checks that the change can't lock the owner out.
- **Recovering an account.** Prove an identity, find the accounts it can recover, have the server sign, check the signature, and submit.
- **Logging in.** [SEP-10](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md) for `G...` accounts, [SEP-45](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0045.md) for `C...` contract accounts, and one-time codes for phone numbers and emails.
- **Paying for codes.** Codes are paid for with [x402](https://www.x402.org) on Stellar in XLM or USDC, using `@x402/fetch` and `@x402/stellar`. The SDK checks the payee and price before anything is signed.
- **Testnet or pubnet.** One configuration option.

It runs in browsers, React Native and Node. It has no Node built-ins and no `Buffer`, accepts your wallet's own signers (keypairs, SEP-43 wallet kits, hardware or passkey signers), and lets you plug in your own `fetch`, token storage and telemetry.

## Install

```sh
npm install stellar-key-recovery-sdk @stellar/stellar-sdk
```

`@stellar/stellar-sdk` (v17.4 or later) is a peer dependency, so the SDK shares your wallet's copy.

## Quick start

```ts
import { StellarKeyRecovery } from 'stellar-key-recovery-sdk';

const skr = new StellarKeyRecovery({ network: 'testnet' }); // or 'pubnet'
```

Build and test against `testnet` first. It is a separate deployment with its own keys and data, and testnet XLM from [friendbot](https://friendbot.stellar.org) pays for codes.

### Set up recovery for an account

```ts
import { keypairSigner } from 'stellar-key-recovery-sdk';

const setup = skr.setup({
  account: 'G...', // the account to protect
  signer: keypairSigner(secretKey, 'testnet'), // or your wallet's signer, see "Signers"
});

// 1. Buy codes for each phone number and email the account will list. Buy
//    spares: recovering by email needs a code, and a lost key can't pay.
await setup.buyCodes({ type: 'email', value: 'person@example.com', quantity: 3 });

// 2. Prove the value is right: send a code, and check what the user types.
await setup.requestCode({ type: 'email', value: 'person@example.com' });
await setup.verifyCode({ type: 'email', value: 'person@example.com', code: '12345678' });

// 3. Register the identities. The SDK logs in with SEP-10, and attaches the
//    verification tokens from step 2 for you.
await setup.register({
  identities: [
    { role: 'owner', authMethods: [{ type: 'email', value: 'person@example.com' }] },
    { role: 'friend', authMethods: [{ type: 'stellar_address', value: 'GFRIEND...' }] },
  ],
});

// 4. Add the server's key as a signer of the account, on the network.
const { submitted, analysis } = await setup.addServerSigner();
```

By default, `addServerSigner` gives the server's key a weight equal to the account's high threshold. That means this one server can recover the account on its own, so it is trusted with the account: the service's "one recovery server" setup. Pass `weight`, `masterWeight` and `thresholds` for other policies, such as two recovery servers whose keys reach the threshold only together, as SEP-30 recommends. Before building anything, the SDK refuses a configuration where:

- the account's own keys would no longer reach its high threshold (`owner_locked_out`). They need to, so the owner can still log in and change the registration.
- the recovery keys could never reach it (`recovery_impossible`).

### Turn recovery off

```ts
const { deleted, submitted } = await setup.unregister();
```

`unregister` removes the server's key from the account's signers, then deletes the registration and the key. The key goes first, so the server can no longer sign for the account even if the deletion fails. Call it again to finish. `skr.accounts.delete` on its own leaves the key as a signer of the account, unusable but still counting against the account's reserve. `skr.stellar.buildRemoveSignersTransaction` builds the removal.

### Recover an account

On a new device, after the user has lost their key:

```ts
import { Keypair } from '@stellar/stellar-sdk';

const recovery = skr.recovery();

// 1. Prove an identity the account lists: a code, or a SEP-10 / SEP-45 login.
await recovery.requestCode({ type: 'email', value: 'person@example.com' });
await recovery.verifyCode({ type: 'email', value: 'person@example.com', code: '87654321' });

// 2. Find the accounts this identity can recover.
const accounts = await recovery.findAccounts();

// 3. Give the account a new key, and disable the lost one.
const newKey = Keypair.random(); // keep its secret in your wallet
const result = await recovery.recover({
  account: accounts[0].account.address,
  newSigner: newKey.publicKey(),
  removeSigners: [accounts[0].account.address], // the lost key was the account's master key
});
// result.status: 'submitted' | 'signed' | 'incomplete'
```

`recover` builds the transaction and asks the server to sign it with the account's server key. It checks that signature against the transaction hash, and submits once the signatures reach the account's high threshold. If they don't, for example because a second recovery server must sign too, it returns `status: 'incomplete'` with the transaction, so you can collect the rest. You can also pass `additionalSigners`.

Signatures are collected only until they reach the threshold, because the network refuses a transaction that carries one it didn't need (`tx_bad_auth_extra`). Servers are asked in turn, then `additionalSigners`, and each only while weight is missing. The same goes for the setup's own signers when it adds or removes the server's key.

## Configuration

Only `network` is required.

| Option                            | Default                                   |                                                                                                                                                                                                                          |
| --------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `network`                         | —                                         | `'testnet'` or `'pubnet'`                                                                                                                                                                                                |
| `rpcUrl`                          | SDF's on testnet; none on pubnet          | Stellar RPC server, used to build x402 payments and to check SEP-45 logins. **Required on pubnet to buy codes or log in with SEP-45.** See [RPC providers](https://developers.stellar.org/docs/data/apis/rpc/providers). |
| `horizonUrl`                      | SDF's Horizon for the network             | Horizon server used to load accounts and submit transactions                                                                                                                                                             |
| `payments`                        | see [Paying for codes](#paying-for-codes) | `preferredAssets`, `maxPricePerCode`, `confirm`, `fallbackToOtherAssets`                                                                                                                                                 |
| `tokenStore`                      | in memory                                 | where sessions are kept, see [Sessions](#sessions)                                                                                                                                                                       |
| `fetch`                           | the platform's                            | your own `fetch`, for proxies, retries, certificate pinning or tests. `@x402/stellar` makes its own requests to the RPC server and Horizon while it builds a payment.                                                    |
| `timeoutMs`                       | `30000`                                   | per request, body included, and per stage of building a payment                                                                                                                                                          |
| `onEvent`                         | —                                         | receives request, response and `token_store_error` events, for logging and metrics. Events never carry headers, bodies, tokens or query strings.                                                                         |
| `signingKey`, `webAuthContractId` | from `stellar.toml`                       | Pin the server's keys. A `stellar.toml` that disagrees is refused, and pinning both skips loading it.                                                                                                                    |
| `clientDomain`                    | —                                         | your wallet's domain, for logins to verify (SEP-10/SEP-45 `client_domain`): see [Client domain](#client-domain)                                                                                                          |
| `apiUrl`, `homeDomain`            | the network's deployment                  | for staging deployments                                                                                                                                                                                                  |
| `allowHttp`                       | `false`                                   | allows `http:` URLs for a server on your machine; never in production                                                                                                                                                    |

|             | testnet                                        | pubnet                                 |
| ----------- | ---------------------------------------------- | -------------------------------------- |
| API         | `https://testnet-api.stellar-key-recovery.com` | `https://api.stellar-key-recovery.com` |
| Home domain | `testnet.stellar-key-recovery.com`             | `stellar-key-recovery.com`             |
| Horizon     | `https://horizon-testnet.stellar.org`          | `https://horizon.stellar.org`          |
| RPC         | `https://soroban-testnet.stellar.org`          | yours (`rpcUrl`)                       |

The presets are exported as `NETWORKS`.

### Client domain

With `clientDomain`, logins ask the server to verify your wallet's domain, as SEP-10 and SEP-45 define with `client_domain`:

```ts
const skr = new StellarKeyRecovery({
  network: 'testnet',
  clientDomain: {
    domain: 'wallet.example.com',
    signTransaction, // signs SEP-10 challenges as the domain's account
    signAuthEntry, // signs SEP-45 entries as the domain's account
  },
});
```

The domain's account is the `SIGNING_KEY` in `https://wallet.example.com/.well-known/stellar.toml`. The SDK loads it once, which in a browser needs that file to allow cross-origin reads, or you pin it as `signingKey`. Keep the domain's secret key on your server, and have the signers ask it to sign.

A challenge that verifies the domain must name that domain and its account, and only such a challenge is signed with the domain's key. SEP-10 and SEP-45 let a server ignore a domain it doesn't verify. The challenge then leaves the domain out, nothing is signed for it, and the token has no `client_domain` claim.

## Signers

Wherever the SDK needs a signature, it takes your wallet's signer rather than a secret key:

| Signer              | Used for                                                          | Accepts                                                                                                                                                                                                                                                             |
| ------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TransactionSigner` | SEP-10 logins, adding the server's key, extra recovery signatures | a `Keypair`; a [SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md) `signTransaction(xdr, opts)` function; an object with one (Stellar Wallets Kit, Freighter's API, `keypairSigner`); or an array of them for multisig accounts |
| `PaymentSigner`     | paying for codes                                                  | `{ address, signAuthEntry }` for a `G...` account: SEP-43's `signAuthEntry`, as `@x402/stellar`'s `ClientStellarSigner`. A `C...` account needs a `paymentScheme` that can sign for it.                                                                             |
| `EntrySigner`       | SEP-45 logins as a contract account                               | a `Keypair`, or `@stellar/stellar-sdk`'s `authorizeEntry` signing callback: return `{ signature, publicKey }`, or `{ signatureScVal }` for contracts with their own signature format, such as passkey wallets                                                       |

`keypairSigner(secretOrKeypair, network)` wraps a key your app holds as both a `TransactionSigner` and a `PaymentSigner`. With a wallet kit:

```ts
const signer = {
  address,
  signTransaction: (xdr, opts) => kit.signTransaction(xdr, opts),
  signAuthEntry: (entry, opts) => kit.signAuthEntry(entry, opts),
};
```

SEP-43 tells a wallet which key to sign with (`opts.address`). An object signer can name its own: `{ address, signTransaction }`. A lone signer that names none is given the account's address, and a signer in an array that names none is given no address. With multisig, the SDK asks the signers in order, and stops once their signatures reach the threshold.

A wallet may not change what it signs. If the transaction it returns differs from the one it was given, the SDK throws a `SecurityError`.

## Paying for codes

A code is only sent to a phone number or email address that has a prepaid one. Codes belong to the value, whoever pays. They never expire and are not refunded. Prices follow the cost of sending, so they vary by country and move with the price of XLM. On testnet in December 2026, one email code was 0.49 XLM or 0.06 USDC. At most one code a minute, and ten a day, is sent to each value.

```ts
const quote = await skr.codes.quote({ type: 'phone_number', value: '+15555550100', quantity: 3 });
// quote.options: [{ asset: 'XLM', amount: '1.7113059', ... }, { asset: 'USDC', amount: '0.20988', ... }]

const purchase = await skr.codes.buy({
  type: 'phone_number',
  value: '+15555550100',
  quantity: 3,
  payer: signer, // a G... account with XLM or USDC; a C... account needs a paymentScheme
  confirm: async ({ option }) => window.confirm(`Pay ${option.amount} ${option.asset}?`),
});
// purchase.payment: { asset, amount, transaction, payer, ... }
```

Before anything is signed, the SDK checks every option the server offers:

- the payment goes to the server's `SIGNING_KEY` from its `stellar.toml`,
- it uses the x402 `exact` scheme on the configured network,
- the asset is XLM or USDC,
- the price is within `maxPricePerCode` (by default 10 XLM or 1 USDC per code).

Then your `confirm` callback approves the price. The payer signs only the authorization of that one transfer. The payment is built from the RPC server's simulation, so the SDK decodes what the payer is asked to sign. It must be a single `transfer` of the approved amount, on the asset's contract, from the payer to the signing key, with no calls beneath it. Anything else is refused with a `SecurityError` (`unexpected_authorization`), and the payer is never asked.

If the payer has no trustline, or too little of the preferred asset, the SDK tries the next one (`fallbackToOtherAssets`). The facilitator pays the network fees. Failures are `PaymentError`s with a `code`: `declined`, `price_too_high`, `pay_to_mismatch`, `trustline_missing`, `insufficient_balance`, `payment_refused`, `settlement_failed` and `unavailable`, among others. Nothing is bought when one is thrown, except `payment_unknown`.

`payment_unknown` means the signed payment went out but its outcome is unknown. The connection dropped, the request timed out or was cancelled, or the server failed with an error other than 503. The codes may have been bought. The error's `payment` holds the asset, amount, payer and recipient: check the payer's account for that transfer before paying again.

`signal` cancels a purchase at any point. `timeoutMs` bounds building the payment twice, before the payer signs and after, but doesn't count the time the payer takes to sign. Once a purchase is cancelled or timed out, the payer isn't asked to sign, and a signature that comes back late is discarded. A custom `paymentScheme` can be cancelled but isn't timed.

The x402 libraries (and the zod they bring, several hundred KiB) are loaded on the first `buy()`, so bundlers can split them out of your main bundle.

## Sessions

Logins return a `Session` (`{ token, kind, subject, expiresAt }`), which the SDK stores and reuses while it is valid. A SEP-10 or SEP-45 token lasts 12 hours, and a code token lasts 1 hour. The default store keeps sessions in memory. To survive restarts, pass a `TokenStore` backed by secure storage, such as the iOS Keychain or Android Keystore, or `expo-secure-store`. Tokens are bearer secrets, so don't keep them in plain `localStorage`.

```ts
const tokenStore: TokenStore = {
  get: async (key) => JSON.parse((await SecureStore.getItemAsync(key)) ?? 'null'),
  set: (key, session) => SecureStore.setItemAsync(key, JSON.stringify(session)),
  delete: (key) => SecureStore.deleteItemAsync(key),
};
```

Keys contain only letters, digits, `.`, `-` and `_`, as `expo-secure-store` requires, and `get` may return `null` for a missing key. If the store fails, the SDK carries on and reports a `token_store_error` event. A session it couldn't read means signing in again. A session it couldn't save is still returned, and the client keeps it in memory until the app closes.

When the API refuses a stored session (a 401), the SDK forgets it, so the next login signs a new challenge. The setup flow then logs in again, once, by itself.

## Errors

Everything the SDK throws is a `StellarKeyRecoveryError`, with a stable `code` and, when there was an API response, its `traceId`. Quote the `traceId` when reporting a problem.

| Class                | When                                                                                                                                                                                                                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ApiError`           | The API answered with an error. `status`, `serverMessage`, and for a refused SEP-10/SEP-45 challenge, `reason` (such as `threshold_not_met`).                                                                                                                                                              |
| `NetworkError`       | The request did not complete: `network_error`, `timeout`, `aborted`                                                                                                                                                                                                                                        |
| `ValidationError`    | The SDK refused the input before sending anything, such as a malformed phone number or an identity without a verification token. `field` says which.                                                                                                                                                       |
| `SecurityError`      | A response failed a security check, for example a challenge not signed by the server key, a wrong network, a signature that does not verify, a wallet that changed a transaction, a SEP-45 call that would change more than its nonces, or a payer asked to sign something other than the payment approved |
| `PaymentError`       | Buying codes failed. With `payment_unknown`, the payment went out but its outcome is unknown: see [Paying for codes](#paying-for-codes)                                                                                                                                                                    |
| `HorizonError`       | Horizon refused a request or transaction. `resultCodes` holds codes such as `tx_bad_auth`.                                                                                                                                                                                                                 |
| `RpcError`           | Stellar RPC refused a request, or gave an answer the SDK can't read, while the SDK checked a SEP-45 login. `status` holds the HTTP status.                                                                                                                                                                 |
| `RecoveryError`      | An account can't be recovered as asked: `no_identity`, `no_access`, `server_not_signer`, `session_expired`                                                                                                                                                                                                 |
| `ConfigurationError` | The SDK isn't configured for the request, such as buying codes or logging in with SEP-45 on pubnet without `rpcUrl`                                                                                                                                                                                        |

A SEP-45 login whose call fails in simulation throws a `StellarKeyRecoveryError` with code `authorization_failed`, before anything is sent. Usually the contract account doesn't exist on the network, or its `__check_auth` refused the signature.

An `ApiError` with code `unavailable` (a 503) from `verifyCode` means the code wasn't checked, for example because the server was busy. Try the same code again shortly, rather than asking for a new one.

Every method that makes a request takes an `AbortSignal` (`signal`) for cancellation.

## Lower-level API

The flows are built on namespaces you can use directly:

- `skr.auth`: `loginWithSep10`, `loginWithSep45`, `requestCode`, `verifyCode`, `getSession`, `logout`
- `skr.codes`: `quote`, `buy`
- `skr.accounts` (SEP-30): `register`, `update`, `get`, `delete`, `list`, `sign`
- `skr.stellar`: `loadAccount`, `submitTransaction`, `buildAddSignersTransaction`, `buildRemoveSignersTransaction`, `buildRecoveryTransaction`, `attachServerSignature`, `signedWeight`
- `skr.serverConfig()`: the server's signing key and endpoints from its `stellar.toml`

## Platforms

- **Browsers.** Allow these in your Content Security Policy's `connect-src`: the API, the home domain (for `stellar.toml`), Horizon, your RPC server for payments and SEP-45 logins, and your client domain (for its `stellar.toml`) unless you pin its `signingKey`.
- **React Native and Expo.** Use React Native 0.79 or later (Expo SDK 53 or later). Its Metro resolves package `exports`, which `@x402/fetch` and `@x402/stellar` need. On older versions, set `resolver.unstable_enablePackageExports = true` in `metro.config.js`. Follow `@stellar/stellar-sdk`'s [React Native notes](https://github.com/stellar/js-stellar-sdk#usage-with-react-native): import a `crypto.getRandomValues()` polyfill such as `react-native-get-random-values` before any SDK code, so you can generate keys. The SDK needs `fetch`, `AbortController`, `atob`, `TextEncoder` and `TextDecoder`. `@stellar/stellar-sdk` creates a `TextEncoder` and a `TextDecoder` as soon as it is imported. If your runtime lacks them (Hermes has long had no `TextDecoder`), load a polyfill such as `@bacons/text-decoder` before you import the SDK. Buying codes also uses `@stellar/stellar-sdk`'s RPC client, which reads `URL.protocol`, and React Native's built-in `URL` throws from most getters, so add `react-native-url-polyfill/auto`. Expo documents its own [URL](https://docs.expo.dev/versions/latest/sdk/url) and [encoding](https://docs.expo.dev/versions/latest/sdk/encoding) support.
- **Node** 22.12 or later, as ESM or CommonJS.

## Security

The SDK verifies before it signs or sends:

- The server's `stellar.toml` must be on the configured network. Its signing key can be pinned.
- A SEP-10 challenge must be signed by the server key, for the right home and web auth domains, and unexecutable (via `readChallengeTx`). A `client_domain` operation must be for your domain's account, name your domain, and appear only if you asked for one. The wallet must sign exactly that transaction.
- Every SEP-45 entry must authorize only `web_auth_verify` on the server's web auth contract, with no sub-invocations and identical arguments, for the right account, domains and keys. The server entry must carry a valid signature from the server key. Only your entries are signed, each until the expiration the server issued, which must be at most 360 ledgers (about 30 minutes) after the latest.
- Before signed SEP-45 entries are sent, the call they authorize is simulated through Stellar RPC. It must succeed, and change nothing but the entries' nonces, and the web auth contract's instance if the call restores it from the archive.
- A server signature must verify against the transaction hash for the configured network before it is attached.
- x402 payments must go to the server's signing key, on the right network, in XLM or USDC, within your price limit. The payer signs only the authorization of that transfer, decoded and checked first.
- Adding or removing signers is analysed first, and refused if it would lock the owner out.

Your wallet is still responsible for generating and storing keys, protecting session tokens, and choosing a recovery policy that fits your users. See [SECURITY.md](SECURITY.md) to report a vulnerability.

## What the SDK leaves out

The SDK implements the client side of SEP-10, SEP-30 and SEP-45, except for three optional parts that Stellar Key Recovery doesn't use:

- **SEP-10's `Authorization` header** on challenge requests, which a server may require. It is a JWT signed with the account's or the client domain's raw key, which a SEP-43 `signTransaction` can't produce, so the SDK never sends one.
- **SEP-30's `after` cursor** for paging `GET /accounts`. `skr.accounts.list()` makes one request, and Stellar Key Recovery answers with every account at once.
- **SEP-30 key rotation.** A registration lists the server's keys newest first, and SEP-30 asks clients to replace an old key on the account with the newest. `addServerSigner` adds the newest key but doesn't remove older ones, and the signer analysis counts a key it isn't told about as one of the account's own. Remove an old key with `skr.stellar.buildRemoveSignersTransaction`, and list it in `otherRecoverySigners` until then. Stellar Key Recovery doesn't rotate its keys.

## Development

```sh
npm install
npm run check                                   # lint, typecheck, unit tests, build, package and bundle checks
SKR_INTEGRATION=1 npm run test:integration      # against the real testnet deployment
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [examples/](examples).

## License

[Apache 2.0](LICENSE)
