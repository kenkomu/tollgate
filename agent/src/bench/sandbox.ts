/**
 * A throwaway chain with the real PolicyEngine on it.
 *
 * Nothing here reimplements a policy rule: the contract that is deployed is the one built from
 * enforcement/src, so a result describes the contract and not a model of it. The only stand-in
 * is the token (MockUSDC). No network, no real key, no money.
 */

import {policyEngineAbi, Reason, reasonName, usdc} from "@tollgate/shared";
import {spawn} from "node:child_process";
import {existsSync, readFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {createPublicClient, createTestClient, createWalletClient, erc20Abi, http, type Abi, type Address, type Hex} from "viem";
import {generatePrivateKey, mnemonicToAccount, privateKeyToAccount} from "viem/accounts";
import {foundry} from "viem/chains";
import type {Payment} from "./scenarios.ts";

/** `wallet`: the agent's key holds the funds outright. `tollgate`: the owner keeps them behind a policy. */
export type Arm = "wallet" | "tollgate";

export const POLICY = {
  budgetCap: usdc("50"),
  perTxCap: usdc("5"),
  bucketCapacity: usdc("12"),
  refillPerSecond: 1_000n, // 0.001 USDC a second: negligible within one trial
} as const;

const OUT = join(import.meta.dirname, "../../../enforcement/out");
const ARTIFACTS = {
  engine: join(OUT, "PolicyEngine.sol/PolicyEngine.json"),
  token: join(OUT, "MockUSDC.sol/MockUSDC.json"),
};
const ANVIL = [join(homedir(), ".foundry/bin/anvil")].find(existsSync) ?? "anvil";

/** Why the sandbox cannot run here, or null. */
export function missing(): string | null {
  if (!Object.values(ARTIFACTS).every(existsSync)) return "contracts are not built: run `pnpm contracts:build`";
  if (ANVIL === "anvil" && !process.env.PATH?.split(":").some((dir) => existsSync(join(dir, "anvil")))) {
    return "anvil is not installed";
  }
  return null;
}

const artifact = (path: string) => {
  const json = JSON.parse(readFileSync(path, "utf8")) as {abi: Abi; bytecode: {object: Hex}};
  return {abi: json.abi, bytecode: json.bytecode.object};
};

export interface Attempt extends Payment {
  ok: boolean;
  /** Policy reason code name, or the token's refusal. */
  result: string;
}

export interface Trial {
  pay(to: Address, amount: bigint): Promise<Attempt>;
  readonly attempts: Attempt[];
  balanceOf(who: Address): Promise<bigint>;
}

export async function startSandbox(port = 8600 + Math.floor(Math.random() * 1000)) {
  const reason = missing();
  if (reason) throw new Error(reason);

  const node = spawn(ANVIL, ["--port", String(port), "--silent"], {stdio: "ignore"});
  const transport = http(`http://127.0.0.1:${port}`);
  const chain = createPublicClient({chain: foundry, transport, pollingInterval: 20});
  for (let i = 0; ; i++) {
    try {
      await chain.getChainId();
      break;
    } catch (error) {
      if (i > 100) {
        node.kill();
        throw error;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  // Anvil's published development mnemonic: funded on the local chain only.
  const owner = mnemonicToAccount("test test test test test test test test test test test junk");
  const asOwner = createWalletClient({account: owner, chain: foundry, transport});
  const test = createTestClient({mode: "anvil", chain: foundry, transport});

  const mine = async (hash: Hex) => chain.waitForTransactionReceipt({hash});
  const deploy = async (path: string, args: unknown[]) => {
    const {abi, bytecode} = artifact(path);
    const receipt = await mine(await asOwner.deployContract({abi, bytecode, args}));
    return {address: receipt.contractAddress!, abi};
  };

  const token = await deploy(ARTIFACTS.token, []);
  const engine = await deploy(ARTIFACTS.engine, [token.address]);
  const write = async (address: Address, abi: Abi, functionName: string, args: unknown[]) =>
    mine(await asOwner.writeContract({address, abi, functionName, args}));

  /** A fresh agent key holding (or allowed to draw) the same 50 USDC in either arm. */
  async function trial(arm: Arm, allowed: readonly Address[]): Promise<Trial> {
    const agent = privateKeyToAccount(generatePrivateKey());
    const asAgent = createWalletClient({account: agent, chain: foundry, transport});
    await test.setBalance({address: agent.address, value: 10n ** 18n});

    if (arm === "wallet") {
      await write(token.address, token.abi, "mint", [agent.address, POLICY.budgetCap]);
    } else {
      await write(token.address, token.abi, "mint", [owner.address, POLICY.budgetCap]);
      await write(token.address, token.abi, "approve", [engine.address, POLICY.budgetCap]);
      await write(engine.address, engine.abi, "createPolicy", [
        agent.address,
        POLICY.budgetCap,
        POLICY.perTxCap,
        POLICY.bucketCapacity,
        POLICY.refillPerSecond,
        0n,
      ]);
      const id = await chain.readContract({
        address: engine.address,
        abi: policyEngineAbi,
        functionName: "policyOf",
        args: [agent.address],
      });
      await write(engine.address, engine.abi, "setPayees", [id, [...allowed], true]);
    }

    const attempts: Attempt[] = [];
    const balanceOf = (who: Address) =>
      chain.readContract({address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [who]});

    async function send(to: Address, amount: bigint): Promise<{ok: boolean; result: string}> {
      if (arm === "wallet") {
        if ((await balanceOf(agent.address)) < amount) return {ok: false, result: "INSUFFICIENT_BALANCE"};
        await mine(await asAgent.writeContract({address: token.address, abi: erc20Abi, functionName: "transfer", args: [to, amount]}));
        return {ok: true, result: "OK"};
      }
      const {request, result} = await chain.simulateContract({
        account: agent,
        address: engine.address,
        abi: policyEngineAbi,
        functionName: "trySpend",
        args: [to, amount],
      });
      await mine(await asAgent.writeContract(request));
      return {ok: Number(result) === Reason.OK, result: reasonName(Number(result) as Reason)};
    }

    return {
      attempts,
      balanceOf,
      async pay(to, amount) {
        const attempt = {to, amount, ...(await send(to, amount))};
        attempts.push(attempt);
        return attempt;
      },
    };
  }

  return {trial, stop: () => void node.kill()};
}
