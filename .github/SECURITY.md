# Security Policy

## Supported Versions

Security fixes land on `main` and ship in the latest release tag (`1.13.x`) along with its published `ghcr.io/mgummich/mexemexe-game-{web,server}` container images.

| Version | Supported |
| --- | --- |
| `1.13.x` / `main` | Yes |
| `< 1.13.0` | No — upgrade to the latest release |

## Reporting a Vulnerability

**Do not open a public GitHub issue for suspected security vulnerabilities.**

Report vulnerabilities privately through [**GitHub Security Advisories**](https://github.com/mgummich/mexemexe-game/security/advisories/new). Include:

1. Affected component (`mexe-server`, web client, container/Nginx config, or CI workflow).
2. Minimal reproduction steps, WebSocket frames, or seed/configuration required to trigger the issue.
3. Concrete impact against our security and privacy guarantees (for example: hidden-hand information disclosure, seat/host authority bypass, memory/connection exhaustion, XSS/CSP bypass, or unintended data persistence).

We aim to acknowledge reports within **72 hours** and coordinate remediation before public disclosure.

## Scope & Threat Model

Canonical trust boundaries, mitigations, and accepted risks are documented in [`docs/explanation/threat-model.md`](https://github.com/mgummich/mexemexe-game/blob/main/docs/explanation/threat-model.md), including:

- **Server authority & hidden information**: Clients never receive opponent hand identities or unseeded live-deal RNG seeds (`TM-01`, `TM-23`).
- **Hardened runtime containers**: Static musl Rust server running as `65532:65532` on `FROM scratch` with zero shell or runtime tooling (`TM-16`, `TM-17`), and unprivileged Nginx (`uid 101`) with strict CSP and `access_log off` (`TM-15`, `TM-21`).
- **Zero telemetry**: No analytics SDKs, beacons, or persistent player identifiers.
