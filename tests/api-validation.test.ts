import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  apiError,
  isIntegerInRange,
  isNullableString,
  positiveInteger,
  readJsonObject,
} from "../src/lib/api-validation";

describe("API validation helpers", () => {
  it("parses JSON objects and rejects malformed or non-object JSON", async () => {
    const valid = await readJsonObject(jsonRequest("{}"));
    assert.equal(valid.ok, true);

    const malformed = await readJsonObject(jsonRequest("{"));
    assert.equal(malformed.ok, false);
    if (!malformed.ok) {
      assert.equal(malformed.response.status, 400);
      assert.deepEqual(await malformed.response.json(), {
        error: "invalid_json",
        message: "Request body must be valid JSON.",
      });
    }

    for (const body of ["null", "[]", '"value"', "1", "true"]) {
      const result = await readJsonObject(jsonRequest(body));
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.deepEqual(await result.response.json(), {
          error: "invalid_body",
          message: "Request body must be a JSON object.",
        });
      }
    }
  });

  it("builds stable errors and validates strict scalar types", async () => {
    assert.deepEqual(await apiError(400, "invalid_field", "Invalid value.", "count").json(), {
      error: "invalid_field",
      message: "Invalid value.",
      field: "count",
    });
    assert.equal(isIntegerInRange(2, 1, 3), true);
    assert.equal(isIntegerInRange("2", 1, 3), false);
    assert.equal(isIntegerInRange(2.5, 1, 3), false);
    assert.equal(isNullableString(null), true);
    assert.equal(isNullableString(""), true);
    assert.equal(isNullableString(1), false);
    assert.equal(positiveInteger("12"), 12);
    assert.equal(positiveInteger("01"), null);
    assert.equal(positiveInteger("1.5"), null);
  });
});

function jsonRequest(body: string) {
  return new Request("http://localhost/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}
