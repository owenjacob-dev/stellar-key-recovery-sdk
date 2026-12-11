# Security policy

This SDK handles account recovery, so security reports get priority.

## Reporting a vulnerability

Please report vulnerabilities privately, through GitHub's [private vulnerability reporting](https://github.com/owenjacob-dev/stellar-key-recovery-sdk/security/advisories/new) for this repository. Do not open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. You will get an acknowledgement, and updates while it is fixed. Fixes are released, and credited if you wish, once users can upgrade.

## Supported versions

Security fixes go to the latest release.

## Scope

In scope: this SDK's code, and how it uses its dependencies, for example a check the SDK should make before signing or sending something but doesn't.

Out of scope here: vulnerabilities in the Stellar Key Recovery service itself, in `@stellar/stellar-sdk`, or in the x402 libraries. Report those to their maintainers. If you are unsure where something belongs, report it here and it will be passed on.
