#!/usr/bin/env node
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  maxUint256,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { blueAbi, callbackAbi, erc20Abi, midnightAbi } from "./abi.ts";
import { advise, type Target } from "./advise.ts";
import {
  CALLBACK,
  CHAIN_ID,
  DEFAULT_RPC,
  LOANS,
  MIDNIGHT,
  MORPHO_BLUE,
  RENEWAL_CALLBACK,
  SWAP_POOL_FEE,
  USDC,
  type LoanConfig,
} from "./config.ts";
import {
  consolidateCallbackData,
  consolidatorDeployData,
  quoteSwap,
  verifyConsolidator,
} from "./consolidator.ts";
import {
  formatUnits,
  maxDebt,
  parseUnits,
  priceToApr,
  selectRollOffer,
  sellerAssetsForUnits,
  tickToPrice,
  unitsForAssets,
  unitsForExactAssets,
} from "./math.ts";
import {
  blueBorrowApy,
  findMirrorMarkets,
  marketAbiParams,
  oraclePrice,
  quoteBorrow,
  readBlue,
  readMidnightPosition,
  sellerPrice,
  type Candidate,
  type RateWindow,
  type TakeableOffer,
} from "./morpho.ts";
import { checkSigner, confirm, send, type Sender } from "./send.ts";

import { permissions, revokeRoller, toBlue } from "./to-blue.ts";
import { deployBlue } from "./blue-deployment.ts";
import { blueStatus, consolidateBlue, recover } from "./consolidate-to-blue.ts";
const USAGE = `Usage: morpho-fixed-borrow <command> [options]

Commands:
  consolidate-to-blue --from-maturity YYYY-MM-DD [--slippage PCT] [--execute]
  blue-consolidation-status --from-maturity YYYY-MM-DD
  deploy-blue-consolidator --execute
  revoke-blue-consolidator --protocol blue|midnight
  to-blue --loan L --from-maturity YYYY-MM-DD [--execute] (default: preview)
  revoke-roller                Remove both BlueFallbackRolling authorizations
  status                       Blue loans, Midnight positions and callback authorizations
  quote    --loan L            Fixed borrow rates for every maturity mirroring the Blue market
  migrate  --loan L --maturity YYYY-MM-DD --max-rate PCT [--amount USDC] [--buffer USDC]
                               Move the Blue loan into the fixed-rate market in one take()
  cleanup  --loan L --maturity YYYY-MM-DD
                               Repay leftover Blue debt from your USDC and move leftover collateral
  roll     --loan L --from-maturity YYYY-MM-DD --maturity YYYY-MM-DD --max-rate PCT [--amount USDC]
                               Roll the Midnight loan into a later maturity in one take()
  repay    --loan L --maturity YYYY-MM-DD --amount USDC
                               Repay part of the Midnight loan early, at face value (1 USDC per unit)
  advise   [--loan L] [--ref 7d|1m] [--max-rate PCT]
                               Whether to roll each Midnight loan now or wait, and into which maturity
  consolidate --loan L --merge M --from-maturity YYYY-MM-DD --maturity YYYY-MM-DD --max-rate PCT [--slippage PCT]
                               Close the L and M loans maturing --from-maturity and open one L loan at --maturity,
                               swapping M's collateral into L's on Uniswap v3, in one take()
  deploy-consolidator          Deploy the consolidation callback from the local contracts/ build
  revoke                       Remove the callbacks' authorizations on Blue and Midnight

Options:
  --loan          ${Object.keys(LOANS).join(" | ")}
  --ref           Blue borrow rate average used as the reference by advise: 7d (default) | 1m
  --market        Use only this exact Midnight market id
  --merge         Loan whose collateral consolidate swaps into the --loan collateral
  --slippage      Max swap slippage for consolidate, in percent (default: 0.3)
  --consolidator  Deployed consolidation callback (default: $CONSOLIDATOR)
  --from          Your address (default: $ETH_FROM)
  --rpc-url       Ethereum RPC (default: $ETH_RPC_URL or ${DEFAULT_RPC})
  --signer        trezor (default) | unlocked (local anvil fork only)
  --hd-path       Trezor derivation path (default: $HD_PATH or cast's default, m/44'/60'/0'/0/0)
  --yes           Skip confirmations (not allowed with Trezor for Blue consolidation)

Blue consolidation environment:
  WBTC_MIDNIGHT_ID, CBBTC_MIDNIGHT_ID   Public source market IDs for preview, execution and status
  BLUE_CONSOLIDATOR                     Owner deployment address for execution, recovery and permission status
`;

