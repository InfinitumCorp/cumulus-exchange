# PROGRESS — Cumulus Exchange build (branch feat/exchange-build-2026-12-03)

## Round 4

### Done
- **Soulbound CDAT guard tests** (`src/lib/exchange/lifecycle.test.ts`, new `soulbound CDAT guards`
  block, 4 cases). These pin enforcement the lifecycle already had but no test covered:
  - a third party cannot record a rejected transfer (`TenantIsolationError`), and the audit log is unchanged;
  - an unknown CDAT id is refused (`LifecycleError`);
  - a rejected transfer leaves the licensee and the burn state unchanged, and the licensee can still read;
  - once the owner revokes and the CDAT burns, the licensee loses read access (`TenantIsolationError`).
  No lifecycle code changed.

### Gates on this round
- `npm run typecheck`: clean.
- `npm run lint`: clean.
- `npm test`: 205/205 (node suite) and 105/105 (strip-types suite, +4 new).
- Production bundle: `vite build` through `with-app-env.mjs` succeeds. `npm run build` was not run because
  it chains `db:migrate`, which the brief forbids.
- `src/routeTree.gen.ts` is still modified in the working tree from earlier rounds and is not part of this commit.

### Not done / next candidates
- Partial scope withdrawal read gate (round 3 open finding). Still needs a product decision (a or b).
- Drive "sign out this device" control. Still open, and it must stay inside the existing layout.
- Sharing with another Cumulus ID still returns 501 by design.
- 85% owner share: the split math and its tests already exist. Nothing sets `revSharePct` away from `REV_SHARE`.

## Round 3

### Done
- **Licensing guard tests** (`src/lib/exchange/lifecycle.test.ts`, new `licensing guards` block, 5 cases).
  These pin invariants the lifecycle already enforced but no test covered:
  - only the owner can accept an offer or change consent (`TenantIsolationError` for the licensee);
  - a third party cannot revoke someone else's license;
  - accept refuses when the licensee's preview balance is short;
  - a sold dataset takes no second offer until the owner re-opts in;
  - a fully withdrawn dataset is unlisted, and relists when a scope is granted again, with offers
    naming only the regranted scope.
  No lifecycle code changed; all five pass against current behaviour.

### Gates on this round
- `npm run typecheck`: clean.
- `npm run lint`: 0 errors, 0 warnings.
- `npm test`: 205/205 (node suite) and 101/101 (strip-types suite, +5 new).
- Production bundle: `vite build` via `with-app-env.mjs` succeeds. `npm run build` was not run because it
  chains `db:migrate`. `npm exec` was used to put `vite` on PATH for the wrapper.
- `src/routeTree.gen.ts` was already modified in the working tree before this round and is not part of
  this commit.

### Open finding (needs a product decision, not changed)
- **Partial scope withdrawal does not stop a licensee's reads.** `readRows` in `lifecycle.ts` gates on an
  active token only. When the owner withdraws one scope from an accepted license, `setScope` narrows
  `license.scopes` and keeps the CDAT alive, so the licensee still reads every row of the dataset.
  Rows carry no per-scope tag, so the code cannot filter by scope. The options are: (a) deny reads for
  any narrowed license, or (b) tag rows by scope and filter. Either changes licensee-visible behaviour,
  so this round leaves it alone. The brief asks that opt-in stay exactly as designed.

### Not done / next candidates
- Resolve the partial-withdrawal read gate above (decide a/b, then add a test).
- Drive sign-out-this-device control (`revoke-session` op is routed; no UI calls it). Keep it inside the
  existing layout.
- Sharing with another Cumulus ID returns 501 by design (`drive-client.ts` refusal copy). Still open.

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
