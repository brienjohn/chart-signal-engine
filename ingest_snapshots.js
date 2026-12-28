// 訊號引擎 - 第 1 層：資料進來（ingestion）
// 從六個來源 repo 抓最新的 CSV，各自轉成統一格式，寫進 Supabase 的 chart_snapshots
import "dotenv/config";
import { fetchWithRetry } from "./fetch_with_retry.js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;

const GITHUB_OWNER = "brienjohn";

// 每個來源往回看幾個「有動到該來源檔案」的 commit。預設 1 = 只取最新一批（每天排程的正常行為）。
// 如果排程連續停擺好幾天（例如 GitHub 權杖過期），中間幾天的檔案在更早的 commit 裡，
// 手動執行時把這個數字調大（例如 60）就能一次補回來；寫入是 upsert，重複 ingest 不會產生重複資料。
const LOOKBACK = Math.max(1, parseInt(process.env.INGEST_LOOKBACK_COMMITS || "1", 10) || 1);

// 過程中發生的所有錯誤都記在這裡。以前每個錯誤只印一行警告、最後照樣「成功」結束，
// GitHub 的權杖過期後所有來源都被拒絕（HTTP 401），排程卻連續十天顯示綠燈、完全沒人發現；
// 現在只要有任何一個錯誤，執行結束時會讓整個 workflow 變紅，GitHub 才會寄失敗通知信。
const errors = [];
function recordError(message) {
  errors.push(message);
  console.warn(`[warn] ${message}`);
}

function githubHeaders() {
  const headers = { Accept: "application/vnd.github+json" };
  if (GITHUB_TOKEN) headers.Authorization = `token ${GITHUB_TOKEN}`;
  return headers;
}

// ---- 各來源設定：repo 名稱、要抓哪個檔名前綴、怎麼把一列資料轉成統一格式 ----

function toEpoch(v) {
  const t = Date.parse(v);
  return isNaN(t) ? null : new Date(t).toISOString();
}