const { positionals, values: opts } = parseArgs({
  allowPositionals: true,
  options: {
    protocol: { type: "string" },
    loan: { type: "string" },
    market: { type: "string" },
    maturity: { type: "string" },
    "from-maturity": { type: "string" },
    "max-rate": { type: "string" },
    amount: { type: "string" },
    buffer: { type: "string", default: "1" },
    ref: { type: "string", default: "7d" },
    merge: { type: "string" },
    slippage: { type: "string", default: "0.3" },
    consolidator: { type: "string" },
    from: { type: "string" },
    "rpc-url": { type: "string" },
    signer: { type: "string", default: "trezor" },
    "hd-path": { type: "string" },
    execute: { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

const USDC_DECIMALS = 6;
const usd = (x: bigint) => formatUnits(x, USDC_DECIMALS);
const isoDate = (ts: bigint) =>
  new Date(Number(ts) * 1000).toISOString().slice(0, 10);
const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const daysLeft = (maturity: bigint, now: bigint) =>
  maturity > now
    ? `${(Number(maturity - now) / 86400).toFixed(1)} days left`
    : "MATURED: liquidatable, roll or repay now";

function required(name: keyof typeof opts): string {
  const v = opts[name];
  if (typeof v !== "string" || !v)
    throw new Error(`--${name} is required\n\n${USAGE}`);
  return v;
}

function loanArg(name: "loan" | "merge" = "loan"): LoanConfig {
  const key = required(name).toLowerCase();
  const loan = LOANS[key];
  if (!loan)
    throw new Error(
      `unknown --${name} ${key}; expected one of ${Object.keys(LOANS).join(", ")}`,
    );
  return loan;
}

async function verifyDeployment(client: PublicClient) {
  const chainId = await client.getChainId();
  if (BigInt(chainId) !== CHAIN_ID)
    throw new Error(`RPC is on chain ${chainId}, expected ${CHAIN_ID}`);
  const [midnight, blue] = await Promise.all([
    client.readContract({
      address: CALLBACK,
      abi: callbackAbi,
      functionName: "MORPHO_MIDNIGHT",
    }),
    client.readContract({
      address: CALLBACK,
      abi: callbackAbi,
      functionName: "MORPHO_BLUE",
    }),
  ]);
  if (
    getAddress(midnight) !== getAddress(MIDNIGHT) ||
    getAddress(blue) !== getAddress(MORPHO_BLUE)
  ) {
    throw new Error(
      `callback ${CALLBACK} is wired to ${midnight}/${blue}, not Midnight/Blue`,
    );
  }
  const renewalMidnight = await client.readContract({
    address: RENEWAL_CALLBACK,
    abi: callbackAbi,
    functionName: "MORPHO_MIDNIGHT",
  });
  if (getAddress(renewalMidnight) !== getAddress(MIDNIGHT)) {
    throw new Error(
      `renewal callback ${RENEWAL_CALLBACK} is wired to ${renewalMidnight}, not Midnight`,
    );
  }
}

function consolidatorAddress(): Address | undefined {
  const a = opts.consolidator || process.env.CONSOLIDATOR;
  return a ? getAddress(a) : undefined;
}

async function authorizations(client: PublicClient, user: Address) {
  const consolidator = consolidatorAddress();
  const [blue, midnight, renewal, consolidate] = await Promise.all([
    client.readContract({
      address: MORPHO_BLUE,
      abi: blueAbi,
      functionName: "isAuthorized",
      args: [user, CALLBACK],
    }),
    client.readContract({
      address: MIDNIGHT,
      abi: midnightAbi,
      functionName: "isAuthorized",
      args: [user, CALLBACK],
    }),
    client.readContract({
      address: MIDNIGHT,
      abi: midnightAbi,
      functionName: "isAuthorized",
      args: [user, RENEWAL_CALLBACK],
    }),
    consolidator
      ? client.readContract({
          address: MIDNIGHT,
          abi: midnightAbi,
          functionName: "isAuthorized",
          args: [user, consolidator],
        })
      : false,
  ]);
  return { blue, midnight, renewal, consolidator, consolidate };
}

async function mirrorForMaturity(
  blueParams: Awaited<ReturnType<typeof readBlue>>["marketParams"],
  maturity: string,
) {
  const all = await findMirrorMarkets(
    blueParams,
    opts.market as Hex | undefined,
  );
  const matches = all.filter((c) => isoDate(c.market.maturity) === maturity);
  if (!matches.length) {
    const dates = [...new Set(all.map((c) => isoDate(c.market.maturity)))].join(
      ", ",
    );
    throw new Error(
      `no Midnight market mirrors this Blue market for ${maturity}. Available: ${dates || "none"}`,
    );
  }
  // Higher tick = higher price = lower borrow rate.
  matches.sort((a, b) =>
    Number((b.bestBidTick ?? -1n) - (a.bestBidTick ?? -1n)),
  );
  return matches[0];
}

function healthFactor(
  collateral: bigint,
  price: bigint,
  lltv: bigint,
  debt: bigint,
): string {
  if (debt === 0n) return "-";
  return (Number(maxDebt(collateral, price, lltv)) / Number(debt)).toFixed(3);
}

// ---------- commands ----------

async function status(client: PublicClient, user: Address) {
  const auth = await authorizations(client, user);
  console.log(`Account ${user}`);
  console.log(
    `Callback ${CALLBACK} authorized on Blue: ${auth.blue}, on Midnight: ${auth.midnight}`,
  );
  console.log(
    `Renewal callback ${RENEWAL_CALLBACK} authorized on Midnight: ${auth.renewal}`,
  );
  if (auth.consolidator)
    console.log(
      `Consolidation callback ${auth.consolidator} authorized on Midnight: ${auth.consolidate}`,
    );
  const now = (await client.getBlock()).timestamp;
  for (const loan of Object.values(LOANS)) {
    const blue = await readBlue(client, loan.blueMarketId, user);
    const p = await oraclePrice(client, blue.marketParams.oracle);
    console.log(`\n${loan.symbol}/USDC`);
    console.log(
      `  Blue (variable):  debt ${usd(blue.debt)} USDC, collateral ${formatUnits(blue.collateral, loan.decimals, 8)} ${loan.symbol}, ` +
        `HF ${healthFactor(blue.collateral, p, blue.marketParams.lltv, blue.debt)}`,
    );
    for (const c of await findMirrorMarkets(
      blue.marketParams,
      opts.loan?.toLowerCase() === loan.symbol.toLowerCase()
        ? (opts.market as Hex | undefined)
        : undefined,
    )) {
      const pos = await readMidnightPosition(client, c, user);
      if (pos.debt === 0n && pos.collateral === 0n && pos.credit === 0n)
        continue;
      const lltv = c.market.collateralParams[c.collateralIndex].lltv;
      const midnightPrice = await oraclePrice(
        client,
        c.market.collateralParams[c.collateralIndex].oracle,
      );
      console.log(
        `  Midnight ${isoDate(c.market.maturity)} (${daysLeft(c.market.maturity, now)}): owes ${usd(pos.debt)} USDC at maturity, collateral ` +
          `${formatUnits(pos.collateral, loan.decimals, 8)} ${loan.symbol}, HF ${healthFactor(pos.collateral, midnightPrice, lltv, pos.debt)}  (${c.id})`,
      );
    }
  }
}

async function quote(client: PublicClient, user: Address) {
  const loan = loanArg();
  const blue = await readBlue(client, loan.blueMarketId, user);
  const size = blue.debt > 0n ? blue.debt : 10n ** 9n;
  console.log(
    `${loan.symbol}/USDC fixed borrow quotes for ${usd(size)} USDC (same collateral, LLTV and oracle as the Blue market):`,
  );
  for (const c of await findMirrorMarkets(
    blue.marketParams,
    opts.market as Hex | undefined,
  )) {
    const offers =
      c.bidAssets === 0n
        ? []
        : await quoteBorrow(c.id, size < c.bidAssets ? size : c.bidAssets);
    if (!offers.length) {
      console.log(`  ${isoDate(c.market.maturity)}  no offers  (${c.id})`);
      continue;
    }
    const best = offers[0];
    const sp = await sellerPrice(client, c, tickToPrice(best.offer.tick));
    const fills =
      sellerAssetsForUnits(best.units, sp.price) >= size
        ? "fills in one offer"
        : `only ${usd(sellerAssetsForUnits(best.units, sp.price))} in best offer`;
    console.log(
      `  ${isoDate(c.market.maturity)}  ${pct(priceToApr(sp.price, sp.ttm))} APR  ${fills}  (${c.id})`,
    );
  }
}

type Plan = Awaited<ReturnType<typeof planMigration>>;

async function planMigration(
  client: PublicClient,
  user: Address,
  loan: LoanConfig,
  c: Candidate,
) {
  const blue = await readBlue(client, loan.blueMarketId, user);
  if (blue.borrowShares === 0n)
    throw new Error(`no ${loan.symbol}/USDC debt on Blue`);
  const buffer = parseUnits(opts.buffer!, USDC_DECIMALS);
  const maxTarget = blue.debt - buffer;
  const target = opts.amount
    ? parseUnits(opts.amount, USDC_DECIMALS)
    : maxTarget;
  if (target <= 0n || target > maxTarget) {
    throw new Error(
      `--amount must be between 0 and ${usd(maxTarget)} (Blue debt minus --buffer)`,
    );
  }

  const [best] = await quoteBorrow(c.id, target);
  if (!best) throw new Error("no lender offers on this market");
  const sp = await sellerPrice(client, c, tickToPrice(best.offer.tick));
  const units = unitsForAssets(target, sp.price);
  const proceeds = sellerAssetsForUnits(units, sp.price);
  if (units > best.units) {
    throw new Error(
      `best offer only covers ${usd(sellerAssetsForUnits(best.units, sp.price))} USDC; pass a smaller --amount`,
    );
  }
  const apr = priceToApr(sp.price, sp.ttm);
  const maxRate = Number(required("max-rate")) / 100;
  if (!(apr <= maxRate))
    throw new Error(`rate ${pct(apr)} is above --max-rate ${pct(maxRate)}`);

  const collateralMoved =
    proceeds === blue.debt
      ? blue.collateral
      : (blue.collateral * proceeds) / blue.debt;
  const existing = await readMidnightPosition(client, c, user);
  const params = c.market.collateralParams[c.collateralIndex];
  const price = await oraclePrice(client, params.oracle);
  const bluePrice = await oraclePrice(client, blue.marketParams.oracle);
  return {
    blue,
    best,
    sp,
    units,
    proceeds,
    apr,
    collateralMoved,
    existing,
    params,
    price,
    bluePrice,
  };
}

function printPlan(loan: LoanConfig, c: Candidate, p: Plan) {
  const leftDebt = p.blue.debt - p.proceeds;
  const leftColl = p.blue.collateral - p.collateralMoved;
  const newDebt = p.existing.debt + p.units;
  const newColl = p.existing.collateral + p.collateralMoved;
  console.log(`
Migration plan (${loan.symbol}/USDC)
  Fixed-rate market:  ${c.id}
  Maturity:           ${isoDate(c.market.maturity)} (${(Number(p.sp.ttm) / 86400).toFixed(1)} days)
  Fixed rate:         ${pct(p.apr)} APR (tick ${p.best.offer.tick}, settlement fee ${formatUnits(p.sp.settlementFee, 18, 6)} per unit)
  Lender:             ${p.best.offer.maker}
  USDC borrowed:      ${usd(p.proceeds)} -> repays Blue debt
  Owed at maturity:   ${usd(p.units)} USDC (interest ${usd(p.units - p.proceeds)})
  Collateral moved:   ${formatUnits(p.collateralMoved, loan.decimals, 8)} ${loan.symbol}
  Blue oracle:        ${p.blue.marketParams.oracle}, raw price ${p.bluePrice}
  Midnight oracle:    ${p.params.oracle}, raw price ${p.price}
  Oracle difference:  ${((Number(p.price) / Number(p.bluePrice) - 1) * 100).toFixed(3)}%${p.params.oracle.toLowerCase() !== p.blue.marketParams.oracle.toLowerCase() ? " (DIFFERENT ORACLE: USDC assumed $1; feed freshness not checked by oracle)" : ""}
  Callback fee:       0
  Midnight after:     debt ${usd(newDebt)}, collateral ${formatUnits(newColl, loan.decimals, 8)}, HF ${healthFactor(newColl, p.price, p.params.lltv, newDebt)}
  Left on Blue:       ~${usd(leftDebt)} USDC debt + interest, ${formatUnits(leftColl, loan.decimals, 8)} ${loan.symbol} (run "cleanup" after)
`);
}

// Midnight.take of a lender's bid, selling `units` (= borrowing) with a Tenor callback that receives the proceeds.
function takeCalldata(
  user: Address,
  best: TakeableOffer,
  units: bigint,
  callback: Address,
  callbackData: Hex,
) {
  return encodeFunctionData({
    abi: midnightAbi,
    functionName: "take",
    args: [
      best.offer,
      best.ratifierData,
      units,
      user,
      callback,
      callback,
      callbackData,
    ],
  });
}

function migrationCallbackData(p: Plan): Hex {
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          {
            name: "sourceMarketParams",
            type: "tuple",
            components: [
              { name: "loanToken", type: "address" },
              { name: "collateralToken", type: "address" },
              { name: "oracle", type: "address" },
              { name: "irm", type: "address" },
              { name: "lltv", type: "uint256" },
            ],
          },
          { name: "feeRate", type: "uint256" },
          { name: "feeRecipient", type: "address" },
          { name: "tick", type: "uint256" },
        ],
      },
    ],
    [
      {
        sourceMarketParams: p.blue.marketParams,
        feeRate: 0n,
        feeRecipient: zeroAddress,
        tick: p.best.offer.tick,
      },
    ],
  );
}

