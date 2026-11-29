import { describe, expect, it } from "vitest";

import { applyPolicy, benchmarkTool } from "./policy";

const origin = "http://127.0.0.1:34781";

describe("agent benchmark observation policy", () => {
  it("changes only snapshot delivery and preserves explicit refresh accounting", () => {
    const commands = `goto ${origin}/form\nfill getByLabel('Name') "--delta --full"\nsnapshot --delta --full`;
    const full = applyPolicy(commands, "full", origin);
    const delta = applyPolicy(commands, "delta", origin);
    expect(full.commands).toBe(
      `goto ${origin}/form\nfill getByLabel('Name') "--delta --full"\nsnapshot --max all`,
    );
    expect(delta.commands).toBe(
      `goto ${origin}/form\nfill getByLabel('Name') "--delta --full"\nsnapshot --full --max all --delta`,
    );
    expect(full.recoveryCalls).toBe(1);
    expect(delta.recoveryCalls).toBe(1);
  });

  it("preserves quoted names, scoped views and explicit caps", () => {
    const result = applyPolicy(
      `snapshot getByRole('region', { name: '--delta' }) -i --depth 4 --max 900\nsnapshot "--full"`,
      "delta",
      origin,
      6000,
    );
    expect(result.commands).toBe(
      `snapshot getByRole('region', { name: '--delta' }) -i --depth 4 --max 900 --delta\nsnapshot "--full" --max 6000 --delta`,
    );
    expect(result.recoveryCalls).toBe(0);
    expect(result.snapshots).toBe(2);
  });

  it.each([
    "eval '() => fetch(\"/submit\")'",
    "request GET /state",
    "cdp Runtime.evaluate {}",
    "screenshot --path /tmp/x",
    "tab mute",
    "goto javascript:alert(1)",
    "goto data:text/html,test",
    "goto file:///tmp/x",
    "goto https://example.com",
    "tab new http://127.0.0.1:34782/form",
  ])("rejects non-UI or off-origin actions before dispatch: %s", (command) => {
    expect(() =>
      applyPolicy(`click e1\n${command}`, "delta", origin),
    ).toThrow();
  });

  it("advertises the same tool contract to either arm without excluded tools", () => {
    expect(benchmarkTool().name).toBe("browser");
    expect(benchmarkTool().description).not.toMatch(
      /^eval |^screenshot |tab mute/m,
    );
    expect(benchmarkTool().inputSchema.required).toEqual(["commands"]);
  });
});