const SOURCES = [
  {
    source: "spotify_daily_songs",
    repo: "spotify-daily-scraper",
    prefix: "data/spotify_daily_songs_",
    parseRow: (r) => ({
      chart_key: `spotify_daily_songs_${r.market}`,
      rank: parseInt(r.rank, 10) || null,
      artist_name: r.artist_names || "",
      track_name: r.track_name || "",
      captured_at: toEpoch(r.captured_date),
      metrics: {
        market: r.market,
        rank_change: r.rank_change,
        streams: r.streams,
        spotify_track_id: r.track_spotify_id,
        spotify_artist_id: (r.artist_spotify_ids || "").split(";")[0]?.trim() || "",
        image_url: r.image_url || "",
      },
    }),
  },
  {
    source: "spotify_weekly_artists",
    repo: "spotify-daily-scraper",
    prefix: "data/spotify_weekly_artists_",
    parseRow: (r) => ({
      chart_key: `spotify_weekly_artists_${r.market}`,
      rank: parseInt(r.rank, 10) || null,
      artist_name: r.artist_name || "",
      track_name: "",
      captured_at: toEpoch(r.captured_week_end),
      metrics: { market: r.market, rank_change: r.rank_change, spotify_artist_id: r.artist_spotify_id, image_url: r.image_url || "" },
    }),
  },
  {
    source: "kkbox_official",
    repo: "kkbox-charts-scraper",
    prefix: "data/kkbox_",
    excludePrefix: "data/kkbox_kma_",
    parseRow: (r) => ({
      chart_key: `kkbox_${r.genre}_${r.chart_type}_daily`,
      rank: parseInt(r.rank, 10) || null,
      artist_name: r.artist_name || "",
      track_name: r.track_name || "",
      captured_at: toEpoch(r.captured_date),
      metrics: { genre: r.genre, chart_type: r.chart_type, kkbox_artist_id: r.artist_id, kkbox_track_id: r.track_id, image_url: r.image_url || "" },
    }),
  },
  {
    source: "kkbox_kma",
    repo: "kkbox-charts-scraper",
    prefix: "data/kkbox_kma_",
    parseRow: (r) => ({
      chart_key: `kkbox_kma_${r.genre}_${r.chart_type}_${r.timeframe}`,
      rank: parseInt(r.rank_this_period, 10) || null,
      artist_name: r.artist_name || "",
      track_name: r.song_name || r.album_name || "",
      captured_at: toEpoch(r.captured_date),
      metrics: {
        genre: r.genre,
        chart_type: r.chart_type,
        timeframe: r.timeframe,
        rank_last_period: r.rank_last_period,
        period_suffix: r.period_suffix,
        artist_url: r.artist_url,
        song_url: r.song_url,
        album_url: r.album_url,
        image_url: r.cover_image_url || "",
      },
    }),
  },
  {
    source: "streetvoice_realtime",
    repo: "streetvoice-realtime-scraper",
    prefix: "data/streetvoice_realtime_",
    parseRow: (r) => ({
      chart_key: `streetvoice_${r.chart_timeframe}_${r.chart_genre}`,
      rank: parseInt(r.rank, 10) || null,
      artist_name: r.artist_name || "",
      track_name: r.song_title || "",
      captured_at: toEpoch(r.snapshot_time),
      metrics: {
        play_count: r.play_count,
        likes_count: r.likes_count,
        honors: r.honors,
        artist_url: r.artist_url,
        song_url: r.song_url,
        image_url: r.cover_image_url || "",
      },
    }),
  },
  {
    source: "streetvoice_weekly",
    repo: "streetvoice-realtime-scraper",
    prefix: "data/streetvoice_weekly_",
    parseRow: (r) => ({
      chart_key: `streetvoice_${r.chart_timeframe}_${r.chart_genre}`,
      rank: parseInt(r.rank, 10) || null,
      artist_name: r.artist_name || "",
      track_name: r.song_title || "",
      captured_at: toEpoch(r.snapshot_time),
      metrics: {
        play_count: r.play_count,
        likes_count: r.likes_count,
        honors: r.honors,
        artist_url: r.artist_url,
        song_url: r.song_url,
        image_url: r.cover_image_url || "",
      },
    }),
  },
  {
    source: "cashbox",
    repo: "cashbox-ktv-weekly",
    prefix: "data/cashbox_ktv_weekly_top30_",
    // 這個來源的 rank 欄位存的是「↑／↓／－」升降符號，不是名次數字，
    // 真正的名次要用「同一個榜（國語／台語）裡排第幾行」來算，兩個榜的計數要分開
    statefulRank: true,
    parseRow: (r, index, counters) => {
      const key = r.chart || "unknown";
      counters[key] = (counters[key] || 0) + 1;
      return {
        chart_key: `cashbox_${r.chart}`,
        rank: counters[key],
        artist_name: r.artist || "",
        track_name: r.title || "",
        captured_at: toEpoch(r.captured_at),
        metrics: {
          rank_change_symbol: r.rank,
          last_week_rank: r.last_week_rank,
          is_new_entry: r.is_new_entry,
          weeks_on_chart: r.weeks_on_chart,
        },
      };
    },
  },
  {
    source: "youtube",
    repo: "youtube-charts-scraper",
    prefix: "data/youtube_",
    parseRow: (r) => ({
      chart_key: `youtube_${r.chart}_${r.market}`,
      rank: parseInt(r.rank, 10) || null,
      artist_name: r.secondary_name || "",
      track_name: r.primary_name || "",
      captured_at: toEpoch(r.captured_date),
      metrics: { market: r.market, release_date: r.release_date, metric_value: r.metric_value, raw_text: r.raw_text, image_url: r.image_url || "", video_url: r.video_url || "" },
    }),
  },
];

// ---- GitHub：用「最近幾次 commit 各自動了哪些檔案」找出每個來源最新的一批檔案，
// 不去列整個 data 資料夾（大型 repo 檔案數會超過 GitHub 目錄列表 API 的上限，被默默截斷）----

async function listRecentCommits(repo, pathPrefix, perPage = 15) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/commits?path=${encodeURIComponent(pathPrefix)}&per_page=${perPage}`;
  const res = await fetchWithRetry(url, { headers: githubHeaders() });
  if (!res.ok) throw new Error(`列出 ${repo} 最近 commit 失敗：HTTP ${res.status}`);
  return res.json();
}

const commitFilesCache = new Map();

async function getCommitFiles(repo, sha) {
  const cacheKey = `${repo}@${sha}`;
  if (commitFilesCache.has(cacheKey)) return commitFilesCache.get(cacheKey);
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/commits/${sha}`;
  const res = await fetchWithRetry(url, { headers: githubHeaders() });
  if (!res.ok) throw new Error(`讀取 commit ${sha} 失敗：HTTP ${res.status}`);
  const data = await res.json();
  const files = (data.files || [])
    .filter((f) => f.status !== "removed")
    .map((f) => ({
      name: f.filename.split("/").pop(),
      path: f.filename,
      sha,
    }));
  commitFilesCache.set(cacheKey, files);
  return files;
}