// BorrowMidnightRenewalCallback.CallbackData{Market sourceMarket; uint256 feeRate; address feeRecipient; uint256 tick}
function renewalCallbackData(r: RollPlan): Hex {
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          {
            name: "sourceMarket",
            type: "tuple",
            components: marketAbiParams[0].components,
          },
          { name: "feeRate", type: "uint256" },
          { name: "feeRecipient", type: "address" },
          { name: "tick", type: "uint256" },
        ],
      },
    ],
    [
      {
        sourceMarket: r.source.market,
        feeRate: 0n,
        feeRecipient: zeroAddress,
        tick: r.best.offer.tick,
      },
    ],
  );
}

async function migrate(client: PublicClient, sender: Sender) {
  const user = sender.from;
  const loan = loanArg();
  const blue = await readBlue(client, loan.blueMarketId, user);
  const c = await mirrorForMaturity(blue.marketParams, required("maturity"));
  printPlan(loan, c, await planMigration(client, user, loan, c));
  await confirm(sender, "Proceed with this migration?");
  await checkSigner(sender);

  const auth = await authorizations(client, user);
  if (!auth.blue) {
    await send(
      client,
      sender,
      "Authorize callback on Morpho Blue",
      MORPHO_BLUE,
      encodeFunctionData({
        abi: blueAbi,
        functionName: "setAuthorization",
        args: [CALLBACK, true],
      }),
    );
  }
  if (!auth.midnight) {
    await send(
      client,
      sender,
      "Authorize callback on Morpho Midnight",
      MIDNIGHT,
      encodeFunctionData({
        abi: midnightAbi,
        functionName: "setIsAuthorized",
        args: [CALLBACK, true, user],
      }),
    );
  }

  // Re-quote right before the take: offers and the Blue debt may have moved while authorizations were confirmed.
  const fresh = await planMigration(client, user, loan, c);
  console.log(
    `\nFresh quote: ${pct(fresh.apr)} APR, borrow ${usd(fresh.proceeds)} USDC, owe ${usd(fresh.units)} USDC at ${isoDate(c.market.maturity)}`,
  );
  await send(
    client,
    sender,
    "Take fixed-rate offer and migrate (Midnight.take)",
    MIDNIGHT,
    takeCalldata(
      user,
      fresh.best,
      fresh.units,
      CALLBACK,
      migrationCallbackData(fresh),
    ),
  );

  console.log("\nDone. Current state:");
  await status(client, user);
}

