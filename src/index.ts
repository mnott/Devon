#!/usr/bin/env node
/**
 * index.ts — CLI entry point for devon
 *
 * Usage: devon <command>
 *
 * Commands:
 *   serve    Start the in-process MCP server (default)
 *   setup    Interactive first-time setup — configures ~/.claude.json
 *   mail-migrate  Migrate the rolodex mail index (dry-run unless --execute)
 *   mail-reconcile  Fix index rows after DEVONthink moves/trashes/dedupes (dry-run unless --execute)
 *   mail-sync    Incremental mail index sync (executes by default; --dry-run to count only)
 *   version  Print the version
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runSetup } from "./setup.js";
import { createExtendedServer } from "./server.js";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const command = process.argv[2];

function getVersion(): string {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const distDir = dirname(__filename);
    const pkgPath = join(distDir, "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: string;
    };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function main(): Promise<void> {
  switch (command) {
    case "serve":
    case undefined: {
      // Default: start the in-process extended MCP server
      const transport = new StdioServerTransport();
      const { server, cleanup } = await createExtendedServer();
      await server.connect(transport);

      // Graceful shutdown
      const shutdown = async (): Promise<void> => {
        await cleanup();
        await server.close();
        process.exit(0);
      };

      process.on("SIGINT", () => {
        void shutdown();
      });
      process.on("SIGTERM", () => {
        void shutdown();
      });
      break;
    }

    case "setup": {
      await runSetup();
      break;
    }

    case "mail-sync": {
      const { runSyncCli } = await import("./mail/sync-cli.js");
      process.exit(await runSyncCli(process.argv.slice(3)));
      break;
    }

    case "mail-migrate": {
      const { runMigrateCli } = await import("./mail/migrate-rolodex.js");
      process.exit(await runMigrateCli(process.argv.slice(3)));
      break;
    }

    case "mail-repair-db": {
      const { runRepairDbCli } = await import("./mail/repair-db.js");
      const { openStore } = await import("./mail/config.js");
      process.exit(await runRepairDbCli(process.argv.slice(3), () => openStore()));
      break;
    }

    case "mail-reconcile": {
      const { runReconcileCli } = await import("./mail/reconcile.js");
      const { openStore } = await import("./mail/config.js");
      const { OsascriptExecutor } = await import("./jxa/executor.js");
      process.exit(await runReconcileCli(process.argv.slice(3), () => openStore(), new OsascriptExecutor({ timeout: 30 * 60_000 })));
      break;
    }

    case "mail-resolve-dt": {
      const { runResolveDtCli } = await import("./mail/resolve-dt.js");
      const { openStore } = await import("./mail/config.js");
      const { OsascriptExecutor } = await import("./jxa/executor.js");
      process.exit(await runResolveDtCli(process.argv.slice(3), () => openStore(), new OsascriptExecutor({ timeout: 30 * 60_000 })));
      break;
    }

    case "version":
    case "--version":
    case "-v": {
      process.stdout.write(`devon v${getVersion()}\n`);
      break;
    }

    default: {
      process.stderr.write(
        [
          "Usage: devon <command>",
          "",
          "Commands:",
          "  serve    Start the MCP server (default if no command given)",
          "  setup    Interactive first-time setup — configures ~/.claude.json",
          "  mail-migrate  Copy the rolodex mail index into Devon (dry-run unless --execute)",
          "  mail-sync    Incremental mail index sync (executes by default; --dry-run to count only)",
          "  mail-reconcile  Fix index rows after DEVONthink moves/trashes/dedupes mails (dry-run unless --execute)",
          "  mail-repair-db  Set db from dt_database where db is a hex shard (dry-run unless --execute)",
          "  mail-resolve-dt  Link index rows without DEVONthink record (empty dt_uuid) to their record (dry-run unless --execute)",
          "  version  Print the version",
          "",
        ].join("\n")
      );
      process.exit(command ? 1 : 0);
    }
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[devon] Fatal error: ${msg}\n`);
  process.exit(1);
});
