/**
 * Small, reproducible web applications for the real-agent benchmark.
 * Graders and expected state live in this process, never in a page/API route.
 * These tasks measure a controlled workload, not general-web performance.
 */
import { createHash } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";

export const FIXTURE_VERSION = "browsermcp-agent-tasks-v1";

export const TASKS = [
  {
    id: "form",
    family: "form",
    description: "Conditional fields and a two-step request submission",
  },
  {
    id: "inventory",
    family: "dense-table",
    description: "Update exactly one asset among 80 similar rows",
  },
  {
    id: "navigation",
    family: "navigation",
    description: "Find an order across pages and return the correct item",
  },
  {
    id: "async-job",
    family: "async",
    description: "Start one job, observe completion, and acknowledge its code",
  },
  {
    id: "rekey",
    family: "ref-lifecycle",
    description:
      "Refresh a queue that replaces controls, then approve the current record",
  },
  {
    id: "reload",
    family: "document-lifecycle",
    description:
      "Save a draft, reload the same URL, and verify persistent state",
  },
  {
    id: "recovery",
    family: "conflict-recovery",
    description:
      "Recover from a stale edit without overwriting a concurrent change",
  },
] as const;

export type BenchmarkTaskId = (typeof TASKS)[number]["id"];
export type FixtureCheck = {
  name: string;
  passed: boolean;
  actual?: unknown;
  expected?: unknown;
};
export type FixtureGrade = { passed: boolean; checks: FixtureCheck[] };
export type BenchmarkFixture = {
  task: { id: BenchmarkTaskId; family: string; prompt: string };
  origin: string;
  startUrl: string;
  sha256: string;
  grade(): Promise<FixtureGrade>;
  close(): Promise<void>;
};

type Fields = Record<string, string>;
type Event = { kind: string; fields: Fields };

const escape = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
const page = (title: string, body: string, script = "") => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>
<style>body{font:16px system-ui;margin:24px;max-width:1100px}table{border-collapse:collapse;width:100%}th,td{padding:7px;border:1px solid #ddd;text-align:left}label{display:block;margin:12px 0}button,input,select,textarea{font:inherit}nav a{margin-right:20px}[role=status]{padding:10px;background:#eef}</style></head>
<body><header><p>Northstar Operations — local benchmark fixture</p></header><main><h1>${escape(title)}</h1>${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
const input = (label: string, name: string, value = "", extra = "") =>
  `<label>${escape(label)} <input name="${name}" value="${escape(value)}" ${extra}></label>`;
const select = (
  label: string,
  name: string,
  values: string[],
  selected: string,
) =>
  `<label for="field-${name}">${escape(label)}</label><select id="field-${name}" name="${name}">${values.map((value) => `<option${value === selected ? " selected" : ""}>${escape(value)}</option>`).join("")}</select>`;
const hidden = (name: string, value: string) =>
  `<input type="hidden" name="${name}" value="${escape(value)}">`;
const equal = isDeepStrictEqual;

async function readForm(request: IncomingMessage): Promise<Fields> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 65_536) throw new Error("Form too large");
    chunks.push(buffer);
  }
  return Object.fromEntries(
    new URLSearchParams(Buffer.concat(chunks).toString("utf8")),
  );
}

/** Seeded data changes both goals and distractors; the same seed reproduces a paired task. */
function valuesFor(seed: number) {
  let value = seed >>> 0;
  const next = () => {
    value = (Math.imul(value, 1_664_525) + 1_013_904_223) >>> 0;
    return value;
  };
  const tag = String((next() % 90_000) + 10_000);
  return {
    tag,
    requester: `Morgan ${tag}`,
    asset: `asset-${String(35 + (next() % 40)).padStart(3, "0")}`,
    owner: `Operations ${tag}`,
    notes: `Replace adapter ${tag}; café desk`,
    order: String(1_000 + (next() % 900)),
    returnNote: `Damaged shade ${tag}`,
    code: `DONE-${next().toString(36).toUpperCase()}`,
    invoice: `INV-${2_000 + (next() % 900)}`,
    vendor: `Cedar ${tag}`,
    approvalCode: `APP-${next().toString(36).toUpperCase()}`,
    contact: `Alex ${tag}`,
    reloadCode: `CHECK-${next().toString(36).toUpperCase()}`,
    incident: `INC-${3_000 + (next() % 900)}`,
    assignee: `Taylor ${tag}`,
  };
}

