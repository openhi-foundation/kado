# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue or pull request.

- Use GitHub's private vulnerability reporting: on this repository, open the Security tab and choose "Report a vulnerability".
- Or email security@openhi.org.

Include what you found, how to reproduce it, which version or commit, and what an attacker could do with it. If you can, say whether you want to be credited.

## What to expect

- We acknowledge a report within 3 working days.
- We tell you whether we think it is a vulnerability, and what we plan to do, within 10 working days of acknowledging it.
- We keep you updated while we fix it, and ask you not to disclose it until a fix is available or 90 days have passed, whichever comes first. We will talk to you if a fix needs longer.
- When we publish a fix we publish an advisory, and credit you if you want.

We do not take legal action against people who report in good faith, stay within the law, and avoid harming other people's data or services.

## Scope

This covers the code in this repository. Kado is run by whoever deploys it, so a problem in a particular installation (its AWS account, its GitHub App settings) is for its operator. [docs/security.md](docs/security.md) describes what Kado protects against and what it does not.

## Supported versions

Fixes go to the latest release and to `main`.
