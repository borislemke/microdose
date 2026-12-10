## Summary

<!-- Briefly describe what this PR changes and why. -->

## Linked Issue

<!-- e.g. Closes #123 -->

## Type of Change

- [ ] Bug fix (non-breaking change fixing an issue)
- [ ] New feature (non-breaking change adding functionality)
- [ ] Breaking change (fix or feature altering existing public API)
- [ ] Performance improvement (parity-verified)
- [ ] Documentation / housekeeping / CI

## Verification Checklist

- [ ] `npm run lint` passes with 0 errors
- [ ] `npm run typecheck` passes with 0 errors
- [ ] `npm run test:coverage:bun` passes (`>= 85%` lines & functions)
- [ ] `npm run test:coverage:node` passes (`>= 85%` lines & functions)
- [ ] `npm run check:pkg` passes (`publint --strict`, `attw`, isolated Node/Bun/TS smoke test)
- [ ] Zero runtime dependencies preserved (`package.json` `"dependencies": {}`)
- [ ] If touching `src/` or `benchmark/`: `npm run bench:parity` passes on both Node and Bun
- [ ] Updated docs (`README.md`, `docs/*.md`, `CHANGELOG.md`) and `test/types.test.ts` where applicable
