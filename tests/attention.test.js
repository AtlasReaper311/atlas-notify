import { describe, expect, it } from "vitest";
import { ATTENTION_CLASSES, classifyAttention } from "../src/attention.js";

describe("classifyAttention", () => {
  it("exposes the five classes", () => {
    expect(ATTENTION_CLASSES).toEqual([
      "needs_you",
      "security",
      "machine_silent",
      "practice",
      "informational",
    ]);
  });

  it("treats an ordinary failure as needs_you", () => {
    expect(classifyAttention({ level: "failure" })).toBe("needs_you");
  });

  it("treats success, info and warning as informational", () => {
    for (const level of ["success", "info", "warning"]) {
      expect(classifyAttention({ level })).toBe("informational");
    }
  });

  it("never pages a practice failure", () => {
    expect(
      classifyAttention({ level: "failure", payload: { practice: true } }),
    ).toBe("practice");
    expect(
      classifyAttention({ level: "failure", title: "Drill: route failover" }),
    ).toBe("practice");
  });

  it("does not match practice inside other words", () => {
    expect(
      classifyAttention({ level: "failure", title: "Practical build failed" }),
    ).toBe("needs_you");
  });

  it("keeps machine silence out of failures when the caller says so", () => {
    expect(
      classifyAttention({ level: "failure", payload: { machine_silent: true } }),
    ).toBe("machine_silent");
  });

  it("classifies an advisory that names one of our repositories as security", () => {
    expect(
      classifyAttention({
        level: "warning",
        signalClass: "security_advisory",
        payload: { repository: { full_name: "AtlasReaper311/example" } },
      }),
    ).toBe("security");
  });

  it("keeps a global advisory with no repository informational, whatever its level", () => {
    for (const level of ["failure", "warning", "info"]) {
      expect(
        classifyAttention({ level, signalClass: "security_advisory", payload: { action: "updated" } }),
      ).toBe("informational");
    }
  });

  it("keeps Dependabot traffic informational unless marked security", () => {
    expect(
      classifyAttention({ level: "failure", signalClass: "deps_security" }),
    ).toBe("informational");
    expect(
      classifyAttention({
        level: "failure",
        signalClass: "deps_security",
        payload: { security: true },
      }),
    ).toBe("security");
  });

  it("honours a valid explicit attention and ignores an invalid one", () => {
    expect(
      classifyAttention({ level: "info", payload: { attention: "needs_you" } }),
    ).toBe("needs_you");
    expect(
      classifyAttention({ level: "info", payload: { attention: "banana" } }),
    ).toBe("informational");
  });

  it("is safe with no input", () => {
    expect(classifyAttention()).toBe("informational");
  });
});
