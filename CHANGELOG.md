# Changelog

All notable changes to this project are documented here. The project follows [Semantic Versioning](https://semver.org).

## 0.1.0 (unreleased)

The first release.

- `StellarKeyRecovery` client for the testnet and pubnet deployments, chosen with `network`.
- Setting up recovery (`setup()`): buying codes, verifying phone numbers and emails, registering identities, and adding the server's key as a signer. A signer analysis refuses changes that would lock the owner out. `unregister()` turns recovery off, removing the server's key before deleting the registration.
- Recovering accounts (`recovery()`): proving identities, finding recoverable accounts, collecting and checking the server's signatures, and submitting. Signatures are collected only up to the threshold, as the network refuses extra ones.
- SEP-10 and SEP-45 logins, with client-side challenge verification and optional client domain signing. A stored session the API refuses is forgotten, and the setup flow logs in again once.
- Phone and email one-time codes, with input normalisation.
- Buying codes with x402 (`@x402/fetch` and `@x402/stellar`) in XLM or USDC. Payee, network, asset and price are checked before signing, with a `confirm` callback and asset fallback, and the payer signs only the authorization of that transfer. Purchases can be cancelled, building a payment is timed, and a payment sent without a known outcome is reported as `payment_unknown`.
- SEP-30 account endpoints, and server signatures checked against the transaction.
- A Horizon client and transaction helpers on the SDK's own HTTP layer.
- Pluggable `fetch`, token storage and telemetry, with typed errors. Session keys suit stores such as `expo-secure-store`, and a failing store is reported, not thrown.
- Runs in browsers, React Native 0.79+ and Node 22.12+, as ESM or CommonJS.
