import {
  encodeFunctionData,
  getAddress,
  type PublicClient,
  type Address,
} from "viem";
import { LOANS, MORPHO_BLUE, SWAP_POOL_FEE, USDC } from "./config.ts";
import { blueAbi, erc20Abi } from "./abi.ts";
import { maxDebt as limit, formatUnits, parseUnits } from "./math.ts";
import { readBlue, oraclePrice } from "./morpho.ts";
import { quoteSwap } from "./consolidator.ts";
import { readSource, sourceId } from "./blue-sources.ts";
import { authorize, permissions, postBorrowRate } from "./to-blue.ts";
import { artifact, verifyBlueDeployment } from "./blue-deployment.ts";
import {
  checkSigner,
  confirm,
  send,
  readAfterSend,
  checkDeadline,
  type Sender,
} from "./send.ts";

export function swapFloor(
  quote: bigint,
  percent: string,
  approvedMin?: bigint,
) {
  if (approvedMin !== undefined) {
    if (quote < approvedMin)
      throw Error("Swap quote below approved minimum; review a new preview");
    return approvedMin;
  }
  if (!/^\d+(?:\.\d{1,2})?$/.test(percent)) throw Error("Invalid slippage");
  const bps = parseUnits(percent, 2);
  if (bps > 500n) throw Error("Slippage exceeds 5%");
  const floor = (quote * (10000n - bps)) / 10000n;
  if (!floor) throw Error("Zero minimum");
  return floor;
}
const target = LOANS.cbbtc.blueMarketId;
const usd = (x: bigint) => formatUnits(x, 6, 6);
const btc = (x: bigint) => formatUnits(x, 8, 8);
async function positions(
  client: PublicClient,
  user: Address,
  maturity: string,
  blockNumber: bigint,
) {
  const [w, b] = await Promise.all(
    [LOANS.wbtc, LOANS.cbbtc].map((l) =>
      readBlue(client, l.blueMarketId, user, blockNumber),
    ),
  );
  const sources = await Promise.all([
    readSource(
      client,
      sourceId("WBTC_MIDNIGHT_ID"),
      user,
      w.marketParams,
      maturity,
      blockNumber,
    ),
    readSource(
      client,
      sourceId("CBBTC_MIDNIGHT_ID"),
      user,
      b.marketParams,
      maturity,
      blockNumber,
    ),
  ]);
  return { sources, b, input: w.marketParams.collateralToken };
}
export async function previewBlue(
  client: PublicClient,
  user: Address,
  maturity: string,
  slippage: string,
  approved?: { minOut: bigint; deadline: bigint },
) {
  const { number: blockNumber, timestamp } = await client.getBlock();
  const { sources, b, input } = await positions(
    client,
    user,
    maturity,
    blockNumber,
  );
  const [w, c] = sources,
    p = b.marketParams,
    expiry = w.market.maturity;
  if (
    expiry !== c.market.maturity ||
    timestamp + 1n >= expiry ||
    sources.some((s) => !s.debt || !s.collateral) ||
    b.borrowShares
  )
    throw Error(
      "Requires two active loans at the same maturity and no cbBTC Blue debt",
    );
  const payoff = w.debt + c.debt,
    maxDebt = payoff + 1n;
  const [market, cash, price, quote] = await Promise.all([
    client.readContract({
      address: MORPHO_BLUE,
      abi: blueAbi,
      functionName: "market",
      args: [target],
      blockNumber,
    }),
    client.readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [MORPHO_BLUE],
      blockNumber,
    }),
    oraclePrice(client, p.oracle, blockNumber),
    quoteSwap(
      client,
      input,
      p.collateralToken,
      w.collateral,
      SWAP_POOL_FEE,
      blockNumber,
    ),
  ]);
  const [supply, , borrowed] = market;
  if (supply < borrowed + payoff || cash < 2n * payoff)
    throw Error(
      "Insufficient Blue liquidity for simultaneous flash loan and borrow",
    );
  const minOut = swapFloor(quote, slippage, approved?.minOut);
  const capacity = (out: bigint) =>
    limit(b.collateral + c.collateral + out, price, p.lltv);
  if (capacity(minOut) <= maxDebt)
    throw Error("Unsafe destination at swap minimum");
  const hf = (out: bigint) =>
    (Number(capacity(out)) / Number(maxDebt)).toFixed(3);
  const rate = await postBorrowRate(client, p, market, payoff, blockNumber);
  const deadline =
    approved?.deadline ??
    (timestamp + 900n < expiry ? timestamp + 900n : expiry - 1n);
  console.log(`Blue refinance at block ${blockNumber}, deadline ${new Date(Number(deadline) * 1000).toISOString()}
Repay ${maturity} at face value: WBTC ${usd(w.debt)} + cbBTC ${usd(c.debt)} = ${usd(payoff)} USDC. Variable interest starts immediately.
Debt cap incl. rounding: ${usd(maxDebt)} USDC. Existing Blue collateral ${btc(b.collateral)} cbBTC.
Swap ${btc(w.collateral)} WBTC for ~${btc(quote)} cbBTC (${(Number(quote) / Number(w.collateral)).toFixed(8)} cbBTC/WBTC); minimum ${btc(minOut)} cbBTC (${slippage}% below original quote, not parity).
Supply ${btc(c.collateral)} cbBTC plus swap output. HF ${hf(quote)}, minimum-output HF ${hf(minOut)}.
Blue ${target}, oracle ${p.oracle}, available ${usd(supply - borrowed)} USDC.
Estimated utilization ${((100 * Number(borrowed + payoff)) / Number(supply)).toFixed(2)}%, variable APY ${(100 * Math.expm1((Number(rate) * 31536000) / 1e18)).toFixed(2)}% (uncapped).`);
  return {
    sources,
    previousCollateral: b.collateral,
    minOut,
    maxDebt,
    deadline,
  };
}
function deployment() {
  if (!process.env.BLUE_CONSOLIDATOR) throw Error("Set BLUE_CONSOLIDATOR");
  return getAddress(process.env.BLUE_CONSOLIDATOR);
}
export async function blueStatus(
  client: PublicClient,
  user: Address,
  maturity: string,
) {
  const block = (await client.getBlock()).number;
  const {
    sources: [w, c],
    b,
  } = await positions(client, user, maturity, block);
  console.log(
    `Block ${block}. Midnight: WBTC ${usd(w.debt)} USDC / ${btc(w.collateral)} WBTC; cbBTC ${usd(c.debt)} USDC / ${btc(c.collateral)} cbBTC. Blue: ${usd(b.debt)} USDC (stored, before pending interest) / ${btc(b.collateral)} cbBTC.`,
  );
  if (process.env.BLUE_CONSOLIDATOR)
    console.log(
      "Operator",
      deployment(),
      "permissions [Blue, Midnight]:",
      await permissions(client, user, deployment(), block),
    );
}
export async function recover(
  client: PublicClient,
  sender: Sender,
  protocol: string,
) {
  if (protocol !== "blue" && protocol !== "midnight")
    throw Error("Specify --protocol blue or midnight");
  const address = deployment(),
    isBlue = protocol === "blue";
  if (!(await permissions(client, sender.from, address))[isBlue ? 0 : 1])
    return console.log("Already revoked");
  await checkSigner(sender);
  await authorize(client, sender, isBlue, false, address);
  if (
    (
      await readAfterSend((block) =>
        permissions(client, sender.from, address, block),
      )
    )[isBlue ? 0 : 1]
  )
    throw Error("Permission still active");
}
export async function consolidateBlue(
  client: PublicClient,
  sender: Sender,
  maturity: string,
  slippage: string,
  execute: boolean,
) {
  const user = sender.from;
  const op = await previewBlue(client, user, maturity, slippage);
  if (!execute) return;
  const address = deployment();
  await verifyBlueDeployment(client, address, user);
  const prior = await permissions(client, user, address);
  console.log(
    `Operator ${address}. Previous permissions [Blue, Midnight]:`,
    prior,
  );
  console.log(
    "If interrupted, check receipts and run revoke-blue-consolidator --protocol blue or --protocol midnight only for newly granted permissions.",
  );
  await confirm(
    sender,
    "Proceed with these bounds using the unaudited consolidator?",
  );
  await checkSigner(sender);
  const grants: number[] = [];
  let pendingGrant: number | undefined;
  try {
    for (const i of [0, 1])
      if (!prior[i]) {
        pendingGrant = i;
        await authorize(client, sender, i === 0, true, address);
        pendingGrant = undefined;
        grants.push(i);
      }
    const fresh = await previewBlue(client, user, maturity, slippage, op);
    checkDeadline(op.deadline, (await client.getBlock()).timestamp);
    if (
      fresh.previousCollateral !== op.previousCollateral ||
      fresh.sources.some(
        (s, i) =>
          s.debt !== op.sources[i].debt ||
          s.collateral !== op.sources[i].collateral,
      )
    )
      throw Error("Terms changed; review a new preview");
    console.log(
      `Signing original deadline ${new Date(Number(op.deadline) * 1000).toISOString()} and minimum ${btc(op.minOut)} cbBTC, not a replacement quote.`,
    );
    const data = encodeFunctionData({
      abi: artifact().abi,
      functionName: "execute",
      args: [op],
    });
    // send simulates these exact bytes before requesting a signature.
    console.log("If receipt is unknown, inspect chain state before retrying.");
    await send(
      client,
      sender,
      "Refinance both Midnight debts into Blue",
      address,
      data,
      op.deadline,
    );
    console.log(
      "Refinance mined successfully. Do not retry if verification fails.",
    );
    const after = await readAfterSend((block) =>
      positions(client, user, maturity, block),
    );
    if (
      after.sources.some((s) => s.debt || s.collateral) ||
      after.b.debt < op.maxDebt - 1n ||
      after.b.debt > op.maxDebt ||
      after.b.collateral <
        op.previousCollateral + op.sources[1].collateral + op.minOut
    )
      throw Error("Unexpected post-refinance state");
    console.log("Refinance verified");
  } finally {
    // A broadcast can mine even if cast never returned the receipt. Only reconcile
    // grants we attempted; permissions that predate this run must never be revoked.
    if (pendingGrant !== undefined) {
      const index = pendingGrant;
      const protocol = index === 0 ? "blue" : "midnight";
      console.error(
        `Authorization outcome unknown. Recheck pending receipts and ${protocol} permission before retrying. If it lands later, run revoke-blue-consolidator --protocol ${protocol}.`,
      );
      try {
        await readAfterSend(async (block) => {
          const latest = await client.getBlockNumber({ cacheTime: 0 });
          const flags = await permissions(
            client,
            user,
            address,
            latest > block ? latest : block,
          );
          if (!flags[index]) throw Error("Grant not visible yet");
        });
        grants.push(index);
      } catch (err) {
        console.error(
          "Could not confirm authorization; check again manually.",
          err,
        );
      }
    }
    for (const i of grants) {
      try {
        await authorize(client, sender, i === 0, false, address);
      } catch (err) {
        console.error(
          "Check remaining permission:",
          i === 0 ? "blue" : "midnight",
          err,
        );
        process.exitCode = 1;
      }
    }
    if (grants.length) {
      try {
        const remaining = await readAfterSend((block) =>
          permissions(client, user, address, block),
        );
        console.log("Final permissions [Blue, Midnight]:", remaining);
        if (grants.some((i) => remaining[i])) {
          console.error(
            "Permission still active. Use revoke-blue-consolidator.",
          );
          process.exitCode = 1;
        }
      } catch (err) {
        console.error(
          "Cleanup not verified. Check blue-consolidation-status and use revoke-blue-consolidator for outstanding new grants.",
          err,
        );
        process.exitCode = 1;
      }
    }
  }
}
