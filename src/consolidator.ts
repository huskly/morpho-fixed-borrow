import { readFileSync } from "node:fs";
import {
  encodeAbiParameters,
  encodeDeployData,
  getAddress,
  pad,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { MIDNIGHT, SWAP_ROUTER, UNISWAP_QUOTER } from "./config.ts";
import { marketAbiParams, type MidnightMarket } from "./morpho.ts";

export const consolidatorAbi = parseAbi([
  "constructor(address midnight, address router)",
  "function MIDNIGHT() view returns (address)",
  "function ROUTER() view returns (address)",
  "error OnlyMidnight()",
  "error InvalidReceiver()",
  "error LoanTokenMismatch()",
  "error SameMarket()",
  "error InsufficientProceeds()",
  "error SlippageExceeded()",
  "error PartialSwap()",
  "error TokenCallFailed()",
]);

const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

type Artifact = {
  bytecode: { object: Hex };
  deployedBytecode: {
    object: Hex;
    immutableReferences?: Record<string, { start: number; length: number }[]>;
  };
};

function artifact(): Artifact {
  const path = new URL(
    "../contracts/out/MidnightConsolidateCallback.sol/MidnightConsolidateCallback.json",
    import.meta.url,
  );
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Artifact;
  } catch {
    throw new Error(
      "consolidation callback build not found; run `forge build` in contracts/",
    );
  }
}

export function consolidatorDeployData(): Hex {
  return encodeDeployData({
    abi: consolidatorAbi,
    bytecode: artifact().bytecode.object,
    args: [MIDNIGHT, SWAP_ROUTER],
  });
}

// Refuses a consolidation callback whose runtime code differs from the local build (immutables excluded), or that
// is wired to other Midnight or router addresses.
export async function verifyConsolidator(
  client: PublicClient,
  address: Address,
): Promise<void> {
  const code = (await client.getCode({ address }))?.toLowerCase() ?? "0x";
  const { object, immutableReferences = {} } = artifact().deployedBytecode;
  const expected = object.toLowerCase();
  const immutable = new Uint8Array((expected.length - 2) / 2);
  for (const refs of Object.values(immutableReferences))
    for (const { start, length } of refs)
      immutable.fill(1, start, start + length);
  const matches =
    code.length === expected.length &&
    immutable.every(
      (isImmutable, i) =>
        isImmutable === 1 ||
        code.slice(2 + 2 * i, 4 + 2 * i) ===
          expected.slice(2 + 2 * i, 4 + 2 * i),
    );
  if (!matches)
    throw new Error(
      `${address} does not match the local build of MidnightConsolidateCallback`,
    );
  // The getters below read one copy of each immutable; every copy must hold the same, expected address.
  const wired = new Set(
    [MIDNIGHT, SWAP_ROUTER].map((a) =>
      pad(a, { size: 32 }).slice(2).toLowerCase(),
    ),
  );
  for (const refs of Object.values(immutableReferences)) {
    const values = new Set(
      refs.map(({ start, length }) =>
        code.slice(2 + 2 * start, 2 + 2 * (start + length)),
      ),
    );
    if (values.size !== 1 || !wired.has([...values][0]))
      throw new Error(
        `${address} embeds addresses other than Midnight and SwapRouter02`,
      );
  }
  const [midnight, router] = await Promise.all([
    client.readContract({
      address,
      abi: consolidatorAbi,
      functionName: "MIDNIGHT",
    }),
    client.readContract({
      address,
      abi: consolidatorAbi,
      functionName: "ROUTER",
    }),
  ]);
  if (
    getAddress(midnight) !== getAddress(MIDNIGHT) ||
    getAddress(router) !== getAddress(SWAP_ROUTER)
  )
    throw new Error(
      `consolidation callback ${address} is wired to ${midnight}/${router}, not Midnight/SwapRouter02`,
    );
}

// MidnightConsolidateCallback.CallbackData{Market[] sources; uint256 targetIndex; uint24 poolFee; uint256 minSwapOut}
export function consolidateCallbackData(
  sources: MidnightMarket[],
  targetIndex: number,
  poolFee: number,
  minSwapOut: bigint,
): Hex {
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          {
            name: "sources",
            type: "tuple[]",
            components: marketAbiParams[0].components,
          },
          { name: "targetIndex", type: "uint256" },
          { name: "poolFee", type: "uint24" },
          { name: "minSwapOut", type: "uint256" },
        ],
      },
    ],
    [{ sources, targetIndex: BigInt(targetIndex), poolFee, minSwapOut }],
  );
}

// Uniswap QuoterV2: output of an exact-input swap through one v3 pool at the current block.
export async function quoteSwap(
  client: PublicClient,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  fee: number,
  blockNumber?: bigint,
): Promise<bigint> {
  const { result } = await client.simulateContract({
    blockNumber,
    address: UNISWAP_QUOTER,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}
