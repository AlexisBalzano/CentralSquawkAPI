/**
 * Tests for `POST /api/squawk`: one aircraft's code, always. Fields in the JSON
 * body, authenticated with the bare shared secret as a Bearer token. A flight the
 * datafeed has not reached is seeded from the body and handed a code now.
 */

process.env.FEED_SOURCE = "vatsim";
process.env.AUTH_SECRET = "test-secret";
// No pino-pretty worker: it outlives the apps and keeps the test process alive.
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "warn";

import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";

import { expectedToken } from "../src/auth.js";
import { Engine } from "../src/engine/engine.js";
import type { FeedResult } from "../src/vatsim/datafeed.js";
import type { PersistenceStore } from "../src/store/redis.js";
import { makeConfig, pilot, range, feed, FAR_AWAY, INSIDE } from "./helpers.js";

const SECRET = "test-secret";
const REAL = "LFFF_CTR";
const STUDENT = "LFPG_TWR";

/** Flight fields for a new pilot at the gate, as body fields. */
const AT_GATE = {
  latitude: INSIDE.latitude,
  longitude: INSIDE.longitude,
  altitude: 300,
  groundspeed: 0,
  flightRules: "I",
  departure: "LFPG",
  arrival: "LFBO",
};

function withRoster(f: FeedResult, controllers: string[]): FeedResult {
  return { ...f, controllers: new Set(controllers) };
}

async function build(ready = true) {
  const { buildServer } = await import("../src/server.js");
  const engine = new Engine(ready ? 0 : 5);
  engine.setConfig(makeConfig([range("0301", "0304")]));
  if (ready) engine.tick(withRoster(feed([pilot("AFR1234", "2000")]), [REAL]));

  const app = buildServer({
    engine,
    store: { isConnected: true, save: async () => {} } as unknown as PersistenceStore,
    ingest: async (f) => engine.tick(f),
    config: () => null,
    reload: async () => {},
    feedHealthy: () => true,
  });
  return { app, engine };
}

type Harness = Awaited<ReturnType<typeof build>>;

/**
 * A request with `Authorization: Bearer <token>` and `fields` as the JSON
 * body, `controller` defaulting to a logged-on one. `token: null` sends no
 * Authorization header; `headers` are merged over the default one.
 */
function squawk(
  h: Harness,
  fields: Record<string, unknown>,
  opts: { token?: string | null; headers?: Record<string, string>; method?: "POST" | "GET"; url?: string } = {},
) {
  const token = opts.token === undefined ? SECRET : opts.token;
  const method = opts.method ?? "POST";
  return h.app.inject({
    method,
    url: opts.url ?? "/api/squawk",
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...opts.headers },
    ...(method === "POST" ? { payload: { controller: REAL, ...fields } } : {}),
  });
}

function ssrOf(engine: Engine, callsign: string): string | undefined {
  return (JSON.parse(engine.snapshotJson) as Record<string, { ssr: string }>)[callsign]?.ssr;
}

