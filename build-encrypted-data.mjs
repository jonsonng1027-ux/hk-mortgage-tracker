#!/usr/bin/env node
/**
 * Fetches official HKMA 1-Month HIBOR Fixing + 1823 HK Public Holidays,
 * combines with private mortgage config from MORTGAGE_CONFIG_JSON secret (or local config.local.json),
 * encrypts everything with AES-256-GCM (SITE_PASSWORD), and writes docs/data.enc.json.
 *
 * Zero external npm dependencies — requires Node.js 20+.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encryptPayload } from "../docs/crypto.js";
import { BUILTIN_HK_HOLIDAYS } from "../docs/mortgage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUTPUT_FILE = path.join(ROOT, "docs", "data.enc.json");

const HKMA_DAILY_LIQUIDITY_URL =
  "https://api.hkma.gov.hk/public/market-data-and-statistics/daily-monetary-statistics/daily-figures-interbank-liquidity?pagesize=500&sortby=end_of_date&sortorder=desc";

const HKMA_MONTHLY_HIBOR_URL =
  "https://api.hkma.gov.hk/public/market-data-and-statistics/monthly-statistical-bulletin/er-ir/hk-interbank-ir-daily?segment=hibor.fixing&pagesize=100";

const HK_1823_HOLIDAYS_URL = "https://www.1823.gov.hk/common/ical/tc.json";

async function fetchJSON(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "hk-mortgage-tracker/1.0 (+https://github.com)",
        Accept: "application/json",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHkmaHibor1M() {
  const hiborDaily = {};

  // 1) Monthly statistical bulletin (deep historical backfill)
  try {
    const data = await fetchJSON(HKMA_MONTHLY_HIBOR_URL);
    const records = data?.result?.records || [];
    for (const rec of records) {
      const dateStr = rec.end_of_date;
      const val = rec.ir_1m ?? rec.hibor_fixing_1m;
      if (dateStr && val !== null && val !== undefined && !Number.isNaN(Number(val))) {
        hiborDaily[dateStr] = Number(val) / 100;
      }
    }
    console.log(`[HKMA Monthly Bulletin] Loaded ${records.length} records`);
  } catch (err) {
    console.warn(`[HKMA Monthly Bulletin] Warning: ${err.message}`);
  }

  // 2) Daily Monetary Statistics (freshest next-day / same-day HKAB 1M HIBOR Fixing)
  try {
    const data = await fetchJSON(HKMA_DAILY_LIQUIDITY_URL);
    const records = data?.result?.records || [];
    let count = 0;
    for (const rec of records) {
      const dateStr = rec.end_of_date;
      const val = rec.hibor_fixing_1m;
      if (dateStr && val !== null && val !== undefined && !Number.isNaN(Number(val))) {
        hiborDaily[dateStr] = Number(val) / 100;
        count++;
      }
    }
    console.log(`[HKMA Daily Liquidity] Loaded ${count} 1M HIBOR fixing records`);
  } catch (err) {
    console.warn(`[HKMA Daily Liquidity] Warning: ${err.message}`);
  }

  return hiborDaily;
}

async function fetchHkPublicHolidays() {
  const set = new Set(BUILTIN_HK_HOLIDAYS);
  try {
    const data = await fetchJSON(HK_1823_HOLIDAYS_URL);
    const events = data?.vcalendar?.[0]?.vevent || [];
    let added = 0;
    for (const ev of events) {
      const raw = Array.isArray(ev.dtstart) ? ev.dtstart[0] : ev.dtstart;
      if (typeof raw === "string" && /^\d{8}$/.test(raw)) {
        const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
        if (!set.has(iso)) added++;
        set.add(iso);
      }
    }
    console.log(`[1823 HK Holidays] Total ${set.size} holidays (${added} newly fetched)`);
  } catch (err) {
    console.warn(`[1823 HK Holidays] Warning (using built-in 2025-2027 list): ${err.message}`);
  }
  return Array.from(set).sort();
}

function loadConfig() {
  if (process.env.MORTGAGE_CONFIG_JSON && process.env.MORTGAGE_CONFIG_JSON.trim()) {
    return JSON.parse(process.env.MORTGAGE_CONFIG_JSON);
  }
  const localPath = path.join(ROOT, "config.local.json");
  if (fs.existsSync(localPath)) {
    console.log("[Config] Loaded from config.local.json");
    return JSON.parse(fs.readFileSync(localPath, "utf8"));
  }
  const examplePath = path.join(ROOT, "config.example.json");
  console.warn("[Config] MORTGAGE_CONFIG_JSON not set — falling back to config.example.json");
  return JSON.parse(fs.readFileSync(examplePath, "utf8"));
}

async function main() {
  const password = process.env.SITE_PASSWORD;
  if (!password || password.length < 4) {
    console.error("ERROR: SITE_PASSWORD environment variable must be set (min 4 chars).");
    process.exit(1);
  }

  const config = loadConfig();
  const [hiborDaily, holidays] = await Promise.all([
    fetchHkmaHibor1M(),
    fetchHkPublicHolidays(),
  ]);

  const sortedDates = Object.keys(hiborDaily).sort();
  const latestHiborDate = sortedDates.length ? sortedDates[sortedDates.length - 1] : null;
  const latestHiborRate = latestHiborDate ? hiborDaily[latestHiborDate] : null;

  const now = new Date();
  const hkt = new Date(now.getTime() + 8 * 3600 * 1000);
  const updatedAtHKT = `${hkt.toISOString().slice(0, 16).replace("T", " ")} HKT`;

  const payload = {
    config,
    hiborDaily,
    holidays,
    meta: {
      updatedAt: now.toISOString(),
      updatedAtHKT,
      latestHiborDate,
      latestHiborRate,
      hiborRecordCount: sortedDates.length,
      holidayCount: holidays.length,
    },
  };

  const envelope = await encryptPayload(payload, password);
  fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(envelope, null, 2) + "\n", "utf8");
  console.log(
    `[OK] Wrote encrypted bundle to ${path.relative(ROOT, OUTPUT_FILE)} ` +
      `(HIBOR records: ${sortedDates.length}, latest: ${latestHiborDate || "n/a"} = ${
        latestHiborRate !== null ? (latestHiborRate * 100).toFixed(5) + "%" : "n/a"
      })`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
