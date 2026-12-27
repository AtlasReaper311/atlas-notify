import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/router.js";
import { applyReport, applyTransition, entryId, MAX_ATTEMPTS, validateReport } from "../src/drawer.js";
import { computeStatus, HEARTBEAT_STALE_MS, renderStatusHtml } from "../src/status.js";

const TOKEN = "test-notify-token-do-not-use-in-prod";
const NOW = "2026-12-17T12:00:00.000Z";

function makeEnv() {
  const store = new Map();
  return {
    NOTIFY_TOKEN: TOKEN,
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/test-id/test-token",
    NOTIFY_LOG: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => void store.set(k, v),
      list: async ({ prefix }) => ({
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    },
    store,
  };
}
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
const post = (path, body, token = TOKEN) =>
  new Request(`https://api.atlas-systems.uk${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const get = (path, headers = {}) =>
  new Request(`https://api.atlas-systems.uk${path}`, { headers });

const report = { kind: "deploy", repo: "AtlasReaper311/atlas-systems", ref: "abc1234", summary: "Deploy refused: CI red" };

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) }));
afterEach(() => vi.useRealTimers());

describe("drawer rules", () => {
  it("validates reports", () => {
    expect(validateReport(report).ok).toBe(true);
    expect(validateReport({ ...report, kind: "nope" }).ok).toBe(false);
    expect(validateReport({ ...report, repo: "bad repo!" }).ok).toBe(false);
    expect(validateReport({ ...report, ref: "" }).ok).toBe(false);
    expect(validateReport({ ...report, cause_class: "Bad Cause" }).ok).toBe(false);
  });

  it("gives the same id for the same failure", async () => {
    expect(await entryId("deploy", "a/b", "1")).toBe(await entryId("deploy", "a/b", "1"));
    expect(await entryId("deploy", "a/b", "1")).not.toBe(await entryId("deploy", "a/b", "2"));
  });

  it("counts repeats and reopens a fixed entry", () => {
    const first = applyReport(null, "id", validateReport(report).value, NOW);
    expect(first).toMatchObject({ state: "open", attempts: 0, occurrences: 1 });
    const fixed = { ...first, state: "fixed", attempts: 2 };
    const again = applyReport(fixed, "id", validateReport(report).value, NOW);
    expect(again).toMatchObject({ state: "open", attempts: 0, occurrences: 2 });
  });

  it("allows only listed moves", () => {
    const open = applyReport(null, "id", validateReport(report).value, NOW);
    expect(applyTransition(open, "fixed", "", NOW).ok).toBe(true);
    const fixed = applyTransition(open, "fixed", "", NOW).entry;
    expect(applyTransition(fixed, "retrying", "", NOW).ok).toBe(false);
    expect(applyTransition(open, "bogus", "", NOW).ok).toBe(false);
  });

  it("sends an entry to needs_you after the retry limit", () => {
    let entry = applyReport(null, "id", validateReport(report).value, NOW);
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
      entry = applyTransition(entry, "retrying", "", NOW).entry;
      expect(entry.state).toBe("retrying");
      entry = applyTransition(entry, "open", "", NOW).entry;
    }
    const last = applyTransition(entry, "retrying", "", NOW).entry;
    expect(last.state).toBe("needs_you");
    expect(last.note).toContain("retry limit");
  });
});

