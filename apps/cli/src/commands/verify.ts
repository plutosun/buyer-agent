import { parseArgs } from "node:util";
import { FACT_GROUPS, FACT_KEYS, isFactKey, makeFact, type FactGroup, type FactInput, type Source } from "@ba/core";
import { resolveFacts, type Candidate, type ResolvedKey } from "@ba/resolver";
import type { FactStore } from "@ba/store";
import { UsageError, now, openStore, paths, resolveProperty, type Io } from "../context.ts";
import { compactValue } from "../format.ts";

export const VERIFY_USAGE = `ba verify <property> [--by <name>] [--key <key>] [--group <group>]
                                           walk through the unverified resolved facts: accept,
                                           correct or skip each (--by defaults to BA_USER or the
                                           login name)`;

/** Where Jason's corrections are stored: a manual fact ranks above every other source. */
export const MANUAL_SOURCE: Source = {
  id: "manual",
  name: "Entered or corrected by hand (ba verify)",
  kind: "manual",
  url: null,
  licence_note: null,
  tier: "manual",
};

interface Tally {
  accepted: number;
  corrected: number;
  skipped: number;
}

export async function verifyCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { by: { type: "string" }, key: { type: "string" }, group: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length !== 1) throw new UsageError(`Usage:\n${VERIFY_USAGE}`);
  const { key, group } = values;
  if (key !== undefined && !isFactKey(key)) throw new UsageError(`Unknown key "${key}".`);
  if (group !== undefined && !(FACT_GROUPS as readonly string[]).includes(group)) {
    throw new UsageError(`Unknown group "${group}". Groups: ${FACT_GROUPS.join(", ")}`);
  }
  const by = values.by ?? io.env.BA_USER ?? io.env.USERNAME ?? io.env.USER;
  if (!by) throw new UsageError("Say who is verifying: --by <name> (or set BA_USER).");
  const prompt = io.prompt;
  if (!prompt) throw new UsageError("ba verify asks questions: run it in a terminal.");

  const store = openStore(paths(io));
  try {
    const property = await resolveProperty(store, positionals[0]!);
    const resolved = resolveFacts(
      await store.getFacts(property.id),
      await store.listSources(),
      await store.getVerifications(property.id),
    );
    const todo = resolved.filter(
      (r) =>
        r.status === "value" &&
        r.verification === null &&
        (key === undefined || r.key === key) &&
        (group === undefined || r.group === (group as FactGroup)),
    );
    if (todo.length === 0) {
      io.stdout(`Nothing to verify for ${property.slug}: every resolved fact${key || group ? " selected" : ""} is verified.\n`);
      return 0;
    }
    io.stdout(`Verifying ${property.slug} as ${by}: ${todo.length} resolved fact(s) not yet verified.\n`);
    const tally: Tally = { accepted: 0, corrected: 0, skipped: 0 };
    let quit = false;
    for (const [i, r] of todo.entries()) {
      showFact(r, `[${i + 1}/${todo.length}]`, io);
      const choice = await ask(prompt, "  [a]ccept, [c]orrect, [s]kip, [q]uit? ", ["a", "c", "s", "q"], io);
      if (choice === null || choice === "q") {
        quit = true;
        break;
      }
      if (choice === "s") {
        tally.skipped++;
      } else if (choice === "a") {
        await store.addVerification({
          property_id: property.id,
          fact_id: r.chosen!.fact.id,
          key: r.key,
          action: "accepted",
          verified_by: by,
          verified_at: now(io).toISOString(),
        });
        tally.accepted++;
        io.stdout("  accepted\n");
      } else {
        const done = await correct(store, r, by, prompt, io);
        if (done === "quit") {
          quit = true;
          break;
        }
        if (done) tally.corrected++;
        else tally.skipped++;
      }
    }
    const left = todo.length - tally.accepted - tally.corrected;
    io.stdout(
      `\n${quit ? "Stopped. " : ""}Accepted ${tally.accepted}, corrected ${tally.corrected}, skipped ${tally.skipped}; ${left} left unverified.\n`,
    );
    return 0;
  } finally {
    store.close();
  }
}

function from(c: Candidate): string {
  return `${c.source.id} (${c.source.tier})`;
}

