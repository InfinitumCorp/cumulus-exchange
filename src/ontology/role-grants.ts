// Config-driven elevated roles for the ontology HTTP surface. Signed-in users
// are always "trader" (scoped to their own account). Elevated roles can only
// be granted by server-side configuration, never by request content.
//
// Format (env ONTOLOGY_ROLE_GRANTS): "userId=ops,risk;otherUser=agent"
// Only roles known to the policy set are accepted; "trader" is implicit.

export const GRANTABLE_ROLES = ["ops", "risk", "agent"] as const;
export type GrantableRole = (typeof GRANTABLE_ROLES)[number];

export type RoleGrants = ReadonlyMap<string, readonly GrantableRole[]>;

export function parseRoleGrants(raw: string | undefined | null): RoleGrants {
  const grants = new Map<string, GrantableRole[]>();
  if (!raw) return grants;
  for (const entry of raw.split(";")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const id = trimmed.slice(0, eq).trim();
    if (!id) continue;
    const roles: GrantableRole[] = [];
    for (const r of trimmed.slice(eq + 1).split(",")) {
      const role = r.trim().toLowerCase();
      if ((GRANTABLE_ROLES as readonly string[]).includes(role) && !roles.includes(role as GrantableRole)) {
        roles.push(role as GrantableRole);
      }
    }
    if (roles.length > 0) grants.set(id, roles);
  }
  return grants;
}

export function rolesFor(userId: string, grants: RoleGrants): string[] {
  return ["trader", ...(grants.get(userId) ?? [])];
}