describe("computeStatus", () => {
  const fresh = { ts: NOW, source: "test" };
  const base = { now: NOW, heartbeat: fresh, entries: [], events: [] };

  it("is all_good only with a fresh heartbeat and nothing unresolved", () => {
    expect(computeStatus(base).state).toBe("all_good");
  });

  it("is unknown with no heartbeat, never all_good", () => {
    expect(computeStatus({ ...base, heartbeat: null }).state).toBe("unknown");
  });

  it("turns unknown when the heartbeat goes stale", () => {
    const old = new Date(Date.parse(NOW) - HEARTBEAT_STALE_MS - 60000).toISOString();
    const status = computeStatus({ ...base, heartbeat: { ts: old, source: "test" } });
    expect(status.state).toBe("unknown");
    expect(status.reasons.join(" ")).toContain("minutes ago");
  });

  it("is something_wrong for unresolved drawer entries, even with a stale heartbeat", () => {
    const entries = [{ state: "needs_you" }];
    expect(computeStatus({ ...base, entries }).state).toBe("something_wrong");
    expect(computeStatus({ ...base, entries, heartbeat: null }).state).toBe("something_wrong");
  });

  it("ignores fixed entries, practice, machine_silent and old events", () => {
    const events = [
      { ts: NOW, level: "failure", attention: "practice" },
      { ts: NOW, level: "failure", attention: "machine_silent" },
      { ts: "2026-12-10T00:00:00Z", level: "failure", attention: "needs_you" },
      { ts: NOW, level: "success", attention: "needs_you" },
    ];
    expect(computeStatus({ ...base, entries: [{ state: "fixed" }], events }).state).toBe("all_good");
  });

  it("counts a recent needs_you or security event", () => {
    const recent = (attention) => [{ ts: NOW, level: "failure", attention }];
    expect(computeStatus({ ...base, events: recent("needs_you") }).state).toBe("something_wrong");
    expect(computeStatus({ ...base, events: recent("security") }).state).toBe("something_wrong");
  });

  it("shows all_good with a recovered summary when all earlier failures recovered", () => {
    const events = [
      { ts: "2026-12-17T10:30:00.000Z", level: "success", attention: "informational", event: "infra_health", signal_class: "infra_health", title: "Infra health recovered" },
      { ts: "2026-12-17T10:05:00.000Z", level: "failure", attention: "needs_you", event: "infra_health", signal_class: "infra_health", title: "Infra health degraded" },
      { ts: "2026-12-17T09:45:00.000Z", level: "success", attention: "informational", event: "alert", signal_class: "cicd", title: "CI passed: AtlasReaper311/private-secret-repo", message: "Tests on main (abc1234)" },
      { ts: "2026-12-17T09:30:00.000Z", level: "failure", attention: "needs_you", event: "alert", signal_class: "cicd", title: "CI failed: AtlasReaper311/private-secret-repo", message: "Tests on main (0001111)" },
    ];
    const status = computeStatus({ ...base, events });
    expect(status.state).toBe("all_good");
    expect(status.recent).toMatchObject({
      needs_you: 0,
      security: 0,
      recovered: 2,
      by_type: {},
      recovered_by_type: { ci: 1, infra: 1 },
    });
    expect(status.reasons).toEqual(["2 problems earlier, all recovered (ci: 1, infra: 1)"]);
    const html = renderStatusHtml(status);
    expect(html).toContain("All good");
    expect(html).toContain("2 problems earlier, all recovered (ci: 1, infra: 1)");
    expect(JSON.stringify(status)).not.toContain("private-secret-repo");
    expect(html).not.toContain("private-secret-repo");
  });

  it("stays red when a failure has no matching recovery and hides private names", () => {
    const events = [
      { ts: "2026-12-17T11:00:00.000Z", level: "failure", attention: "needs_you", event: "alert", signal_class: "cicd", title: "CI failed: AtlasReaper311/example-private-repo", message: "Tests on main (abc1234)" },
      { ts: "2026-12-17T11:05:00.000Z", level: "success", attention: "informational", event: "alert", signal_class: "cicd", title: "CI passed: AtlasReaper311/atlas-notify", message: "Tests on main (def5678)" },
    ];
    const status = computeStatus({ ...base, events });
    expect(status.state).toBe("something_wrong");
    expect(status.recent).toMatchObject({
      needs_you: 1,
      recovered: 0,
      by_type: { ci: 1 },
    });
    expect(status.reasons).toEqual(["1 failure event(s) in the last 24h (ci: 1)"]);
    expect(JSON.stringify(status)).not.toContain("example-private-repo");
    expect(renderStatusHtml(status)).not.toContain("example-private-repo");
  });

  it("never clears security alerts by title (two secret alerts with one resolved)", () => {
    const events = [
      { ts: "2026-12-17T09:00:00.000Z", level: "failure", attention: "security", event: "github:secret_scanning_alert", signal_class: "deps_security", title: "Secret scanning created: AtlasReaper311/example-repo" },
      { ts: "2026-12-17T09:10:00.000Z", level: "failure", attention: "security", event: "github:secret_scanning_alert", signal_class: "deps_security", title: "Secret scanning created: AtlasReaper311/example-repo" },
      { ts: "2026-12-17T09:20:00.000Z", level: "success", attention: "informational", event: "github:secret_scanning_alert", signal_class: "deps_security", title: "Secret scanning resolved: AtlasReaper311/example-repo" },
    ];
    const status = computeStatus({ ...base, events });
    expect(status.state).toBe("something_wrong");
    expect(status.recent).toMatchObject({ security: 2, recovered: 0, by_type: { security: 2 } });
  });

  it("requires matching CI workflow and branch, and stays red when message is unparseable", () => {
    const otherBranch = computeStatus({
      ...base,
      events: [
        { ts: "2026-12-17T09:00:00.000Z", level: "failure", attention: "needs_you", event: "alert", signal_class: "cicd", title: "CI failed: AtlasReaper311/example-repo", message: "Tests on main (aaa1111)" },
        { ts: "2026-12-17T09:10:00.000Z", level: "success", attention: "informational", event: "alert", signal_class: "cicd", title: "CI passed: AtlasReaper311/example-repo", message: "Tests on feat/other (bbb2222)" },
      ],
    });
    expect(otherBranch.state).toBe("something_wrong");
    expect(otherBranch.recent).toMatchObject({ needs_you: 1, recovered: 0 });

    const otherWorkflow = computeStatus({
      ...base,
      events: [
        { ts: "2026-12-17T09:00:00.000Z", level: "failure", attention: "needs_you", event: "alert", signal_class: "cicd", title: "CI failed: AtlasReaper311/example-repo", message: "Deploy on main (aaa1111)" },
        { ts: "2026-12-17T09:10:00.000Z", level: "success", attention: "informational", event: "alert", signal_class: "cicd", title: "CI passed: AtlasReaper311/example-repo", message: "Lint on main (bbb2222)" },
      ],
    });
    expect(otherWorkflow.state).toBe("something_wrong");
    expect(otherWorkflow.recent).toMatchObject({ needs_you: 1, recovered: 0 });

    const unparseable = computeStatus({
      ...base,
      events: [
        { ts: "2026-12-17T09:00:00.000Z", level: "failure", attention: "needs_you", event: "alert", signal_class: "cicd", title: "CI failed: AtlasReaper311/example-repo", message: "something unexpected" },
        { ts: "2026-12-17T09:10:00.000Z", level: "success", attention: "informational", event: "alert", signal_class: "cicd", title: "CI passed: AtlasReaper311/example-repo", message: "something unexpected" },
      ],
    });
    expect(unparseable.state).toBe("something_wrong");
    expect(unparseable.recent).toMatchObject({ needs_you: 1, recovered: 0 });
  });

  it("does not clear a failed Pages deploy on a later preview deploy success", () => {
    const events = [
      { ts: "2026-12-17T09:00:00.000Z", level: "failure", attention: "needs_you", event: "pages_deploy", signal_class: "site_deploy", title: "Pages deploy failed: atlas-systems" },
      { ts: "2026-12-17T09:15:00.000Z", level: "success", attention: "informational", event: "pages_deploy", signal_class: "site_deploy", title: "Pages deploy succeeded: atlas-systems" },
    ];
    const status = computeStatus({ ...base, events });
    expect(status.state).toBe("something_wrong");
    expect(status.recent).toMatchObject({ needs_you: 1, recovered: 0, by_type: { deploy: 1 } });
  });

  it("only recovers exact paired infra health titles (two different infra failures)", () => {
    const events = [
      { ts: "2026-12-17T09:00:00.000Z", level: "failure", attention: "needs_you", event: "infra_health", signal_class: "infra_health", title: "Infra health degraded" },
      { ts: "2026-12-17T09:05:00.000Z", level: "failure", attention: "needs_you", event: "infra_health", signal_class: "infra_health", title: "Infra health: sentinel silent" },
      { ts: "2026-12-17T09:15:00.000Z", level: "success", attention: "informational", event: "infra_health", signal_class: "infra_health", title: "Infra health recovered" },
    ];
    const status = computeStatus({ ...base, events });
    expect(status.state).toBe("something_wrong");
    expect(status.recent).toMatchObject({
      needs_you: 1,
      recovered: 1,
      by_type: { infra: 1 },
      recovered_by_type: { infra: 1 },
    });
  });

  it("stays red when recovery cannot be proven (unknown match or practice success)", () => {
    const unknownEvents = [
      { ts: "2026-12-17T10:00:00.000Z", level: "failure", attention: "needs_you", event: "alert", signal_class: "alerts", title: "Custom unhandled failure in private-service" },
      { ts: "2026-12-17T10:30:00.000Z", level: "success", attention: "informational", event: "alert", signal_class: "alerts", title: "Custom check ok in private-service" },
    ];
    const unknownStatus = computeStatus({ ...base, events: unknownEvents });
    expect(unknownStatus.state).toBe("something_wrong");
    expect(unknownStatus.recent).toMatchObject({ needs_you: 1, recovered: 0, by_type: { alerts: 1 } });
    expect(JSON.stringify(unknownStatus)).not.toContain("private-service");

    const practiceEvents = [
      { ts: "2026-12-17T10:00:00.000Z", level: "failure", attention: "needs_you", event: "alert", title: "Ramone unreachable" },
      { ts: "2026-12-17T10:30:00.000Z", level: "success", attention: "practice", event: "alert", title: "Ramone back up" },
    ];
    const practiceStatus = computeStatus({ ...base, events: practiceEvents });
    expect(practiceStatus.state).toBe("something_wrong");
    expect(practiceStatus.recent).toMatchObject({ needs_you: 1, recovered: 0, by_type: { ramone: 1 } });
  });

  it("turns red again when a new failure occurs after an earlier recovery", () => {
    const events = [
      { ts: "2026-12-17T09:00:00.000Z", level: "failure", attention: "needs_you", event: "alert", title: "Ramone unreachable" },
      { ts: "2026-12-17T09:20:00.000Z", level: "success", attention: "informational", event: "alert", title: "Ramone back up" },
      { ts: "2026-12-17T11:30:00.000Z", level: "failure", attention: "needs_you", event: "alert", title: "Ramone unreachable" },
    ];
    const status = computeStatus({ ...base, events });
    expect(status.state).toBe("something_wrong");
    expect(status.recent).toMatchObject({
      needs_you: 1,
      recovered: 1,
      by_type: { ramone: 1 },
      recovered_by_type: { ramone: 1 },
    });
    expect(status.reasons).toEqual([
      "1 failure event(s) in the last 24h (ramone: 1)",
      "1 earlier problem recovered (ramone: 1)",
    ]);
  });

  it("stays red for an open drawer entry even when all recent failures recovered", () => {
    const events = [
      { ts: "2026-12-17T09:00:00.000Z", level: "failure", attention: "needs_you", event: "infra_health", signal_class: "infra_health", title: "Infra health degraded" },
      { ts: "2026-12-17T09:10:00.000Z", level: "success", attention: "informational", event: "infra_health", signal_class: "infra_health", title: "Infra health recovered" },
    ];
    const status = computeStatus({ ...base, entries: [{ state: "open" }], events });
    expect(status.state).toBe("something_wrong");
    expect(status.recent).toMatchObject({ needs_you: 0, recovered: 1 });
  });
});

