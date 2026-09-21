import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-harvest-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let harvest: typeof import("../src/lib/harvest");

before(async () => {
  dbMod = await import("../src/lib/db");
  harvest = await import("../src/lib/harvest");
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  const conn = dbMod.db();
  conn.exec(
    "DELETE FROM harvest_revenue; DELETE FROM harvest_monetized; DELETE FROM posts; DELETE FROM drafts; DELETE FROM topics;"
  );
  conn.exec("DELETE FROM settings WHERE key LIKE 'harvest%'");
});

const FX = 1400;

function day(date: string, adsenseUsd: number, clicks: number | null, affiliateKrw = 0) {
  return { date, adsenseUsd, affiliateKrw, clicks, note: null };
}

// posts.draft_id는 drafts를, drafts.topic_id는 topics를 참조한다(FK).
// 발행글 픽스처 하나를 만들려면 세 줄이 필요하다.
function draftId(conn: ReturnType<typeof dbMod.db>, n: number): number {
  const topic = conn
    .prepare(
      "INSERT INTO topics (title, keyword, category, difficulty, status) VALUES (?, ?, 'AI', 1, 'published')"
    )
    .run(`수확 실험 픽스처 주제 ${n}`, `키워드${n}`);
  const draft = conn
    .prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, ?, '본문')")
    .run(topic.lastInsertRowid, `픽스처 ${n}`);
  return Number(draft.lastInsertRowid);
}

