# Contributing to `microdose`

Thank you for your interest in contributing to `microdose`. This project is a microservice-centric TypeScript framework built to stay minimal-setup, low-overhead, standards-compliant, and zero-dependency across both **Bun** and **Node.js**.

Please read our [Code of Conduct](./CODE_OF_CONDUCT.md) before participating. For security vulnerabilities, follow [SECURITY.md](./SECURITY.md) instead of opening a public issue.

## Prerequisites

- **Node.js** `>= 22.0.0` (LTS floor recorded in [`.node-version`](./.node-version))
- **Bun** `>= 1.3.10` (used for lockfile management, fast test execution, and Bun runtime parity)
- **Optional (benchmarks)**: [`oha`](https://github.com/hatoo/oha) (`brew install oha`)

## Local Setup

```bash
git clone https://github.com/borislemke/microdose.git
cd microdose
bun install
```

## Development Commands

| Command | Purpose |
|---|---|
| `npm run typecheck` | Strict TypeScript check across `src/`, `test/`, `example/`, `benchmark/servers/microdose.ts`, and `scripts/` (`tsconfig.check.json`) |
| `npm run lint` | Biome lint, import organization, and format verification |
| `npm run format` | Auto-fix Biome formatting and lint issues |
| `npm run build` | Clean ESM build (`dist/*.js`, `dist/*.d.ts`, self-contained `dist/*.js.map`) |
| `npm test` | Run full test suite on **both** Bun and Node |
| `npm run test:bun` | Run test suite on Bun |
| `npm run test:node` | Compile tests (`tsconfig.test.json`) and run on `node --test` |
| `npm run test:coverage:bun` | Bun tests with `>= 85%` line/function coverage enforcement |
| `npm run test:coverage:node` | Node tests with `>= 85%` line/function coverage enforcement |
| `npm run check:pkg` | Full package verification: `build` + `publint --strict` + `attw` + isolated Node/Bun/TS tarball smoke test |
| `npm run start:example` | Run the example app in `example/` on Bun |
| `npm run bench:parity` | Verify 100% HTTP parity across all benchmark servers (Node + Bun) |
| `npm run bench:all` | Run the full Node + Bun `oha` benchmark suite and regenerate [`BENCHMARK.md`](./BENCHMARK.md) |

## Architectural Invariants

Every pull request must uphold these non-negotiable invariants (see [docs/architecture.md](./docs/architecture.md) for details):

1. **Zero Runtime Dependencies**: `package.json` `"dependencies"` must remain `{}`. New tooling belongs strictly in `"devDependencies"`.
2. **TC39 Stage 3 Decorators Only**: Never enable `experimentalDecorators` or `emitDecoratorMetadata`. Metadata is tracked via `WeakMap` and native Stage 3 metadata chains (`Symbol.metadata` when present, `addInitializer` fallback when lowered by `tsc`).
3. **Strict TypeScript**: All code must pass `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, and `verbatimModuleSyntax`, with zero `any` (enforced by Biome).
4. **Dual-Runtime Parity**: Behavioral changes must be tested on **both** Bun and Node (`npm test`). Public API changes must update [`test/types.test.ts`](./test/types.test.ts) and [`docs/api.md`](./docs/api.md).
5. **No Benchmark Shortcuts**: Benchmarks must perform identical HTTP work across all compared frameworks and pass `npm run bench:parity` with zero errors. Never add routing bypasses, cached ETags, or skipped hashing to game numbers.

## Commit Style

Use [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(router): support custom trailing slash normalization`
- `fix(etag): preserve Vary header on 304 responses`
- `perf(node): avoid header Map allocation on flat payload path`
- `docs(api): document HttpError helper factories`
- `test(adapters): cover premature stream close on Node`
- `chore(ci): add Node 26 to test matrix`

## Pull Request Checklist

Before opening a pull request, ensure:

- [ ] `npm run lint` passes with zero errors
- [ ] `npm run typecheck` passes with zero errors
- [ ] `npm run test:coverage:bun` and `npm run test:coverage:node` pass
- [ ] `npm run check:pkg` passes (including `publint`, `attw`, and `smoke-pack.mjs`)
- [ ] If touching `src/` or `benchmark/`, `npm run bench:parity` passes on both Node and Bun
- [ ] Public API changes are reflected in [`README.md`](./README.md), [`docs/api.md`](./docs/api.md), and [`CHANGELOG.md`](./CHANGELOG.md)