async function ensureAllowance(
  client: PublicClient,
  sender: Sender,
  token: Address,
  symbol: string,
  spender: Address,
  amount: bigint,
) {
  const allowance = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [sender.from, spender],
  });
  if (allowance >= amount) return;
  await send(
    client,
    sender,
    `Approve ${symbol} for ${spender}`,
    token,
    encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, amount],
    }),
  );
}

async function cleanup(client: PublicClient, sender: Sender) {
  const user = sender.from;
  const loan = loanArg();
  const blue = await readBlue(client, loan.blueMarketId, user);
  const c = await mirrorForMaturity(blue.marketParams, required("maturity"));
  const collateralToken = blue.marketParams.collateralToken;
  // Collateral already in the wallet (e.g. withdrawn by an interrupted cleanup) is moved to Midnight as well.
  const walletCollateral = await client.readContract({
    address: collateralToken,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [user],
  });
  console.log(
    `Left on Blue: ${usd(blue.debt)} USDC debt, ${formatUnits(blue.collateral, loan.decimals, 8)} ${loan.symbol}`,
  );
  console.log(
    `In wallet:    ${formatUnits(walletCollateral, loan.decimals, 8)} ${loan.symbol}`,
  );
  if (
    blue.borrowShares === 0n &&
    blue.collateral === 0n &&
    walletCollateral === 0n
  )
    return console.log("Nothing to clean up.");
  const toSupply = blue.collateral + walletCollateral;
  await confirm(
    sender,
    `Repay the Blue remainder from your wallet and supply ${formatUnits(toSupply, loan.decimals, 8)} ${loan.symbol} to the ${isoDate(c.market.maturity)} market?`,
  );
  await checkSigner(sender);

  if (blue.borrowShares > 0n) {
    // Repaying by shares closes the position exactly; allow for interest accrued since the last stored totals.
    const budget = blue.debt + blue.debt / 1000n + 1n;
    const balance = await client.readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [user],
    });
    if (balance < budget)
      throw new Error(
        `need ~${usd(budget)} USDC in the wallet to repay the Blue remainder, have ${usd(balance)}`,
      );
    await ensureAllowance(client, sender, USDC, "USDC", MORPHO_BLUE, budget);
    await send(
      client,
      sender,
      "Repay remaining Blue debt",
      MORPHO_BLUE,
      encodeFunctionData({
        abi: blueAbi,
        functionName: "repay",
        args: [blue.marketParams, 0n, blue.borrowShares, user, "0x"],
      }),
    );
  }
  if (blue.collateral > 0n) {
    await send(
      client,
      sender,
      "Withdraw remaining Blue collateral",
      MORPHO_BLUE,
      encodeFunctionData({
        abi: blueAbi,
        functionName: "withdrawCollateral",
        args: [blue.marketParams, blue.collateral, user, user],
      }),
    );
  }
  if (toSupply > 0n) {
    await ensureAllowance(
      client,
      sender,
      collateralToken,
      loan.symbol,
      MIDNIGHT,
      toSupply,
    );
    await send(
      client,
      sender,
      "Supply collateral to Midnight",
      MIDNIGHT,
      encodeFunctionData({
        abi: midnightAbi,
        functionName: "supplyCollateral",
        args: [c.market, BigInt(c.collateralIndex), toSupply, user],
      }),
    );
  }
  console.log("\nDone. Current state:");
  await status(client, user);
}

// Midnight's debt is the amount owed at maturity (interest included) and repay retires it 1:1 in the loan token,
// so repaying early buys down the maturity debt without a discount; the point is the health-factor cushion.
async function repay(client: PublicClient, sender: Sender) {
  const user = sender.from;
  const loan = loanArg();
  const maturity = required("maturity");
  const amount = parseUnits(required("amount"), USDC_DECIMALS);
  const blue = await readBlue(client, loan.blueMarketId, user);
  // Several markets can share a maturity, so pick the one holding this account's debt.
  const withDebt = [];
  for (const c of await findMirrorMarkets(
    blue.marketParams,
    opts.market as Hex | undefined,
  )) {
    if (isoDate(c.market.maturity) !== maturity) continue;
    const pos = await readMidnightPosition(client, c, user);
    if (pos.debt > 0n) withDebt.push({ c, pos });
  }
  if (!withDebt.length)
    return console.log(
      `No ${loan.symbol}/USDC Midnight debt maturing ${maturity}.`,
    );
  if (withDebt.length > 1)
    throw new Error(
      `debt on several ${maturity} markets; pass --market: ${withDebt.map(({ c }) => c.id).join(", ")}`,
    );
  const [{ c, pos }] = withDebt;
  const { lltv, oracle } = c.market.collateralParams[c.collateralIndex];
  const price = await oraclePrice(client, oracle);
  const now = (await client.getBlock()).timestamp;
  if (amount <= 0n || amount > pos.debt)
    throw new Error(
      `--amount must be between 0 and ${usd(pos.debt)} (the debt at maturity)`,
    );
  const balance = await client.readContract({
    address: USDC,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [user],
  });
  if (balance < amount)
    throw new Error(
      `need ${usd(amount)} USDC in the wallet to repay, have ${usd(balance)}`,
    );
  const hf = (debt: bigint) => healthFactor(pos.collateral, price, lltv, debt);
  console.log(
    `Midnight ${isoDate(c.market.maturity)} (${daysLeft(c.market.maturity, now)}): owes ${usd(pos.debt)} USDC at maturity, ` +
      `${formatUnits(pos.collateral, loan.decimals, 8)} ${loan.symbol}, HF ${hf(pos.debt)}`,
  );
  console.log(
    `Repay ${usd(amount)} USDC now: owes ${usd(pos.debt - amount)} USDC at maturity, HF ${hf(pos.debt - amount)}`,
  );
  console.log(
    "Repay is at face value (1 USDC per unit owed at maturity): it buys down the maturity debt without a discount.",
  );
  await confirm(
    sender,
    `Repay ${usd(amount)} USDC of the ${isoDate(c.market.maturity)} ${loan.symbol}/USDC loan?`,
  );
  await checkSigner(sender);
  await ensureAllowance(client, sender, USDC, "USDC", MIDNIGHT, amount);
  await send(
    client,
    sender,
    `Repay ${usd(amount)} USDC (Midnight.repay)`,
    MIDNIGHT,
    encodeFunctionData({
      abi: midnightAbi,
      functionName: "repay",
      args: [c.market, amount, user, zeroAddress, "0x"],
    }),
  );
  console.log("\nDone. Current state:");
  await status(client, user);
}

type RollPlan = Awaited<ReturnType<typeof planRoll>>;

