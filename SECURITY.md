# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.0.x` | Yes |
| `< 1.0.0` | No |

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/msking18/matrix/security/advisories/new). Include:

- Affected Matrix version (`matrix --version` or **Settings → Updates & Diagnostics**).
- Operating system, architecture, and sandbox tier.
- Reproduction steps or proof of concept.
- Potential impact and suggested remediation (if known).

You should receive an acknowledgment within 72 hours. Once a fix is verified, a patched release and advisory will be published.

## Security Architecture Summary

- **Loopback Control Plane:** Binds strictly to `127.0.0.1` with session/scoped bearer token authentication, strict CSP, and origin checks.
- **OS Keychain Vault v2:** Encrypts provider API keys and secrets at rest via Windows DPAPI, macOS Login Keychain (`security`), or Linux `libsecret` (with a warned `0600` keyfile fallback on headless systems).
- **Bidirectional DLP Firewall:** Scrubs registered secrets, known provider token formats, and high-entropy credentials from outbound requests, errors, and bug report diagnostic bundles.
- **Domain Guard:** Blocks agent access to `matrix.db`, `global.db`, `global-*.db` backups, `vault.key` files, `.git/hooks`, `.git/config`, and OS credential stores.
- **Fail-Closed Unattended Sandboxing:** Scheduled and inbound webhook automations refuse execution on degraded hosts lacking kernel or container containment.
- **Hardened Electron Packaging:** Packaged builds enable Electron Fuses (`onlyLoadAppFromAsar: true`, `runAsNode: false`) and bundle a SHA-256 verified Node 24 runtime.
