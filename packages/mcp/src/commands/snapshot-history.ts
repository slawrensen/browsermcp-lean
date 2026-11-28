/**
 * Opt-in snapshot deltas. Baselines are session-owned, bounded and only committed
 * after the engine includes the entire observation in its response. No page data
 * is written to disk. A caller that lost a baseline must request --full.
 */
import type { Page } from "playwright-core";

import { cap, truncate } from "@/commands/output";

export const SNAPSHOT_HISTORY_LIMITS = {
  views: 16,
  characters: 300_000,
  ageMs: 5 * 60_000,
} as const;

const documents = new WeakMap<Page, { id: number; generation: number }>();
let nextPage = 0;

/**
 * A URL alone cannot identify a document. Watch every frame: iframe navigation
 * can replace refs even when the main URL and its short refs stay the same.
 * Weak ownership and handlers holding only this small state avoid retaining
 * sessions or their snapshot text after disconnect.
 */
export function snapshotDocument(page: Page): string {
  let state = documents.get(page);
  if (!state) {
    state = { id: ++nextPage, generation: 0 };
    documents.set(page, state);
    const current = state;
    const invalidate = () => current.generation++;
    page.on("framenavigated", invalidate);
    page.on("framedetached", invalidate);
    page.on("close", invalidate);
  }
  return JSON.stringify([state.id, state.generation, page.url()]);
}

type Baseline = { text: string; revision: number; at: number };

export type SnapshotObservation = {
  /** Page identity, document generation and URL, captured before the read. */
  document: string;
  /** Normalized target, interactive mode, depth and read cap. */
  view: string;
  text: string;
  max: number;
  full?: boolean;
};

export type PreparedSnapshot = {
  text: string;
  /** Call only when every character was included in the response. */
  delivered?: () => void;
};

export class SnapshotHistory {
  private entries = new Map<string, Baseline>();
  private revision = 0;

  constructor(private readonly now = Date.now) {}

  clear() {
    this.entries.clear();
  }

  prepare(observation: SnapshotObservation): PreparedSnapshot {
    const { document, view, text, max, full } = observation;
    const key = JSON.stringify([document, view, max]);
    this.expire();
    const partial = (): PreparedSnapshot => {
      const header = "[snapshot mode=partial baseline=none]\n";
      const hint =
        "\nDelta unavailable for a cut snapshot; narrow the view or raise --max.";
      const room = max - header.length - hint.length;
      return {
        text:
          room > 0
            ? `${header}${cap(text, room)}${hint}`
            : truncate("… snapshot cut; no baseline; raise --max", max),
        delivered: () => {
          this.entries.delete(key);
        },
      };
    };
    if (text.length > max) return partial();
    const previous = full ? undefined : this.entries.get(key);
    const lines = text.split("\n");
    const unchanged = previous?.text === text;
    const revision = unchanged ? previous.revision : ++this.revision;
    const header = (mode: string, base?: number) =>
      `[snapshot mode=${mode} revision=${revision}${base === undefined ? "" : ` base=${base}`} lines=${lines.length}]`;
    const fullText = `${header("full")}\n${text}`;
    let output = fullText;
    if (unchanged) {
      output = header("unchanged");
    } else if (previous) {
      // One exact line splice is linear-time, easy to reconstruct, and needs no
      // dependency or quadratic diff. Scattered changes may fall back to full.
      const before = previous.text.split("\n");
      let start = 0;
      while (
        start < before.length &&
        start < lines.length &&
        before[start] === lines[start]
      )
        start++;
      let suffix = 0;
      while (
        suffix < before.length - start &&
        suffix < lines.length - start &&
        before[before.length - suffix - 1] === lines[lines.length - suffix - 1]
      )
        suffix++;
      const replacement = lines.slice(start, lines.length - suffix);
      const delta = [
        header("delta", previous.revision),
        `@@ start=${start + 1} delete=${before.length - start - suffix} insert=${replacement.length} @@`,
        ...replacement.map((line) => `+ ${line}`),
      ].join("\n");
      if (delta.length < fullText.length) output = delta;
    }
    // The envelope is part of --max too. A partial baseline cannot be applied
    // reliably, even when the body alone would have fitted the read limit.
    if (output.length > max) return partial();
    return {
      text: output,
      delivered: () => {
        this.entries.delete(key);
        this.entries.set(key, { text, revision, at: this.now() });
        this.trim();
      },
    };
  }

  private expire() {
    const cutoff = this.now() - SNAPSHOT_HISTORY_LIMITS.ageMs;
    for (const [key, value] of this.entries) {
      if (value.at <= cutoff) this.entries.delete(key);
    }
  }

  private trim() {
    let characters = 0;
    for (const [key, value] of this.entries)
      characters += key.length + value.text.length;
    while (
      this.entries.size > SNAPSHOT_HISTORY_LIMITS.views ||
      characters > SNAPSHOT_HISTORY_LIMITS.characters
    ) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      characters -= oldest[0].length + oldest[1].text.length;
      this.entries.delete(oldest[0]);
    }
  }
}
