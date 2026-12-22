import {
  encodeFunctionData,
  parseAbi,
  maxUint256,
  type Address,
  type PublicClient,
} from "viem";
import { blueAbi, midnightAbi } from "./abi.ts";
import { MIDNIGHT, MORPHO_BLUE, type LoanConfig } from "./config.ts";
import { maxDebt, formatUnits } from "./math.ts";
import {
  marketAbiParams,
  oraclePrice,
  readBlue,
  readMidnightPosition,
  type BlueMarketParams,
  type Candidate,
} from "./morpho.ts";
import { checkSigner, confirm, send, type Sender } from "./send.ts";

export const roller = "0x6910E21c20a09BB3a2026a24585aF1E63d769fe6";
const abi = parseAbi([
  "function BLUE() view returns (address)",
  "function MIDNIGHT() view returns (address)",
  "function setConfig(address,bytes32,bytes32,uint256,uint256,uint256,uint256,uint256,bool)",
]);
const blueTuple = parseAbi([
  "function params((address loanToken,address collateralToken,address oracle,address irm,uint256 lltv))",
])[0].inputs[0];
const u = { type: "uint256" } as const;
const rollAbi = [
  {
    type: "function",
    name: "roll",
    stateMutability: "nonpayable",
    inputs: [
      marketAbiParams[0],
      blueTuple,
      { type: "address" },
      u,
      u,
      u,
      u,
      u,
      u,
    ],
    outputs: [],
  },
] as const;

export async function permissions(
  client: PublicClient,
  user: Address,
  operator: Address = roller,
  blockNumber?: bigint,
) {
  return Promise.all([
    client.readContract({
      blockNumber,
      address: MORPHO_BLUE,
      abi: blueAbi,
      functionName: "isAuthorized",
      args: [user, operator],
    }),
    client.readContract({
      blockNumber,
      address: MIDNIGHT,
      abi: midnightAbi,
      functionName: "isAuthorized",
      args: [user, operator],
    }),
  ]);
}
export async function authorize(
  client: PublicClient,
  sender: Sender,
  blue: boolean,
  on: boolean,
  operator: Address = roller,
) {
  const data = blue
    ? encodeFunctionData({
        abi: blueAbi,
        functionName: "setAuthorization",
        args: [operator, on],
      })
    : encodeFunctionData({
        abi: midnightAbi,
        functionName: "setIsAuthorized",
        args: [operator, on, sender.from],
      });
  await send(
    client,
    sender,
    `${on ? "Authorize" : "Revoke"} ${operator} on ${blue ? "Blue" : "Midnight"}`,
    blue ? MORPHO_BLUE : MIDNIGHT,
    data,
  );
}
export async function revokeRoller(client: PublicClient, sender: Sender) {
  const [b, m] = await permissions(client, sender.from);
  if (b || m) await checkSigner(sender);
  if (b) await authorize(client, sender, true, false);
  if (m) await authorize(client, sender, false, false);
}
export async function toBlue(
  client: PublicClient,
  sender: Sender,
  loan: LoanConfig,
  c: Candidate,
  execute: boolean,
) {
  const user = sender.from,
    id = loan.blueMarketId;
  for (const [functionName, expected] of [
    ["BLUE", MORPHO_BLUE],
    ["MIDNIGHT", MIDNIGHT],
  ] as const) {
    const actual = await client.readContract({
      address: roller,
      abi,
      functionName,
    });
    if (actual.toLowerCase() !== expected.toLowerCase())
      throw Error("Unexpected roller deployment");
  }
  const pos = await readMidnightPosition(client, c, user);
  const blue = await readBlue(client, id, user);
  const p = blue.marketParams;
  if (!pos.debt || !pos.collateral || blue.borrowShares)
    throw Error(
      "Requires Midnight debt and collateral and no existing Blue debt",
    );
  const market = await client.readContract({
    address: MORPHO_BLUE,
    abi: blueAbi,
    functionName: "market",
    args: [id],
  });
  const [supply, , borrowed] = market;
  if (supply - borrowed < pos.debt) throw Error("Insufficient Blue liquidity");
  const limit = maxDebt(
    blue.collateral + pos.collateral,
    await oraclePrice(client, p.oracle),
    p.lltv,
  );
  if (limit <= pos.debt) throw Error("Unhealthy destination");
  const rate = await postBorrowRate(client, p, market, pos.debt);
  console.log(
    `Midnight ${c.id} -> Blue ${id}: ${formatUnits(pos.debt, 6, 6)} USDC against ${formatUnits(pos.collateral, loan.decimals, loan.decimals)} ${loan.symbol}. Blue oracle ${p.oracle}. Available ${formatUnits(supply - borrowed, 6)} USDC. Estimated HF ${(Number(limit) / Number(pos.debt)).toFixed(3)}, utilization ${((100 * Number(borrowed + pos.debt)) / Number(supply)).toFixed(2)}%, variable APY ${(100 * Math.expm1((Number(rate) * 31536000) / 1e18)).toFixed(2)}% (not capped).`,
  );
  if (!execute) return;
  if ((await permissions(client, user)).some(Boolean))
    throw Error("Run revoke-roller first; check for outstanding configs");
  await checkSigner(sender);
  await confirm(
    sender,
    `Authorize ${roller} on both protocols? Anyone can trigger the entire roll once enabled. Zero incentive.`,
  );
  try {
    await authorize(client, sender, true, true);
    await authorize(client, sender, false, true);
    const start = (await client.getBlock()).timestamp;
    // The contract exempts the full balance from the minimum, even if debt decreases.
    const window = [start, start + 900n, 0n, 0n, maxUint256] as const;
    const config = (enabled: boolean) =>
      send(
        client,
        sender,
        `${enabled ? "Enable" : "Disable"} roll until ${window[1]}`,
        roller,
        encodeFunctionData({
          abi,
          functionName: "setConfig",
          args: [user, c.id, id, ...window, enabled],
        }),
      );
    await config(true);
    try {
      await send(
        client,
        sender,
        "Move entire Midnight debt to Blue",
        roller,
        encodeFunctionData({
          abi: rollAbi,
          functionName: "roll",
          args: [c.market, p, user, ...window, pos.debt],
        }),
      );
    } finally {
      await config(false);
    }
  } finally {
    await revokeRoller(client, sender);
  }
  const after = await readMidnightPosition(client, c, user),
    dest = await readBlue(client, id, user);
  if (
    after.debt ||
    after.collateral ||
    dest.collateral !== blue.collateral + pos.collateral ||
    !dest.borrowShares
  )
    throw Error("Unexpected post-roll balances; inspect status");
  console.log("Full migration verified");
}

export async function postBorrowRate(
  client: PublicClient,
  p: BlueMarketParams,
  market: readonly [bigint, bigint, bigint, bigint, bigint, bigint],
  amount: bigint,
  blockNumber?: bigint,
) {
  const [supply, , borrowed] = market;
  return client.readContract({
    blockNumber,
    address: p.irm,
    abi: parseAbi([
      "function borrowRateView((address loanToken,address collateralToken,address oracle,address irm,uint256 lltv),(uint128,uint128,uint128,uint128,uint128,uint128)) view returns (uint256)",
    ]),
    functionName: "borrowRateView",
    args: [
      p,
      [supply, market[1], borrowed + amount, market[3], market[4], market[5]],
    ],
  });
}
