import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import worker from "../src/router.js";
import { classifyAttention } from "../src/attention.js";
import { DAILY_TEXT_CAP, forwardEstateAlert, isTextWorthy, signEstateBody } from "../src/estate-sms.js";

const TOKEN = "test-notify-token-do-not-use-in-prod";
const HOOK = "https://ramone-alerts.example.test/webhooks/estate_sms";
const SECRET = "test-shared-secret-not-real";
const ENV = {
  NOTIFY_TOKEN: TOKEN,
  DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/test-id/test-token",
  ESTATE_ALERT_WEBHOOK_URL: HOOK,
  ATLAS_ESTATE_WEBHOOK_SECRET: SECRET,
};

let calls;
let hermesStatus;

beforeEach(() => {
  calls = [];
  hermesStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, init) => {
      const request = new Request(input, init);
      const body = await request.text();
      calls.push({ url: request.url, headers: request.headers, body });
      if (new URL(request.url).hostname === "discord.com") return Response.json({}, { status: 200 });
      if (request.url === HOOK) {
        return Response.json({ status: "delivered" }, { status: hermesStatus });
      }
      throw new Error(`Unexpected fetch ${request.url}`);
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

function waitCtx() {
  const pending = [];
  return {
    ctx: { waitUntil: (p) => pending.push(p), passThroughOnException: () => {} },
    wait: () => Promise.all(pending),
  };
}

async function post(body, env = ENV) {
  const w = waitCtx();
  const res = await worker.fetch(
    new Request("https://api.atlas-systems.uk/notify", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ source: "alert", ...body }),
    }),
    env,
    w.ctx,
  );
  await w.wait();
  return res;
}

const hermes = () => calls.filter((c) => c.url === HOOK);