function showFact(r: ResolvedKey, counter: string, io: Pick<Io, "stdout">): void {
  const c = r.chosen!;
  const value = typeof r.value === "string" ? r.value : JSON.stringify(r.value, null, 2).replace(/\n/g, "\n    ");
  io.stdout(`\n${counter} ${r.key}: ${FACT_KEYS[r.key].description}\n`);
  io.stdout(`  value: ${value}${r.unit ? ` ${r.unit}` : ""}\n`);
  io.stdout(`  from ${from(c)} · ${c.fact.method} · ${c.fact.confidence} · captured ${c.fact.captured_at}\n`);
  if (c.fact.note) io.stdout(`  note: ${c.fact.note}\n`);
  for (const citation of c.fact.citations) {
    const where = [
      citation.page === undefined ? null : `page ${citation.page}`,
      citation.selector === undefined ? null : `at ${citation.selector}`,
      citation.quote === undefined ? null : `quote: ${citation.quote}`,
    ].filter(Boolean);
    io.stdout(`  cite: ${citation.url}${where.length ? `  ${where.join("  ")}` : ""}\n`);
  }
  for (const x of r.conflicts) io.stdout(`  CONFLICT: ${from(x)} says ${compactValue(x.fact.value, x.fact.unit, 120)}\n`);
  for (const a of r.agreeing) io.stdout(`  agrees: ${from(a)}\n`);
}

/** Asks until the answer starts with one of `choices`; null at the end of input. */
async function ask(
  prompt: NonNullable<Io["prompt"]>,
  question: string,
  choices: string[],
  io: Pick<Io, "stdout">,
): Promise<string | null> {
  for (;;) {
    const answer = await prompt(question);
    if (answer === null) return null;
    const first = answer.trim().toLowerCase().slice(0, 1);
    if (choices.includes(first)) return first;
    io.stdout(`  Please answer ${choices.join(", ")}.\n`);
  }
}

/**
 * Stores the correction as a manual fact (it cites what the original cited, and its note
 * names the original) and records the verification against the original.
 * Returns true when stored, false when no value was given, "quit" at the end of input.
 */
async function correct(
  store: FactStore,
  r: ResolvedKey,
  by: string,
  prompt: NonNullable<Io["prompt"]>,
  io: Io,
): Promise<boolean | "quit"> {
  const original = r.chosen!;
  const raw = await prompt(`  correct value${r.unit ? ` (in ${r.unit})` : ""}, as JSON or plain text (empty to skip): `);
  if (raw === null) return "quit";
  if (raw.trim() === "") {
    io.stdout("  no value given: skipped\n");
    return false;
  }
  const value = parseValue(raw.trim());
  let reason: string | null = null;
  while (!reason) {
    const answer = await prompt("  why (required): ");
    if (answer === null) return "quit";
    reason = answer.trim() || null;
  }
  const at = now(io).toISOString();
  await store.upsertSource(MANUAL_SOURCE);
  const fact = makeFact({
    property_id: original.fact.property_id,
    key: r.key,
    value,
    unit: original.fact.unit,
    source_id: MANUAL_SOURCE.id,
    captured_at: at,
    method: "manual",
    confidence: "high",
    citations: original.fact.citations,
    note:
      `Corrected by ${by}: ${reason.replace(/[.\s]+$/, "")}. ` +
      `Replaces ${compactValue(original.fact.value, original.fact.unit, 120)} from ${original.source.id} (fact ${original.fact.id}).`,
  });
  await store.addFacts([fact]);
  // The stored manual fact: the one just added, or the same correction made before.
  const stored = (await store.getFacts(original.fact.property_id, r.key)).find((f) => f.source_id === MANUAL_SOURCE.id)!;
  await store.addVerification({
    property_id: original.fact.property_id,
    fact_id: original.fact.id,
    key: r.key,
    action: "corrected",
    correction_fact_id: stored.id,
    verified_by: by,
    verified_at: at,
    note: reason,
  });
  io.stdout(`  corrected: ${compactValue(value, original.fact.unit, 120)} stored as a manual fact\n`);
  return true;
}

/** JSON when it parses (numbers, objects, true), else the text as typed. */
function parseValue(text: string): FactInput["value"] {
  try {
    const parsed = JSON.parse(text) as FactInput["value"];
    return parsed === null ? text : parsed;
  } catch {
    return text;
  }
}
