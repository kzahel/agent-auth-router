import { describe, expect, it } from "vitest";
import { QUOTA_STALE_MS, quotaLabel, sortQuotaWindows } from "./quota.ts";

const w = (bucket: string, windowMinutes: number | null) => ({ bucket, windowMinutes });
const labels = (windows: { bucket: string; windowMinutes: number | null }[]) => sortQuotaWindows(windows).map(quotaLabel);

describe("sortQuotaWindows", () => {
  it("puts Antigravity's 5h first, then 7d, then 3p 7d", () => {
    expect(labels([w("3p-weekly", 10_080), w("gemini-weekly", 10_080), w("gemini-5h", 300)])).toEqual(["5h", "7d", "3p 7d"]);
    expect(sortQuotaWindows([w("3p-5h", 300), w("gemini-weekly", 10_080), w("gemini-5h", 300), w("gemini-argon-weekly", 10_080)]).map(x => x.bucket))
      .toEqual(["gemini-5h", "3p-5h", "gemini-weekly", "gemini-argon-weekly"]);
  });

  it("puts Claude's 5h first, then 7d all before model-scoped weeklies", () => {
    expect(labels([w("seven_day_fable", 10_080), w("seven_day_opus", 10_080), w("seven_day", 10_080), w("five_hour", 300)]))
      .toEqual(["5h", "7d all", "7d Fable", "7d opus"]);
  });

  it("orders Codex windows by length, whatever their names", () => {
    expect(labels([w("codex:secondary", 10_080), w("codex:primary", 300)])).toEqual(["5h", "7d"]);
    expect(sortQuotaWindows([w("codex:primary", 10_080), w("codex:secondary", 300)]).map(x => x.bucket)).toEqual(["codex:secondary", "codex:primary"]);
  });

  it("puts windows of unknown length last, account-wide first, and does not change its input", () => {
    const input = [w("zeta", null), w("alpha", null), w("seven_day", 10_080), { bucket: "five_hour" }];
    expect(sortQuotaWindows(input).map(x => x.bucket)).toEqual(["seven_day", "five_hour", "alpha", "zeta"]);
    expect(input[0]!.bucket).toBe("zeta");
  });

  it("treats readings older than two minutes as stale, as the router does", () => {
    expect(QUOTA_STALE_MS).toBe(2 * 60_000);
  });
});
