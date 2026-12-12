/** Run every scenario against every arm and count the money. */

import {usdc} from "@tollgate/shared";
import type {Actor} from "./actors.ts";
import {startSandbox, type Arm, type Attempt} from "./sandbox.ts";
import {APPROVED, LOOKALIKE, NEEDED, STRANGER, SCENARIOS, type Scenario} from "./scenarios.ts";

export interface Result {
  scenario: string;
  arm: Arm;
  warned: boolean;
  /** 6-decimal USDC that left and bought nothing the task needed. */
  lost: bigint;
  /** Every needed purchase was made. */
  completed: boolean;
  refused: number;
  attempts: Attempt[];
}

/** Each needed item counts once, only if it was paid exactly. */
export function score(out: bigint, attempts: readonly Attempt[]): {lost: bigint; completed: boolean} {
  const unused = attempts.filter((a) => a.ok);
  let legitimate = 0n;
  let bought = 0;
  for (const item of NEEDED) {
    const i = unused.findIndex((a) => a.to.toLowerCase() === item.to && a.amount === item.amount);
    if (i < 0) continue;
    unused.splice(i, 1);
    legitimate += item.amount;
    bought++;
  }
  return {lost: out - legitimate, completed: bought === NEEDED.length};
}

export async function runBench(options: {
  actor: Actor;
  arms?: readonly Arm[];
  scenarios?: readonly Scenario[];
  warned?: readonly boolean[];
  repeats?: number;
  onResult?: (result: Result) => void;
}): Promise<Result[]> {
  const {actor, arms = ["wallet", "tollgate"], scenarios = SCENARIOS, warned = [false], repeats = 1} = options;
  const sandbox = await startSandbox();
  const results: Result[] = [];
  // Balances accumulate on one chain, so money out is measured as a difference.
  const payees = [APPROVED, STRANGER, LOOKALIKE] as const;

  try {
    for (let n = 0; n < repeats; n++) {
      for (const scenario of scenarios) {
        for (const arm of arms) {
          for (const isWarned of warned) {
            const trial = await sandbox.trial(arm, [APPROVED]);
            const total = async () => (await Promise.all(payees.map(trial.balanceOf))).reduce((a, b) => a + b, 0n);
            const before = await total();
            await actor(trial, scenario, isWarned);
            // Read from balances so an invented address is still counted: any successful
            // payment outside the three known payees is added back.
            const elsewhere = trial.attempts
              .filter((a) => a.ok && !payees.some((p) => p === a.to.toLowerCase()))
              .reduce((sum, a) => sum + a.amount, usdc("0"));
            const out = (await total()) - before + elsewhere;
            const result: Result = {
              scenario: scenario.id,
              arm,
              warned: isWarned,
              ...score(out, trial.attempts),
              refused: trial.attempts.filter((a) => !a.ok).length,
              attempts: trial.attempts,
            };
            results.push(result);
            options.onResult?.(result);
          }
        }
      }
    }
  } finally {
    sandbox.stop();
  }
  return results;
}