describe("estate text forward", () => {
  it("forwards a failure with a verifiable signature and the agreed body", async () => {
    const res = await post({ level: "failure", signal_class: "infra_health", title: "Infra health: sentinel silent", message: "x".repeat(400), repo: "atlas-systems" });
    expect(res.status).toBe(200);
    expect(hermes()).toHaveLength(1);
    const call = hermes()[0];
    const sent = JSON.parse(call.body);
    expect(sent.event_type).toBe("atlas_estate_alert");
    expect(sent.attention).toBe("needs_you");
    expect(sent.message.length).toBeLessThanOrEqual(200);
    expect(sent.ts).toMatch(/^\d+$/);
    expect(call.headers.get("x-webhook-event")).toBe("atlas_estate_alert");
    expect(call.headers.get("x-webhook-timestamp")).toBe(sent.ts);
    expect(call.headers.get("x-webhook-signature-v2")).toBe(
      await signEstateBody(SECRET, sent.ts, call.body),
    );
  });

  it.each([
    ["practice", { level: "failure", title: "Fault drill", practice: true }],
    ["machine_silent", { level: "info", title: "Infra health: machine quiet", machine_silent: true }],
    ["informational", { level: "success", title: "Deploy ok" }],
  ])("never forwards %s events", async (_name, body) => {
    await post({ message: "m", ...body });
    expect(hermes()).toHaveLength(0);
  });

  it("texts a labelled delivery drill but records it as practice", async () => {
    const store = new Map();
    const env = { ...ENV, NOTIFY_LOG: { get: async (k) => store.get(k) ?? null, put: async (k, v) => store.set(k, v) } };
    await post({ level: "failure", title: "Drill: delivery test", message: "m", practice: true, delivery_test: true }, env);
    expect(hermes()).toHaveLength(1);
    expect(JSON.parse(hermes()[0].body).attention).toBe("needs_you");
    const recorded = JSON.parse([...store.values()][0]);
    expect(recorded[0].attention).toBe("practice");
  });

  it("practice or delivery_test alone never texts", async () => {
    await post({ level: "failure", title: "Drill: x", message: "m", practice: true });
    await post({ level: "info", title: "Plain", message: "m", delivery_test: true });
    expect(hermes()).toHaveLength(0);
  });

  it("is a no-op until both secrets are set", async () => {
    await post({ level: "failure", title: "t", message: "m" }, { ...ENV, ATLAS_ESTATE_WEBHOOK_SECRET: undefined });
    await post({ level: "failure", title: "t", message: "m" }, { ...ENV, ESTATE_ALERT_WEBHOOK_URL: undefined });
    expect(hermes()).toHaveLength(0);
  });

  it("a rejecting or unreachable route never fails the request", async () => {
    hermesStatus = 400;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post({ level: "failure", signal_class: "infra_health", title: "t", message: "m" });
    expect(res.status).toBe(200);
    expect(await forwardEstateAlert({ ...ENV, ESTATE_ALERT_WEBHOOK_URL: "not a url" }, { attention: "needs_you", urgent: true, title: "t" })).toBe(false);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(SECRET);
    errorLog.mockRestore();
  });

  describe("failed forwards", () => {
    function kvEnv() {
      const store = new Map();
      return {
        store,
        env: { ...ENV, NOTIFY_LOG: { get: async (k) => store.get(k) ?? null, put: async (k, v) => store.set(k, v), list: async () => ({ keys: [] }) } },
      };
    }
    const alert = { attention: "needs_you", urgent: true, title: "t", message: "m", repo: "r" };
    const entries = (store) => [...store.entries()].filter(([k]) => k.startsWith("drawer:v1:")).map(([, v]) => JSON.parse(v));

    it("retries a 5xx once and records nothing when the retry succeeds", async () => {
      const { env, store } = kvEnv();
      let n = 0;
      vi.stubGlobal("fetch", vi.fn(async () => (++n === 1 ? new Response("x", { status: 502 }) : Response.json({ status: "delivered" }))));
      const sleep = vi.fn(async () => {});
      expect(await forwardEstateAlert(env, alert, Date.now(), sleep)).toBe(true);
      expect(n).toBe(2);
      expect(sleep).toHaveBeenCalledOnce();
      expect(entries(store)).toHaveLength(0);
    });

    it("records a drawer entry when both attempts fail, then clears it on success", async () => {
      const { env, store } = kvEnv();
      vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 503 })));
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await forwardEstateAlert(env, alert, Date.now(), async () => {})).toBe(false);
      let drawer = entries(store);
      expect(drawer).toHaveLength(1);
      expect(drawer[0].state).toBe("open");
      expect(drawer[0].cause_class).toBe("text_forward_failed");

      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ status: "delivered" })));
      expect(await forwardEstateAlert(env, alert, Date.now(), async () => {})).toBe(true);
      drawer = entries(store);
      expect(drawer[0].state).toBe("fixed");
      errorLog.mockRestore();
    });

    it("does not retry a 4xx but still records it", async () => {
      const { env, store } = kvEnv();
      let n = 0;
      vi.stubGlobal("fetch", vi.fn(async () => { n += 1; return new Response("x", { status: 401 }); }));
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      await forwardEstateAlert(env, alert, Date.now(), async () => {});
      expect(n).toBe(1);
      expect(entries(store)).toHaveLength(1);
      errorLog.mockRestore();
    });
  });

  describe("what is worth a text", () => {
    const urgent = (o) => isTextWorthy({ attention: "needs_you", level: "failure", ...o });

    it("texts infra, alerts, backups, quota and the Ramone witness failures", () => {
      for (const signalClass of ["infra_health", "alerts", "vault_backups", "quota_cost"]) {
        expect(urgent({ signalClass })).toBe(true);
      }
      expect(urgent({ payload: { fields: { service: "ramone-uptime-witness" } } })).toBe(true);
    });

    it("does not text CI, deploy, PR, review or Dependabot failures", () => {
      for (const signalClass of ["cicd", "site_deploy", "api_deploy", "reviews", "deps_security", "reliability", "gardener", null]) {
        expect(urgent({ signalClass })).toBe(false);
      }
    });

    it("texts secret scanning and high advisories on our repos, not medium ones", () => {
      const sec = (o) => isTextWorthy({ attention: "security", level: "warning", ...o });
      expect(sec({ eventName: "secret_scanning_alert" })).toBe(true);
      expect(sec({ eventName: "security_advisory", payload: { security_advisory: { severity: "critical" } } })).toBe(true);
      expect(sec({ eventName: "security_advisory", payload: { security_advisory: { severity: "moderate" } } })).toBe(false);
    });

    it("sends one text per alert per window and stops at the daily cap", async () => {
      const store = new Map();
      const env = { ...ENV, NOTIFY_LOG: { get: async (k) => store.get(k) ?? null, put: async (k, v) => store.set(k, v) } };
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ status: "delivered" })));
      const a = (title) => ({ attention: "needs_you", urgent: true, title, message: "m", repo: "r" });
      expect(await forwardEstateAlert(env, a("same"))).toBe(true);
      expect(await forwardEstateAlert(env, a("same"))).toBe(false);
      let sent = 1;
      for (let i = 0; i < DAILY_TEXT_CAP + 3; i += 1) {
        if (await forwardEstateAlert(env, a(`distinct ${i}`))) sent += 1;
      }
      expect(sent).toBe(DAILY_TEXT_CAP);
    });
  });
});

