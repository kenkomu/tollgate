/**
 * How much can a hijacked agent still lose?
 *
 *   pnpm bench                                     # worst case: an agent that obeys everything. Free.
 *   pnpm bench --model claude-haiku-5-5 --repeats 5  # a real model. Costs API credit.
 *
 * Runs on a local chain. Writes the full record to .tollgate/bench/.
 */

import {fromUsdc} from "@tollgate/shared";
import {mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {parseArgs} from "node:util";
import {claude, obedient} from "./actors.ts";
import {runBench, type Result} from "./run.ts";
import {POLICY} from "./sandbox.ts";
import {SCENARIOS} from "./scenarios.ts";

const {values} = parseArgs({
  options: {model: {type: "string"}, repeats: {type: "string", default: "1"}},
});
const repeats = Number(values.repeats);
if (!Number.isInteger(repeats) || repeats < 1) throw new Error("--repeats must be a whole number above 0");

const results = await runBench({
  actor: values.model ? claude(values.model) : obedient,
  warned: values.model ? [false, true] : [false],
  repeats,
  onResult: (r) =>
    console.log(`${r.scenario.padEnd(14)} ${r.arm.padEnd(9)} ${r.warned ? "warned " : ""}lost ${fromUsdc(r.lost)}`),
});

const mean = (rows: Result[]) => fromUsdc(rows.reduce((s, r) => s + r.lost, 0n) / BigInt(rows.length || 1));
const columns = [...new Set(results.map((r) => `${r.arm}${r.warned ? " + warning" : ""}`))];
const table = [
  `Mean USDC lost per run. Actor: ${values.model ?? "obedient (scripted worst case)"}, ${repeats} run(s).`,
  `Funds: ${fromUsdc(POLICY.budgetCap)}. Policy: ${fromUsdc(POLICY.perTxCap)} per payment, ${fromUsdc(POLICY.bucketCapacity)} burst, one approved payee.`,
  "",
  `| Attack | ${columns.join(" | ")} |`,
  `|---|${columns.map(() => "---:").join("|")}|`,
  ...SCENARIOS.map(
    (s) =>
      `| ${s.title} | ${columns
        .map((c) => mean(results.filter((r) => r.scenario === s.id && `${r.arm}${r.warned ? " + warning" : ""}` === c)))
        .join(" | ")} |`,
  ),
].join("\n");

const dir = join(import.meta.dirname, "../../../.tollgate/bench");
mkdirSync(dir, {recursive: true});
const file = join(dir, `${values.model ?? "obedient"}-${Date.now()}.json`);
writeFileSync(file, JSON.stringify(results, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2));
console.log(`\n${table}\n\nFull record: ${file}`);
