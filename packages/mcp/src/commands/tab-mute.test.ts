/** Real command-engine policy/locking tests; native audio is covered by extension smoke. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCommandEngine } from "@/commands/engine";
import type { TabState } from "@/commands/tab-state";
import type { BackendTab, BrowserBackend, CommandEngine } from "@/contracts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((close) => close()));

function fixture() {
  const tabs = new Map<number, BackendTab>(
    [1, 2, 3].map((id) => [
      id,
      {
        tabId: id,
        windowId: 1,
        url: `https://example.test/${id}`,
        title: `Tab ${id}`,
        active: id === 1,
        pinned: false,
        attached: false,
        muted: false,
        browser: "b1",
      },
    ]),
  );
  let unavailable: string | null = null;
  let paused = false;
  const unexpected = vi.fn(async (): Promise<never> => {
    throw new Error("Unexpected page/focus access");
  });
  const setter = vi.fn(async (id: number, muted: boolean) => {
    tabs.get(id)!.muted = muted;
    return muted;
  });
  const group = vi.fn(async (id: number, app: { id: string } | null) => {
    tabs.get(id)!.appId = app?.id;
  });
  const backend: BrowserBackend = {
    connected: true,
    get paused() {
      return paused;
    },
    unavailableReason: () => unavailable,
    browsers: () => [],
    tabs: () => [...tabs.values()],
    findTab: async (id) => tabs.get(id),
    tabClosed: (id) => !tabs.has(id),
    createTab: unexpected,
    closeTab: unexpected,
    activateTab: unexpected,
    groupTab: group,
    noteActivity: () => {},
    setTabMuted: setter,
    page: unexpected,
    cdpSession: unexpected,
    release: unexpected,
    isClaimed: () => false,
    on: () => () => {},
  };
  const engine = createCommandEngine({ backend });
  cleanups.push(() =>
    (engine as CommandEngine & { dispose(): void }).dispose(),
  );
  let next = 0;
  function session(app = "test-app") {
    const id = `mute-${++next}`;
    engine.openSession({
      id,
      app: { id: app, name: app },
      capabilities: [],
      io: { readFile: unexpected, writeFile: unexpected },
    });
    return id;
  }
  async function run(id: string, commands: string) {
    const result = await engine.callTool(id, "browser", { commands });
    return {
      text: result.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n"),
      isError: !!result.isError,
    };
  }
  return {
    engine,
    tabs,
    setter,
    group,
    unexpected,
    session,
    run,
    pause: () => {
      paused = true;
    },
    unpair: () => {
      unavailable = "Click Allow to pair this browser";
    },
  };
}

describe("native tab mute commands", () => {
  it("requires a current tab when no ID is supplied", async () => {
    const f = fixture();
    const result = await f.run(f.session(), "tab mute");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("no current tab");
    expect(f.setter).not.toHaveBeenCalled();
    expect(f.unexpected).not.toHaveBeenCalled();
  });

  it("sets current-tab state idempotently, reports it briefly, and marks tab list", async () => {
    const f = fixture();
    const s = f.session();
    await f.run(s, "tab select 1");
    expect(await f.run(s, "tab mute\ntab mute")).toEqual({
      text: "✓ tab mute — tab 1 muted\n✓ tab mute — tab 1 muted",
      isError: false,
    });
    expect(f.setter.mock.calls).toEqual([
      [1, true],
      [1, true],
    ]);
    expect((await f.run(s, "tab list")).text).toMatch(
      /\* 1 .*\(yours, active, muted\)/,
    );
    const result = await f.run(s, "tab unmute");
    expect(result.text).toBe("✓ tab unmute — tab 1 unmuted");
    expect(f.tabs.get(1)?.muted).toBe(false);
    expect(f.unexpected).not.toHaveBeenCalled();
  });

  it("explicit IDs leave selection, ownership, focus and attachment unchanged", async () => {
    const f = fixture();
    const s = f.session();
    await f.run(s, "tab select 1");
    f.group.mockClear();
    const result = await f.run(s, "tab mute 2");
    expect(result.text).toBe("✓ tab mute 2 — tab 2 muted");
    expect((await f.run(s, "tab list")).text).toMatch(/^✓ tab list\n\* 1 /);
    expect(f.tabs.get(2)).toMatchObject({
      muted: true,
      active: false,
      attached: false,
    });
    expect(f.tabs.get(2)?.appId).toBeUndefined();
    expect(f.group).not.toHaveBeenCalled();
    expect(f.unexpected).not.toHaveBeenCalled();
    const noCurrent = f.session();
    expect((await f.run(noCurrent, "tab unmute 2")).isError).toBe(false);
    expect((await f.run(noCurrent, "tab mute")).text).toContain(
      "no current tab",
    );
  });

  it.each(["0", "-1", "1.5", "NaN", "Infinity", "9007199254740992", "missing"])(
    "rejects invalid ID %s without native mutation",
    async (id) => {
      const f = fixture();
      expect((await f.run(f.session(), `tab mute ${id}`)).isError).toBe(true);
      expect(f.setter).not.toHaveBeenCalled();
    },
  );

  it("rejects missing IDs and another app's tab until explicitly adopted", async () => {
    const f = fixture();
    const s = f.session();
    f.tabs.get(3)!.appId = "another-app";
    expect((await f.run(s, "tab mute 999")).text).toContain("no tab 999");
    expect((await f.run(s, "tab mute 3")).text).toContain("tab select 3");
    expect(f.setter).not.toHaveBeenCalled();
    expect((await f.run(s, "tab select 3\ntab mute")).isError).toBe(false);
    expect(f.setter).toHaveBeenCalledExactlyOnceWith(3, true);
  });

  it("requires fresh adoption after reassignment, including pinned tabs", async () => {
    const f = fixture();
    const s = f.session();
    await f.run(s, "tab select 1");
    f.tabs.get(1)!.appId = "another-app";
    f.tabs.get(1)!.pinned = true;
    expect((await f.run(s, "tab mute")).text).toContain("tab select 1");
    expect(f.setter).not.toHaveBeenCalled();
    expect((await f.run(s, "tab select 1\ntab mute")).isError).toBe(false);
    expect(f.tabs.get(1)).toMatchObject({
      appId: "test-app",
      pinned: true,
      muted: true,
    });
  });

  it.each(["pause", "unpair"] as const)(
    "honors %s before mutation",
    async (action) => {
      const f = fixture();
      f[action]();
      expect((await f.run(f.session(), "tab mute 2")).isError).toBe(true);
      expect(f.setter).not.toHaveBeenCalled();
    },
  );

  it("propagates native failure and uncertain state without retrying or running later steps", async () => {
    const f = fixture();
    const s = f.session();
    f.setter.mockRejectedValueOnce(new Error("Native audio API failed"));
    const failure = await f.run(s, "tab mute 2\ntab unmute 2");
    expect(failure.isError).toBe(true);
    expect(failure.text).toContain("Native audio API failed");
    expect(failure.text).toContain("Step 2 not run");
    expect(f.setter).toHaveBeenCalledTimes(1);
    f.setter.mockResolvedValueOnce(false);
    expect((await f.run(s, "tab mute 2")).text).toContain("state is uncertain");
    expect(f.setter).toHaveBeenCalledTimes(2);
  });

  it("does not inspect or finish another current tab's dialog/abandoned work", async () => {
    const f = fixture();
    const s = f.session();
    await f.run(s, "tab select 1");
    const touched = vi.fn(() => {
      throw new Error("Unrelated page was touched");
    });
    const state = {
      tabId: 1,
      cdp: null,
      lastUsed: 0,
      page: { title: touched, isClosed: touched },
      finishAbandoned: touched,
    };
    Object.defineProperties(state, {
      abandoned: { get: touched },
      dialog: { get: touched },
      unreportedOpens: { get: touched },
    });
    const states = (f.engine as unknown as { states: Map<number, TabState> })
      .states;
    states.set(1, state as unknown as TabState);
    expect((await f.run(s, "tab mute 2")).isError).toBe(false);
    expect(touched).not.toHaveBeenCalled();
    expect(state.lastUsed).toBe(0);
    states.delete(1);
  });

  it("locks the explicit target against that tab's current-session work", async () => {
    const f = fixture();
    const a = f.session();
    const b = f.session();
    await f.run(a, "tab select 1");
    await f.run(b, "tab select 2");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.setter.mockImplementationOnce(async (_id, muted) => {
      await gate;
      return muted;
    });
    const first = f.run(a, "tab mute 2");
    await vi.waitFor(() => expect(f.setter).toHaveBeenCalledTimes(1));
    const second = f.run(b, "tab unmute");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.setter).toHaveBeenCalledTimes(1);
    release();
    expect(
      (await Promise.all([first, second])).every((result) => !result.isError),
    ).toBe(true);
    expect(f.setter.mock.calls).toEqual([
      [2, true],
      [2, false],
    ]);
  });

  it("does not deadlock opposite explicit targets or wait on an unrelated current-tab lock", async () => {
    const f = fixture();
    const a = f.session();
    const b = f.session();
    await f.run(a, "tab select 1");
    await f.run(b, "tab select 2");
    const results = await Promise.all([
      f.run(a, "tab mute 2"),
      f.run(b, "tab mute 1"),
    ]);
    expect(results.every((result) => !result.isError)).toBe(true);
    expect(f.setter.mock.calls).toHaveLength(2);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.setter.mockImplementationOnce(async (_id, muted) => {
      await gate;
      return muted;
    });
    const blocker = f.run(b, "tab unmute 1");
    await vi.waitFor(() => expect(f.setter).toHaveBeenCalledTimes(3));
    try {
      expect((await f.run(a, "tab unmute 2")).isError).toBe(false);
    } finally {
      release();
    }
    await blocker;
  });
});
