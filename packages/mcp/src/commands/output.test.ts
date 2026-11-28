import { describe, expect, it } from "vitest";

import {
  cap,
  capTail,
  READ_CAP,
  READ_CAP_MAX,
  readCap,
  safePrefix,
  truncate,
} from "@/commands/output";

describe("readCap", () => {
  it("takes a number, all, or nothing", () => {
    expect(readCap(undefined)).toBe(READ_CAP);
    expect(readCap("2000")).toBe(2000);
    expect(readCap("all")).toBe(READ_CAP_MAX);
    expect(readCap(String(READ_CAP_MAX * 2))).toBe(READ_CAP_MAX);
    expect(() => readCap("lots")).toThrow("--max takes a number");
  });
});

describe("cap", () => {
  const lines = (n: number) => "x".repeat(99).concat("\n").repeat(n);

  it("offers --max all when it would read everything", () => {
    expect(cap(lines(200), READ_CAP, "narrow it")).toMatch(
      /… cut at \d+ of 20000 characters: --max all reads all of it, or narrow it$/,
    );
  });

  it("says --max all reads only the first part of a bigger text", () => {
    expect(cap(lines(1000), READ_CAP, "narrow it")).toContain(
      `--max all reads the first ${READ_CAP_MAX}, or narrow it`,
    );
  });

  it("only says how to narrow it at the ceiling", () => {
    expect(cap(lines(1000), READ_CAP_MAX, "narrow it")).toMatch(
      /characters: narrow it$/,
    );
  });

  it("includes truncation notices in the requested limit", () => {
    const text = "🧭 café 数据\n".repeat(1000);
    for (const max of [1, 2, 8, 32, 127, 300, READ_CAP]) {
      for (const result of [
        cap(text, max),
        capTail(text, max),
        truncate(text, max),
      ]) {
        expect(result.length).toBeLessThanOrEqual(max);
        expect(result).not.toMatch(/[\uD800-\uDFFF]/u);
        expect(result).toContain("…");
      }
    }
  });

  it("does not split supplementary Unicode at either boundary", () => {
    expect(safePrefix("a🧭b", 2)).toBe("a");
    expect(safePrefix("a🧭b", 3)).toBe("a🧭");
    const text = "🧭".repeat(1000);
    for (let max = 80; max < 120; max++) {
      expect(cap(text, max)).not.toMatch(/[\uD800-\uDFFF]/u);
      expect(capTail(text, max)).not.toMatch(/[\uD800-\uDFFF]/u);
    }
  });

  it("keeps the newest tail even when a log has no newlines", () => {
    const text = "old".repeat(1000) + "newest 🧭";
    expect(capTail(text, 150)).toContain("newest 🧭");
    expect(capTail(text, 150).length).toBeLessThanOrEqual(150);
  });
});
