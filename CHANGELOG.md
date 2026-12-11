# Changelog

All notable changes to this project are documented here. The project follows [Semantic Versioning](https://semver.org).

## 1.0.0 (2026-12-11)

The first release.

- `StellarKeyRecovery` client for the testnet and pubnet deployments, chosen with `network`.
- Setting up recovery (`setup()`): buying codes, verifying phone numbers and emails, registering identities, and adding the server's key as a signer. A signer analysis refuses changes that would lock the owner out. `unregister()` turns recovery off, removing the server's key before deleting the registration.
- Recovering accounts (`recovery()`): proving identities, finding recoverable accounts, collecting and checking the server's signatures, and submitting. Signatures are collected only up to the threshold, as the network refuses extra ones.
- SEP-10 and SEP-45 logins, with the checks the SEPs ask of clients. A SEP-45 signature lasts at most 360 ledgers, and the call it authorizes is simulated through Stellar RPC before it is sent: it must succeed and change only the entries' nonces. On pubnet that needs `rpcUrl`. An ID memo must be a canonical 64-bit number. A stored session the API refuses is forgotten, and the setup flow logs in again once.
- Client domain verification (`clientDomain`). The domain's account comes from its `stellar.toml`, or from `signingKey`, and a challenge must name it. The domain's key signs only a challenge that asks for it.
- Not included: SEP-10's optional `Authorization` header on challenge requests, SEP-30's `after` paging, and removing a rotated server key from the account. See the README.
- Phone and email one-time codes, with input normalisation.
- Buying codes with x402 (`@x402/fetch` and `@x402/stellar`) in XLM or USDC. Payee, network, asset and price are checked before signing, with a `confirm` callback and asset fallback, and the payer signs only the authorization of that transfer. Purchases can be cancelled, building a payment is timed, and a payment sent without a known outcome is reported as `payment_unknown`.
- SEP-30 account endpoints, and server signatures checked against the transaction.
- A Horizon client and transaction helpers on the SDK's own HTTP layer.
- Pluggable `fetch`, token storage and telemetry, with typed errors. Session keys suit stores such as `expo-secure-store`, and a failing store is reported, not thrown.
- Runs in browsers, React Native 0.79+ and Node 22.12+, as ESM or CommonJS.
