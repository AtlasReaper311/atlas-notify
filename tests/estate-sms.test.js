import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import worker from "../src/router.js";
import { forwardEstateAlert, signEstateBody } from "../src/estate-sms.js";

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
    const res = await post({ level: "failure", title: "Deploy failed", message: "x".repeat(400), repo: "atlas-systems" });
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
    const res = await post({ level: "failure", title: "t", message: "m" });
    expect(res.status).toBe(200);
    expect(await forwardEstateAlert({ ...ENV, ESTATE_ALERT_WEBHOOK_URL: "not a url" }, { attention: "needs_you", title: "t" })).toBe(false);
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
    const alert = { attention: "needs_you", title: "t", message: "m", repo: "r" };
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
});
