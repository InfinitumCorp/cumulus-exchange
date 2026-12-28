# Cumulus Exchange Ontology

A Databricks "Unity Ontology"-style semantic layer: define once how exchange
data connects and how metrics are computed, so humans and AI agents query one
governed model instead of guessing tables and formulas. All code is in
`src/ontology/` (TypeScript, Node, no external services).

## Model

| Concept | Module | Notes |
| --- | --- | --- |
| Object Type | `registry.ts`, `types.ts` | Primary key, typed properties (`string`, `integer`, `number`, `boolean`, `datetime`, enums), `required`, `sensitive`, tags, schema version, deprecation. |
| Link Type | `registry.ts` | Typed source -> target, directional or many-to-many, cardinality (`one-to-one`, `one-to-many`, ...), endpoint type constraints. |
| Metric | `metrics.ts` | Governed, named KPI with exactly one canonical computation (`sum`/`count`/...) over an object type with an optional filter. |
| Action Type | `actions.ts` | Declarative, typed parameters, pre-conditions, plan function, separate plan/commit roles. |
| Store | `store.ts` | Validated object and link rows (validated again on every write). |

Registering or changing a type validates the schema and records a version bump
(`registry.getHistory`). Writes are validated against the current schema.

### Seeded domain (`seed.ts`)

- Objects: `Account`, `Asset`, `Wallet`, `Order`, `Trade`, `LedgerEntry`.
- Links: Account `owns` Wallet, Order `placed_by` Account, Trade `fills` Order,
  LedgerEntry `records` Trade.
- Metrics: `volume`, `realised_pnl`, `open_order_count`.
- Actions: `place_order`, `cancel_order`. They are ontology records only; no
  funds move.

## Lineage (`lineage.ts`)

A graph of sources -> transformations -> ontology objects/fields -> metrics ->
consumers/agents, with object-level and field-level edges
(`contains`, `feeds`, `derives`, `reads`) and audit timestamps.
`impact(nodeId)` lists everything downstream that depends on an object or
field, with the path and depth. `seedExchangeLineage` builds the exchange graph
from the registry.

## Policies (`policy.ts`)

Plain-JSON RBAC + ABAC, deny by default.

- A rule grants `roles` on an `objectType`.
- `rows` bind a property to a principal attribute (traders see only rows where
  `account_id` equals their own).
- Columns marked `sensitive` are masked (`***`) unless a rule lists them in
  `unmask` (`"*"` = all).
- Filters, ordering, group-by and metric measures on masked columns are
  refused so hidden values cannot be inferred.

Default roles (`EXCHANGE_POLICIES`): `trader` (own rows), `ops` and `risk`
(all rows, unmasked), `agent` (read, masked).

## Actions and audit (`actions.ts`, `audit.ts`)

1. **Dry-run first.** `mode: "dry_run"` validates parameters, checks policy and
   pre-conditions and returns the planned changes plus a `planHash`. Nothing is
   committed.
2. **Commit** requires a commit role (`trader`/`ops`; `agent` cannot commit) and
   the `planHash` from the dry-run. If state changed in between the hash no
   longer matches and the commit is rejected (HTTP 422).
3. Every invocation, whether applied, dry-run, denied or invalid, appends an
   entry to an append-only SHA-256 hash chain. `AuditLog.verify()` detects any
   edit, removal or reorder.

## Query engine (`query.ts`)

All reads go through the policy engine:

- `search`: filtered, ordered, paginated; totals count only in-scope rows.
- `get`: a missing and an out-of-scope row give the same denial.
- `neighbours`: direction-aware, link-type filters.
- `paths`: multi-hop simple paths, shortest first, depth limit (max 6) and
  expansion caps, never routed through unreadable rows.
- `aggregate`: group-by over governed metrics, scoped to the caller's rows.

## Persistence (`persistence.ts`)

`OntologyFileStore` writes one JSON envelope (default
`data/ontology/ontology.json`, override the directory with
`ONTOLOGY_DATA_DIR`): registry, rows, links, lineage, policy set and audit
chain, with a SHA-256 digest and a generation counter. Writes are atomic.
Format 2 is current; format 1 files still load. On load the policy set is
re-validated and the audit chain is re-verified, so tampering is rejected even
if the digest is recomputed.

## API and agent surface (`agent-api.ts`)

Route: `src/routes/api/ontology/$.ts`, mounted at `/api/ontology`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/ontology` | Describe the ontology as visible to the caller. |
| GET | `/api/ontology/tools` | MCP-style tool descriptors. |
| POST | `/api/ontology/tools/:name` | Call one tool with JSON arguments. |
| POST | `/api/ontology/mcp` | MCP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; batches of 1-20). |

Tools: `ontology_describe`, `ontology_search`, `ontology_get`,
`ontology_neighbours`, `ontology_paths`, `ontology_aggregate`,
`ontology_lineage`, `ontology_action`.

Security properties: the principal comes only from the server-side session
(never from the request body; unexpected argument keys are rejected); 401 when
signed out; bodies must be `application/json` and at most 64 KiB; responses are
`no-store`; internal errors are not echoed.

A signed-in user is a `trader` scoped to their own `account_id`. Elevated
roles are granted only by server configuration:

```
ONTOLOGY_ROLE_GRANTS="user-id-1=ops,risk;service-user=agent"
```

Only `ops`, `risk` and `agent` can be granted (`role-grants.ts`).
Every principal keeps the implicit `trader` role, so granting `agent` adds the
agent role on top of `trader`; it does not remove commit rights on that user's
own account rows. For a read/dry-run-only service identity, use a dedicated
service user that owns no account rows. Grant strings are matched
case-sensitively on user id, role names are case-insensitive, unknown roles
are dropped, and malformed entries are ignored.

## Extending

1. Add object/link types and metrics in `seed.ts` (or call the registry API).
   Bump the schema version when changing a type.
2. Add rows to `EXCHANGE_POLICIES` for each new object type; validation fails
   on unknown types or columns. No rule means no access.
3. Declare an `ActionTypeDefinition` in `actions.ts` and register it in
   `registerExchangeActions`. Keep `plan` pure: return `PlannedChange[]`, never
   side effects.
4. Add lineage nodes/edges in `seedExchangeLineage` so impact analysis covers
   the new object.
5. Add tests next to the module and list the file in the `npm test` script in
   `package.json`.
