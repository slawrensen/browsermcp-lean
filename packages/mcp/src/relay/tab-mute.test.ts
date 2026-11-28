/** Validate the native operation's relay boundary without a browser or sockets. */
import { describe, expect, it, vi } from "vitest";

import { RelayBackend } from "@/relay/backend";

function fixture(capabilities: string[] = ["tabMute"]) {
  const request = vi.fn(
    async (
      _method: string,
      args: { tabId: number; muted: boolean },
    ): Promise<unknown> => ({ muted: args.muted }),
  );
  const usableTab = vi.fn(async (_publicId: number) => ({
    tabId: 7,
    connection: { hello: { capabilities }, request },
  }));
  // The production usableTab method owns pairing/Stop/browser selection. This
  // fixture isolates translation, capability negotiation and result validation.
  const backend = { usableTab } as unknown as RelayBackend;
  const setMuted = (tabId: number, muted: boolean) =>
    RelayBackend.prototype.setTabMuted.call(backend, tabId, muted);
  return { request, usableTab, setMuted };
}

describe("native mute relay boundary", () => {
  it("maps public IDs to the target profile's native ID and sends an explicit state", async () => {
    const f = fixture();
    expect(await f.setMuted(123_456, true)).toBe(true);
    expect(await f.setMuted(123_456, true)).toBe(true);
    expect(await f.setMuted(123_456, false)).toBe(false);
    expect(f.usableTab).toHaveBeenCalledWith(123_456);
    expect(f.request.mock.calls).toEqual([
      ["setTabMuted", { tabId: 7, muted: true }],
      ["setTabMuted", { tabId: 7, muted: true }],
      ["setTabMuted", { tabId: 7, muted: false }],
    ]);
  });

  it("requires the capability before dispatching to an older extension", async () => {
    const f = fixture([]);
    await expect(f.setMuted(1, true)).rejects.toThrow(
      "Update or reload the extension",
    );
    expect(f.request).not.toHaveBeenCalled();
  });

  it("makes a misadvertised unsupported request actionable without retry", async () => {
    const f = fixture();
    f.request.mockRejectedValueOnce(new Error("Unknown request: setTabMuted"));
    await expect(f.setMuted(1, true)).rejects.toThrow(
      "updated Browser MCP Lean extension",
    );
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, {}, { muted: "true" }, { muted: false }, false])(
    "rejects malformed or unconfirmed state %j",
    async (reply) => {
      const f = fixture();
      f.request.mockResolvedValueOnce(reply);
      await expect(f.setMuted(1, true)).rejects.toThrow("state is uncertain");
      expect(f.request).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    "The user paused Browser MCP",
    "Click Allow to pair",
    "Browser disconnected",
    "There is no tab 1",
  ])("preserves availability failure: %s", async (message) => {
    const f = fixture();
    f.usableTab.mockRejectedValueOnce(new Error(message));
    await expect(f.setMuted(1, true)).rejects.toThrow(message);
    expect(f.request).not.toHaveBeenCalled();
  });

  it("propagates native API errors and rejects non-booleans without retry", async () => {
    const f = fixture();
    f.request.mockRejectedValueOnce(new Error("Tab is no longer available"));
    await expect(f.setMuted(1, true)).rejects.toThrow(
      "Tab is no longer available",
    );
    await expect(f.setMuted(1, "true" as unknown as boolean)).rejects.toThrow(
      "must be a boolean",
    );
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.usableTab).toHaveBeenCalledTimes(1);
  });
});
