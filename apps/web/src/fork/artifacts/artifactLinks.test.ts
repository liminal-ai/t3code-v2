import { describe, expect, it } from "vite-plus/test";

import { parseArtifactLinkHref, resolveArtifactByRef } from "./artifactLinks";
import { sampleLibrary } from "./sampleData";

const family = sampleLibrary("Family", Date.parse("2026-12-24T12:00:00Z"));
const resolved = (ref: string) => resolveArtifactByRef(family, ref)?.title ?? null;

describe("parseArtifactLinkHref", () => {
  it("reads the ref and an optional project", () => {
    expect(parseArtifactLinkHref("t3-artifact://packing-checklist")).toEqual({
      ref: "packing-checklist",
      project: null,
    });
    expect(parseArtifactLinkHref("T3-Artifact://trip-budget?project=Family#top")).toEqual({
      ref: "trip-budget",
      project: "Family",
    });
  });

  it("decodes a project path and drops its edge slashes", () => {
    expect(
      parseArtifactLinkHref("t3-artifact:///Travel/Florida%20trip/Packing%20checklist.md/"),
    ).toEqual({ ref: "Travel/Florida trip/Packing checklist.md", project: null });
  });

  it("rejects other schemes, empty refs and broken escapes", () => {
    expect(parseArtifactLinkHref("t3-thread://v2/env/thread")).toBeNull();
    expect(parseArtifactLinkHref("https://example.com/t3-artifact://x")).toBeNull();
    expect(parseArtifactLinkHref("t3-artifact://")).toBeNull();
    expect(parseArtifactLinkHref("t3-artifact:///?project=Family")).toBeNull();
    expect(parseArtifactLinkHref("t3-artifact://%E0%A4%A")).toBeNull();
  });
});

describe("resolveArtifactByRef", () => {
  it("matches an exact id, ignoring case", () => {
    expect(resolved("packing-checklist")).toBe("Packing checklist");
    expect(resolved("PACKING-CHECKLIST")).toBe("Packing checklist");
  });

  it("matches a title's slug, with or without its file extension", () => {
    expect(resolved("Packing checklist")).toBe("Packing checklist");
    expect(resolved("trip-budget")).toBe("Trip budget.csv");
    expect(resolved("trip-budget-csv")).toBe("Trip budget.csv");
  });

  it("matches a project-relative path, with a .md or .html suffix as a fallback", () => {
    expect(resolved("/Travel/Florida trip/Packing checklist/")).toBe("Packing checklist");
    expect(resolved("travel/florida trip/packing checklist.md")).toBe("Packing checklist");
    expect(resolved("Travel/Florida trip/Trip Companion.html")).toBe("Trip Companion");
    expect(resolved("Travel/Florida trip/Trip budget.csv")).toBe("Trip budget.csv");
  });

  it("finds nothing for an unknown ref or the wrong folder", () => {
    expect(resolved("beach-umbrella")).toBeNull();
    expect(resolved("Household/Packing checklist")).toBeNull();
    expect(resolved("  /  ")).toBeNull();
  });
});
