import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KEY_TTL_SECONDS,
  LOOKBACK_DAYS,
  RETENTION_DAYS,
  dayFromHash,
  dayKey,
  isBlobConfigured,
  isDownloadStoreConfigured,
  keyPrefix,
  readStats,
  recordDownloadClick,
  redisCredentials,
  utcDate,
  type ClickEvent,
  type CounterClient,
  type CounterPipeline,
} from "./download-store.ts";

type Cmd = [string, ...unknown[]];

/** In-memory Redis subset that records how many pipeline executions (HTTP requests) happen. */
function fakeRedis(opts: { fail?: boolean; hang?: boolean } = {}) {
  const hashes = new Map<string, Record<string, string>>();
  const ttls = new Map<string, number>();
  let execs = 0;
  const client: CounterClient = {
    pipeline() {
      const cmds: Cmd[] = [];
      const p: CounterPipeline = {
        hincrby: (key, field, n) => (cmds.push(["hincrby", key, field, n]), p),
        hset: (key, kv) => (cmds.push(["hset", key, kv]), p),
        expire: (key, seconds, option) => (cmds.push(["expire", key, seconds, option]), p),
        hgetall: (key) => (cmds.push(["hgetall", key]), p),
        async exec() {
          execs++;
          if (opts.fail) throw new Error("redis down");
          if (opts.hang) return new Promise<unknown[]>(() => {});
          return cmds.map((c) => {
            const key = c[1] as string;
            if (c[0] === "hincrby") {
              const h = hashes.get(key) ?? {};
              h[c[2] as string] = String(Number(h[c[2] as string] ?? 0) + (c[3] as number));
              hashes.set(key, h);
              return Number(h[c[2] as string]);
            }
            if (c[0] === "hset") {
              const h = hashes.get(key) ?? {};
              Object.assign(h, c[2] as Record<string, string>);
              hashes.set(key, h);
              return 1;
            }
            if (c[0] === "expire") {
              if (c[3] === "NX" && ttls.has(key)) return 0;
              ttls.set(key, c[2] as number);
              return 1;
            }
            const h = hashes.get(key);
            return h ? { ...h } : null;
          });
        },
      };
      return p;
    },
  };
  return { client, hashes, ttls, execs: () => execs };
}

const NOON = Date.parse("2026-12-29T12:00:00.000Z");
const now = () => NOON;
const ev = (source = "direct", path = "/", channel: ClickEvent["channel"] = "stable"): ClickEvent => ({ channel, source, path });

test("one click is one pipeline execution on the UTC day key", async () => {
  const r = fakeRedis();
  await recordDownloadClick(ev("reddit", "/it"), { client: r.client, now, prefix: "t" });
  assert.equal(r.execs(), 1);
  const h = r.hashes.get("t:2026-12-29");
  assert.ok(h);
  assert.equal(h.total, "1");
  assert.equal(h["channel:stable"], "1");
  assert.equal(h["source:reddit"], "1");
  assert.equal(h["path:/it"], "1");
  assert.equal(h.updatedAt, "2026-12-29T12:00:00.000Z");
  assert.equal(r.ttls.get("t:2026-12-29"), KEY_TTL_SECONDS);
});

test("later clicks add up and do not extend the TTL (EXPIRE NX)", async () => {
  const r = fakeRedis();
  await recordDownloadClick(ev("reddit"), { client: r.client, now, prefix: "t" });
  await recordDownloadClick(ev("reddit"), { client: r.client, now, prefix: "t" });
  await recordDownloadClick(ev("direct", "/", "releases"), { client: r.client, now, prefix: "t" });
  const h = r.hashes.get("t:2026-12-29")!;
  assert.equal(h.total, "3");
  assert.equal(h["source:reddit"], "2");
  assert.equal(h["channel:releases"], "1");
  assert.equal(r.execs(), 3);
});

test("clicks are bucketed by UTC day", async () => {
  const r = fakeRedis();
  await recordDownloadClick(ev(), { client: r.client, now: () => Date.parse("2026-12-29T23:59:59.000Z"), prefix: "t" });
  await recordDownloadClick(ev(), { client: r.client, now: () => Date.parse("2026-12-30T00:00:01.000Z"), prefix: "t" });
  assert.deepEqual([...r.hashes.keys()].sort(), ["t:2026-12-29", "t:2026-12-30"]);
});

test("recordDownloadClick never throws when Redis fails or hangs", async () => {
  await recordDownloadClick(ev(), { client: fakeRedis({ fail: true }).client, now, prefix: "t" });
  await recordDownloadClick(ev(), { client: fakeRedis({ hang: true }).client, now, prefix: "t", timeoutMs: 20 });
});

