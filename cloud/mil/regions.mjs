/**
 * Sovereign residencies for the MIL edition. These are operator labels for where
 * bytes are allowed to live. They are not a cloud-provider region and not an
 * accreditation. gov-isolated cannot host a forward edge node.
 */

export const REGIONS = Object.freeze({
  "gov-east": Object.freeze({ residency: "sovereign-east", edge: true }),
  "gov-west": Object.freeze({ residency: "sovereign-west", edge: true }),
  "gov-central": Object.freeze({ residency: "sovereign-central", edge: true }),
  "gov-isolated": Object.freeze({ residency: "sovereign-isolated", edge: false }),
});

/** Lowest rank first. A transfer may move up this list and must not move down. */
export const CLASSIFICATIONS = Object.freeze(["unclassified", "cui", "restricted"]);

export function classificationRank(value) {
  const rank = CLASSIFICATIONS.indexOf(value);
  if (rank < 0) throw new Error(`Unknown classification ${value}`);
  return rank;
}
