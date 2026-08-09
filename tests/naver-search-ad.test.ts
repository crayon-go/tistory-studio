import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchNaverSearchAdKeywords } from "../src/lib/naver-search-ad";

describe("naver-search-ad", () => {
  it("skips gracefully when env is missing", async () => {
    const oldKey = process.env.NAVER_SEARCH_AD_API_KEY;
    const oldSecret = process.env.NAVER_SEARCH_AD_SECRET_KEY;
    const oldCustomer = process.env.NAVER_SEARCH_AD_CUSTOMER_ID;
    delete process.env.NAVER_SEARCH_AD_API_KEY;
    delete process.env.NAVER_SEARCH_AD_SECRET_KEY;
    delete process.env.NAVER_SEARCH_AD_CUSTOMER_ID;
    try {
      const result = await fetchNaverSearchAdKeywords(["Claude API 가격"]);
      assert.equal(result.skipped, true);
      assert.equal(result.items.length, 0);
    } finally {
      if (oldKey) process.env.NAVER_SEARCH_AD_API_KEY = oldKey;
      if (oldSecret) process.env.NAVER_SEARCH_AD_SECRET_KEY = oldSecret;
      if (oldCustomer) process.env.NAVER_SEARCH_AD_CUSTOMER_ID = oldCustomer;
    }
  });
});
