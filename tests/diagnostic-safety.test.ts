import assert from "node:assert/strict";
import fs from "node:fs";
import { it } from "node:test";

// Inspect the command without importing it: its entrypoint opens a logged-in browser.
it("publish diagnosis only trial-clicks and blocks browser writes", () => {
  const source = fs.readFileSync(new URL("../scripts/tistory-diagnose-publish.ts", import.meta.url), "utf8");
  const clicks = [...source.matchAll(/finalBtn\.click\(\{([^}]+)\}\)/g)];
  assert.equal(clicks.length, 1);
  assert.match(clicks[0][1], /trial:\s*true/);
  assert.match(source, /\["GET", "HEAD", "OPTIONS"\]\.includes\(route\.request\(\)\.method\(\)\)/);
  assert.match(source, /route\.abort\("blockedbyclient"\)/);
});