describe("harvest", () => {
  describe("sessionValueKrw", () => {
    it("converts USD at the snapshot rate and adds affiliate revenue", () => {
      assert.equal(harvest.sessionValueKrw(day("2026-08-01", 0.15, 100, 5000), FX), (0.15 * FX + 5000) / 100);
    });

    it("returns null when clicks are unknown or zero — no denominator, no verdict", () => {
      assert.equal(harvest.sessionValueKrw(day("2026-08-01", 0.15, null), FX), null);
      assert.equal(harvest.sessionValueKrw(day("2026-08-01", 0.15, 0), FX), null);
    });
  });

  describe("rollingSessionValueKrw", () => {
    it("weights by clicks rather than averaging per-day ratios", () => {
      // 클릭 1회에 1,400원이 찍힌 날이 있어도, 클릭 100회짜리 날이 평균을 지배해야 한다.
      const rolling = harvest.rollingSessionValueKrw(
        [day("2026-08-02", 1, 1), day("2026-08-01", 1, 100)],
        FX
      );
      assert.equal(rolling.days, 2);
      assert.equal(rolling.clicks, 101);
      assert.equal(rolling.value, (2 * FX) / 101);
      // 일별 평균이라면 (1400 + 14) / 2 = 707원으로 크게 부풀었을 것
      assert.ok((rolling.value ?? 0) < 30);
    });

    it("uses only the most recent N days with usable clicks", () => {
      const days = Array.from({ length: 10 }, (_, i) =>
        day(`2026-08-${String(i + 1).padStart(2, "0")}`, 1, 10)
      );
      const rolling = harvest.rollingSessionValueKrw(days, FX, 7);
      assert.equal(rolling.days, 7);
      assert.equal(rolling.clicks, 70);
    });
  });

  describe("harvestVerdict", () => {
    const baseline = {
      startedAt: "2026-08-01",
      clicksPerDay: 100,
      adsenseUsdPerDay: 0.15,
      fx: FX,
      sessionValueKrw: 2.1, // (0.15 * 1400) / 100
    };

    it("reports not_started before a baseline is fixed", () => {
      const v = harvest.harvestVerdict({
        baseline: null,
        days: [day("2026-08-05", 0.15, 100)],
        fx: FX,
        killMultiple: 10,
        today: "2026-08-05",
      });
      assert.equal(v.status, "not_started");
      assert.equal(v.baselineSessionValueKrw, null);
    });

    it("ignores days before the experiment started", () => {
      // GSC는 과거 클릭을 자동으로 채우지만 그 시절 수익칸은 0으로 남아 있다.
      // 그 0원 날들이 이동창에 섞이면 개선 효과가 통째로 희석된다.
      const before = ["2026-07-28", "2026-07-29", "2026-07-30", "2026-07-31"].map((d) =>
        day(d, 0, 500)
      );
      const during = [3, 4, 5].map((d) => day(`2026-08-0${d}`, 0.15, 100, 2200));
      const v = harvest.harvestVerdict({
        baseline,
        days: [...before, ...during],
        fx: FX,
        killMultiple: 10,
        today: "2026-08-05",
      });
      assert.equal(v.dataDays, 3, "실험 시작 전 4일이 데이터로 잡히면 안 됨");
      assert.equal(v.status, "pass");
    });

    it("holds off judging until there are enough days", () => {
      const v = harvest.harvestVerdict({
        baseline,
        days: [day("2026-08-02", 0.15, 100), day("2026-08-03", 0.15, 100)],
        fx: FX,
        killMultiple: 10,
        today: "2026-08-03",
      });
      assert.equal(v.status, "collecting");
      assert.equal(v.dataDays, 2);
    });

    it("stays running inside the 14-day window when below the bar", () => {
      const days = [3, 4, 5, 6].map((d) => day(`2026-08-0${d}`, 0.15, 100));
      const v = harvest.harvestVerdict({ baseline, days, fx: FX, killMultiple: 10, today: "2026-08-06" });
      assert.equal(v.status, "running");
      assert.equal(v.elapsedDays, 5);
      assert.equal(v.remainingDays, 9);
      assert.ok((v.multipleOfBaseline ?? 0) < 1.01);
    });

    it("passes as soon as the bar is cleared, without waiting out the window", () => {
      // 제휴 수익이 붙어 세션당 가치가 baseline의 10배를 넘긴 상황
      const days = [3, 4, 5].map((d) => day(`2026-08-0${d}`, 0.15, 100, 2200));
      const v = harvest.harvestVerdict({ baseline, days, fx: FX, killMultiple: 10, today: "2026-08-05" });
      assert.equal(v.status, "pass");
      assert.ok((v.multipleOfBaseline ?? 0) >= 10);
    });

    it("fails once the window has elapsed and the bar was not met", () => {
      const days = [3, 4, 5].map((d) => day(`2026-08-0${d}`, 0.3, 100));
      const v = harvest.harvestVerdict({ baseline, days, fx: FX, killMultiple: 10, today: "2026-08-16" });
      assert.equal(v.status, "fail");
      assert.equal(v.elapsedDays, 15);
      assert.equal(v.remainingDays, 0);
      assert.match(v.message, /종료를 권고/);
    });
  });

  describe("upsertHarvestDay", () => {
    it("keeps fields that were not supplied — clicks and revenue arrive separately", () => {
      harvest.upsertHarvestDay({ date: "2026-08-10", clicks: 120 });
      harvest.upsertHarvestDay({ date: "2026-08-10", adsenseUsd: 0.22 });

      const [row] = harvest.listHarvestDays();
      assert.equal(row.clicks, 120);
      assert.equal(row.adsenseUsd, 0.22);
      assert.equal(row.affiliateKrw, 0);
    });

    it("returns days newest first", () => {
      harvest.upsertHarvestDay({ date: "2026-08-09", clicks: 1 });
      harvest.upsertHarvestDay({ date: "2026-08-11", clicks: 3 });
      harvest.upsertHarvestDay({ date: "2026-08-10", clicks: 2 });
      assert.deepEqual(
        harvest.listHarvestDays().map((d) => d.date),
        ["2026-08-11", "2026-08-10", "2026-08-09"]
      );
    });
  });

  describe("startHarvestExperiment", () => {
    it("fixes the baseline session value at start time", () => {
      const created = harvest.startHarvestExperiment({
        startedAt: "2026-08-20",
        clicksPerDay: 100,
        adsenseUsdPerDay: 0.15,
        fx: FX,
      });
      assert.equal(created.sessionValueKrw, (0.15 * FX) / 100);
      assert.deepEqual(harvest.getHarvestBaseline(), created);
    });

    it("survives a zero-click baseline without dividing by zero", () => {
      const created = harvest.startHarvestExperiment({
        startedAt: "2026-08-20",
        clicksPerDay: 0,
        adsenseUsdPerDay: 0.15,
        fx: FX,
      });
      assert.equal(created.sessionValueKrw, 0);
    });
  });

  describe("selectHarvestTargets", () => {
    const pages = [
      { page: "https://blog.example.com/100", clicks: 500, impressions: 9000, ctr: 0.05, position: 5 },
      { page: "https://blog.example.com/200", clicks: 900, impressions: 9000, ctr: 0.1, position: 3 },
      { page: "https://blog.example.com/300", clicks: 50, impressions: 900, ctr: 0.05, position: 8 },
    ];

    beforeEach(() => {
      const conn = dbMod.db();
      // 광고 자동 삽입 시작 시점을 고정한다.
      conn
        .prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES ('adsense_in_article_slot', '999', '2026-07-03 00:00:00') ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at"
        )
        .run();
      const insert = conn.prepare(
        "INSERT INTO posts (draft_id, tistory_url, published_at) VALUES (?, ?, ?)"
      );
      insert.run(draftId(conn, 1), "https://blog.example.com/100", "2026-06-01 10:00:00"); // 광고 없음
      insert.run(draftId(conn, 2), "https://blog.example.com/200", "2026-08-01 10:00:00"); // 광고 있음
      insert.run(draftId(conn, 3), "https://blog.example.com/300", "2026-06-01 10:00:00"); // 광고 없음
    });

    it("ranks unmonetized pre-cutoff pages above high-click pages that already have ads", () => {
      const targets = harvest.selectHarvestTargets(pages);
      assert.deepEqual(
        targets.map((t) => t.page),
        [
          "https://blog.example.com/100", // 광고 없음 + 클릭 500
          "https://blog.example.com/300", // 광고 없음 + 클릭 50
          "https://blog.example.com/200", // 클릭 900이지만 이미 광고 있음
        ]
      );
      assert.equal(targets[0].adsExpected, false);
      assert.equal(targets[2].adsExpected, true);
      assert.equal(targets[0].publishedAt, "2026-06-01 10:00:00");
    });

    it("pushes already-applied pages to the bottom", () => {
      harvest.recordMonetized({
        page: "https://blog.example.com/100",
        adsInserted: 2,
        ctaInserted: 0,
      });
      const targets = harvest.selectHarvestTargets(pages);
      assert.equal(targets[0].page, "https://blog.example.com/300");
      assert.equal(targets.at(-1)?.page, "https://blog.example.com/100");
      assert.equal(targets.at(-1)?.monetized?.adsInserted, 2);
    });

    it("matches pages across trailing-slash and scheme differences", () => {
      const targets = harvest.selectHarvestTargets([
        { page: "http://blog.example.com/100/", clicks: 10, impressions: 100, ctr: 0.1, position: 4 },
      ]);
      assert.equal(targets[0].publishedAt, "2026-06-01 10:00:00");
    });

    it("accumulates counts when the same page is monetized twice", () => {
      harvest.recordMonetized({ page: "https://blog.example.com/100", adsInserted: 2, ctaInserted: 0 });
      harvest.recordMonetized({ page: "https://blog.example.com/100", adsInserted: 0, ctaInserted: 1 });
      const [record] = harvest.listMonetized();
      assert.equal(record.adsInserted, 2);
      assert.equal(record.ctaInserted, 1);
    });
  });

  describe("harvestModeBlock", () => {
    it("passes through when harvest mode is off", () => {
      assert.equal(harvest.harvestModeBlock("초안 생성"), null);
    });

    it("returns 409 with the action named when harvest mode is on", async () => {
      dbMod.setSetting(dbMod.HARVEST_MODE_KEY, "1");
      const blocked = harvest.harvestModeBlock("초안 생성");
      assert.ok(blocked);
      assert.equal(blocked.status, 409);
      const body = (await blocked.json()) as { error: string; message: string };
      assert.equal(body.error, "harvest_mode");
      assert.match(body.message, /초안 생성/);
    });
  });
});
