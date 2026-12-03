import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SOCIAL_PROVIDER_IDS, visibleSocialProviders } from "./social-providers.ts";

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
