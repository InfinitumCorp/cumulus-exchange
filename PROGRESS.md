# PROGRESS — Cumulus Exchange build (branch feat/exchange-build-2026-12-03)

## Round 1

### Done
- **Scope narrowing for open license offers** (`src/lib/exchange/lifecycle.ts`, `setScope`).
  Revoking a data scope now narrows `offered` licenses as well as `accepted` ones, so an
  offer never names a scope the owner has withdrawn. An offer left with no scopes is revoked.
  Covered by two new tests in `src/lib/exchange/lifecycle.test.ts`.

### Gates on this round
- `npm test`: 96/96 pass.
- `npm run typecheck`: clean.
- `npm run lint`: 0 errors, 4 pre-existing warnings (unused vars, one hook dependency).
- `vite build` (production): NOT verified. The sandbox denied the command for approval.
  `npm run build` was deliberately not run because it chains `db:migrate`, which the brief forbids.

### Not done / next candidates
- Verify the production build once approval is available (`vite build` only, no migrate).
- Clear the 4 lint warnings in `cloud/src/drive.mjs`, `src/components/exchange/drive.tsx`,
  `src/lib/drive/http-parity.ts`, `src/lib/drive/parity.ts`.
- Remaining brief items: opt-in data licensing hardening, 85% owner share checks,
  soulbound CDAT enforcement tests, Drive/Exchange as one product.
