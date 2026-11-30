import { describe, expect, it } from "vitest";
import { normaliseEmployerName } from "../../../src/tools/jobhunt/employer-name.js";

describe("normaliseEmployerName", () => {
  it("takes the employer from the prefix before _Managed_Posts, whatever the URL host", () => {
    expect(normaliseEmployerName("Canonical_Managed_Posts", "https://canonical.com/careers/123")).toBe("Canonical");
    expect(normaliseEmployerName("canonical_managed_posts", "https://www.canonical.com/x")).toBe("Canonical");
    expect(normaliseEmployerName("Canonical_Managed_Posts", null)).toBe("Canonical");
    expect(normaliseEmployerName("Big_Co_Managed_Posts", "https://arbeitnow.com/jobs/1")).toBe("Big Co");
    expect(normaliseEmployerName("Canonical_Managed_Posts", "https://www.linkedin.com/jobs/view/1")).toBe("Canonical");
    expect(normaliseEmployerName("Canonical_Managed_Posts", "https://acme.wd3.myworkdayjobs.com/x")).toBe("Canonical");
  });
  it("falls back to the apply URL when the placeholder has no prefix", () => {
    expect(normaliseEmployerName("_Managed_Posts", "https://canonical.com/careers/123")).toBe("Canonical");
    expect(normaliseEmployerName("_Managed_Posts", "https://boards.greenhouse.io/canonical/jobs/1")).toBe("Canonical");
    expect(normaliseEmployerName("_Managed_Posts", "https://jobs.lever.co/some-co/abc")).toBe("Some Co");
    expect(normaliseEmployerName("_Managed_Posts", "https://jobs.ashbyhq.com/acme/1")).toBe("Acme");
    expect(normaliseEmployerName("_Managed_Posts", "https://apply.workable.com/j/FB4C6D1E7A")).toBe("_Managed_Posts");
  });
  it("never names a bare placeholder after a job board or generic ATS host (T-20)", () => {
    for (const url of [
      "https://www.linkedin.com/jobs/view/123",
      "https://nl.indeed.com/viewjob?jk=1",
      "https://www.glassdoor.co.uk/job-listing/x",
      "https://acme.wd3.myworkdayjobs.com/en-US/External/job/1",
      "https://jobs.smartrecruiters.com/AcmeCorp/1",
      "https://acme.bamboohr.com/careers/1",
      "https://www.jobs.ch/en/vacancies/detail/1",
      "https://jobs.nl/vacature/1",
    ]) {
      expect(normaliseEmployerName("_Managed_Posts", url), url).toBe("_Managed_Posts");
    }
    expect(normaliseEmployerName("_Managed_Posts", "https://jobs.acme.com/1")).toBe("Acme");
  });
  it("strips a leading registration id", () => {
    expect(normaliseEmployerName("200510503Z Thermo Fisher Scientific Pte. Ltd.")).toBe("Thermo Fisher Scientific Pte. Ltd.");
    expect(normaliseEmployerName("200510503Z Canonical_Managed_Posts")).toBe("Canonical");
  });
  it("leaves ordinary names alone and never returns empty", () => {
    expect(normaliseEmployerName("Spotify")).toBe("Spotify");
    expect(normaliseEmployerName("3M Company")).toBe("3M Company");
    expect(normaliseEmployerName("_Managed_Posts", null)).toBe("_Managed_Posts");
    expect(normaliseEmployerName("200510503Z")).toBe("200510503Z");
  });
  it("keeps a digit-led brand name and skips routing segments on ATS hosts", () => {
    expect(normaliseEmployerName("1Password Inc")).toBe("1Password Inc");
    expect(normaliseEmployerName("10000000 Inc")).toBe("10000000 Inc");
    expect(normaliseEmployerName("_Managed_Posts", "https://boards.greenhouse.io/embed/job_app?for=x")).toBe("_Managed_Posts");
  });
});
