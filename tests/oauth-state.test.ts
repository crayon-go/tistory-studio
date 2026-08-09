import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createOAuthState, oauthStatesMatch } from "../src/lib/oauth-state";

describe("OAuth state", () => {
  it("creates unique URL-safe state values", () => {
    const first = createOAuthState();
    const second = createOAuthState();

    assert.notEqual(first, second);
    assert.match(first, /^[A-Za-z0-9_-]+$/);
    assert.ok(first.length >= 43);
  });

  it("matches only identical non-empty state values", () => {
    const state = createOAuthState();

    assert.equal(oauthStatesMatch(state, state), true);
    assert.equal(oauthStatesMatch(state, `${state}x`), false);
    assert.equal(oauthStatesMatch(undefined, state), false);
    assert.equal(oauthStatesMatch(state, null), false);
  });
});
