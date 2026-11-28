/** Output limits and the errors written for the model */

/** Default cap per read command */
export const READ_CAP = 6_000;
/** `--max` can raise a read's cap up to this (`--max all`), a little under the response's cap so one such read fits whole with its status lines */
export const READ_CAP_MAX = 75_000;
/** Cap for a whole response. Claude Code refuses MCP results over 25K tokens, and snapshots run about 3 characters per token */
export const RESPONSE_CAP = 80_000;
/** Images per response (screenshots); more are left out with a note */
export const MAX_IMAGES = 3;

/** An error whose message is meant for the model as is */
export class StepError extends Error {}

/** The cap for a read: `--max N`, at most `READ_CAP_MAX`, which `--max all` asks for */
export function readCap(flag: string | true | undefined): number {
  if (flag === undefined || flag === true) return READ_CAP;
  if (flag === "all") return READ_CAP_MAX;
  const value = Number(flag);
  if (!Number.isInteger(value) || value <= 0) {
    throw new StepError(
      `--max takes a number of characters or all, e.g. --max 2000`,
    );
  }
  return Math.min(value, READ_CAP_MAX);
}

/**
 * Cuts text to `max` characters at a line break when there's one nearby, and says how to read all of it or narrow it
 */
export function cap(
  text: string,
  max: number,
  hint = 'narrow it with `find "<text>"`, a target (`snapshot <target>`), `--depth N` or `-i`',
): string {
  if (text.length <= max) return text;
  const all =
    max >= READ_CAP_MAX
      ? ""
      : text.length <= READ_CAP_MAX
        ? "--max all reads all of it, or "
        : `--max all reads the first ${READ_CAP_MAX}, or `;
  // The notice is part of the limit, not extra output outside it. Reserve with
  // the largest possible cut value so the actual notice can only be shorter.
  const notice = (cut: number) =>
    `\n… cut at ${cut} of ${text.length} characters: ${all}${hint}`;
  const room = max - notice(max).length;
  if (room <= 0) return truncate(`… output cut; narrow it or raise --max`, max);
  let cut = text.lastIndexOf("\n", room);
  if (cut < room * 0.8) cut = room;
  const prefix = safePrefix(text, cut);
  return prefix + notice(prefix.length);
}

/** Keeps the end of a log (the newest entries) when it's over `max` */
export function capTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const notice = (start: number) =>
    `… ${start} earlier characters cut; add --filter or raise --max\n`;
  const room = max - notice(text.length).length;
  if (room <= 0) return truncate(`… earlier output cut; raise --max`, max);
  let start = text.length - room;
  const line = text.indexOf("\n", start);
  if (line >= 0 && line < text.length - 1) start = line + 1;
  // Never begin in the middle of a supplementary Unicode code point.
  if (
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  )
    start++;
  return notice(start) + text.slice(start);
}

/** A prefix bounded in UTF-16 units, without splitting a surrogate pair. */
export function safePrefix(text: string, max: number): string {
  let end = Math.max(0, Math.min(text.length, Math.floor(max)));
  if (
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  )
    end--;
  return text.slice(0, end);
}

/** A strict, Unicode-safe bound for status lines, errors and tiny budgets. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return max > 0 ? `${safePrefix(text, max - 1)}…` : "";
}

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number) {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Turns a Playwright error into one line for the model, without its call log */
export function errorMessage(error: unknown): string {
  if (error instanceof StepError) return error.message;
  const raw = error instanceof Error ? error.message : String(error);
  let message = raw.split("\n")[0];
  message = message.replace(
    /^(page|locator|frame|elementHandle|keyboard|mouse|browserContext|cdpSession)\.\w+: /,
    "",
  );
  message = message.replace(/^Error: /, "");
  if (isPageClosedError(error)) {
    return "The tab closed or was released. Run `tab list` and `tab select <id>`, or `goto <url>`";
  }
  return message;
}

/** Playwright's error for a Page that went away: the tab closed, was released, or its target detached (and may be re-attaching as a new Page) */
export function isPageClosedError(error: unknown): boolean {
  return /Target page, context or browser has been closed/.test(
    error instanceof Error ? error.message : String(error),
  );
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Formats a value as compact JSON for `eval` and `cdp` */
export function compactJson(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
