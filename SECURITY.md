# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `2.x` | Yes |
| `< 2.0` | No |

Only the `2.x` release line receives security fixes. Users on `0.x` should upgrade using the [v2 Migration Guide](./docs/migration-v2.md).

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, report vulnerabilities privately using either of the following channels:

1. **Preferred — GitHub Security Advisories**: Submit a private report at
   [https://github.com/borislemke/microdose/security/advisories/new](https://github.com/borislemke/microdose/security/advisories/new).
2. **Email fallback**: Send details to **dimaslemke@gmail.com** with `[SECURITY] microdose` in the subject line.

Please include as much of the following as possible:

- Affected `microdose` version, runtime (Bun or Node), and runtime version
- Minimal reproduction snippet or HTTP request payload
- Impact assessment and suggested remediation (if known)

## Response Timeline

- **Acknowledgement**: Within **48 hours** of receipt
- **Triage & Severity Assessment**: Within **7 calendar days**
- **Remediation & Coordinated Disclosure**: Patches are developed privately via GitHub Security Advisories, released to npm with provenance attestation, and disclosed once fixed versions are available

## Scope & Threat Model

### In Scope

- HTTP request parsing and routing in `microdose` (`src/router.ts`, `src/url.ts`, `src/negotiate.ts`, `src/etag.ts`)
- Prototype pollution or parameter smuggling in URL/query/path parameter decoding
- Header injection (CRLF) or incorrect status/body suppression (`HEAD`, `204`, `304`) in adapters (`src/adapters/*`)
- Unhandled exceptions or request smuggling edge cases in `node:http` / `Bun.serve` adapters
- Denial-of-service vectors (such as catastrophic regex backtracking / ReDoS) in route matching, `Accept` header parsing, or `If-None-Match` parsing

### Out of Scope

- Vulnerabilities inside userland route handlers, business logic, or third-party middleware
- TLS termination, reverse proxy configuration, or application-level rate limiting / body size limits configured outside `microdose`
- Historical `0.x` releases
