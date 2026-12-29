/**
 * Download click counters in Upstash Redis (REST).
 *
 * One Redis hash per UTC day:
 *   <prefix>:YYYY-MM-DD
 * Fields: total, updatedAt, channel:<channel>, source:<source>, path:<path>.
 * <prefix> is "dl" unless DOWNLOAD_COUNTER_KEY_PREFIX is set (tests only).
 *
 * A click is one pipeline (HINCRBY x4, HSET updatedAt, EXPIRE NX) sent as a
 * single HTTP request. The client does not retry, so an ambiguous timeout
 * cannot double-count. Each day key expires ~100 days after its first click
 * (EXPIRE ... NX), which covers the 90-day retention reported by the stats.
 *
 * /api/download-stats reads the last 7 UTC days with one pipelined HGETALL
 * request and returns the same JSON shape as the former Blob store.
 *
 * Credentials: KV_REST_API_URL / KV_REST_API_TOKEN (set by the Vercel
 * Marketplace Upstash integration) or UPSTASH_REDIS_REST_URL /
 * UPSTASH_REDIS_REST_TOKEN. If neither pair is set, counting is skipped.
 * The download redirect must not depend on this module succeeding.
 */
import { Redis } from "@upstash/redis";
import type { DownloadChannel } from "./download-core";

export type ClickEvent = {
  channel: DownloadChannel;
  source: string;
  path: string;
};

export type DayCounts = {
  date: string;
  updatedAt: string;
  total: number;
  channels: Record<string, number>;
  sources: Record<string, number>;
  paths: Record<string, number>;
};

export type StatsPayload = {
  retentionDays: number;
  today: DayCounts;
  last7Days: {
    from: string;
    to: string;
    total: number;
    channels: Record<string, number>;
    sources: Record<string, number>;
    paths: Record<string, number>;
    days: DayCounts[];
  };
};

/** Minimal pipeline surface used here; lets tests inject a fake. */
export type CounterPipeline = {
  hincrby: (key: string, field: string, increment: number) => unknown;
  hset: (key: string, kv: Record<string, string>) => unknown;
  expire: (key: string, seconds: number, option?: "NX") => unknown;
  hgetall: (key: string) => unknown;
  exec: () => Promise<unknown[]>;
};

export type CounterClient = {
  pipeline: () => CounterPipeline;
};

export type StoreOptions = {
  client?: CounterClient;
  now?: () => number;
  prefix?: string;
  timeoutMs?: number;
};

export const DEFAULT_KEY_PREFIX = "dl";
export const RETENTION_DAYS = 90;
export const KEY_TTL_DAYS = 100;
export const KEY_TTL_SECONDS = KEY_TTL_DAYS * 86_400;
export const LOOKBACK_DAYS = 7;
const KEY_CAP = 200;
export const WRITE_BUDGET_MS = 10_000;
export const READ_BUDGET_MS = 10_000;

export const utcDate = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);

export function redisCredentials(
  env: Record<string, string | undefined> = process.env,
): { url: string; token: string } | null {
  const url = env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim();
  const token = env.KV_REST_API_TOKEN?.trim() || env.UPSTASH_REDIS_REST_TOKEN?.trim();
  return url && token ? { url, token } : null;
}

export function isDownloadStoreConfigured(): boolean {
  return redisCredentials() != null;
}

/** @deprecated Kept for callers of the former Blob store. */
export const isBlobConfigured = isDownloadStoreConfigured;

const warnedKinds = new Set<string>();

export function warnOnce(kind: string, message: string) {
  if (warnedKinds.has(kind)) return;
  warnedKinds.add(kind);
  console.warn(message);
}

export function keyPrefix(override?: string): string {
  const raw = override ?? process.env.DOWNLOAD_COUNTER_KEY_PREFIX?.trim();
  return raw ? raw.replace(/:+$/, "") : DEFAULT_KEY_PREFIX;
}

export function dayKey(date: string, prefix = keyPrefix()): string {
  return `${prefix}:${date}`;
}

export function emptyDay(date: string, now = Date.now()): DayCounts {
  return { date, updatedAt: new Date(now).toISOString(), total: 0, channels: {}, sources: {}, paths: {} };
}

function addMaps(into: Record<string, number>, from: Record<string, number>) {
  for (const [k, n] of Object.entries(from)) {
    if (into[k] != null) {
      into[k] += n;
      continue;
    }
    if (Object.keys(into).length >= KEY_CAP) {
      into.other = (into.other ?? 0) + n;
      continue;
    }
    into[k] = n;
  }
}

