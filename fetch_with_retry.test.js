import test from "node:test";
import assert from "node:assert/strict";
import { createFetchWithRetry } from "./fetch_with_retry.js";

const URL_ = "https://example.com/data/a.csv";

// 依序回傳 steps 裡的結果：數字是 HTTP 狀態碼，Error 代表連線中斷；用完後重複最後一個
function setup(steps, extra = {}) {
  const sleeps = [];
  let calls = 0;
  const run = createFetchWithRetry({
    fetchImpl: async () => {
      const step = steps[Math.min(calls++, steps.length - 1)];
      if (step instanceof Error) throw step;
      return new Response("ok", { status: step });
    },
    sleep: async (ms) => sleeps.push(ms),
    ...extra,
  });
  return { run, sleeps, calls: () => calls };
}

test("503 後恢復：重試並拿到內容", async () => {
  const t = setup([503, 503, 200]);
  const res = await t.run(URL_);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
  assert.deepEqual(t.sleeps, [2000, 5000]);
});

test("連線中斷後恢復", async () => {
  const t = setup([new TypeError("fetch failed"), 200]);
  assert.equal((await t.run(URL_)).status, 200);
});

test("一直 503：試 5 次後交回 503，讓 workflow 照樣變紅", async () => {
  const t = setup([503]);
  assert.equal((await t.run(URL_)).status, 503);
  assert.equal(t.calls(), 5);
});

test("一直連線失敗：最後丟出原本的錯誤", async () => {
  const t = setup([new TypeError("fetch failed")]);
  await assert.rejects(t.run(URL_), /fetch failed/);
  assert.equal(t.calls(), 5);
});

test("401、404 不重試", async () => {
  for (const status of [401, 404]) {
    const t = setup([status]);
    assert.equal((await t.run(URL_)).status, status);
    assert.equal(t.calls(), 1);
  }
});

test("等待總時數有上限，用完後不再等", async () => {
  const t = setup([503], { budgetMs: 8000 });
  await t.run(URL_);
  await t.run(URL_);
  assert.deepEqual(t.sleeps, [2000, 5000]);
});
