# 0011: Measure loss from hijacked agents against the real contract

## Context

That the contract refuses over-limit payments is already covered by tests and `pnpm attack`.
The open question is what a fooled agent can still lose inside the limits.

## Decision

A benchmark in `agent/src/bench/` deploys `PolicyEngine` to a local Anvil chain and compares it
with an unprotected wallet. Loss is read from token balances. A scripted obedient agent gives the
worst case for free; a real model is opt-in because it costs money. No policy rule is
reimplemented in TypeScript.

## Consequences

Results describe the deployed code. Running it needs Foundry. The test skips where the contracts
are not built.
