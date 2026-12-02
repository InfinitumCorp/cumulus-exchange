import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { DriveError } from "@/lib/drive/errors";
import { localBlobStore, prepareBlobRoot } from "@/lib/drive/local-blob";

const KEY = `drive/${"a".repeat(64)}/12345678-1234-4123-8123-123456789abc`;
const OTHER_KEY = `drive/${"b".repeat(64)}/87654321-4321-4321-8321-cba987654321`;
const bytes = (text: string) => new TextEncoder().encode(text);

let scratch: string;

before(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "local-blob-test-"));
});

after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function freshRoot(name: string): Promise<string> {
  return prepareBlobRoot(path.join(scratch, name));
}

describe("prepareBlobRoot", () => {
  it("refuses a relative path", async () => {
    await assert.rejects(prepareBlobRoot("relative/blobs"), (err: unknown) => {
      assert.ok(err instanceof DriveError);
      assert.equal(err.code, "storage_unconfigured");
      return true;
    });
  });

  it("refuses a directory inside the repository", async () => {
    const inside = path.join(process.cwd(), "blob-root-should-not-exist");
    await assert.rejects(prepareBlobRoot(inside), (err: unknown) => {
      assert.ok(err instanceof DriveError);
      assert.equal(err.code, "storage_unconfigured");
      return true;
    });
  });

  it("creates a private directory outside the repo and returns its real path", async () => {
    const root = await freshRoot("private");
    const info = await stat(root);
    assert.ok(info.isDirectory());
    assert.equal(info.mode & 0o777, 0o700);
    assert.equal(root, path.resolve(root));
  });

  it("refuses a root that is a symlink", async () => {
    const target = path.join(scratch, "real-target");
    await mkdir(target, { recursive: true });
    const link = path.join(scratch, "link-root");
    await symlink(target, link);
    await assert.rejects(prepareBlobRoot(link), (err: unknown) => {
      assert.ok(err instanceof DriveError);
      assert.equal(err.code, "storage_unconfigured");
      return true;
    });
  });
});

describe("localBlobStore", () => {
  it("round-trips bytes and reports existence", async () => {
    const store = localBlobStore(await freshRoot("round-trip"));
    assert.equal(await store.exists(KEY), false);
    await store.put(KEY, bytes("hello drive"));
    assert.equal(await store.exists(KEY), true);
    assert.equal(new TextDecoder().decode(await store.get(KEY)), "hello drive");
  });

  it("writes the object with owner-only permissions", async () => {
    const root = await freshRoot("perms");
    const store = localBlobStore(root);
    await store.put(KEY, bytes("private"));
    const info = await stat(path.join(root, ...KEY.split("/")));
    assert.equal(info.mode & 0o777, 0o600);
  });

  it("refuses to overwrite an existing object with object_collision", async () => {
    const store = localBlobStore(await freshRoot("collision"));
    await store.put(KEY, bytes("first"));
    await assert.rejects(store.put(KEY, bytes("second")), (err: unknown) => {
      assert.ok(err instanceof DriveError);
      assert.equal(err.status, 409);
      assert.equal(err.code, "object_collision");
      return true;
    });
    assert.equal(new TextDecoder().decode(await store.get(KEY)), "first");
  });

  it("removes an object, and removing it again is a no-op", async () => {
    const store = localBlobStore(await freshRoot("remove"));
    await store.put(KEY, bytes("gone soon"));
    await store.remove(KEY);
    assert.equal(await store.exists(KEY), false);
    await store.remove(KEY);
    await assert.rejects(store.get(KEY));
  });

  it("keeps objects with different keys apart", async () => {
    const root = await freshRoot("separate");
    const store = localBlobStore(root);
    await store.put(KEY, bytes("one"));
    await store.put(OTHER_KEY, bytes("two"));
    assert.equal(new TextDecoder().decode(await store.get(KEY)), "one");
    assert.equal(new TextDecoder().decode(await store.get(OTHER_KEY)), "two");
  });

  it("rejects keys that are not the drive object shape, including traversal", async () => {
    const store = localBlobStore(await freshRoot("keys"));
    const bad = [
      "drive/../../etc/passwd",
      "drive/not-a-hash/12345678-1234-4123-8123-123456789abc",
      `drive/${"a".repeat(64)}/../escape`,
      "/absolute/path",
      "",
    ];
    for (const key of bad) {
      await assert.rejects(store.put(key, bytes("x")), /object_key_rejected/, `put should refuse ${key}`);
      assert.equal(await store.exists(key).catch(() => false), false);
    }
  });

  it("refuses to write through a symlink planted at the object path", async () => {
    const root = await freshRoot("symlink-dest");
    const store = localBlobStore(root);
    const outside = path.join(scratch, "outside.txt");
    await writeFile(outside, "do not touch");
    const dest = path.join(root, ...KEY.split("/"));
    await mkdir(path.dirname(dest), { recursive: true });
    await symlink(outside, dest);

    await assert.rejects(store.put(KEY, bytes("attack")), (err: unknown) => {
      assert.ok(err instanceof DriveError);
      assert.equal(err.code, "storage_path_rejected");
      return true;
    });
    assert.equal(await readFile(outside, "utf8"), "do not touch");
    assert.equal(await store.exists(KEY), false);
  });
});
