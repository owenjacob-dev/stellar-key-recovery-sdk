# Contributing

Thank you for helping. Issues and pull requests are welcome.

## Setup

You need Node 22.18 or later (24.11 or later on Node 24), as the build tools do. The SDK itself supports Node 22.12 or later.

```sh
npm install
npm run check
```

`npm run check` runs everything CI runs:

| Script                  |                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `npm run lint`          | Biome: formatting, lint rules and import order (`npm run format` fixes what it can)                      |
| `npm run typecheck`     | the library without Node types, then the tests and examples with them                                    |
| `npm test`              | unit tests, against an in-memory fake of the service with real keys (`test/unit/helpers/fake-server.ts`) |
| `npm run build`         | ESM and CommonJS builds with types, in `dist/`                                                           |
| `npm run check:package` | publint and Are The Types Wrong on the packed package                                                    |
| `npm run check:bundle`  | bundles the build for the browser and fails on any Node built-in or global                               |

`SKR_INTEGRATION=1 npm run test:integration` runs the integration tests against the real testnet deployment. It uses friendbot, Horizon testnet and Soroban testnet RPC, and creates fresh accounts, so it needs no secrets.

## Guidelines

- **Runs everywhere.** `src/` must run in browsers, React Native and Node. No Node built-ins, no `Buffer`, no `process`: Biome and `check:bundle` enforce this. Don't rely on `URL` getters or `URLSearchParams`, which React Native implements only in part, or on `TextDecoder`, which Hermes lacks.
- **Verify before signing.** Anything the SDK signs or sends on a user's behalf must be checked first, and a failed check is a `SecurityError`. Add a test for the attack, not just for the happy path.
- **Errors.** Throw a subclass of `StellarKeyRecoveryError` with a stable `code`. Never put a phone number, email address, token or secret in an error message or an `onEvent` event.
- **Tests.** Every change comes with tests. Prefer exercising the real HTTP layer through the fake server over mocking modules.
- **Docs.** Public APIs have TSDoc comments, and user-visible changes are noted in `CHANGELOG.md` and, where relevant, in `README.md`.

## Pull requests

Keep them focused, describe what changed and why, and make sure `npm run check` passes.
