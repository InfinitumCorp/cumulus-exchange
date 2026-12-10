import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { isInsideRepo } from "./repo-path.ts";

const repo = path.resolve("/srv/app");

test("the repo itself and paths below it are inside", () => {
  assert.equal(isInsideRepo(repo, repo), true);
  assert.equal(isInsideRepo(path.join(repo, "data", "blobs"), repo), true);
});

test("siblings sharing a name prefix and parents are outside", () => {
  assert.equal(isInsideRepo(path.resolve("/srv/app-data"), repo), false);
  assert.equal(isInsideRepo(path.resolve("/srv"), repo), false);
  assert.equal(isInsideRepo(path.resolve("/var/cumulus"), repo), false);
});

test("a filesystem-root repo contains everything without a doubled separator", () => {
  const root = path.parse(repo).root;
  assert.equal(isInsideRepo(path.join(root, "x"), root), true);
});

test("case folding follows the platform", () => {
  const upper = path.join(repo.toUpperCase(), "blobs");
  assert.equal(isInsideRepo(upper, repo), process.platform !== "linux");
});
