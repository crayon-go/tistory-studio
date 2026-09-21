import assert from "node:assert/strict";
import path from "node:path";
import { it } from "node:test";
import { runtimeJoin, runtimeResolve } from "../src/lib/runtime-path";

it("keeps Node path semantics for runtime-owned data", () => {
  for (const parts of [
    ["/tmp/studio", "thumbnails", "1", "main.jpg"],
    ["relative-data", "backups", "../studio.db"],
    ["/tmp/studio with spaces", "runtime", "worker-status.json"],
    ["/tmp/parent", "/absolute-child"],
  ]) {
    assert.equal(runtimeJoin(...parts), path.join(...parts));
    assert.equal(runtimeResolve(...parts), path.resolve(...parts));
  }
});