// Sizes the new loan so its proceeds repay the source debt exactly: the renewal callback then moves all collateral
// in the same transaction (it reverts with ExcessRepayment if the proceeds exceed the debt).
async function planRoll(
  client: PublicClient,
  user: Address,
  source: Candidate,
  target: Candidate,
) {
  const src = await readMidnightPosition(client, source, user);
  if (src.debt === 0n)
    throw new Error(`no debt on the ${isoDate(source.market.maturity)} market`);
  const amount = opts.amount
    ? parseUnits(opts.amount, USDC_DECIMALS)
    : src.debt;
  if (amount <= 0n || amount > src.debt)
    throw new Error(
      `--amount must be between 0 and ${usd(src.debt)} (the source debt)`,
    );

  // The callback only moves collateral tokens the target market also lists; anything else would stay behind.
  const sourceCollateral = await Promise.all(
    source.market.collateralParams.map((_, i) =>
      client.readContract({
        address: MIDNIGHT,
        abi: midnightAbi,
        functionName: "collateral",
        args: [source.id, user, BigInt(i)],
      }),
    ),
  );
  source.market.collateralParams.forEach((p, i) => {
    if (
      sourceCollateral[i] > 0n &&
      !target.market.collateralParams.some((t) => t.token === p.token)
    ) {
      throw new Error(
        `target market does not list collateral ${p.token}; it would stay on the source market`,
      );
    }
  });

  const quote = await quoteRoll(client, target, amount);
  if (!quote) throw new Error("no lender offers on the target market");
  const { best, sp } = quote;
  const units = unitsForExactAssets(amount, sp.price);
  if (sellerAssetsForUnits(units, sp.price) !== amount)
    throw new Error("could not size the take to repay the source exactly");
  if (units > best.units) {
    throw new Error(
      `best offer only covers ${usd(sellerAssetsForUnits(best.units, sp.price))} USDC; pass a smaller --amount`,
    );
  }
  const apr = priceToApr(sp.price, sp.ttm);
  const maxRate = Number(required("max-rate")) / 100;
  if (!(apr <= maxRate))
    throw new Error(`rate ${pct(apr)} is above --max-rate ${pct(maxRate)}`);

  const collateralMoved =
    amount === src.debt ? src.collateral : (src.collateral * amount) / src.debt;
  const existing = await readMidnightPosition(client, target, user);
  const params = target.market.collateralParams[target.collateralIndex];
  const price = await oraclePrice(client, params.oracle);
  const now = (await client.getBlock()).timestamp;
  return {
    source,
    target,
    src,
    amount,
    best,
    sp,
    units,
    apr,
    collateralMoved,
    existing,
    params,
    price,
    now,
  };
}

function printRollPlan(loan: LoanConfig, r: RollPlan) {
  const early =
    r.source.market.maturity > r.now ? r.source.market.maturity - r.now : 0n;
  const newDebt = r.existing.debt + r.units;
  const newColl = r.existing.collateral + r.collateralMoved;
  console.log(`
Roll plan (${loan.symbol}/USDC)
  From:               ${isoDate(r.source.market.maturity)} (${daysLeft(r.source.market.maturity, r.now)})  ${r.source.id}
  To:                 ${isoDate(r.target.market.maturity)} (${(Number(r.sp.ttm) / 86400).toFixed(1)} days)  ${r.target.id}
  Fixed rate:         ${pct(r.apr)} APR (tick ${r.best.offer.tick}, settlement fee ${formatUnits(r.sp.settlementFee, 18, 6)} per unit)
  Lender:             ${r.best.offer.maker}
  USDC borrowed:      ${usd(r.amount)} -> repays ${r.amount === r.src.debt ? "all" : "part"} of the ${isoDate(r.source.market.maturity)} debt (${usd(r.src.debt)})
  Owed at new maturity: ${usd(r.units)} USDC (interest ${usd(r.units - r.amount)})
  Collateral moved:   ${formatUnits(r.collateralMoved, loan.decimals, 8)} ${loan.symbol}
  Callback fee:       0
  New position:       debt ${usd(newDebt)}, collateral ${formatUnits(newColl, loan.decimals, 8)}, HF ${healthFactor(newColl, r.price, r.params.lltv, newDebt)}${
    early > 0n
      ? `\n  Rolling early:      the old debt is repaid at face value ${(Number(early) / 86400).toFixed(1)} days before maturity; ` +
        `~${usd((r.amount * BigInt(Math.round(r.apr * 1e6)) * early) / (365n * 86400n * 1_000_000n))} USDC of extra interest`
      : ""
  }
`);
}

async function roll(client: PublicClient, sender: Sender) {
  const user = sender.from;
  const loan = loanArg();
  const blue = await readBlue(client, loan.blueMarketId, user);
  const mirrors = await findMirrorMarkets(blue.marketParams);
  const fromMaturity = required("from-maturity");
  const sources = mirrors.filter(
    (c) => isoDate(c.market.maturity) === fromMaturity,
  );
  const positions = await Promise.all(
    sources.map((c) => readMidnightPosition(client, c, user)),
  );
  const source = sources.find((_, i) => positions[i].debt > 0n);
  if (!source)
    throw new Error(
      `no ${loan.symbol}/USDC Midnight debt maturing ${fromMaturity}`,
    );
  const target = await mirrorForMaturity(
    blue.marketParams,
    required("maturity"),
  );
  if (target.market.maturity <= source.market.maturity)
    throw new Error("--maturity must be after --from-maturity");

  printRollPlan(loan, await planRoll(client, user, source, target));
  await confirm(sender, "Proceed with this roll?");
  await checkSigner(sender);

  const auth = await authorizations(client, user);
  if (!auth.renewal) {
    await send(
      client,
      sender,
      "Authorize renewal callback on Morpho Midnight",
      MIDNIGHT,
      encodeFunctionData({
        abi: midnightAbi,
        functionName: "setIsAuthorized",
        args: [RENEWAL_CALLBACK, true, user],
      }),
    );
  }

  const fresh = await planRoll(client, user, source, target);
  console.log(
    `\nFresh quote: ${pct(fresh.apr)} APR, borrow ${usd(fresh.amount)} USDC, owe ${usd(fresh.units)} USDC at ${isoDate(target.market.maturity)}`,
  );
  await send(
    client,
    sender,
    "Take fixed-rate offer and roll (Midnight.take)",
    MIDNIGHT,
    takeCalldata(
      user,
      fresh.best,
      fresh.units,
      RENEWAL_CALLBACK,
      renewalCallbackData(fresh),
    ),
  );

  console.log("\nDone. Current state:");
  await status(client, user);
}

// Midnight position of `loan` maturing on `maturity` (debt or collateral), if any.
async function positionAt(
  client: PublicClient,
  user: Address,
  loan: LoanConfig,
  maturity: string,
) {
  const blue = await readBlue(client, loan.blueMarketId, user);
  for (const c of await findMirrorMarkets(blue.marketParams)) {
    if (isoDate(c.market.maturity) !== maturity) continue;
    const pos = await readMidnightPosition(client, c, user);
    if (pos.debt > 0n || pos.collateral > 0n) return { loan, c, pos };
  }
}

