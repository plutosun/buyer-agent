import { AddressParseError } from "@ba/core";
import { UsageError, type Io } from "./context.ts";
import { CAPTURE_USAGE, captureCommand } from "./commands/capture.ts";
import { COMMUTE_USAGE, commuteCommand } from "./commands/commute.ts";
import { DATA_USAGE, dataCommand } from "./commands/data.ts";
import { DOSSIER_USAGE, dossierCommand } from "./commands/dossier.ts";
import { ENRICH_USAGE, enrichCommand } from "./commands/enrich.ts";
import { FACTS_USAGE, factsCommand } from "./commands/facts.ts";
import { PROPERTY_USAGE, propertyCommand } from "./commands/property.ts";
import { VERIFY_USAGE, verifyCommand } from "./commands/verify.ts";

export const USAGE = `ba: buyer-agent command line

${PROPERTY_USAGE}
${FACTS_USAGE}
${ENRICH_USAGE}
${DOSSIER_USAGE}
${VERIFY_USAGE}
${COMMUTE_USAGE}
${DATA_USAGE}
${CAPTURE_USAGE}

Files: data/buyer-agent.sqlite (BA_DB), data/cache/ (BA_CACHE_DIR), data/downloads/ (BA_DOWNLOADS_DIR),
captures/, .profile/, .env.
All are private and git-ignored.
`;

/** Runs one command; returns the exit code. Errors a person can fix are printed, not thrown. */
export async function run(argv: string[], io: Io): Promise<number> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case "property":
        return await propertyCommand(args, io);
      case "facts":
        return await factsCommand(args, io);
      case "capture":
        return await captureCommand(args, io);
      case "enrich":
        return await enrichCommand(args, io);
      case "dossier":
        return await dossierCommand(args, io);
      case "verify":
        return await verifyCommand(args, io);
      case "commute":
        return await commuteCommand(args, io);
      case "data":
        return await dataCommand(args, io);
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.stdout(USAGE);
        return command === undefined ? 1 : 0;
      default:
        throw new UsageError(`Unknown command "${command}".\n\n${USAGE}`);
    }
  } catch (error) {
    if (error instanceof UsageError || error instanceof AddressParseError) {
      io.stderr(`${error.message}\n`);
      return 2;
    }
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      io.stderr(`${error.message}\n`);
      return 2;
    }
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