describe("endpoints", () => {
  it("rejects writes without the token", async () => {
    const env = makeEnv();
    const res = await worker.fetch(post("/notify/drawer", report, "wrong"), env, ctx);
    expect(res.status).toBe(401);
  });

  it("stores a report, lists it, and moves it through states", async () => {
    const env = makeEnv();
    const created = await worker.fetch(post("/notify/drawer", report), env, ctx);
    expect(created.status).toBe(201);
    const { entry } = await created.json();
    expect(entry.state).toBe("open");

    const repeat = await worker.fetch(post("/notify/drawer", report), env, ctx);
    expect(repeat.status).toBe(200);
    expect((await repeat.json()).entry.occurrences).toBe(2);

    const moved = await worker.fetch(
      post("/notify/drawer", { action: "transition", id: entry.id, state: "retrying", note: "re-run 1" }),
      env,
      ctx,
    );
    expect((await moved.json()).entry).toMatchObject({ state: "retrying", attempts: 1 });

    const list = await (await worker.fetch(get("/notify/drawer?state=retrying"), env, ctx)).json();
    expect(list).toMatchObject({ unresolved: 1 });
    expect(list.entries).toHaveLength(1);
  });

  it("refuses an impossible move and an unknown id", async () => {
    const env = makeEnv();
    const { entry } = await (await worker.fetch(post("/notify/drawer", report), env, ctx)).json();
    await worker.fetch(post("/notify/drawer", { action: "transition", id: entry.id, state: "fixed" }), env, ctx);
    const bad = await worker.fetch(
      post("/notify/drawer", { action: "transition", id: entry.id, state: "retrying" }),
      env,
      ctx,
    );
    expect(bad.status).toBe(409);
    const missing = await worker.fetch(
      post("/notify/drawer", { action: "transition", id: "0123456789abcdef", state: "fixed" }),
      env,
      ctx,
    );
    expect(missing.status).toBe(404);
  });

  it("walks status from unknown to all_good to something_wrong", async () => {
    const env = makeEnv();
    const read = async () => (await worker.fetch(get("/notify/status"), env, ctx)).json();
    expect((await read()).state).toBe("unknown");

    const beat = await worker.fetch(post("/notify/heartbeat", { source: "test:beat" }), env, ctx);
    expect(beat.status).toBe(200);
    expect((await read()).state).toBe("all_good");

    await worker.fetch(post("/notify/drawer", report), env, ctx);
    expect((await read()).state).toBe("something_wrong");

    vi.setSystemTime(new Date(Date.parse(NOW) + HEARTBEAT_STALE_MS + 3600000));
    const stale = await read();
    expect(stale.state).toBe("something_wrong");
    expect(stale.reasons.join(" ")).toContain("last check");
  });

  it("serves a plain html page and says unknown when KV is missing", async () => {
    const env = makeEnv();
    await worker.fetch(post("/notify/heartbeat", { source: "test" }), env, ctx);
    const html = await worker.fetch(get("/notify/status", { accept: "text/html" }), env, ctx);
    expect(html.headers.get("content-type")).toContain("text/html");
    const text = await html.text();
    expect(text).toContain("All good");
    expect(text).not.toContain("<script");

    const noKv = await worker.fetch(get("/notify/status"), { NOTIFY_TOKEN: TOKEN }, ctx);
    expect(noKv.status).toBe(503);
    expect((await noKv.json()).state).toBe("unknown");
  });

  it("the morning check records a heartbeat and posts one line", async () => {
    const env = makeEnv();
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);
    const pending = [];
    await worker.scheduled({}, env, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(body.embeds[0].title).toBe("Estate: Unknown");
    const read = await (await worker.fetch(get("/notify/status"), env, ctx)).json();
    expect(read.state).toBe("all_good");
    vi.unstubAllGlobals();
  });
});