type ConsolidationPlan = Awaited<ReturnType<typeof planConsolidation>>;

// Sizes the new loan so its proceeds repay both source debts exactly, and quotes the collateral swap.
async function planConsolidation(
  client: PublicClient,
  user: Address,
  loan: LoanConfig,
  merge: LoanConfig,
  fromMaturity: string,
  target: Candidate,
) {
  const keep = await positionAt(client, user, loan, fromMaturity);
  const other = await positionAt(client, user, merge, fromMaturity);
  if (!other)
    throw new Error(
      `no ${merge.symbol}/USDC Midnight position maturing ${fromMaturity}`,
    );
  const sources = keep ? [keep, other] : [other];
  const debt = sources.reduce((sum, s) => sum + s.pos.debt, 0n);
  if (debt === 0n) throw new Error("no debt to consolidate");

  const mergeToken =
    other.c.market.collateralParams[other.c.collateralIndex].token;
  const params = target.market.collateralParams[target.collateralIndex];
  if (target.market.collateralParams.some((p) => p.token === mergeToken))
    throw new Error(
      `target market lists ${merge.symbol} as collateral; no swap is needed`,
    );
  // The callback moves every collateral slot of each source; only the merged loan's collateral is quoted and swapped.
  for (const s of sources) {
    const amounts = await Promise.all(
      s.c.market.collateralParams.map((_, i) =>
        client.readContract({
          address: MIDNIGHT,
          abi: midnightAbi,
          functionName: "collateral",
          args: [s.c.id, user, BigInt(i)],
        }),
      ),
    );
    s.c.market.collateralParams.forEach(({ token }, i) => {
      const listed = target.market.collateralParams.some(
        (p) => p.token === token,
      );
      if (amounts[i] > 0n && i !== s.c.collateralIndex && !listed)
        throw new Error(
          `${s.loan.symbol} position also holds collateral ${token}, which the target market does not list`,
        );
    });
  }
  const slippage = Number(opts.slippage);
  if (!(slippage >= 0 && slippage <= 5))
    throw new Error("--slippage must be between 0 and 5 (percent)");
  const swapQuote =
    other.pos.collateral > 0n
      ? await quoteSwap(
          client,
          mergeToken,
          params.token,
          other.pos.collateral,
          SWAP_POOL_FEE,
        )
      : 0n;
  const minSwapOut =
    (swapQuote * BigInt(10_000 - Math.round(slippage * 100))) / 10_000n;

  const [best] = await quoteBorrow(target.id, debt);
  if (!best) throw new Error("no lender offers on the target market");
  const sp = await sellerPrice(client, target, tickToPrice(best.offer.tick));
  const units = unitsForExactAssets(debt, sp.price);
  if (sellerAssetsForUnits(units, sp.price) !== debt)
    throw new Error("could not size the take to repay both loans exactly");
  if (units > best.units)
    throw new Error(
      `best offer only covers ${usd(sellerAssetsForUnits(best.units, sp.price))} USDC of the ${usd(debt)} needed`,
    );
  const apr = priceToApr(sp.price, sp.ttm);
  const maxRate = Number(required("max-rate")) / 100;
  if (!(apr <= maxRate))
    throw new Error(`rate ${pct(apr)} is above --max-rate ${pct(maxRate)}`);

  const existing = await readMidnightPosition(client, target, user);
  const price = await oraclePrice(client, params.oracle);
  const now = (await client.getBlock()).timestamp;
  return {
    sources,
    other,
    target,
    debt,
    best,
    sp,
    units,
    apr,
    swapQuote,
    minSwapOut,
    slippage,
    existing,
    params,
    price,
    now,
  };
}

function printConsolidationPlan(
  loan: LoanConfig,
  merge: LoanConfig,
  p: ConsolidationPlan,
) {
  const moved = p.sources
    .filter((s) => s !== p.other)
    .reduce((sum, s) => sum + s.pos.collateral, 0n);
  const newDebt = p.existing.debt + p.units;
  const collAt = (swapOut: bigint) => p.existing.collateral + moved + swapOut;
  const fmt = (x: bigint, l: LoanConfig) =>
    `${formatUnits(x, l.decimals, 8)} ${l.symbol}`;
  const sourceMaturity = p.other.c.market.maturity;
  const early = sourceMaturity > p.now ? sourceMaturity - p.now : 0n;
  console.log(`
Consolidation plan (${p.sources.map((s) => s.loan.symbol).join(" + ")} -> ${loan.symbol}/USDC)
${p.sources
  .map(
    (s) =>
      `  Close:              ${s.loan.symbol} ${isoDate(s.c.market.maturity)} (${daysLeft(s.c.market.maturity, p.now)}): owes ${usd(s.pos.debt)} USDC, ${fmt(s.pos.collateral, s.loan)}  ${s.c.id}`,
  )
  .join("\n")}
  Into:               ${isoDate(p.target.market.maturity)} (${(Number(p.sp.ttm) / 86400).toFixed(1)} days)  ${p.target.id}
  Fixed rate:         ${pct(p.apr)} APR (tick ${p.best.offer.tick}, settlement fee ${formatUnits(p.sp.settlementFee, 18, 6)} per unit)
  Lender:             ${p.best.offer.maker}
  USDC borrowed:      ${usd(p.debt)} -> repays all closed loans
  Owed at new maturity: ${usd(p.units)} USDC (interest ${usd(p.units - p.debt)})
  Swap:               ${fmt(p.other.pos.collateral, merge)} -> ~${fmt(p.swapQuote, loan)} on Uniswap v3 (${SWAP_POOL_FEE / 10_000}% pool)
  Swap minimum:       ${fmt(p.minSwapOut, loan)} (--slippage ${p.slippage}%); the take reverts below it
  New position:       debt ${usd(newDebt)}, collateral ${fmt(collAt(p.swapQuote), loan)}, HF ${healthFactor(collAt(p.swapQuote), p.price, p.params.lltv, newDebt)} (${healthFactor(collAt(p.minSwapOut), p.price, p.params.lltv, newDebt)} at the swap minimum)${
    early > 0n
      ? `\n  Repaying early:     the old debt is repaid at face value ${(Number(early) / 86400).toFixed(1)} days before maturity; ` +
        `~${usd((p.debt * BigInt(Math.round(p.apr * 1e6)) * early) / (365n * 86400n * 1_000_000n))} USDC of extra interest`
      : ""
  }
`);
}

