# PROGRESS — Cumulus Exchange build (branch feat/exchange-build-2026-12-03)

## Round 2

### Done
- **Drive session revoke route** (`src/lib/drive/http-parity.ts`). `revokeSession` already existed
  in `parity.ts` and was imported but never routed. A POST `op: "revoke-session"` with an `id` now
  ends that session. The delete is scoped to the caller's user, so another user's id or an unknown
  id returns 404. Covered by new assertions in `src/lib/drive/parity.test.ts` (run via `npm run test:drive`).
- **Lint warnings cleared (4 → 0)**, with no behaviour change:
  - removed the unused `requireUuid` helper in `src/lib/drive/parity.ts`;
  - removed a duplicate, unused `metrics` binding in `cloud/src/drive.mjs`;
  - documented the intentional mount-only `useEffect` in `src/components/exchange/drive.tsx` with an
    `eslint-disable-next-line` (adding `refresh` to the deps would loop, since it is rebuilt each render).

### Gates on this round
- `npm run typecheck`: clean.
- `npm run lint`: 0 errors, 0 warnings.
- `npm test`: 205/205 (node suite) and 96/96 (strip-types suite) pass.
- `npm run test:drive`: 5/5 pass.
- `vite build` (production bundle only): succeeds. `npm run build` was not run because it chains
  `db:migrate`, which the brief forbids. The build rewrote `src/routeTree.gen.ts` with import-order
  noise only. That file is not part of this round's commit.

### Not done / next candidates
- Verify the built output in a browser smoke pass (no preview server was started, per the brief).
- Sessions UI: nothing in `src/components/exchange/drive.tsx` calls `op=sessions` or the new
  `revoke-session` op yet. Wiring a "sign out this device" control is the next step, and it should
  go through the existing layout without restyling.
- Remaining brief items: opt-in licensing hardening beyond scope narrowing, and Drive/Exchange as one
  product.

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