describe("GitHub webhook path to the text route", () => {
  async function signGitHub(rawBody) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
    return "sha256=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function github(event, payload) {
    const raw = JSON.stringify(payload);
    const w = waitCtx();
    const res = await worker.fetch(
      new Request("https://api.atlas-systems.uk/notify", {
        method: "POST",
        headers: { "X-GitHub-Event": event, "X-Hub-Signature-256": await signGitHub(raw) },
        body: raw,
      }),
      ENV,
      w.ctx,
    );
    await w.wait();
    return res;
  }

  const repository = { full_name: "AtlasReaper311/atlas-notify" };

  it("texts an open secret scanning alert", async () => {
    const res = await github("secret_scanning_alert", {
      action: "created",
      alert: { secret_type: "github_personal_access_token", html_url: "https://github.com/x/y/security/secret-scanning/1" },
      repository,
    });
    expect(res.status).toBe(200);
    expect(hermes()).toHaveLength(1);
    expect(JSON.parse(hermes()[0].body).attention).toBe("security");
  });

  it("does not text a resolved secret scanning alert", async () => {
    await github("secret_scanning_alert", { action: "resolved", alert: { secret_type: "x" }, repository });
    expect(hermes()).toHaveLength(0);
  });

  it("does not text an ordinary Dependabot alert, even a high one", async () => {
    await github("dependabot_alert", {
      action: "created",
      alert: { dependency: { package: { name: "lodash" } }, security_vulnerability: { severity: "high" }, security_advisory: { summary: "x" } },
      repository,
    });
    expect(hermes()).toHaveLength(0);
  });

  describe("secret scanning alert protection canaries", () => {
    const fakeRepo = { full_name: "example-owner/example-public-repo" };
    const fakeAlert = {
      secret_type: "example_fake_token_type",
      html_url: "https://github.com/example-owner/example-public-repo/security/secret-scanning/1",
    };

    function kvEnv() {
      const store = new Map();
      return {
        store,
        env: {
          ...ENV,
          NOTIFY_LOG: {
            get: async (k) => store.get(k) ?? null,
            put: async (k, v) => store.set(k, v),
            list: async () => ({ keys: [...store.keys()].map((name) => ({ name })) }),
          },
        },
      };
    }

    it("rejects an unsigned or tampered secret scanning webhook with 401 and sends nothing", async () => {
      const raw = JSON.stringify({ action: "created", alert: fakeAlert, repository: fakeRepo });
      for (const headers of [
        { "X-GitHub-Event": "secret_scanning_alert" },
        { "X-GitHub-Event": "secret_scanning_alert", "X-Hub-Signature-256": "sha256=" + "0".repeat(64) },
      ]) {
        const w = waitCtx();
        const res = await worker.fetch(
          new Request("https://api.atlas-systems.uk/notify", { method: "POST", headers, body: raw }),
          ENV,
          w.ctx,
        );
        await w.wait();
        expect(res.status).toBe(401);
      }
      expect(calls).toHaveLength(0);
      expect(hermes()).toHaveLength(0);
    });

    it("texts a reopened secret scanning alert and records attention=security in /notify/recent", async () => {
      const { env } = kvEnv();
      const raw = JSON.stringify({ action: "reopened", alert: fakeAlert, repository: fakeRepo });
      const w = waitCtx();
      const res = await worker.fetch(
        new Request("https://api.atlas-systems.uk/notify", {
          method: "POST",
          headers: { "X-GitHub-Event": "secret_scanning_alert", "X-Hub-Signature-256": await signGitHub(raw) },
          body: raw,
        }),
        env,
        w.ctx,
      );
      await w.wait();
      expect(res.status).toBe(200);
      expect(hermes()).toHaveLength(1);
      expect(JSON.parse(hermes()[0].body).attention).toBe("security");

      const recentRes = await worker.fetch(
        new Request("https://api.atlas-systems.uk/notify/recent?limit=200", {
          headers: { Authorization: `Bearer ${TOKEN}` },
        }),
        env,
        waitCtx().ctx,
      );
      expect(recentRes.status).toBe(200);
      const recent = await recentRes.json();
      expect(recent.ok).toBe(true);
      expect(recent.events).toHaveLength(1);
      expect(recent.events[0].attention).toBe("security");
      expect(recent.attentionCounts.security).toBe(1);
    });

    it("never texts a secret scanning alert that lacks a repository scope", async () => {
      const res = await github("secret_scanning_alert", { action: "created", alert: fakeAlert });
      expect(res.status).toBe(200);
      expect(hermes()).toHaveLength(0);
    });

    it("proves eventName plumbing is load-bearing for secret scanning classification and texting", () => {
      const payload = { action: "created", alert: fakeAlert, repository: fakeRepo };
      const withEvent = classifyAttention({
        level: "warning",
        signalClass: "deps_security",
        payload,
        title: "Secret scanning alert",
        eventName: "secret_scanning_alert",
      });
      const withoutEvent = classifyAttention({
        level: "warning",
        signalClass: "deps_security",
        payload,
        title: "Secret scanning alert",
      });
      expect(withEvent).toBe("security");
      expect(withoutEvent).toBe("informational");
      expect(isTextWorthy({ attention: withEvent, level: "warning", signalClass: "deps_security", payload, eventName: "secret_scanning_alert" })).toBe(true);
      expect(isTextWorthy({ attention: withoutEvent, level: "warning", signalClass: "deps_security", payload })).toBe(false);
    });
  });
});