async function consolidate(client: PublicClient, sender: Sender) {
  const user = sender.from;
  const consolidator = consolidatorAddress();
  if (!consolidator)
    throw new Error(
      "--consolidator (or $CONSOLIDATOR) is required; deploy one with deploy-consolidator",
    );
  await verifyConsolidator(client, consolidator);
  const loan = loanArg();
  const merge = loanArg("merge");
  if (merge === loan) throw new Error("--merge must differ from --loan");
  const fromMaturity = required("from-maturity");
  const blue = await readBlue(client, loan.blueMarketId, user);
  const target = await mirrorForMaturity(
    blue.marketParams,
    required("maturity"),
  );
  if (isoDate(target.market.maturity) <= fromMaturity)
    throw new Error("--maturity must be after --from-maturity");

  const plan = () =>
    planConsolidation(client, user, loan, merge, fromMaturity, target);
  const confirmed = await plan();
  printConsolidationPlan(loan, merge, confirmed);
  console.log(
    `  Consolidation callback: ${consolidator} (matches the local build)`,
  );
  await confirm(sender, "Proceed with this consolidation?");
  await checkSigner(sender);

  const auth = await authorizations(client, user);
  if (!auth.consolidate) {
    await send(
      client,
      sender,
      "Authorize consolidation callback on Morpho Midnight",
      MIDNIGHT,
      encodeFunctionData({
        abi: midnightAbi,
        functionName: "setIsAuthorized",
        args: [consolidator, true, user],
      }),
    );
  }

  const fresh = await plan();
  // Never accept a lower swap minimum than the plan you confirmed.
  if (fresh.minSwapOut < confirmed.minSwapOut)
    fresh.minSwapOut = confirmed.minSwapOut;
  console.log(
    `\nFresh quote: ${pct(fresh.apr)} APR, borrow ${usd(fresh.debt)} USDC, owe ${usd(fresh.units)} USDC at ${isoDate(target.market.maturity)}, ` +
      `swap minimum ${formatUnits(fresh.minSwapOut, loan.decimals, 8)} ${loan.symbol}`,
  );
  await send(
    client,
    sender,
    "Take fixed-rate offer and consolidate (Midnight.take)",
    MIDNIGHT,
    takeCalldata(
      user,
      fresh.best,
      fresh.units,
      consolidator,
      consolidateCallbackData(
        fresh.sources.map((s) => s.c.market),
        target.collateralIndex,
        SWAP_POOL_FEE,
        fresh.minSwapOut,
      ),
    ),
  );
  console.log(
    "\nDone. Revoke the callback with revoke when finished. Current state:",
  );
  await status(client, user);
}

async function deployConsolidator(client: PublicClient, sender: Sender) {
  console.log(
    "Deploys MidnightConsolidateCallback from contracts/out (run `forge build` in contracts/ first).",
  );
  await confirm(sender, "Deploy the consolidation callback?");
  await checkSigner(sender);
  const address = await send(
    client,
    sender,
    "Deploy MidnightConsolidateCallback",
    undefined,
    consolidatorDeployData(),
  );
  if (!address) throw new Error("no contract address in the receipt");
  await verifyConsolidator(client, address);
  console.log(
    `\nDeployed at ${address}. Set CONSOLIDATOR=${address} in .env or pass --consolidator.`,
  );
}

async function quoteRoll(client: PublicClient, c: Candidate, amount: bigint) {
  const offers = await quoteBorrow(
    c.id,
    amount < c.bidAssets ? amount : c.bidAssets,
    20,
  );
  if (!offers.length) return;
  // The fee is common to every tick in this market.
  const { settlementFee, ttm } = await sellerPrice(
    client,
    c,
    tickToPrice(offers[0].offer.tick),
  );
  const selected = selectRollOffer(offers, amount, settlementFee);
  if (!selected) return;
  const { best, price, capacity } = selected;
  return { offers, best, capacity, sp: { price, settlementFee, ttm } };
}

async function adviseRolls(client: PublicClient, user: Address) {
  if (opts.ref !== "7d" && opts.ref !== "1m")
    throw new Error("--ref must be 7d or 1m");
  const window: RateWindow = opts.ref;
  const maxRate = opts["max-rate"] ? Number(opts["max-rate"]) / 100 : undefined;
  const loans = opts.loan ? [loanArg()] : Object.values(LOANS);
  const now = (await client.getBlock()).timestamp;
  for (const loan of loans) {
    const blue = await readBlue(client, loan.blueMarketId, user);
    const [mirrors, refApy] = await Promise.all([
      findMirrorMarkets(blue.marketParams),
      blueBorrowApy(loan.blueMarketId, window),
    ]);
    const positions = await Promise.all(
      mirrors.map((c) => readMidnightPosition(client, c, user)),
    );
    const sources = mirrors
      .map((c, i) => ({ c, debt: positions[i].debt }))
      .filter((s) => s.debt > 0n);
    console.log(
      `\n${loan.symbol}/USDC  reference: Blue ${window} average borrow rate ${pct(refApy)} APY`,
    );
    if (!sources.length) console.log("  No Midnight debt to roll.");

    for (const { c: source, debt } of sources) {
      const days = Number(source.market.maturity - now) / 86400;
      const targets: (Target & { id: Hex })[] = [];
      for (const c of mirrors) {
        if (c.market.maturity <= source.market.maturity || c.bidAssets === 0n)
          continue;
        const quote = await quoteRoll(client, c, debt);
        if (!quote) continue;
        const { best, sp, offers, capacity } = quote;
        targets.push({
          id: c.id,
          maturity: c.market.maturity,
          apr: priceToApr(sp.price, sp.ttm),
          termDays: Number(sp.ttm) / 86400,
          coverage: Number(capacity) / Number(debt),
          lenders: new Set(offers.map((o) => o.offer.maker)).size,
          offerExpiryDays: Number(best.offer.expiry - now) / 86400,
        });
      }
      const a = advise({ daysLeft: days, refApy, targets, maxRate });

      console.log(
        `\n  Midnight ${isoDate(source.market.maturity)}: owes ${usd(debt)} USDC, ${daysLeft(source.market.maturity, now)}`,
      );
      console.log(
        "    Target      APR     Term    Blue ref  Roll now vs wait  Break-even rise  Coverage  Lenders",
      );
      for (const t of a.evaluated) {
        const gain = usd(BigInt(Math.round(t.benefit * Number(debt))));
        console.log(
          `    ${isoDate(t.maturity)}  ${pct(t.apr).padStart(6)}  ${t.termDays.toFixed(1).padStart(5)}d  ${pct(t.refApr).padStart(8)}  ` +
            `${(gain.startsWith("-") ? gain : "+" + gain).padStart(12)} USDC  ${("+" + pct(t.breakEvenRise)).padStart(15)}  ` +
            `${t.coverage.toFixed(2).padStart(7)}x  ${String(t.lenders).padStart(7)}`,
        );
      }
      if (!a.evaluated.length)
        console.log("    (no later maturity has offers)");
      console.log(
        `\n  Advice: ${a.action.toUpperCase()}: ${a.reasons.join("; ")}`,
      );
      if (!a.target) continue;
      const t = a.target;
      const perDay = usd(BigInt(Math.round((t.apr / 365) * Number(debt))));
      console.log(
        `    Best target ${isoDate(t.maturity)} at ${pct(t.apr)}. Each day of waiting saves ~${perDay} USDC; ` +
          `waiting pays off unless rates rise more than ${pct(t.breakEvenRise)} by maturity.`,
      );
      for (const w of t.warnings)
        console.log(`    Warning: ${w}; liquidity can disappear quickly.`);
      if (a.action === "roll") {
        const suggestedMax = (Math.ceil(t.apr * 1000 + 1) / 10).toFixed(1);
        console.log(
          `    node src/cli.ts roll --loan ${Object.keys(LOANS).find((k) => LOANS[k] === loan)} ` +
            `--from-maturity ${isoDate(source.market.maturity)} --maturity ${isoDate(t.maturity)} --max-rate ${suggestedMax}`,
        );
      }
    }
  }
}

