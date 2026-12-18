#!/usr/bin/env node
import { createInterface, type Interface } from "node:readline";
import { run } from "./cli.ts";

// Output piped into `head` or similar closes early: stop quietly instead of crashing.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(process.exitCode ?? 0);
  throw error;
});

/** Answers for interactive commands (ba verify), one line each; stdin is opened on the first question. */
function lineReader() {
  let input: Interface | null = null;
  let lines: AsyncIterator<string> | null = null;
  return {
    prompt: async (question: string): Promise<string | null> => {
      process.stdout.write(question);
      if (!lines) {
        input = createInterface({ input: process.stdin, crlfDelay: Infinity });
        lines = input[Symbol.asyncIterator]();
      }
      const next = await lines.next();
      return next.done ? null : next.value;
    },
    close: () => input?.close(),
  };
}

const reader = lineReader();
process.exitCode = await run(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  prompt: reader.prompt,
});
reader.close();
