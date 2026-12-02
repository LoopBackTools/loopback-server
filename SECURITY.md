# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub:
[report a vulnerability](https://github.com/LoopBackTools/loopback-server/security/advisories/new), or
**Report a vulnerability** on the repository's **Security** tab. If you can't use GitHub, write to
support@loopback.tools. Do not open a public issue or pull request about it.

Include what an attacker can do, the steps to reproduce it, and the version or commit you tested. Once
a fix is released, the advisory is published with credit to you, unless you'd rather not be named.

## Supported versions

Fixes go into the latest release.

## What the server protects

These are the boundaries a report is most useful against:

- **Who answers.** The gate says whether a credential is the person's or one of their agents', and only
  the person's answers an ask. An agent that answers its own ask is a vulnerability.
- **The tokens.** `tokensGate` compares tokens in constant time, and refuses a setting with a short or
  shared token, or a person whose two tokens are the same.
- **Event tickets and uploads.** An event ticket opens one feed, once, within a minute. An upload's
  address works once, within fifteen minutes, for one type of file up to a fixed size.
- **The core.** The core believes the caller its edge hands it, and `Core` has no route of its own.
  Another Worker on the same Cloudflare account can bind it and name any caller: whoever can deploy
  to the account is trusted.

A problem in the inbox or the app belongs in
[loopback-ui](https://github.com/LoopBackTools/loopback-ui/security/advisories/new). Not sure which?
Report it here.
