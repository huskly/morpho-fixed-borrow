import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  getAddress,
  parseAbi,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { blueAbi, callbackAbi, erc20Abi, midnightAbi } from "./abi.ts";
import { consolidatorAbi } from "./consolidator.ts";

export type SignerOptions =
  { kind: "trezor"; hdPath?: string } | { kind: "unlocked" };

export type Sender = {
  from: Address;
  rpcUrl: string;
  signer: SignerOptions;
  yes: boolean;
};

const errorAbis: Abi[] = [
  midnightAbi,
  callbackAbi,
  consolidatorAbi,
  parseAbi([
    "error InvalidCallback()",
    "error NotOwner()",
    "error UnsafeOperation()",
  ]),
  blueAbi,
  erc20Abi,
];

function run(
  cmd: string,
  args: string[],
  stdin: "inherit" | "ignore" = "inherit",
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [stdin, "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(out)
        : reject(new Error(`${cmd} exited with code ${code}`)),
    );
  });
}

function signerArgs(s: SignerOptions, from: Address): string[] {
  if (s.kind === "unlocked") return ["--unlocked", "--from", from];
  return [
    "--trezor",
    ...(s.hdPath ? ["--mnemonic-derivation-path", s.hdPath] : []),
  ];
}

// Refuses to continue unless the Trezor account at the chosen path is the expected address.
export async function checkSigner(sender: Sender): Promise<void> {
  if (sender.signer.kind !== "trezor") return;
  console.log(
    "Reading address from Trezor (confirm on the device if asked)...",
  );
  const out = await run("cast", [
    "wallet",
    "address",
    ...signerArgs(sender.signer, sender.from),
  ]);
  const addr = getAddress(out.trim());
  if (addr !== sender.from)
    throw new Error(
      `Trezor address ${addr} does not match --from ${sender.from}. Check --hd-path.`,
    );
  console.log(`Trezor address OK: ${addr}`);
}

export async function confirm(sender: Sender, question: string): Promise<void> {
  if (sender.yes) return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  if (answer.trim().toLowerCase() !== "y") throw new Error("Aborted by user.");
}

export function describeRevert(err: unknown): string {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (
      revert instanceof ContractFunctionRevertedError &&
      (revert.reason || revert.data?.errorName)
    ) {
      return revert.reason ?? revert.data!.errorName;
    }
    const raw = err.walk(
      (e) => typeof (e as { data?: unknown }).data === "string",
    ) as { data?: Hex } | null;
    if (raw?.data) {
      for (const abi of errorAbis) {
        try {
          const { errorName, args } = decodeErrorResult({
            abi,
            data: raw.data,
          });
          return errorName === "Error" && typeof args?.[0] === "string"
            ? args[0]
            : errorName;
        } catch {
          continue;
        }
      }
    }
    // e.g. anvil's "EVM error NotActivated" behind viem's generic "An internal error was received."
    return err.details && err.details !== err.shortMessage
      ? `${err.shortMessage} (${err.details})`
      : err.shortMessage;
  }
  return String(err);
}

// Block of the last transaction this process sent. Load-balanced RPCs can answer the next call from a node that
// has not seen that block yet (e.g. a repay simulated without the approval that was just mined), so simulations
// are pinned to at least this block and retried briefly.
let lastSentBlock = 0n;
// Retry reads only, never signing or broadcasting. Preserve a fixed receipt block across attempts.
export async function readAfterSend<T>(
  read: (block: bigint) => Promise<T>,
  block = lastSentBlock,
  attempts = 4,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read(block);
    } catch (err) {
      if (attempt === attempts) throw err;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}
export function checkDeadline(deadline: bigint, now: bigint) {
  if (deadline <= now + 60n)
    throw Error("Too close to the signed deadline; review a new preview");
}

async function simulate(
  client: PublicClient,
  from: Address,
  to: Address | undefined,
  data: Hex,
): Promise<void> {
  await readAfterSend(
    async (block) => {
      const latest = await client.getBlockNumber();
      await client.call({
        account: from,
        to,
        data,
        blockNumber: latest > block ? latest : block,
      });
    },
    lastSentBlock,
    lastSentBlock === 0n ? 1 : 4,
  );
}

// Simulates the call from the user's address, then (after confirmation) signs and sends it with `cast send`.
// Without `to`, `data` is contract creation code and the new contract's address is returned.
export async function send(
  client: PublicClient,
  sender: Sender,
  label: string,
  to: Address | undefined,
  data: Hex,
  deadline?: bigint,
): Promise<Address | undefined> {
  console.log(`\n--- ${label}`);
  console.log(`to:   ${to ?? "(contract creation)"}`);
  console.log(`data: ${data}`);
  try {
    await simulate(client, sender.from, to, data);
  } catch (err) {
    throw new Error(`Simulation of "${label}" failed: ${describeRevert(err)}`, {
      cause: err,
    });
  }
  console.log("simulation: OK");
  await confirm(sender, `Send "${label}"?`);
  // Time spent at the prompt can invalidate a simulation. Never silently extend the deadline.
  if (deadline !== undefined)
    checkDeadline(deadline, (await client.getBlock()).timestamp);
  if (sender.signer.kind === "trezor")
    console.log(
      "Confirm the transaction on the Trezor. Check that 'to' matches the address above.",
    );
  const out = await run("cast", [
    "send",
    "--json",
    "--rpc-url",
    sender.rpcUrl,
    ...signerArgs(sender.signer, sender.from),
    ...(to ? [to, data] : ["--create", data]),
  ]);
  const receipt = JSON.parse(out) as {
    status: string;
    transactionHash: Hex;
    blockNumber: string | number;
    contractAddress?: Address | null;
  };
  if (receipt.status !== "0x1" && receipt.status !== "1")
    throw new Error(`Transaction ${receipt.transactionHash} reverted`);
  lastSentBlock = BigInt(receipt.blockNumber);
  console.log(`sent: ${receipt.transactionHash}`);
  return receipt.contractAddress
    ? getAddress(receipt.contractAddress)
    : undefined;
}
