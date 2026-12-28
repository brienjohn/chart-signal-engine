// 會自動重試的 fetch：遇到暫時性的伺服器錯誤或連線中斷時，等一下再試，
// 避免 GitHub 或 Supabase 短暫不穩，就少掉一部分榜單資料（2026-12-28 有 17 個檔案因 HTTP 503 沒抓到）。
// 只重試「等一下可能會好」的錯誤；401、404 這類重試也沒用的，直接把結果交回去。
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const DELAYS_MS = [2000, 5000, 10000, 20000];

// 整次執行最多花在等待重試的時間。對方全面停擺時，不要每個檔案都等滿，把 workflow 拖到幾十分鐘。
const TOTAL_WAIT_BUDGET_MS = 5 * 60 * 1000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createFetchWithRetry({
  fetchImpl = (...args) => fetch(...args),
  sleep = defaultSleep,
  budgetMs = TOTAL_WAIT_BUDGET_MS,
} = {}) {
  let waitedMs = 0;

  return async function fetchWithRetry(url, options) {
    for (let attempt = 0; ; attempt++) {
      let res;
      let error;
      try {
        res = await fetchImpl(url, options);
        if (!RETRYABLE_STATUS.has(res.status)) return res;
      } catch (e) {
        error = e;
      }

      const delay = DELAYS_MS[attempt];
      if (delay === undefined || waitedMs + delay > budgetMs) {
        // 不再重試：交回最後一次的結果，由呼叫端照原本的方式記錄錯誤、讓 workflow 變紅
        if (error) throw error;
        return res;
      }

      await res?.body?.cancel();
      waitedMs += delay;
      const reason = error ? `連線錯誤（${error.message}）` : `HTTP ${res.status}`;
      console.log(`[重試] ${reason}，${delay / 1000} 秒後第 ${attempt + 1} 次重試：${new URL(url).pathname}`);
      await sleep(delay);
    }
  };
}

export const fetchWithRetry = createFetchWithRetry();