// 針對某個來源的檔名前綴，在最近幾次 commit 裡找「有動到符合前綴檔案」的 commit，
// 取最近 LOOKBACK 個（預設 1 = 只取最新那一個），回傳這些 commit 裡符合前綴的所有檔案
async function findLatestMatchingCommitFiles(repo, prefix, excludePrefix, commitsCache) {
  if (!commitsCache[repo]) {
    commitsCache[repo] = await listRecentCommits(repo, "data", Math.min(100, Math.max(15, LOOKBACK * 2)));
  }
  const commits = commitsCache[repo];

  const collected = [];
  const seen = new Set();
  let matchedCommits = 0;

  for (const c of commits) {
    let files;
    try {
      files = await getCommitFiles(repo, c.sha);
    } catch (e) {
      recordError(`讀取 ${repo}@${c.sha.slice(0, 7)} 檔案清單失敗：${e.message}`);
      continue;
    }
    let matched = files.filter((f) => f.path.startsWith(prefix));
    if (excludePrefix) matched = matched.filter((f) => !f.path.startsWith(excludePrefix));
    if (!matched.length) continue;

    for (const f of matched) {
      const key = `${f.path}@${f.sha}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push({
        name: f.name,
        download_url: `https://raw.githubusercontent.com/${GITHUB_OWNER}/${repo}/${f.sha}/${f.path}`,
      });
    }
    matchedCommits++;
    if (matchedCommits >= LOOKBACK) break;
  }
  return collected;
}

function parseCsv(text) {
  const cleaned = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const n = cleaned.length;

  while (i < n) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === ",") {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
      i++;
      continue;
    }
    field += ch;
    i++;
  }
  // 檔案結尾沒有換行的話，把最後累積的欄位／列補進去
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  if (!rows.length) return [];
  const headers = rows[0];
  return rows
    .slice(1)
    .filter((r) => !(r.length === 1 && r[0] === ""))
    .map((values) => {
      const obj = {};
      headers.forEach((h, idx) => (obj[h] = values[idx] ?? ""));
      return obj;
    });
}

