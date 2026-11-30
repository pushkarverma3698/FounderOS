import { describe, expect, it } from "vitest";
import { normaliseEmployerName } from "../../../src/tools/jobhunt/employer-name.js";

describe("normaliseEmployerName", () => {
  it("derives the employer from the apply URL host for a _Managed_Posts placeholder", () => {
    expect(normaliseEmployerName("Canonical_Managed_Posts", "https://canonical.com/careers/123")).toBe("Canonical");
    expect(normaliseEmployerName("canonical_managed_posts", "https://www.canonical.com/x")).toBe("Canonical");
  });
  it("uses the board slug for ATS hosts", () => {
    expect(normaliseEmployerName("Acme_Managed_Posts", "https://boards.greenhouse.io/canonical/jobs/1")).toBe("Canonical");
    expect(normaliseEmployerName("X_Managed_Posts", "https://jobs.lever.co/some-co/abc")).toBe("Some Co");
    expect(normaliseEmployerName("X_Managed_Posts", "https://jobs.ashbyhq.com/acme/1")).toBe("Acme");
  });
  it("falls back to the prefix before _Managed_Posts", () => {
    expect(normaliseEmployerName("Canonical_Managed_Posts", null)).toBe("Canonical");
    expect(normaliseEmployerName("Big_Co_Managed_Posts", "https://arbeitnow.com/jobs/1")).toBe("Big Co");
  });
  it("strips a leading registration id", () => {
    expect(normaliseEmployerName("200510503Z Thermo Fisher Scientific Pte. Ltd.")).toBe("Thermo Fisher Scientific Pte. Ltd.");
  });
  it("leaves ordinary names alone and never returns empty", () => {
    expect(normaliseEmployerName("Spotify")).toBe("Spotify");
    expect(normaliseEmployerName("3M Company")).toBe("3M Company");
    expect(normaliseEmployerName("_Managed_Posts", null)).toBe("_Managed_Posts");
    expect(normaliseEmployerName("200510503Z")).toBe("200510503Z");
  });
  it("keeps a digit-led brand name and skips routing segments on ATS hosts", () => {
    expect(normaliseEmployerName("1Password Inc")).toBe("1Password Inc");
    expect(normaliseEmployerName("Acme_Managed_Posts", "https://apply.workable.com/j/FB4C6D1E7A")).toBe("Acme");
    expect(normaliseEmployerName("Acme_Managed_Posts", "https://boards.greenhouse.io/embed/job_app?for=x")).toBe("Acme");
  });
});