function toCount(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** Turn one HGETALL result into a DayCounts. Missing key → empty day. */
export function dayFromHash(date: string, hash: unknown, now = Date.now()): DayCounts {
  const day = emptyDay(date, now);
  if (!hash || typeof hash !== "object" || Array.isArray(hash)) return day;
  let summed = 0;
  let sawTotal = false;
  for (const [field, value] of Object.entries(hash as Record<string, unknown>)) {
    if (field === "updatedAt") {
      if (typeof value === "string" && value) day.updatedAt = value;
      continue;
    }
    const n = toCount(value);
    if (n == null) continue;
    if (field === "total") {
      day.total = n;
      sawTotal = true;
    } else if (field.startsWith("channel:")) {
      day.channels[field.slice(8)] = n;
      summed += n;
    } else if (field.startsWith("source:")) {
      day.sources[field.slice(7)] = n;
    } else if (field.startsWith("path:")) {
      day.paths[field.slice(5)] = n;
    }
  }
  if (!sawTotal) day.total = summed;
  return day;
}

function lookbackDates(now: () => number): string[] {
  const dates: string[] = [];
  for (let i = LOOKBACK_DAYS - 1; i >= 0; i--) {
    dates.push(utcDate(now() - i * 86_400_000));
  }
  return dates;
}

export function statsPayload(dates: string[], daysByDate: Record<string, DayCounts>, now: () => number): StatsPayload {
  const today = utcDate(now());
  const days = dates.map((d) => daysByDate[d] ?? emptyDay(d, now()));
  const channels: Record<string, number> = {};
  const sources: Record<string, number> = {};
  const paths: Record<string, number> = {};
  let total = 0;
  for (const d of days) {
    total += d.total;
    addMaps(channels, d.channels);
    addMaps(sources, d.sources);
    addMaps(paths, d.paths);
  }
  return {
    retentionDays: RETENTION_DAYS,
    today: days[days.length - 1] ?? emptyDay(today, now()),
    last7Days: {
      from: dates[0] ?? today,
      to: today,
      total,
      channels,
      sources,
      paths,
      days,
    },
  };
}

let cachedClient: { key: string; client: CounterClient } | null = null;

function defaultClient(): CounterClient | null {
  const creds = redisCredentials();
  if (!creds) return null;
  const key = `${creds.url}\n${creds.token}`;
  if (cachedClient?.key !== key) {
    // retries disabled: a retried HINCRBY after a lost response would double-count.
    cachedClient = { key, client: new Redis({ url: creds.url, token: creds.token, retry: { retries: 0 } }) };
  }
  return cachedClient.client;
}

async function withTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Redis timed out after ${ms}ms`)), Math.max(1, ms));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Record one click with a single pipelined HTTP request. Throws on failure. */
export async function recordClick(event: ClickEvent, options: StoreOptions = {}): Promise<void> {
  const client = options.client ?? defaultClient();
  if (!client) return;
  const now = options.now ?? Date.now;
  const at = now();
  const key = dayKey(utcDate(at), keyPrefix(options.prefix));
  const p = client.pipeline();
  p.hincrby(key, "total", 1);
  p.hincrby(key, `channel:${event.channel}`, 1);
  p.hincrby(key, `source:${event.source}`, 1);
  p.hincrby(key, `path:${event.path}`, 1);
  p.hset(key, { updatedAt: new Date(at).toISOString() });
  p.expire(key, KEY_TTL_SECONDS, "NX");
  await withTimeout(options.timeoutMs ?? WRITE_BUDGET_MS, () => p.exec());
}

/** Queue one click. Never throws to the caller. */
export async function recordDownloadClick(event: ClickEvent, options: StoreOptions = {}): Promise<void> {
  try {
    if (!options.client && !isDownloadStoreConfigured()) {
      warnOnce("unconfigured", "[download] Upstash Redis is not configured; skipping count, redirect still sent.");
      return;
    }
    await recordClick(event, options);
  } catch (error) {
    const kind = error instanceof Error ? error.name || "write_failed" : "write_failed";
    warnOnce(kind, `[download] Redis write failed; click not counted. ${error instanceof Error ? error.message : ""}`.trim());
  }
}

/** Today + last 7 UTC days, one pipelined HGETALL request. Throws if Redis fails. */
export async function readStats(options: StoreOptions = {}): Promise<StatsPayload> {
  const client = options.client ?? defaultClient();
  if (!client) throw new Error("Upstash Redis is not configured");
  const now = options.now ?? Date.now;
  const dates = lookbackDates(now);
  const prefix = keyPrefix(options.prefix);
  const p = client.pipeline();
  for (const d of dates) p.hgetall(dayKey(d, prefix));
  const results = await withTimeout(options.timeoutMs ?? READ_BUDGET_MS, () => p.exec());
  if (!Array.isArray(results) || results.length !== dates.length) {
    throw new Error("Unexpected Redis pipeline response");
  }
  const daysByDate: Record<string, DayCounts> = {};
  dates.forEach((d, i) => {
    daysByDate[d] = dayFromHash(d, results[i], now());
  });
  return statsPayload(dates, daysByDate, now);
}
