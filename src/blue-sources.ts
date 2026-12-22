import {
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  slice,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { CHAIN_ID, MIDNIGHT, USDC } from "./config.ts";
import { midnightAbi } from "./abi.ts";
import {
  marketAbiParams,
  midnightMarketId,
  matchingCollateralIndex,
  type BlueMarketParams,
} from "./morpho.ts";

export function decodeSource(id: Hex, code: Hex) {
  const [tuple] = decodeAbiParameters(marketAbiParams, code);
  const market = { ...tuple, collateralParams: [...tuple.collateralParams] };
  if (
    encodeAbiParameters(marketAbiParams, [market]) !== code.toLowerCase() ||
    midnightMarketId(market) !== id.toLowerCase() ||
    market.chainId !== CHAIN_ID ||
    market.midnight !== getAddress(MIDNIGHT) ||
    market.loanToken !== getAddress(USDC)
  )
    throw Error("Invalid Midnight market");
  return market;
}
export function sourceId(name: string): Hex {
  const id = process.env[name];
  if (!id || !/^0x[0-9a-f]{64}$/i.test(id))
    throw Error(`Set ${name} to a Midnight market ID`);
  return id as Hex;
}
export async function readSource(
  client: PublicClient,
  id: Hex,
  user: Address,
  blue: BlueMarketParams,
  maturity: string,
  blockNumber: bigint,
) {
  // Midnight stores the ABI tuple as runtime code at its CREATE2 address.
  const code = await client.getCode({
    address: getAddress(slice(id, 12)),
    blockNumber,
  });
  if (!code) throw Error("Missing Midnight market");
  const market = decodeSource(id, code);
  const index = matchingCollateralIndex(blue, market);
  if (
    index < 0 ||
    new Date(Number(market.maturity) * 1000).toISOString().slice(0, 10) !==
      maturity
  )
    throw Error("Unexpected source market or maturity");
  const base = { address: MIDNIGHT, abi: midnightAbi, blockNumber };
  const [[, , , , debt], amounts] = await Promise.all([
    client.readContract({
      ...base,
      functionName: "position",
      args: [id, user],
    }),
    Promise.all(
      market.collateralParams.map((_, i) =>
        client.readContract({
          ...base,
          functionName: "collateral",
          args: [id, user, BigInt(i)],
        }),
      ),
    ),
  ]);
  if (amounts.some((a, i) => i !== index && a !== 0n))
    throw Error("Unexpected additional Midnight collateral");
  return { market, index: BigInt(index), debt, collateral: amounts[index] };
}
