import { describe, expect, it } from "vitest";
import { getAdapter } from "../../../src/tools/jobhunt/adapters/index.js";

describe("adapter employerName (T-79)", () => {
  const name = (ats: string, payload: unknown) => getAdapter(ats as never)?.employerName?.(payload);
  it("reads the employer from each ATS payload that carries it", () => {
    expect(name("workable", { name: "Velsera", jobs: [] })).toBe("Velsera");
    expect(name("smartrecruiters", { content: [{ company: { name: "Acme" } }] })).toBe("Acme");
    expect(name("recruitee", { offers: [{ company_name: "Acme BV" }] })).toBe("Acme BV");
    expect(name("greenhouse", { jobs: [{ company_name: "Acme" }] })).toBe("Acme");
  });
  it("is null when the payload names none, and absent for lever/ashby", () => {
    expect(name("workable", { jobs: [] })).toBeNull();
    expect(name("smartrecruiters", { content: [] })).toBeNull();
    expect(name("lever", [])).toBeUndefined();
    expect(name("ashby", {})).toBeUndefined();
  });
});
