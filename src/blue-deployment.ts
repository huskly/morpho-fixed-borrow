import { readFileSync } from "node:fs";
import {
  padHex,
  getAddress,
  parseAbi,
  type Abi,
  type Hex,
  type Address,
  type PublicClient,
} from "viem";
import { checkSigner, readAfterSend, send, type Sender } from "./send.ts";

export function artifact() {
  return JSON.parse(
    readFileSync(
      new URL(
        "../contracts/out/BlueConsolidator.sol/BlueConsolidator.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    abi: Abi;
    bytecode: { object: Hex };
    deployedBytecode: {
      object: Hex;
      immutableReferences: Record<string, { start: number; length: number }[]>;
    };
  };
}
export function expectedRuntime(
  code: Hex,
  offsets: number[],
  owner: Address,
): Hex {
  if (!offsets.length) throw Error("Missing immutable owner");
  const word = padHex(owner).slice(2);
  let runtime = code;
  for (const offset of offsets) {
    const i = 2 + 2 * offset;
    if (offset < 0 || runtime.slice(i, i + 64) !== "0".repeat(64))
      throw Error("Invalid immutable offset");
    runtime = `0x${runtime.slice(2, i)}${word}${runtime.slice(i + 64)}`;
  }
  return runtime.toLowerCase() as Hex;
}
export async function verifyBlueDeployment(
  client: PublicClient,
  address: Address,
  owner: Address,
  blockNumber?: bigint,
) {
  const { object, immutableReferences } = artifact().deployedBytecode;
  const refs = Object.values(immutableReferences);
  if (refs.length !== 1 || refs[0].some((r) => r.length !== 32))
    throw Error("Unexpected immutable layout");
  const expected = expectedRuntime(
    object,
    refs[0].map((r) => r.start),
    owner,
  );
  if (
    (await client.getCode({ address, blockNumber }))?.toLowerCase() !==
      expected ||
    getAddress(
      await client.readContract({
        address,
        abi: parseAbi(["function owner() view returns (address)"]),
        functionName: "owner",
        blockNumber,
      }),
    ) !== owner
  )
    throw Error("Wrong consolidator code or owner");
}
export async function deployBlue(client: PublicClient, sender: Sender) {
  await checkSigner(sender);
  const address = await send(
    client,
    sender,
    "Deploy unaudited owner-only Blue consolidator",
    undefined,
    artifact().bytecode.object,
  );
  if (!address) throw Error("Missing deployment address");
  console.log(`BLUE_CONSOLIDATOR=${address}`);
  await readAfterSend((block) =>
    verifyBlueDeployment(client, address, sender.from, block),
  );
}