async function insertSnapshots(rows) {
  if (!rows.length) return;
  const url = `${SUPABASE_URL}/rest/v1/chart_snapshots?on_conflict=source,chart_key,captured_at,artist_name,track_name`;
  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(rows),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Supabase 寫入失敗：HTTP ${res.status} ${body.slice(0, 300)}`);
  }
}

// ---- 電台（iRadio）：原始資料是「每次播放一列」，要先依日期＋歌名＋演唱者聚合算出
// 「這天播了幾次」，才是 compute_signals.js 看得懂的格式；資料量不大，直接列目錄就好，
// 不用像其他來源那樣繞去看 commit 差異 ----
async function ingestIradio() {
  const source = "iradio";
  const repo = "iradio-scraper";
  let listing;
  try {
    const url = `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/contents/data`;
    const res = await fetchWithRetry(url, { headers: githubHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    listing = await res.json();
  } catch (e) {
    recordError(`${source} 列出檔案失敗：${e.message}`);
    return 0;
  }

  // 只取最近 10 天的日期檔（iradio_YYYY-MM-DD.csv）；iradio_today.csv 是滾動更新的當天檔案，
  // 跟當天的日期檔內容會重複，不用另外抓
  const dated = listing
    .filter((f) => /^iradio_\d{4}-\d{2}-\d{2}\.csv$/.test(f.name))
    .sort((a, b) => (a.name < b.name ? 1 : -1))
    .slice(0, 10);

  let allRows = [];
  for (const f of dated) {
    try {
      const res = await fetchWithRetry(f.download_url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      allRows.push(...parseCsv(await res.text()));
    } catch (e) {
      recordError(`${source} 讀取 ${f.name} 失敗：${e.message}`);
    }
  }

  const counts = new Map();
  for (const r of allRows) {
    const date = (r["日期"] || "").trim();
    const track = (r["歌曲名稱"] || "").trim();
    const artist = (r["演唱(奏)者"] || "").trim();
    if (!date || (!track && !artist)) continue;
    const key = `${date}|||${artist}|||${track}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  const rows = [...counts.entries()].map(([key, count]) => {
    const [date, artist, track] = key.split("|||");
    return {
      source,
      chart_key: "iradio_playlist",
      rank: 0, // chart_snapshots 的 rank 欄位是 NOT NULL，電台沒有真正名次，用 0 佔位（compute_signals.js 本來就不會拿 iradio_playlist 的名次去跟其他榜比較）
      artist_name: artist,
      track_name: track,
      captured_at: toEpoch(date),
      metrics: { play_count_that_day: count },
    };
  });

  const BATCH = 500;
  let inserted = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    try {
      await insertSnapshots(batch);
      inserted += batch.length;
    } catch (e) {
      recordError(`${source} 寫入 Supabase 失敗（第 ${i}-${i + batch.length} 筆）：${e.message}`);
    }
  }
  console.log(`[${source}] ${dated.length} 個檔案，聚合成 ${rows.length} 筆（每首歌每天一筆）-> 寫入 ${inserted} 筆`);
  return inserted;
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error("找不到 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY，先確認 .env 有填好。");
    process.exit(1);
  }

  let totalInserted = 0;

  // 同一個 repo 的 commit 清單快取起來，避免每個來源重複打 API
  const commitsCache = {};

  for (const src of SOURCES) {
    let files;
    try {
      files = await findLatestMatchingCommitFiles(src.repo, src.prefix, src.excludePrefix, commitsCache);
    } catch (e) {
      recordError(`${src.source} 找檔案失敗：${e.message}`);
      files = [];
    }
    if (!files.length) {
      console.warn(`[warn] ${src.source}：最近幾次 commit 裡都找不到符合的檔案`);
      continue;
    }

    let sourceRows = [];
    for (const f of files) {
      try {
        const res = await fetchWithRetry(f.download_url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        const records = parseCsv(text);
        const counters = {};
        records.forEach((r, index) => {
          const mapped = src.parseRow(r, index, counters);
          sourceRows.push({ source: src.source, ...mapped });
        });
      } catch (e) {
        recordError(`${src.source} 讀取 ${f.name} 失敗：${e.message}`);
      }
    }

    // 日期或名次缺失的列沒辦法寫進資料庫（這兩欄是 NOT NULL），而且同一批 500 筆裡只要混進一列，
    // 整批好資料都會被連帶拒絕寫入（Spotify 週榜 2026-08-05 那份來源檔案整份日期、藝人名稱都是空的，就曾經這樣拖累過）。
    // 先把這種列挑出來略過、單獨回報：平常每天的排程只讀最新檔案，出現壞列代表今天的資料真的有問題，要讓 workflow 變紅；
    // 手動補洞（往回看多個 commit）時難免讀到歷史上本來就壞掉的舊檔，只提醒、不算失敗。
    const unusable = sourceRows.filter((r) => !r.captured_at || r.rank == null);
    if (unusable.length) {
      const msg = `${src.source}：${unusable.length} 列沒有可用的日期或名次（通常是來源檔案本身內容壞掉），已略過這些列`;
      if (LOOKBACK > 1) console.warn(`[注意] ${msg}`);
      else recordError(msg);
      sourceRows = sourceRows.filter((r) => r.captured_at && r.rank != null);
    }

    // 送進 Supabase 前先去重：同一批裡如果有兩筆自然鍵完全一樣的資料，
    // Postgres 的 upsert 沒辦法在同一個指令裡對同一列更新兩次，會整批失敗
    const dedupMap = new Map();
    for (const row of sourceRows) {
      const key = `${row.source}|||${row.chart_key}|||${row.captured_at}|||${row.artist_name}|||${row.track_name}`;
      dedupMap.set(key, row); // 後面的覆蓋前面的，保留最後一筆
    }
    const dedupedRows = [...dedupMap.values()];
    if (dedupedRows.length < sourceRows.length) {
      console.log(`[${src.source}] 批次內去重：${sourceRows.length} -> ${dedupedRows.length} 筆`);
    }
    sourceRows = dedupedRows;

    // Supabase 一次寫入筆數太多容易超時，切成小批
    const BATCH = 500;
    for (let i = 0; i < sourceRows.length; i += BATCH) {
      const batch = sourceRows.slice(i, i + BATCH);
      try {
        await insertSnapshots(batch);
        totalInserted += batch.length;
      } catch (e) {
        recordError(`${src.source} 寫入 Supabase 失敗（第 ${i}-${i + batch.length} 筆）：${e.message}`);
      }
    }

    console.log(`[${src.source}] ${files.length} 個檔案 -> ${sourceRows.length} 筆`);
  }

  console.log(`本次總計寫入 ${totalInserted} 筆到 chart_snapshots`);

  const iradioInserted = await ingestIradio();
  console.log(`（其中電台 iRadio：${iradioInserted} 筆）`);

  if (errors.length) {
    console.error(`\n[失敗] 這次執行過程中出現 ${errors.length} 個錯誤，資料可能沒有完整寫入：`);
    errors.forEach((m) => console.error(`  - ${m}`));
    console.error("（如果全部是 HTTP 401，通常是 GitHub 權杖（secret：GH_TOKEN）過期或被撤銷，需要重新產生並更新。）");
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
