import { describe, expect, it } from "vitest";

import worker from "../src/index.js";

// Pins the responses this Worker must keep producing from the shared
// worker-meta-kit modules. They held before the Worker moved onto the kit.
// The auth dialects are deliberately not part of this move.

const call = (path, init) =>
  worker.fetch(new Request(`https://api.atlas-systems.uk${path}`, init), {}, { waitUntil() {} });

describe("worker-meta-kit adoption", () => {
  it("/notify/_meta response is unchanged", async () => {
    const res = await call("/notify/_meta");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect((await res.json()).name).toBe("atlas-notify");
  });

  it("an allowlisted origin gets the grant plus the always-sent headers", async () => {
    const res = await call("/notify/drawer", { method: "OPTIONS", headers: { origin: "https://status.atlas-systems.uk" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://status.atlas-systems.uk");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type");
    expect(res.headers.get("access-control-max-age")).toBe("86400");
    expect(res.headers.get("vary")).toBe("Origin");
  });

  it("other origins get no allow-origin but keep the other CORS headers", async () => {
    for (const origin of ["https://evil.example", "null", undefined]) {
      const res = await call("/notify/drawer", { method: "OPTIONS", headers: origin ? { origin } : {} });
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
      expect(res.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type");
      expect(res.headers.get("access-control-max-age")).toBe("86400");
      expect(res.headers.get("vary")).toBe("Origin");
    }
  });
});