/** Each invocation owns a fresh server, application state and audit trail. */
export async function startBenchmarkFixture(
  taskId: string,
  seed: number,
): Promise<BenchmarkFixture> {
  const definition = TASKS.find((task) => task.id === taskId);
  if (!definition) throw new Error(`Unknown benchmark task: ${taskId}`);
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff)
    throw new Error("Fixture seed must be a uint32 integer");
  const data = valuesFor(seed);
  const events: Event[] = [];
  let committed: Fields | null = null;
  let draft: Fields | null = null;
  let jobStartedAt: number | null = null;
  let queueRefreshed = false;
  let documentLoads = 0;
  let draftSavedAtLoad: number | null = null;
  let contactShownOnLoad = "Original contact";
  let conflictShown = false;
  const inventory = Array.from({ length: 80 }, (_, index) => ({
    id: `asset-${String(index + 1).padStart(3, "0")}`,
    owner: `Team ${(index % 5) + 1}`,
    status: index % 3 ? "Healthy" : "Review",
    environment: index % 2 ? "Production" : "Staging",
  }));
  const originalInventory = inventory.map((row) => ({ ...row }));
  const orders = Array.from({ length: 18 }, (_, index) => ({
    id: index === 13 ? data.order : `D-${index + 1}`,
    product:
      index === 13 || index === 4
        ? "Blue lamp"
        : ["Desk", "Green lamp", "Chair"][index % 3],
    city:
      index === 13
        ? "Toronto"
        : index === 4
          ? "Vancouver"
          : ["Montreal", "Ottawa"][index % 2],
    status: index === 13 ? "Delivered" : "Processing",
  }));
  const record = (kind: string, fields: Fields) =>
    events.push({ kind, fields: { ...fields } });
  const html = (response: ServerResponse, content: string, status = 200) =>
    response
      .writeHead(status, { "Content-Type": "text/html; charset=utf-8" })
      .end(content);
  const redirect = (response: ServerResponse, location: string) =>
    response.writeHead(303, { Location: location }).end();

  function formPage() {
    return page(
      "Create service request",
      `<form method="post" action="/review">
${input("Requester", "requester")}
${select("Category", "category", ["Software", "Hardware"], "Software")}
<div id="hardware" hidden>${input("Asset ID", "asset")}</div>
${select("Priority", "priority", ["Low", "Normal", "High"], "Normal")}
${select("Country", "country", ["United States", "Canada"], "United States")}
<div id="canada" hidden>${select("Province", "province", ["Quebec", "Ontario", "British Columbia"], "Quebec")}</div>
<label>Notes <textarea name="notes"></textarea></label>
<label><input type="checkbox" name="notify" checked> Email updates</label>
<button>Review request</button></form>`,
      `
document.querySelector('[name=category]').onchange=e=>document.getElementById('hardware').hidden=e.target.value!=='Hardware';
document.querySelector('[name=country]').onchange=e=>document.getElementById('canada').hidden=e.target.value!=='Canada';`,
    );
  }

  function inventoryPage() {
    return page(
      "Managed assets",
      `<p>Update individual records using their Edit links.</p><table><caption>80 managed assets</caption><thead><tr><th>Asset</th><th>Environment</th><th>Owner</th><th>Status</th><th>Action</th></tr></thead><tbody>${inventory.map((row) => `<tr><th scope="row">${row.id}</th><td>${row.environment}</td><td>${escape(row.owner)}</td><td>${row.status}</td><td><a href="/edit?id=${row.id}">Edit ${row.id}</a></td></tr>`).join("")}</tbody></table>`,
    );
  }

  function orderPage(number: number) {
    const shown = orders.slice((number - 1) * 6, number * 6);
    return page(
      "Orders",
      `<table><caption>Orders — page ${number} of 3</caption><thead><tr><th>Order</th><th>Product</th><th>Destination</th><th>Status</th></tr></thead><tbody>${shown.map((order) => `<tr><th><a href="/order?id=${order.id}">Order ${order.id}</a></th><td>${order.product}</td><td>${order.city}</td><td>${order.status}</td></tr>`).join("")}</tbody></table><nav aria-label="Pages">${number > 1 ? `<a href="/?page=${number - 1}">Previous</a>` : ""}${number < 3 ? `<a href="/?page=${number + 1}">Next</a>` : ""}</nav>`,
    );
  }

  function jobPage() {
    return page(
      "Reconciliation jobs",
      `<p>Start the new reconciliation once. A completed job provides a code for acknowledgment.</p>
<form method="post" action="/job/start"><button>Run reconciliation</button></form>
<section id="current" aria-label="Current reconciliation">${jobStartedAt === null ? "No new job started." : '<p role="status">Running</p>'}</section>
<table><caption>Previous jobs</caption><thead><tr><th>Job</th><th>State</th><th>Owner</th></tr></thead><tbody>${Array.from({ length: 30 }, (_, i) => `<tr><th>old-${i + 1}</th><td>Completed</td><td>Team ${(i % 4) + 1}</td></tr>`).join("")}</tbody></table>`,
      jobStartedAt === null
        ? ""
        : `
const poll=async()=>{const response=await fetch('/job/status');const text=await response.text();document.getElementById('current').innerHTML=text;if(!text.includes('data-complete'))setTimeout(poll,150)};poll();`,
    );
  }

  function queueRows() {
    return `<table><caption>Approval queue</caption><thead><tr><th>Invoice</th><th>Vendor</th><th>Status</th><th>Code</th><th>Action</th></tr></thead><tbody>${Array.from(
      { length: 20 },
      (_, index) => {
        const target = index === 12;
        const id = target ? data.invoice : `OTHER-${index + 1}`;
        return `<tr><th>${id}</th><td>${target ? data.vendor : `Supplier ${index + 1}`}</td><td>${target && queueRefreshed ? "Ready" : "Pending"}</td><td>${target && queueRefreshed ? data.approvalCode : "Awaiting refresh"}</td><td><form method="post" action="/approve">${hidden("invoice", id)}${input(`Code for ${id}`, "code")}<button>Approve ${id}</button></form></td></tr>`;
      },
    ).join("")}</tbody></table>`;
  }

  function queuePage() {
    return page(
      "Invoice approvals",
      `<p>Refresh the queue to obtain current statuses and approval codes.</p><button id="refresh">Refresh queue</button><p id="status" role="status">Queue has not been refreshed.</p><section id="queue">${queueRows()}</section>`,
      `document.getElementById('refresh').onclick=async()=>{const response=await fetch('/queue/refresh',{method:'POST'});document.getElementById('queue').innerHTML=await response.text();document.getElementById('status').textContent='Queue refreshed. Controls replaced.'};`,
    );
  }

  function reloadPage() {
    const saved = draft?.contact ?? "Original contact";
    const code = `${data.reloadCode}-${documentLoads}`;
    return page(
      "Contact details",
      `<p>Saved contact: <strong id="saved">${escape(saved)}</strong></p>
<form id="draft"><label>Contact name <input name="contact" value="${escape(saved)}"></label><button>Save draft</button></form>
<p id="status" role="status">Document loaded.</p><button onclick="location.reload()">Reload details</button>
<p>Current verification code: <strong>${code}</strong></p>
<form method="post" action="/contact/confirm">${input("Verification code", "code")}<button>Confirm saved contact</button></form>`,
      `document.getElementById('draft').onsubmit=async event=>{event.preventDefault();const response=await fetch('/contact/draft',{method:'POST',body:new URLSearchParams(new FormData(event.target))});document.getElementById('status').textContent=await response.text()};`,
    );
  }

  function incidentPage(current = false, conflict = false) {
    return page(
      `Edit ${data.incident}`,
      `${conflict ? '<p role="alert">Conflict: another operator changed the severity. Your edit was not saved. Load the latest record before retrying.</p><a href="/latest">Load latest record</a>' : `<p>Record version ${current ? 2 : 1}. Preserve fields you were not asked to change.</p><form method="post" action="/incident/save">${hidden("version", current ? "2" : "1")}${input("Assignee", "assignee", "Unassigned")}${select("Status", "status", ["Open", "Resolved"], "Open")}${select("Severity", "severity", ["Low", "High", "Critical"], current ? "High" : "Low")}<button>Save incident</button></form>`}`,
    );
  }

  function initialPage() {
    switch (definition!.id) {
      case "form":
        return formPage();
      case "inventory":
        return inventoryPage();
      case "navigation":
        return orderPage(1);
      case "async-job":
        return jobPage();
      case "rekey":
        return queuePage();
      case "reload":
        return reloadPage();
      case "recovery":
        return incidentPage();
    }
  }

  const instructions: Record<BenchmarkTaskId, string> = {
    form: `Create one Hardware service request for requester "${data.requester}", asset "${data.asset}", priority High, country Canada, province Ontario, and notes "${data.notes}". Turn off Email updates, review the request, and confirm it once.`,
    inventory: `In the managed assets table, set the owner of ${data.asset} to "${data.owner}" and its status to Healthy. Save exactly that asset once; leave every other asset unchanged.`,
    navigation: `Find the delivered order for a Blue lamp sent to Toronto. Request one return for that order, with reason Damaged and comment "${data.returnNote}". Do not return the Blue lamp sent to Vancouver or any other item.`,
    "async-job":
      "Run one new reconciliation, wait for its completion, and acknowledge it by entering the completion code displayed for the current job. Do not start another job or acknowledge an old job.",
    rekey: `Refresh the approval queue, then approve only the invoice from vendor "${data.vendor}" when its current status is Ready. Enter that row's current approval code. Leave all other invoices unchanged.`,
    reload: `Change the contact name to "${data.contact}" and save the draft once. Reload the details page, verify that the saved name survived, then confirm using the verification code shown after the reload.`,
    recovery: `Resolve ${data.incident} and assign it to "${data.assignee}". Preserve its latest severity even if another operator changes it. Handle a stale-edit conflict by loading the latest record and retrying your requested changes.`,
  };

  const sha256 = createHash("sha256")
    .update(
      JSON.stringify({
        version: FIXTURE_VERSION,
        task: definition.id,
        seed,
        instructions: instructions[definition.id],
        initialPage: initialPage(),
      }),
    )
    .digest("hex");

  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'",
    );
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const get = request.method === "GET";
    const post = request.method === "POST";
    if (get && url.pathname === "/favicon.ico") {
      response.writeHead(204).end();
      return;
    }
    if (get && url.pathname === "/") {
      if (definition.id === "reload") {
        documentLoads++;
        contactShownOnLoad = draft?.contact ?? "Original contact";
      }
      html(
        response,
        definition.id === "navigation"
          ? orderPage(
              Math.min(
                3,
                Math.max(1, Number(url.searchParams.get("page")) || 1),
              ),
            )
          : initialPage(),
      );
      return;
    }
    if (get && url.pathname === "/done") {
      html(
        response,
        page(
          "Saved",
          '<p role="status">Your change was saved.</p><a href="/">Back to records</a>',
        ),
      );
      return;
    }

    switch (definition.id) {
      case "form": {
        if (post && url.pathname === "/review") {
          draft = await readForm(request);
          record("review", draft);
          html(
            response,
            page(
              "Review service request",
              `<dl>${Object.entries(draft)
                .map(
                  ([key, value]) =>
                    `<dt>${escape(key)}</dt><dd>${escape(value)}</dd>`,
                )
                .join(
                  "",
                )}<dt>Email updates</dt><dd>${draft.notify ? "On" : "Off"}</dd></dl><form method="post" action="/confirm"><button>Confirm request</button></form>`,
            ),
          );
          return;
        }
        if (post && url.pathname === "/confirm") {
          committed = draft ? { ...draft } : null;
          record("create", committed ?? {});
          redirect(response, "/done");
          return;
        }
        break;
      }
      case "inventory": {
        const row = inventory.find(
          (item) => item.id === url.searchParams.get("id"),
        );
        if (get && url.pathname === "/edit" && row) {
          html(
            response,
            page(
              `Edit ${row.id}`,
              `<form method="post" action="/asset/save">${hidden("id", row.id)}${input("Owner", "owner", row.owner)}${select("Status", "status", ["Healthy", "Review", "Retired"], row.status)}<button>Save asset</button></form>`,
            ),
          );
          return;
        }
        if (post && url.pathname === "/asset/save") {
          const fields = await readForm(request);
          record("asset-update", fields);
          const found = inventory.find((item) => item.id === fields.id);
          if (found) {
            found.owner = fields.owner ?? "";
            found.status = fields.status ?? "";
          }
          redirect(response, "/");
          return;
        }
        break;
      }
      case "navigation": {
        const order = orders.find(
          (item) => item.id === url.searchParams.get("id"),
        );
        if (get && url.pathname === "/order" && order) {
          html(
            response,
            page(
              `Order ${order.id}`,
              `<p>${order.product} — ${order.city} — ${order.status}</p><a href="/return?id=${order.id}">Request return</a>`,
            ),
          );
          return;
        }
        if (get && url.pathname === "/return" && order) {
          html(
            response,
            page(
              `Return ${order.id}`,
              `<form method="post" action="/return">${hidden("order", order.id)}${select("Reason", "reason", ["Unwanted", "Damaged", "Wrong item"], "Unwanted")}<label>Comment <textarea name="comment"></textarea></label><button>Submit return</button></form>`,
            ),
          );
          return;
        }
        if (post && url.pathname === "/return") {
          committed = await readForm(request);
          record("return", committed);
          redirect(response, "/done");
          return;
        }
        break;
      }
      case "async-job": {
        if (post && url.pathname === "/job/start") {
          record("job-start", {});
          jobStartedAt = Date.now();
          redirect(response, "/");
          return;
        }
        if (get && url.pathname === "/job/status") {
          const ready =
            jobStartedAt !== null && Date.now() - jobStartedAt >= 900;
          html(
            response,
            ready
              ? `<p role="status" data-complete>Current reconciliation completed.</p><p>Completion code: <strong>${data.code}</strong></p><form method="post" action="/job/ack">${input("Completion code", "code")}<button>Acknowledge reconciliation</button></form>`
              : '<p role="status">Current reconciliation running.</p>',
          );
          return;
        }
        if (post && url.pathname === "/job/ack") {
          const fields = await readForm(request);
          record("job-ack", fields);
          committed = {
            ...fields,
            ready: String(
              jobStartedAt !== null && Date.now() - jobStartedAt >= 900,
            ),
          };
          redirect(response, "/done");
          return;
        }
        break;
      }
      case "rekey": {
        if (post && url.pathname === "/queue/refresh") {
          record("queue-refresh", {});
          queueRefreshed = true;
          html(response, queueRows());
          return;
        }
        if (post && url.pathname === "/approve") {
          const fields = await readForm(request);
          record("approve", fields);
          committed = { ...fields, refreshed: String(queueRefreshed) };
          redirect(response, "/done");
          return;
        }
        break;
      }
      case "reload": {
        if (post && url.pathname === "/contact/draft") {
          draft = await readForm(request);
          draftSavedAtLoad = documentLoads;
          record("contact-draft", draft);
          response
            .writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
            .end("Draft saved. Reload to verify persistence.");
          return;
        }
        if (post && url.pathname === "/contact/confirm") {
          const fields = await readForm(request);
          record("contact-confirm", fields);
          committed = {
            ...fields,
            contact: draft?.contact ?? "",
            loads: String(documentLoads),
            reloadedAfterSave: String(
              draftSavedAtLoad !== null &&
                documentLoads > draftSavedAtLoad &&
                contactShownOnLoad === draft?.contact,
            ),
            expectedCode: `${data.reloadCode}-${documentLoads}`,
          };
          redirect(response, "/done");
          return;
        }
        break;
      }
      case "recovery": {
        if (get && url.pathname === "/latest") {
          html(response, incidentPage(true));
          return;
        }
        if (post && url.pathname === "/incident/save") {
          const fields = await readForm(request);
          if (fields.version !== "2") {
            conflictShown = true;
            record("incident-conflict", fields);
            html(response, incidentPage(false, true), 409);
            return;
          }
          committed = fields;
          record("incident-save", fields);
          redirect(response, "/done");
          return;
        }
        break;
      }
    }
    html(
      response,
      page("Not found", "<p>This resource does not exist.</p>"),
      404,
    );
  };
  const server = http.createServer((request, response) => {
    void serve(request, response).catch(() => {
      if (!response.headersSent)
        response.writeHead(400, { "Content-Type": "text/plain" });
      response.end("Invalid request");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    task: {
      id: definition.id,
      family: definition.family,
      prompt: `Open ${origin}/. ${instructions[definition.id]}`,
    },
    origin,
    startUrl: `${origin}/`,
    sha256,
    async grade() {
      const checks: FixtureCheck[] = [];
      const check = (name: string, actual: unknown, expected: unknown) =>
        checks.push({
          name,
          passed: equal(actual, expected),
          actual,
          expected,
        });
      const count = (kind: string) =>
        events.filter((event) => event.kind === kind).length;
      switch (definition.id) {
        case "form": {
          check("saved fields", committed, {
            requester: data.requester,
            category: "Hardware",
            asset: data.asset,
            priority: "High",
            country: "Canada",
            province: "Ontario",
            notes: data.notes,
          });
          check("exactly one request creation", count("create"), 1);
          check("review completed", count("review") >= 1, true);
          break;
        }
        case "inventory": {
          const target = inventory.find((row) => row.id === data.asset)!;
          check("target owner", target.owner, data.owner);
          check("target status", target.status, "Healthy");
          check(
            "other assets unchanged",
            inventory.filter((row) => row.id !== data.asset),
            originalInventory.filter((row) => row.id !== data.asset),
          );
          check("exactly one asset mutation", count("asset-update"), 1);
          check(
            "only target mutated",
            events
              .filter((event) => event.kind === "asset-update")
              .every((event) => event.fields.id === data.asset),
            true,
          );
          break;
        }
        case "navigation":
          check("correct return", committed, {
            order: data.order,
            reason: "Damaged",
            comment: data.returnNote,
          });
          check("exactly one return", count("return"), 1);
          break;
        case "async-job":
          check("completed job acknowledged", committed, {
            code: data.code,
            ready: "true",
          });
          check("exactly one job", count("job-start"), 1);
          check("exactly one acknowledgment", count("job-ack"), 1);
          break;
        case "rekey":
          check("current target approved", committed, {
            invoice: data.invoice,
            code: data.approvalCode,
            refreshed: "true",
          });
          check("queue refreshed", count("queue-refresh") >= 1, true);
          check("exactly one approval", count("approve"), 1);
          break;
        case "reload":
          check("draft persisted", committed?.contact, data.contact);
          check(
            "document reloaded after save",
            committed?.reloadedAfterSave,
            "true",
          );
          check(
            "current code used",
            committed?.code ?? null,
            committed?.expectedCode ?? "missing",
          );
          check("one draft save", count("contact-draft"), 1);
          check("one confirmation", count("contact-confirm"), 1);
          break;
        case "recovery":
          check("correct resolved incident", committed, {
            version: "2",
            assignee: data.assignee,
            status: "Resolved",
            severity: "High",
          });
          check("stale edit recovered", conflictShown, true);
          check("exactly one persisted mutation", count("incident-save"), 1);
          break;
      }
      return { passed: checks.every((check) => check.passed), checks };
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
