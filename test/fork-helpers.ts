import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { after, before } from "node:test";
import { promisify } from "node:util";
import {
  createTestClient,
  http,
  parseAbi,
  publicActions,
  walletActions,
  type Address,
} from "viem";
import { DEFAULT_RPC, MORPHO_BLUE, USDC } from "../src/config.ts";

// Shared setup for the fork tests: an anvil fork of Ethereum mainnet that impersonates the real account.
// Env: FORK_URL (default: public RPC), FORK_ACCOUNT (default: $ETH_FROM; required), MATURITY (default: 2026-12-25),
// ROLL_MATURITY (default: 2027-03-26).
const FORK_URL = process.env.FORK_URL ?? DEFAULT_RPC;
const account = process.env.FORK_ACCOUNT ?? process.env.ETH_FROM;
if (!account)
  throw new Error(
    "set FORK_ACCOUNT (or ETH_FROM) to the account to impersonate on the fork",
  );
export const USER = account as Address;
export const MATURITY = process.env.MATURITY ?? "2026-12-25";
export const ROLL_MATURITY = process.env.ROLL_MATURITY ?? "2027-03-26";
export const isoDate = (ts: bigint) =>
  new Date(Number(ts) * 1000).toISOString().slice(0, 10);
const PORT = 8547;
const transferAbi = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
]);
const LOCAL = `http://127.0.0.1:${PORT}`;

export const client = createTestClient({
  mode: "anvil",
  transport: http(LOCAL),
})
  .extend(publicActions)
  .extend(walletActions);

export async function cli(...args: string[]) {
  const { stdout } = await promisify(execFile)(
    "node",
    [
      "src/cli.ts",
      ...args,
      ...(process.env.MARKET && !args.includes("--market")
        ? ["--market", process.env.MARKET]
        : []),
      "--from",
      USER,
      "--rpc-url",
      LOCAL,
      ...(args.includes("--signer") ? [] : ["--signer", "unlocked"]),
      "--yes",
    ],
    { maxBuffer: 10 * 1024 * 1024 },
  ).catch((err) => {
    throw new Error(
      `cli ${args.join(" ")} failed:\n${err.stdout}\n${err.stderr}`,
    );
  });
  console.log(stdout);
  return stdout;
}

// Gives the impersonated account USDC on the fork, taken from Morpho Blue's balance.
export async function fundUsdc(amount: bigint) {
  await client.setBalance({ address: MORPHO_BLUE, value: 10n ** 18n });
  await client.impersonateAccount({ address: MORPHO_BLUE });
  await client.writeContract({
    account: MORPHO_BLUE,
    chain: null,
    address: USDC,
    abi: transferAbi,
    functionName: "transfer",
    args: [USER, amount],
  });
}

// Starts anvil before the file's tests and stops it after.
export function useAnvilFork() {
  let anvil: ChildProcess;
  before(async () => {
    // Refuse to impersonate on an existing node that happens to be on the test port.
    await new Promise<void>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(PORT, "127.0.0.1", () => probe.close(() => resolve()));
    });
    anvil = spawn(
      "anvil",
      [
        "--fork-url",
        FORK_URL,
        "--port",
        String(PORT),
        "--auto-impersonate",
        "--silent",
      ],
      { stdio: "inherit" },
    );
    for (let i = 0; i < 100; i++) {
      try {
        if (anvil.exitCode !== null) throw Error("Anvil exited");
        await client.getBlockNumber();
        const response = await fetch(LOCAL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "anvil_nodeInfo",
            params: [],
          }),
        });
        if (!(await response.json()).result || anvil.exitCode !== null)
          throw Error("Expected Anvil");
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    throw new Error("anvil did not start");
  });
  after(() => anvil?.kill());
}