describe("POST /api/squawk: authentication", () => {
  let h: Harness;
  before(async () => { h = await build(); });
  after(async () => { await h.app.close(); });

  it("accepts the bare secret", async () => {
    const res = await squawk(h, { callsign: "afr1234" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, ssrOf(h.engine, "AFR1234"));
  });

  it("answers with the four digits and nothing else", async () => {
    const res = await squawk(h, { callsign: "AFR1234" });
    assert.match(res.body, /^[0-7]{4}$/);
    assert.match(String(res.headers["content-type"]), /^text\/plain/);
  });

  it("requires a controller even though the token does not bind to one", async () => {
    const res = await h.app.inject({
      method: "POST",
      url: "/api/squawk",
      headers: { authorization: `Bearer ${SECRET}` },
      payload: { callsign: "AFR1234" },
    });
    assert.equal(res.statusCode, 400);
    assert.equal((await squawk(h, { callsign: "AFR1234", controller: " " })).statusCode, 400);
    assert.equal((await squawk(h, { callsign: "AFR1234", controller: 42 })).statusCode, 400);
  });

  it("accepts the scheme in any case", async () => {
    const res = await squawk(h, { callsign: "AFR1234" }, { token: null, headers: { authorization: `bearer ${SECRET}` } });
    assert.equal(res.statusCode, 200);
  });

  it("refuses the per-callsign hash /api/assign uses", async () => {
    assert.equal((await squawk(h, { callsign: "AFR1234" }, { token: expectedToken(SECRET, REAL) })).statusCode, 403);
  });

  it("refuses a wrong or missing token", async () => {
    assert.equal((await squawk(h, { callsign: "AFR1234" }, { token: "nope" })).statusCode, 403);
    assert.equal((await squawk(h, { callsign: "AFR1234" }, { token: null })).statusCode, 403);
  });

  it("refuses the secret without the Bearer scheme", async () => {
    const res = await squawk(h, { callsign: "AFR1234" }, { token: null, headers: { authorization: SECRET } });
    assert.equal(res.statusCode, 403);
  });

  it("does not accept the token in the body or the query string", async () => {
    assert.equal((await squawk(h, { callsign: "AFR1234", token: SECRET }, { token: null })).statusCode, 403);
    const query = await squawk(h, { callsign: "AFR1234" }, { token: null, url: `/api/squawk?token=${SECRET}` });
    assert.equal(query.statusCode, 403);
  });

  it("ignores parameters sent in the query string", async () => {
    const res = await h.app.inject({
      method: "POST",
      url: `/api/squawk?callsign=AFR1234&controller=${REAL}`,
      headers: { authorization: `Bearer ${SECRET}` },
    });
    assert.equal(res.statusCode, 400);
  });

  it("answers 400 rather than a parse error for an empty or non-object body", async () => {
    const empty = await h.app.inject({
      method: "POST",
      url: "/api/squawk",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
    });
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error, "callsign and controller are required");

    const array = await h.app.inject({
      method: "POST",
      url: "/api/squawk",
      headers: { authorization: `Bearer ${SECRET}` },
      payload: [{ callsign: "AFR1234", controller: REAL }],
    });
    assert.equal(array.statusCode, 400);
  });

  it("accepts numbers sent as numeric strings", async () => {
    const res = await squawk(h, { callsign: "STRNUM", latitude: String(INSIDE.latitude), longitude: String(INSIDE.longitude) });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /^030[1-4]$/);
  });

  it("is not served on GET", async () => {
    assert.equal((await squawk(h, { callsign: "AFR1234" }, { method: "GET" })).statusCode, 404);
  });

  it("answers 503 while warming up", async () => {
    const cold = await build(false);
    assert.equal((await squawk(cold, { callsign: "AFR1234" })).statusCode, 503);
    await cold.app.close();
  });
});

describe("POST /api/squawk: always a squawk", () => {
  let h: Harness;
  before(async () => { h = await build(); });
  after(async () => { await h.app.close(); });

  it("returns a known flight's code untouched", async () => {
    const before = ssrOf(h.engine, "AFR1234");
    const res = await squawk(h, { callsign: "AFR1234" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, before);
    // Asking twice must not reshuffle it.
    assert.equal((await squawk(h, { callsign: "AFR1234" })).body, before);
  });

  it("creates a flight the datafeed has not reached, from body data", async () => {
    const res = await squawk(h, { callsign: "NEWBIE", controller: REAL, ...AT_GATE });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /^030[1-4]$/);
    assert.equal(ssrOf(h.engine, "NEWBIE"), res.body, "and the snapshot serves it at once");
    assert.equal(h.engine.seedCount, 1);

    // Asking again returns the same code rather than issuing another.
    const again = await squawk(h, { callsign: "NEWBIE", ...AT_GATE });
    assert.equal(again.body, res.body);
    assert.equal(h.engine.seedCount, 1, "without seeding it twice");
  });

  it("keeps that code once the datafeed carries the flight", async () => {
    const issued = ssrOf(h.engine, "NEWBIE")!;
    // The pilot squawks what they were given, and the feed now confirms them.
    h.engine.tick(withRoster(feed([pilot("AFR1234", "2000"), pilot("NEWBIE", issued, { groundspeed: 0 })]), [REAL]));
    assert.equal(h.engine.seedCount, 0, "the seed is retired");
    assert.equal(ssrOf(h.engine, "NEWBIE"), issued, "and the code survives the merge");
  });

  it("answers 404 for an unknown flight sent without data, creating nothing", async () => {
    const before = h.engine.size;
    const res = await squawk(h, { callsign: "GHOST1" });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error, "unknown_callsign");
    assert.equal(h.engine.size, before);
  });

  it("rejects a flight outside the zone", async () => {
    const res = await squawk(h, {
      callsign: "FARAWAY",
      latitude: String(FAR_AWAY.latitude),
      longitude: String(FAR_AWAY.longitude),
    });
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error, "seed_out_of_scope");
  });

  it("rejects an unusable position", async () => {
    const res = await squawk(h, { callsign: "BADPOS", latitude: "abc", longitude: "2.5" });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, "seed_malformed");
  });

  it("refuses a controller not on this network before writing anything", async () => {
    const before = h.engine.size;
    const res = await squawk(h, { callsign: "SIMJET", controller: STUDENT, ...AT_GATE });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, "not_on_network");
    assert.equal(h.engine.size, before);
  });

  it("still lets that controller read a code that already exists", async () => {
    assert.equal((await squawk(h, { callsign: "AFR1234", controller: STUDENT })).statusCode, 200);
  });
});
