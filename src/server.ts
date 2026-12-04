/**
 * server.ts — In-process MCP server for DEVONthink.
 *
 * Devon exposes only the tools where it beats or complements DEVONthink's
 * built-in MCP server (all MIT, zero upstream dependency). Generic CRUD,
 * full-text search, and batch ops are delegated to the native `devonthink`
 * server — see Notes/ for the capability differential.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { allTools } from "./tools/index.js";

// ---------------------------------------------------------------------------
// Server instructions — embedded from the DEVONthink skill
// ---------------------------------------------------------------------------

const INSTRUCTIONS = `
## DEVONthink MCP — Usage Guide

Devon provides the DEVONthink capabilities the built-in \`devonthink\` MCP server
lacks (smart-group/rule introspection, column layouts, EML headers, richer web
capture, incremental tagging, parameterized AI). For generic search, reads, and
CRUD, call the native \`devonthink\` server — the routing table below names its
tools explicitly.

### Pre-Action Defaults (apply before every tool call)

- **Searches cover OPEN databases only — mail index first, open historic databases only as a last resort (see Search Ladder)**
- Smart group search: native \`search_records\` with \`group_uuid\` (the UUID from
  Devon's \`list_smart_groups\`) — returns proper DEVONthink UUIDs
- Thread correlation: always attempt Tier 1 (EML headers) first, fall back to Tier 2/3
- Mail import: report count of imported mails after script completes
- Never delete records — only move to trash (recoverable; use native \`trash_record\`)
- Never run Archive Mails without confirming user has reviewed inbox first

### Search Ladder — mail index first, historic databases only as a last resort

\`search_records\` and \`get_databases\` see **only the databases DEVONthink
currently has open**. Closed databases are invisible: they produce no hits and
no warning. Historic mail archives (multi-year chunks) are normally closed on
purpose: opening them all fills swap. Do NOT open them by default. Climb the
ladder and stop at the first rung that answers the question.

**1. Mail questions: the mail index first.** Call Devon's own \`mail_search\`
(hybrid semantic + keyword search over embedded mail bodies; args: \`query\`,
optional \`person\`, \`company\`, \`since\` YYYY-MM-DD, \`addresses\`). Hits are dated
snippets with \`x-devonthink-item://<UUID>\` links. Header rows of one
correspondent: \`mail_by_address\`. Coverage comes from \`mail_status\`: only the
mails that were synced and embedded are in the index (list, bulk, notification
and calendar kinds may be left out), so an empty index result is not proof of
absence. rolodex's \`rolodex_mail_search\` delegates to this index (graph stays
in rolodex; mails live here).
\`mail_sync\` fills the index from DEVONthink (dry-run by default; it touches
archives only when explicitly asked, opens them one at a time and closes them
again).
A snippet is usually enough. To open the full record by UUID: UUID lookup
(\`get_record_by_id\`, \`lookup_record\`) works only in OPEN databases. If the
record's database is closed, open only that one database (rung 3 rules), read
the record, then close it again.

**2. Databases that are already open.** The current mail database is always
open. Search it with the normal tools (native \`search_records\`). List what is
open with:
\`\`\`bash
osascript -e 'tell application id "DNtp" to get name of every database'
\`\`\`

**3. Last resort: historic databases.** Only when rungs 1 and 2 found nothing
AND the request needs completeness (e.g. "everything with X since 2010"):
- Find closed ones: list \`path of every database\`, then \`*.dtBase2\` in the same
  parent folders; anything on disk but not open is closed.
- Open them **one at a time, newest first**, ONE \`open database\` PER CALL
  (large archives take minutes; never loop several in one \`osascript\` call):
\`\`\`bash
osascript -e 'tell application id "DNtp" to open database "/abs/path/Foo.dtBase2"'
\`\`\`
- A *"database was recovered / issues were found"* sheet blocks the open until
  dismissed. Check with \`tell application "System Events" to tell process
  "DEVONthink" to get name of windows\` and click Repair / OK.
- Search, and **stop as soon as the answer is found**.
- Close each database you opened once done:
\`\`\`bash
osascript -e 'tell application id "DNtp" to close database "Foo"'
\`\`\`
  Never close databases you did not open.

When you report results, say which databases were in scope, which you opened
(and closed again), and what the index covered. If a completeness-requiring
search stopped before all archives were checked, name the unchecked ones — an
unqualified "no history found" over a partial set is wrong, not empty.

### Tool Routing (Devon = ours, native = built-in \`devonthink\` server)

| Goal | Tool |
|------|------|
| List all smart groups | Devon \`list_smart_groups\` |
| Enumerate smart rules | Devon \`list_smart_rules\` |
| Read/copy column layout | Devon \`get_column_layout\` / \`copy_column_layout\` |
| Extract MIME headers from .eml | Devon \`parse_eml_headers\` |
| Capture a web page (rich options) | Devon \`create_from_url\` |
| Add/remove tags incrementally | Devon \`add_tags\` / \`remove_tags\` |
| Search mails (semantic, indexed) | Devon \`mail_search\` |
| Mails of one address | Devon \`mail_by_address\` |
| Mail index coverage / models | Devon \`mail_status\` |
| Fill the mail index from DEVONthink | Devon \`mail_sync\` (dry-run by default) |
| Search (incl. within a smart group) | native \`search_records\` (with \`group_uuid\`) |
| Get record metadata + file path | native \`get_record_properties\` |
| Read record body | native \`get_record_text\` / \`extract_record_content\` |

### Common Workflows

**A. Smart group review** — Devon \`list_smart_groups\` → native \`search_records\`(group_uuid) → native \`get_record_text\`

**B. Email search** — native \`search_records\`("kind:email subject:\\"<topic>\\"")

**C. Gmail cross-reference** — 3-tier strategy:
  - Tier 1 (highest precision): Devon \`parse_eml_headers\` → match Message-ID / References
  - Tier 2: native \`search_records\`("kind:email subject:\\"<normalized>\\" from:<domain>")
  - Tier 3: native \`search_records\`("kind:email subject:\\"<normalized>\\"")
  Always normalize subject: strip Re:/Fwd:/AW:/WG: prefixes, lowercase, trim.

**D. Reply with archive context** — run C, synthesize 3–5 excerpts, draft via Gmail tool

**E. Import mails** (trigger: "import mails", "pull mails"):
  osascript "~/Library/Application Scripts/com.devon-technologies.think/Toolbar/Import Mails.scpt"

**F. Archive mails** (trigger: "archive mails", "run mail rules") — confirm user reviewed inbox first:
  osascript "~/Library/Application Scripts/com.devon-technologies.think/Toolbar/Archive Mails.scpt"

### Search Syntax

kind:email  name:"offer"  subject:"interview"  from:recruiter@co.com
to:user@example.com  text:"stock options"  tags:jobs  date:2024-01-01~
Boolean: from:x OR from:y

### Known Smart Group UUIDs

Use \`list_smart_groups\` to discover available smart groups and their UUIDs.
UUIDs are database-specific and must be looked up per installation.

### Prerequisites

- DEVONthink must be running
- Searches see OPEN databases only; closed ones fail silently — see "Search
  Ladder" above (do not open historic databases by default)
- Database locations are per-user; derive them from \`path of every database\`
  rather than assuming a fixed folder
`.trim();

export const createExtendedServer = async (): Promise<{
  server: Server;
  cleanup: () => Promise<void>;
}> => {
  const server = new Server(
    {
      name: "@tekmidian/devon",
      version: "4.1.1",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      // Surfaced to the client at initialize — without this the guide is only
      // reachable via the devonthink-instructions prompt, i.e. never read
      // unless explicitly asked for.
      instructions: INSTRUCTIONS,
    }
  );

  // ---- ListTools handler ----
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: allTools };
  });

  // ---- Empty resource/prompt handlers (required by MCP spec) ----
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return { resources: [] };
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    return { resources: [] };
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    return {
      prompts: [
        {
          name: "devonthink-instructions",
          description:
            "Usage guide for the DEVONthink MCP server: workflows, tool routing, search syntax, and behavioral defaults.",
        },
      ],
    };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    if (request.params.name !== "devonthink-instructions") {
      throw new McpError(
        ErrorCode.MethodNotFound,
        `Unknown prompt: ${request.params.name}`
      );
    }
    return {
      description:
        "DEVONthink MCP usage guide — workflows, tool routing, search syntax, and behavioral defaults.",
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: INSTRUCTIONS,
          },
        },
      ],
    };
  });

  // ---- CallTool handler ----
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    const tool = allTools.find((t) => t.name === name);
    if (!tool) {
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }

    try {
      const result = await tool.run(args as Record<string, unknown>);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      throw error instanceof McpError
        ? error
        : new McpError(
            ErrorCode.InternalError,
            error instanceof Error ? error.message : String(error)
          );
    }
  });

  return {
    server,
    cleanup: async () => {
      // No persistent resources to clean up
    },
  };
};
