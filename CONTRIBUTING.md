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

## Releasing

Releases are published from version tags by the [Release workflow](.github/workflows/release.yml). A `v*` tag can't be moved or deleted once pushed, so a release that goes wrong needs a new version: check before you tag.

Between releases, `CHANGELOG.md` collects changes under the next version's heading, marked `(unreleased)`.

1. In a pull request, set the version with `npm version <version> --no-git-tag-version`, which updates `package-lock.json` too, and date the version's changelog heading: `## 0.2.0 (unreleased)` becomes `## 0.2.0 (2027-01-15)`. A prerelease version, such as `0.2.0-beta.1`, is published under npm's `next` dist-tag instead of `latest`.
2. Run the Integration workflow on the pull request's branch (Actions → Integration → Run workflow). Merge once it and CI pass.
3. Check the release on `main`, then tag it and push the tag:

   ```sh
   git switch main && git pull
   node scripts/check-release.mjs v0.2.0   # prints the release notes
   git tag v0.2.0
   git push origin v0.2.0
   ```

The workflow checks that the tag is on `main`, matches `package.json`, and has a dated changelog entry. It runs `npm run check`, publishes the package to npm with [provenance](https://docs.npmjs.com/generating-provenance-statements), and creates a GitHub release with the changelog entry as its notes. If a job fails for a reason outside the tagged code, such as npm being down, re-run the failed jobs once it's resolved: a version npm already has isn't published again, and an existing GitHub release is kept. A fault in the tagged code needs a new version.

To try the workflow without publishing anything, run it by hand (Actions → Release → Run workflow). It checks and packs the version in `package.json`, and allows an `(unreleased)` heading.

### Publishing to npm

The workflow publishes with npm's [trusted publishing](https://docs.npmjs.com/trusted-publishers): npm accepts the workflow's OIDC token, so no npm token is stored anywhere. A maintainer of the npm package sets it up:

1. npm can only trust a package that exists, so publish the first version by hand, from the commit you will tag: `npm publish`, which runs `npm run check` first. Then tag it as above. The workflow finds the version on npm, and only creates its GitHub release.
2. When the next release is ready, trust the workflow, publishing from the `npm` environment:

   ```sh
   npm trust github stellar-key-recovery-sdk --repo owenjacob-dev/stellar-key-recovery-sdk --file release.yml --env npm --allow-publish
   ```

   Push the release's tag within 48 hours: a trust that hasn't published by then expires. If it does, find its ID with `npm trust list stellar-key-recovery-sdk`, revoke it with `npm trust revoke stellar-key-recovery-sdk --id=<id>`, add it again, and re-run the failed jobs. Once the workflow has published, the trust lasts.
3. Then, in the package's settings on npmjs.com, require two-factor authentication and disallow tokens. The workflow can still publish, and a stolen token can't.

GitHub creates the `npm` environment the first time the workflow runs for a tag. Limit it to `v*` tags (Settings → Environments → npm → Deployment branches and tags), so no other branch or tag can publish, even with a changed workflow.

## Pull requests

Keep them focused, describe what changed and why, and make sure `npm run check` passes.
