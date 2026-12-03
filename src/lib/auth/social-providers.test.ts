import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  loadVisibleSocialProviders,
  SOCIAL_PROVIDER_IDS,
  socialProvidersUrl,
  visibleSocialProviders,
} from "./social-providers.ts";

// STORE-LAUNCH-RULES §1: show only the providers the server names; never hard-code one as available.
describe("visibleSocialProviders", () => {
  it("offers only the two known social providers", () => {
    assert.deepEqual([...SOCIAL_PROVIDER_IDS], ["google", "apple"]);
  });

  it("shows nothing when the server lists no providers", () => {
    assert.deepEqual(visibleSocialProviders([]), []);
  });

  it("shows Google alone when only Google is listed (Apple is off on the live server)", () => {
    assert.deepEqual(visibleSocialProviders(["google"]), ["google"]);
  });

  it("shows both in a fixed order regardless of the server's order", () => {
    assert.deepEqual(visibleSocialProviders(["apple", "google"]), ["google", "apple"]);
  });

  it("ignores case, surrounding whitespace and duplicates", () => {
    assert.deepEqual(visibleSocialProviders([" Google ", "APPLE", "google"]), ["google", "apple"]);
  });

  it("never offers Amazon Cognito or any unknown provider, even when listed", () => {
    assert.deepEqual(visibleSocialProviders(["cognito", "amazon-cognito", "github", "credential"]), []);
    assert.deepEqual(visibleSocialProviders(["cognito", "google"]), ["google"]);
  });

  it("fails closed on any response that is not an array of strings", () => {
    assert.deepEqual(visibleSocialProviders(null), []);
    assert.deepEqual(visibleSocialProviders(undefined), []);
    assert.deepEqual(visibleSocialProviders("google"), []);
    assert.deepEqual(visibleSocialProviders({ google: true, apple: true }), []);
    assert.deepEqual(visibleSocialProviders([{ id: "google" }, 42, null]), []);
  });
});

describe("socialProvidersUrl", () => {
  it("uses the issuer origin, dropping the realm path", () => {
    assert.equal(
      socialProvidersUrl("https://id.cumuluscloud.app/realms/cumulus"),
      "https://id.cumuluscloud.app/api/auth/providers",
    );
  });

  it("returns null for an issuer that is not a URL", () => {
    assert.equal(socialProvidersUrl("not a url"), null);
    assert.equal(socialProvidersUrl(""), null);
  });
});

describe("loadVisibleSocialProviders", () => {
  const issuer = "https://id.cumuluscloud.app/realms/cumulus";

  function fakeFetch(body: unknown, ok = true) {
    const calls: string[] = [];
    const fn = async (url: string) => {
      calls.push(url);
      return { ok, json: async () => body };
    };
    return { fn, calls };
  }

  it("asks the issuer origin and returns only the providers it names", async () => {
    const { fn, calls } = fakeFetch(["apple", "cognito", "google"]);
    assert.deepEqual(await loadVisibleSocialProviders(issuer, fn), ["google", "apple"]);
    assert.deepEqual(calls, ["https://id.cumuluscloud.app/api/auth/providers"]);
  });

  it("fails closed on a non-OK status", async () => {
    const { fn } = fakeFetch(["google"], false);
    assert.deepEqual(await loadVisibleSocialProviders(issuer, fn), []);
  });

  it("fails closed when the request throws", async () => {
    const fn = async () => {
      throw new Error("offline");
    };
    assert.deepEqual(await loadVisibleSocialProviders(issuer, fn), []);
  });

  it("fails closed on a bad issuer without calling the network", async () => {
    const { fn, calls } = fakeFetch(["google"]);
    assert.deepEqual(await loadVisibleSocialProviders("nope", fn), []);
    assert.equal(calls.length, 0);
  });
});
