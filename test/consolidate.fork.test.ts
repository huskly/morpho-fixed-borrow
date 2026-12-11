import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, type Address } from "viem";
import { erc20Abi, midnightAbi } from "../src/abi.ts";
import { LOANS, MIDNIGHT, USDC } from "../src/config.ts";
import {
  findMirrorMarkets,
  readBlue,
  readMidnightPosition,
} from "../src/morpho.ts";
import {
  MATURITY,
  ROLL_MATURITY,
  USER,
  cli,
  client,
  isoDate,
  useAnvilFork,
} from "./fork-helpers.ts";

// Rehearses consolidate on a fork (see fork-helpers.ts): deploys the consolidation callback, then closes the cbBTC
// and WBTC loans maturing MATURITY into one cbBTC loan maturing ROLL_MATURITY. Run `forge build` in contracts/ first.
useAnvilFork();

async function positions(key: string) {
  const { marketParams } = await readBlue(
    client,
    LOANS[key].blueMarketId,
    USER,
  );
  return Promise.all(
    (await findMirrorMarkets(marketParams)).map(async (c) => ({
      c,
      pos: await readMidnightPosition(client, c, USER),
    })),
  );
}

const atMaturity = (all: Awaited<ReturnType<typeof positions>>) =>
  all.find(
    ({ c, pos }) =>
      isoDate(c.market.maturity) === MATURITY &&
      (pos.debt > 0n || pos.collateral > 0n),
  );

const balanceOf = (token: Address, owner: Address) =>
  client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [owner],
  });

test(`consolidate WBTC + cbBTC ${MATURITY} -> cbBTC ${ROLL_MATURITY}`, async (t) => {
  const wbtc = atMaturity(await positions("wbtc"));
  const cbbtcBefore = await positions("cbbtc");
  const cbbtc = atMaturity(cbbtcBefore);
  if (!wbtc) return t.skip(`no WBTC Midnight position maturing ${MATURITY}`);

  const deployed = await cli("deploy-consolidator");
  const consolidator = getAddress(
    /Deployed at (0x[0-9a-fA-F]{40})/.exec(deployed)![1],
  );
  await cli(
    "consolidate",
    "--loan",
    "cbbtc",
    "--merge",
    "wbtc",
    "--from-maturity",
    MATURITY,
    "--maturity",
    ROLL_MATURITY,
    "--max-rate",
    "8",
    "--consolidator",
    consolidator,
  );

  for (const source of [wbtc, cbbtc]) {
    if (!source) continue;
    const after = await readMidnightPosition(client, source.c, USER);
    assert.equal(after.debt, 0n, "source debt should be fully repaid");
    assert.equal(
      after.collateral,
      0n,
      "all collateral should leave the source",
    );
  }
  const cbbtcAfter = await positions("cbbtc");
  const moved = cbbtcAfter
    .map((x, i) => ({ ...x, before: cbbtcBefore[i].pos }))
    .find(
      (x) =>
        isoDate(x.c.market.maturity) === ROLL_MATURITY &&
        x.pos.debt > x.before.debt,
    );
  assert.ok(moved, "no cbBTC target market received the debt");
  const repaid = wbtc.pos.debt + (cbbtc?.pos.debt ?? 0n);
  assert.ok(
    moved.pos.debt - moved.before.debt > repaid,
    "new debt (owed at maturity) should exceed the repaid debt",
  );
  // WBTC and cbBTC both have 8 decimals and trade near 1:1; the default slippage limit is 0.3%.
  const minCollateral =
    (cbbtc?.pos.collateral ?? 0n) + (wbtc.pos.collateral * 997n) / 1000n;
  assert.ok(
    moved.pos.collateral - moved.before.collateral >= minCollateral,
    "target should receive the cbBTC plus the swapped WBTC",
  );
  assert.ok(
    await client.readContract({
      address: MIDNIGHT,
      abi: midnightAbi,
      functionName: "isHealthy",
      args: [moved.c.market, moved.c.id, USER],
    }),
  );
  for (const token of [
    USDC,
    wbtc.c.market.collateralParams[wbtc.c.collateralIndex].token,
    moved.c.market.collateralParams[moved.c.collateralIndex].token,
  ])
    assert.equal(await balanceOf(token, consolidator), 0n);

  await cli("revoke", "--consolidator", consolidator);
  assert.equal(
    await client.readContract({
      address: MIDNIGHT,
      abi: midnightAbi,
      functionName: "isAuthorized",
      args: [USER, consolidator],
    }),
    false,
  );
});