test("readStats returns today + last 7 UTC days in the previous JSON shape, one request", async () => {
  const r = fakeRedis();
  await recordDownloadClick(ev("reddit", "/it"), { client: r.client, now, prefix: "t" });
  await recordDownloadClick(ev("direct", "/", "releases"), { client: r.client, now, prefix: "t" });
  await recordDownloadClick(ev("google"), { client: r.client, now: () => NOON - 3 * 86_400_000, prefix: "t" });
  await recordDownloadClick(ev("old"), { client: r.client, now: () => NOON - 9 * 86_400_000, prefix: "t" });
  const before = r.execs();
  const stats = await readStats({ client: r.client, now, prefix: "t" });
  assert.equal(r.execs() - before, 1);
  assert.deepEqual(Object.keys(stats).sort(), ["last7Days", "retentionDays", "today"]);
  assert.equal(stats.retentionDays, RETENTION_DAYS);
  assert.deepEqual(Object.keys(stats.today).sort(), ["channels", "date", "paths", "sources", "total", "updatedAt"]);
  assert.equal(stats.today.date, "2026-12-29");
  assert.equal(stats.today.total, 2);
  assert.deepEqual(stats.today.channels, { stable: 1, releases: 1 });
  assert.deepEqual(stats.today.sources, { reddit: 1, direct: 1 });
  assert.deepEqual(stats.today.paths, { "/it": 1, "/": 1 });
  assert.equal(stats.today.updatedAt, "2026-12-29T12:00:00.000Z");
  assert.deepEqual(Object.keys(stats.last7Days).sort(), ["channels", "days", "from", "paths", "sources", "to", "total"]);
  assert.equal(stats.last7Days.from, "2026-12-23");
  assert.equal(stats.last7Days.to, "2026-12-29");
  assert.equal(stats.last7Days.days.length, LOOKBACK_DAYS);
  assert.deepEqual(stats.last7Days.days.map((d) => d.date), [
    "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29",
  ]);
  assert.equal(stats.last7Days.total, 3);
  assert.deepEqual(stats.last7Days.sources, { google: 1, reddit: 1, direct: 1 });
  const empty = stats.last7Days.days[0]!;
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.sources, {});
});

test("readStats throws when Redis fails, so the route can answer 503", async () => {
  await assert.rejects(readStats({ client: fakeRedis({ fail: true }).client, now, prefix: "t" }));
  await assert.rejects(readStats({ client: fakeRedis({ hang: true }).client, now, prefix: "t", timeoutMs: 20 }));
});

test("dayFromHash accepts string or number values and missing keys", () => {
  assert.equal(dayFromHash("2026-12-29", null, NOON).total, 0);
  const d = dayFromHash("2026-12-29", { total: 2, "channel:stable": "2", "source:x": 2, "path:/": "2", updatedAt: "u" }, NOON);
  assert.equal(d.total, 2);
  assert.equal(d.channels.stable, 2);
  assert.equal(d.sources.x, 2);
  assert.equal(d.paths["/"], 2);
  assert.equal(d.updatedAt, "u");
});

test("credentials: KV_* (Vercel integration) or UPSTASH_*; configuration check", () => {
  assert.deepEqual(redisCredentials({ KV_REST_API_URL: "https://a", KV_REST_API_TOKEN: "t" }), { url: "https://a", token: "t" });
  assert.deepEqual(redisCredentials({ UPSTASH_REDIS_REST_URL: "https://b", UPSTASH_REDIS_REST_TOKEN: "u" }), { url: "https://b", token: "u" });
  assert.equal(redisCredentials({ KV_REST_API_URL: "https://a" }), null);
  assert.equal(redisCredentials({ BLOB_READ_WRITE_TOKEN: "x" }), null);

  const saved = { ...process.env };
  try {
    for (const k of ["KV_REST_API_URL", "KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]) delete process.env[k];
    process.env.BLOB_READ_WRITE_TOKEN = "still-set";
    assert.equal(isDownloadStoreConfigured(), false);
    assert.equal(isBlobConfigured(), false);
    process.env.UPSTASH_REDIS_REST_URL = "https://b";
    process.env.UPSTASH_REDIS_REST_TOKEN = "u";
    assert.equal(isDownloadStoreConfigured(), true);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("key prefix defaults to dl and trims trailing colons", () => {
  const saved = process.env.DOWNLOAD_COUNTER_KEY_PREFIX;
  try {
    delete process.env.DOWNLOAD_COUNTER_KEY_PREFIX;
    assert.equal(dayKey("2026-12-29"), "dl:2026-12-29");
    process.env.DOWNLOAD_COUNTER_KEY_PREFIX = "test:";
    assert.equal(keyPrefix(), "test");
  } finally {
    if (saved === undefined) delete process.env.DOWNLOAD_COUNTER_KEY_PREFIX;
    else process.env.DOWNLOAD_COUNTER_KEY_PREFIX = saved;
  }
});

test("utcDate uses UTC", () => {
  assert.equal(utcDate(Date.parse("2026-12-30T00:30:00+02:00")), "2026-12-29");
});
