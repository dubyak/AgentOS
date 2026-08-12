import { describe, expect, it } from "vitest";

import {
  parseResearchResult,
  researchReportMarkdown,
  researchSourcesJson,
} from "../src/research/result-contract.js";

const validResult = {
  title: "Durable agent findings",
  markdown: "The evidence supports durable checkpoints. [source:s1]",
  sources: [{ id: "s1", url: "https://example.com/evidence", title: "Evidence" }],
};

describe("Research result contract", () => {
  it("parses a strict cited report and serializes canonical artifact bytes", () => {
    const report = parseResearchResult(JSON.stringify(validResult));

    expect(report).toEqual(validResult);
    expect(Object.isFrozen(report)).toBe(true);
    expect(Object.isFrozen(report.sources)).toBe(true);
    expect(researchReportMarkdown(report)).toBe(
      "# Durable agent findings\n\nThe evidence supports durable checkpoints. [source:s1]\n",
    );
    expect(researchSourcesJson(report)).toBe(`{
  "sources": [
    {
      "id": "s1",
      "url": "https://example.com/evidence",
      "title": "Evidence"
    }
  ]
}\n`);
  });

  it.each([
    ["malformed JSON", "not json"],
    ["surrounding prose", `Result: ${JSON.stringify(validResult)}`],
    ["unknown field", JSON.stringify({ ...validResult, extra: true })],
    ["blank title", JSON.stringify({ ...validResult, title: "  " })],
    ["blank markdown", JSON.stringify({ ...validResult, markdown: "  " })],
    ["missing sources", JSON.stringify({ ...validResult, sources: [] })],
    ["missing citations", JSON.stringify({ ...validResult, markdown: "No citation." })],
    ["unknown citation", JSON.stringify({ ...validResult, markdown: "Claim. [source:missing]" })],
    ["duplicate IDs", JSON.stringify({
      ...validResult,
      sources: [validResult.sources[0], { ...validResult.sources[0], url: "https://example.org" }],
    })],
    ["uncited source", JSON.stringify({
      ...validResult,
      sources: [...validResult.sources, { id: "s2", url: "https://example.org", title: "Other" }],
    })],
    ["non-HTTP URL", JSON.stringify({
      ...validResult,
      sources: [{ id: "s1", url: "file:///tmp/evidence", title: "Evidence" }],
    })],
    ["credentialed URL", JSON.stringify({
      ...validResult,
      sources: [{ id: "s1", url: "https://user:pass@example.com/evidence", title: "Evidence" }],
    })],
    ["URL oversized after canonical percent expansion", JSON.stringify({
      ...validResult,
      sources: [{
        id: "s1",
        url: `https://example.com/${"é".repeat(1_400)}`,
        title: "Evidence",
      }],
    })],
    ["blank source field", JSON.stringify({
      ...validResult,
      sources: [{ id: "s1", url: "https://example.com/evidence", title: " " }],
    })],
    ["oversized markdown", JSON.stringify({
      ...validResult,
      markdown: `${"x".repeat(600_000)} [source:s1]`,
    })],
    ["oversized sources", JSON.stringify({
      title: "Large source set",
      markdown: Array.from({ length: 101 }, (_, index) => `[source:s${index}]`).join(" "),
      sources: Array.from({ length: 101 }, (_, index) => ({
        id: `s${index}`,
        url: `https://example.com/${index}`,
        title: `Source ${index}`,
      })),
    })],
  ])("rejects %s", (_label, output) => {
    expect(() => parseResearchResult(output)).toThrow("Research result protocol error");
  });

  it("rejects configured sensitive values instead of materializing redacted research", () => {
    const output = JSON.stringify({
      ...validResult,
      markdown: "Credential installation-secret supports this. [source:s1]",
    });

    expect(() => parseResearchResult(output, ["installation-secret"])).toThrow(
      "Research result protocol error: output contains sensitive data",
    );
    expect(() => parseResearchResult(JSON.stringify({
      ...validResult,
      markdown: "Credential [REDACTED] supports this. [source:s1]",
    }))).toThrow("Research result protocol error: output contains sensitive data");
  });
});
