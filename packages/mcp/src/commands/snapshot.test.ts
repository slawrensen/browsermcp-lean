import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import {
  type AriaNode,
  find,
  findByRef,
  fullRef,
  interactiveOnly,
  render,
  takeSnapshot,
} from "@/commands/snapshot";

function snapshotPage(nodes: unknown[]): Page {
  return {
    ariaSnapshotJSON: vi.fn().mockResolvedValue(nodes),
  } as unknown as Page;
}

describe("Playwright text children", () => {
  it("renders nested strings as text, preserving non-BMP and combining characters", async () => {
    const page = snapshotPage([
      {
        role: "main",
        ref: "f2e1",
        children: [
          {
            role: "paragraph",
            ref: "f2e2",
            children: ["Delete 🧑‍💻 cafe\u0301"],
          },
          { role: "text", text: "Already normalized" },
          "",
        ],
      },
    ]);
    const nodes = await takeSnapshot(page);
    expect(render(nodes)).toBe(`- main [ref=e1]:
  - paragraph [ref=e2]:
    - text: Delete 🧑‍💻 cafe\u0301
  - text: Already normalized
  - text: `);
    expect(fullRef(page, "e2")).toBe("f2e2");
    expect(findByRef(nodes, "e2")?.role).toBe("paragraph");
  });

  it("finds string children under their parent and retains iframe refs", async () => {
    const page = snapshotPage([
      {
        role: "main",
        ref: "f2e1",
        children: [
          {
            role: "paragraph",
            ref: "f3e2",
            children: ["Delete 🧑‍💻", { role: "text", text: "account" }],
          },
        ],
      },
    ]);
    const nodes = await takeSnapshot(page);
    expect(find(nodes, "DELETE")).toEqual([
      "main > paragraph [ref=f3e2]: Delete 🧑‍💻 account",
    ]);
    expect(find(nodes, "🧑‍💻")).toEqual(find(nodes, "delete"));
    expect(fullRef(page, "f3e2")).toBe("f3e2");
    expect(findByRef(nodes, "f3e2")?.children).toEqual([
      { role: "text", text: "Delete 🧑‍💻" },
      { role: "text", text: "account" },
    ]);
  });

  it("filters normalized text without dropping interactive elements", async () => {
    const nodes = await takeSnapshot(
      snapshotPage([
        {
          role: "generic",
          ref: "f2e1",
          children: [
            "Introductory text",
            { role: "paragraph", children: ["More text"] },
            { role: "heading", name: "Actions", level: 2, ref: "f2e2" },
            {
              role: "button",
              name: "Delete 🧑‍💻",
              ref: "f2e3",
              children: ["Delete 🧑‍💻"],
            },
          ],
        },
      ]),
    );
    expect(render(interactiveOnly(nodes)))
      .toBe(`- heading "Actions" [level=2] [ref=e2]
- button "Delete 🧑‍💻" [ref=e3]`);
  });
});

const tree: AriaNode[] = [
  {
    role: "generic",
    ref: "e1",
    children: [
      { role: "heading", name: "Shop", level: 1, ref: "e2" },
      { role: "paragraph", ref: "e3", text: "Welcome to the shop" },
      {
        role: "navigation",
        name: "Main",
        ref: "e4",
        children: [
          {
            role: "link",
            name: "Home",
            url: "/",
            ref: "e5",
            cursor: "pointer",
          },
          {
            role: "link",
            name: "New arrivals",
            url: "/new",
            ref: "e6",
            cursor: "pointer",
          },
        ],
      },
      {
        role: "generic",
        ref: "e7",
        children: [
          { role: "text", text: "Subscribe to news" },
          { role: "textbox", name: "Email", ref: "e8" },
          { role: "checkbox", name: "Agree", checked: true, ref: "e9" },
        ],
      },
    ],
  },
];

describe("render", () => {
  it("renders Playwright's line format", () => {
    expect(render(tree)).toBe(`- generic [ref=e1]:
  - heading "Shop" [level=1] [ref=e2]
  - paragraph [ref=e3]: Welcome to the shop
  - navigation "Main" [ref=e4]:
    - link "Home" [url=/] [ref=e5]
    - link "New arrivals" [url=/new] [ref=e6]
  - generic [ref=e7]:
    - text: Subscribe to news
    - textbox "Email" [ref=e8]
    - checkbox "Agree" [checked] [ref=e9]`);
  });

  it("cuts at a depth, marking cut nodes", () => {
    expect(render(tree, 2)).toBe(`- generic [ref=e1]:
  - heading "Shop" [level=1] [ref=e2]
  - paragraph [ref=e3]: Welcome to the shop
  - navigation "Main" [ref=e4] …
  - generic [ref=e7] …`);
  });
});

describe("interactiveOnly", () => {
  it("keeps interactive elements, headings and named landmarks, dropping wrappers and text", () => {
    expect(render(interactiveOnly(tree)))
      .toBe(`- heading "Shop" [level=1] [ref=e2]
- navigation "Main" [ref=e4]:
  - link "Home" [url=/] [ref=e5]
  - link "New arrivals" [url=/new] [ref=e6]
- textbox "Email" [ref=e8]
- checkbox "Agree" [checked] [ref=e9]`);
  });
});

describe("find", () => {
  it("prints matching lines with their named ancestors", () => {
    expect(find(tree, "ARRIVALS")).toEqual([
      'navigation "Main" > link "New arrivals" [url=/new] [ref=e6]',
    ]);
    expect(find(tree, "subscribe")).toEqual([
      "generic [ref=e7]: Subscribe to news",
    ]);
    expect(find(tree, "nothing")).toEqual([]);
  });
});