async function revoke(client: PublicClient, sender: Sender) {
  const user = sender.from;
  const auth = await authorizations(client, user);
  if (!auth.blue && !auth.midnight && !auth.renewal && !auth.consolidate)
    return console.log("No callback is authorized. Nothing to revoke.");
  await checkSigner(sender);
  if (auth.blue) {
    await send(
      client,
      sender,
      "Revoke callback on Morpho Blue",
      MORPHO_BLUE,
      encodeFunctionData({
        abi: blueAbi,
        functionName: "setAuthorization",
        args: [CALLBACK, false],
      }),
    );
  }
  if (auth.midnight) {
    await send(
      client,
      sender,
      "Revoke callback on Morpho Midnight",
      MIDNIGHT,
      encodeFunctionData({
        abi: midnightAbi,
        functionName: "setIsAuthorized",
        args: [CALLBACK, false, user],
      }),
    );
  }
  if (auth.renewal) {
    await send(
      client,
      sender,
      "Revoke renewal callback on Morpho Midnight",
      MIDNIGHT,
      encodeFunctionData({
        abi: midnightAbi,
        functionName: "setIsAuthorized",
        args: [RENEWAL_CALLBACK, false, user],
      }),
    );
  }
  if (auth.consolidate) {
    await send(
      client,
      sender,
      "Revoke consolidation callback on Morpho Midnight",
      MIDNIGHT,
      encodeFunctionData({
        abi: midnightAbi,
        functionName: "setIsAuthorized",
        args: [auth.consolidator!, false, user],
      }),
    );
  }
  const usdcAllowance = await client.readContract({
    address: USDC,
    abi: erc20Abi,
    functionName: "allowance",
    args: [user, MORPHO_BLUE],
  });
  if (usdcAllowance > 0n) {
    const shown =
      usdcAllowance === maxUint256 ? "unlimited" : usd(usdcAllowance);
    console.log(
      `Note: USDC allowance to Morpho Blue is ${shown} (left as is; it may predate this tool).`,
    );
  }
  await status(client, user);
}

async function main() {
  const command = positionals[0];
  if (opts.help || !command) return console.log(USAGE);
  const envPath = new URL("../.env", import.meta.url);
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  const from = opts.from || process.env.ETH_FROM;
  if (!from) throw new Error("--from (or $ETH_FROM) is required");
  const rpcUrl = opts["rpc-url"] || process.env.ETH_RPC_URL || DEFAULT_RPC;
  const hdPath = opts["hd-path"] || process.env.HD_PATH || undefined;
  if (opts.signer !== "trezor" && opts.signer !== "unlocked")
    throw new Error("--signer must be trezor or unlocked");
  const sender: Sender = {
    from: getAddress(from),
    rpcUrl,
    signer:
      opts.signer === "trezor"
        ? { kind: "trezor", hdPath }
        : { kind: "unlocked" },
    yes: opts.yes!,
  };
  const client = createPublicClient({
    transport: http(rpcUrl),
  }) as PublicClient;
  if (
    [
      "blue-consolidation-status",
      "consolidate-to-blue",
      "deploy-blue-consolidator",
      "revoke-blue-consolidator",
    ].includes(command)
  ) {
    if (BigInt(await client.getChainId()) !== CHAIN_ID)
      throw Error("Wrong chain");
    if (sender.signer.kind === "unlocked") {
      if (
        !["127.0.0.1", "localhost"].includes(new URL(rpcUrl).hostname) ||
        !(await client.request({ method: "web3_clientVersion" }))
          .toLowerCase()
          .includes("anvil")
      )
        throw Error("Local Anvil required");
    } else if (sender.yes) throw Error("Interactive confirmation required");
    if (command === "blue-consolidation-status")
      return blueStatus(client, sender.from, required("from-maturity"));
    if (command === "deploy-blue-consolidator") {
      if (!opts.execute) throw Error("Deployment requires --execute");
      return deployBlue(client, sender);
    }
    if (command === "revoke-blue-consolidator")
      return recover(client, sender, required("protocol"));
    return consolidateBlue(
      client,
      sender,
      required("from-maturity"),
      opts.slippage!,
      !!opts.execute,
    );
  }
  await verifyDeployment(client);

  switch (command) {
    case "to-blue": {
      const user = sender.from,
        loan = loanArg(),
        maturity = required("from-maturity");
      const blue = await readBlue(client, loan.blueMarketId, user);
      // Several markets can share a maturity, so pick the one holding this account's debt.
      const withDebt = [];
      for (const c of await findMirrorMarkets(
        blue.marketParams,
        opts.market as Hex | undefined,
      )) {
        if (isoDate(c.market.maturity) !== maturity) continue;
        const pos = await readMidnightPosition(client, c, user);
        if (pos.debt > 0n) withDebt.push({ c, pos });
      }
      if (!withDebt.length)
        return console.log(
          `No ${loan.symbol}/USDC Midnight debt maturing ${maturity}.`,
        );
      if (withDebt.length > 1)
        throw new Error(
          `debt on several ${maturity} markets; pass --market: ${withDebt.map(({ c }) => c.id).join(", ")}`,
        );
      return toBlue(client, sender, loan, withDebt[0].c, !!opts.execute);
    }
    case "revoke-roller":
      return revokeRoller(client, sender);
    case "status":
      console.log(
        "BlueFallbackRolling permissions [Blue, Midnight]:",
        await permissions(client, sender.from),
      );
      return status(client, sender.from);
    case "quote":
      return quote(client, sender.from);
    case "migrate":
      return migrate(client, sender);
    case "cleanup":
      return cleanup(client, sender);
    case "roll":
      return roll(client, sender);
    case "repay":
      return repay(client, sender);
    case "advise":
      return adviseRolls(client, sender.from);
    case "consolidate":
      return consolidate(client, sender);
    case "deploy-consolidator":
      return deployConsolidator(client, sender);
    case "revoke":
      return revoke(client, sender);
    default:
      throw new Error(`unknown command ${command}\n\n${USAGE}`);
  }
}

main().catch((err) => {
  console.error(`\nError: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
