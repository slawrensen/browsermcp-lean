# Browser MCP Lean: modification notice

Browser MCP Lean is an independent fork of [BrowserMCP/mcp](https://github.com/BrowserMCP/mcp).
It is not the official Browser MCP distribution and is not endorsed by its
maintainers. The upstream Apache-2.0 [LICENSE](LICENSE) is retained.

Base: `a51ddc4ee2210b102468a52b114e6f00e5bd206e`, inspected November 28, 2026.
Server fork version: `2.5.0-lean.2`. Fork extension version: `2.2.4`.

Changes made for this fork:

1. Normalize plain-string accessibility children before snapshot rendering and
   search (upstream issue #225).
2. Add opt-in bounded, revision-aware snapshot deltas and explicit full refresh.
3. Enforce strict read and aggregate text budgets, Unicode-safe truncation and
   bounded command batches; reduce the default read budget to 6,000 units.
4. Add correctness regressions, controlled benchmarks and validation records.
5. Use a distinct extension name, original SVG icon and public extension key/ID.
6. Provide an isolated launcher using a separate state directory and port 9013.
7. Add native per-tab mute/unmute commands, state reporting and extension
   capability detection, using Chrome's tab audio API.

The internal workspace package names remain `@browsermcp/*` to keep the small
patch easy to compare and maintain. The modified server package is private to
prevent accidental publication under upstream's npm name. The fork adds no
runtime dependencies. Native tab muting adds an optional relay capability,
request and tab-state field while retaining the existing protocol version.
Its own public extension ID is accepted by both server and extension through
the shared protocol package.
