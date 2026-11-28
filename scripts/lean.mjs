#!/usr/bin/env node
// Isolate this fork from an installed upstream daemon. This entry point does
// not launch Chrome or change any MCP client configuration.
import { homedir } from "node:os";
import path from "node:path";

process.env.BROWSER_MCP_HOME ||= path.join(homedir(), ".browsermcp-lean");
if (
  !process.argv
    .slice(2)
    .some((arg) => arg === "--port" || arg.startsWith("--port="))
) {
  process.argv.push("--port", "9013");
}
await import("../packages/mcp/dist/index.js");
