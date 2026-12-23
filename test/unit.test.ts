import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters } from "viem";
import { decodeSource } from "../src/blue-sources.ts";
import {
  formatUnits,
  parseUnits,
  priceToApr,
  selectRollOffer,
  sellerAssetsForUnits,
  tickToPrice,
  unitsForAssets,
  unitsForExactAssets,
} from "../src/math.ts";
import { LOANS, WSTETH_BLUE_ORACLE } from "../src/config.ts";
import {
  blueBorrowApy,
  marketAbiParams,
  marketFromApi,
  midnightMarketId,
  matchingCollateralIndex,
} from "../src/morpho.ts";
import {
  advise,
  apyToSimpleApr,
  DEFAULT_THRESHOLDS,
  evaluate,
  type Target,
} from "../src/advise.ts";

test("Blue APY sends the API key only to private GraphQL", async (t) => {
  const original = process.env.MORPHO_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.MORPHO_API_KEY;
    else process.env.MORPHO_API_KEY = original;
  });
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json({
      data: { marketById: { state: { weeklyBorrowApy: 0.04 } } },
    });
  });
  process.env.MORPHO_API_KEY = "test-key";
  assert.equal(await blueBorrowApy("0x01", "7d"), 0.04);
  delete process.env.MORPHO_API_KEY;
  await blueBorrowApy("0x01", "7d");
  assert.equal(requests[0].url, "https://private.api.morpho.org/graphql");
  assert.equal(requests[0].headers.get("x-api-key"), "test-key");
  assert.equal(requests[0].redirect, "error");
  assert.equal(requests[1].url, "https://api.morpho.org/graphql");
  assert.equal(requests[1].headers.has("x-api-key"), false);
});

test("roll skips dust and chooses the cheapest full fill after fees", () => {
  const dust = { offer: { tick: 4452n }, units: 1n };
  const exact = { offer: { tick: 4448n }, units: 10000n };
  const large = { offer: { tick: 4436n }, units: 20000n };
  const amount = sellerAssetsForUnits(
    exact.units,
    tickToPrice(exact.offer.tick),
  );
  const offers = [dust, large, exact];
  assert.equal(selectRollOffer(offers, amount, 0n)?.best, exact);
  const fee = 10n ** 15n;
  const selected = selectRollOffer(offers, amount, fee);
  assert.equal(selected?.best, large);
  assert.equal(selected?.price, tickToPrice(large.offer.tick) - fee);
});

test("roll reports largest partial fill without combining offers", () => {
  const small = { offer: { tick: 4452n }, units: 400n };
  const larger = { offer: { tick: 4448n }, units: 800n };
  const selected = selectRollOffer([small, larger], 1000n, 0n);
  assert.equal(selected?.best, larger);
  assert.ok(selected && selected.capacity < 1000n);
  assert.equal(selectRollOffer([], 1000n, 0n), undefined);
});

// (tick, price) pairs taken from live Morpho API order books on 2026-11-03.
const TICK_PRICES: [bigint, bigint][] = [
  [3796n, 892325400000000000n],
  [3964n, 950385600000000000n],
  [4020n, 962012700000000000n],
  [4024n, 962736800000000000n],
  [4040n, 965499200000000000n],
  [4084n, 972108000000000000n],
  [4116n, 976121500000000000n],
  [4148n, 979567200000000000n],
  [4264n, 988440900000000000n],
  [4304n, 990513000000000000n],
  [4316n, 991059800000000000n],
  [4320n, 991234900000000000n],
  [4336n, 991901900000000000n],
  [4340n, 992060600000000000n],
  [4344n, 992216200000000000n],
  [4348n, 992368700000000000n],
  [4352n, 992518300000000000n],
  [4364n, 992949900000000000n],
  [4368n, 993088200000000000n],
  [4392n, 993862500000000000n],
  [4396n, 993982800000000000n],
  [4468n, 995791100000000000n],
  [4476n, 995955100000000000n],
  [4480n, 996034700000000000n],
  [4544n, 997114400000000000n],
  [4552n, 997226500000000000n],
];

test("tickToPrice matches Midnight's on-chain prices", () => {
  for (const [tick, price] of TICK_PRICES)
    assert.equal(tickToPrice(tick), price, `tick ${tick}`);
});

test("units sized from assets never sell for more than the target", () => {
  const price = tickToPrice(4396n);
  for (const target of [1n, 999_999n, 123_456_000_000n, 234_567_000_000n]) {
    const units = unitsForAssets(target, price);
    assert.ok(sellerAssetsForUnits(units, price) <= target);
    assert.ok(sellerAssetsForUnits(units + 1n, price) >= target - 1n);
  }
});

test("units sized for a roll sell for exactly the source debt", () => {
  for (const [tick] of TICK_PRICES) {
    const price = tickToPrice(tick);
    for (const debt of [1n, 999_999n, 125_000_000_000n, 235_000_000_123n]) {
      const units = unitsForExactAssets(debt, price);
      assert.equal(
        sellerAssetsForUnits(units, price),
        debt,
        `tick ${tick} debt ${debt}`,
      );
      assert.ok(sellerAssetsForUnits(units - 1n, price) < debt);
    }
  }
});

test("priceToApr is a simple annual rate", () => {
  assert.ok(
    Math.abs(
      priceToApr(950_000_000_000_000_000n, 365n * 86400n) - 0.0526315789,
    ) < 1e-9,
  );
});

test("midnightMarketId reproduces the API market id", () => {
  const market = marketFromApi({
    chain_id: 1,
    midnight: "0x471686c42792f93528b000bef54bc10e3aa2045f",
    loan_token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    collaterals: [
      {
        token: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
        lltv: "860000000000000000",
        liquidation_cursor: "300000000000000000",
        oracle: "0xDddd770BADd886dF3864029e4B377B5F6a2B6b83",
      },
      {
        token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        lltv: "980000000000000000",
        liquidation_cursor: "300000000000000000",
        oracle: "0x8d1A84515B54C58bAc3b18315B6b1f17dA5cf6ca",
      },
    ],
    maturity: 1798210800,
    rcf_threshold: "300000000000",
    enter_gate: "0x0000000000000000000000000000000000000000",
    liquidator_gate: "0x0000000000000000000000000000000000000000",
  });
  const id = midnightMarketId(market);
  const code = encodeAbiParameters(marketAbiParams, [market]);
  assert.deepEqual(decodeSource(id, code), market);
  assert.throws(() => decodeSource(id, "0x"));
  assert.throws(() =>
    decodeSource(
      id,
      encodeAbiParameters(marketAbiParams, [
        { ...market, maturity: market.maturity + 1n },
      ]),
    ),
  );
  assert.equal(
    midnightMarketId(market),
    "0x3323abf2d2a3ec804f46552db920d900bb9c7ffd3f48143ab879a918fd6c0977",
  );
});

import { swapFloor } from "../src/consolidate-to-blue.ts";
import { BaseError, toFunctionSelector } from "viem";
import { describeRevert, checkDeadline, readAfterSend } from "../src/send.ts";

test("refreshed quotes must meet the original floor without applying slippage twice", () => {
  const approved = swapFloor(10000n, "0.3");
  assert.equal(approved, 9970n);
  for (const quote of [9999n, approved, 10010n]) {
    assert.equal(swapFloor(quote, "0.3", approved), approved);
  }
  assert.throws(
    () => swapFloor(approved - 1n, "0.3", approved),
    /below approved minimum/,
  );
});

test("Blue callback errors are readable without a Forge artifact", () => {
  for (const name of ["InvalidCallback", "NotOwner", "UnsafeOperation"]) {
    const err = Object.assign(new BaseError("simulation failed"), {
      data: toFunctionSelector(`${name}()`),
    });
    assert.equal(describeRevert(err), name);
  }
});
test("signing requires more than a minute before expiry", () => {
  assert.throws(() => checkDeadline(160n, 100n), /deadline/);
  assert.throws(() => checkDeadline(99n, 100n), /deadline/);
  checkDeadline(161n, 100n);
});
test("transient post-send read failures retry without changing the receipt block", async () => {
  let attempts = 0;
  const result = await readAfterSend(async (block) => {
    if (++attempts === 1) throw Error("header not found");
    return block;
  }, 42n);
  assert.equal(result, 42n);
  assert.equal(attempts, 2);
});
import { expectedRuntime } from "../src/blue-deployment.ts";
import { padHex, concatHex, type Hex } from "viem";
import { USDC } from "../src/config.ts";
test("swap minimum rounds down and rejects ambiguous percentages", () => {
  assert.equal(swapFloor(10001n, "0.3"), 9970n);
  for (const value of ["-1", "5.01", "0.001", "NaN"])
    assert.throws(() => swapFloor(10000n, value));
});
test("deployment binds immutable owner word", () => {
  assert.equal(
    expectedRuntime(("0x60" + "00".repeat(32)) as Hex, [1], USDC),
    concatHex(["0x60", padHex(USDC)]).toLowerCase(),
  );
  assert.throws(() => expectedRuntime("0x60", [], USDC));
  assert.throws(() => expectedRuntime("0x60", [1], USDC));
});
test("formatUnits / parseUnits", () => {
  assert.equal(formatUnits(123_456_780_000n, 6), "123,456.78");
  assert.equal(parseUnits("1,000.5", 6), 1_000_500_000n);
  assert.throws(() => parseUnits("1.1234567", 6));
});

test("wstETH markets may use the reviewed Midnight oracle", () => {
  const market = marketFromApi({
    chain_id: 1,
    midnight: "0x471686c42792f93528b000bef54bc10e3aa2045f",
    loan_token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    collaterals: [
      {
        token: "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0",
        lltv: "860000000000000000",
        liquidation_cursor: "300000000000000000",
        oracle: "0xe087ad7fe989cf63f8383579d160a20ee7e69f9f",
      },
      {
        token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        lltv: "980000000000000000",
        liquidation_cursor: "300000000000000000",
        oracle: "0x8d1a84515b54c58bac3b18315b6b1f17da5cf6ca",
      },
    ],
    maturity: 1798210800,
    rcf_threshold: "300000000000",
    enter_gate: "0x0000000000000000000000000000000000000000",
    liquidator_gate: "0x0000000000000000000000000000000000000000",
  });
  const blue = {
    loanToken: market.loanToken,
    collateralToken: market.collateralParams[0].token,
    oracle: WSTETH_BLUE_ORACLE,
    irm: market.enterGate,
    lltv: 860000000000000000n,
  };
  assert.equal(LOANS.wsteth.decimals, 18);
  assert.equal(
    midnightMarketId(market),
    "0x20db6336fa557dab4d29e3d6c3eaca63d99911b8d9106c4642c165b054ce4f03",
  );
  // The reviewed Midnight oracle is accepted at any maturity, with or without --market.
  assert.equal(matchingCollateralIndex(blue, market), 0);
  assert.equal(
    matchingCollateralIndex(blue, {
      ...market,
      maturity: market.maturity + 1n,
    }),
    0,
  );
  assert.equal(
    matchingCollateralIndex(blue, market, midnightMarketId(market)),
    0,
  );
  // --market selects only that market.
  assert.equal(
    matchingCollateralIndex(
      blue,
      { ...market, maturity: market.maturity + 1n },
      midnightMarketId(market),
    ),
    -1,
  );
  assert.equal(
    matchingCollateralIndex({ ...blue, lltv: 980000000000000000n }, market),
    -1,
  );
  // Other Blue oracles still need an exact match.
  assert.equal(
    matchingCollateralIndex({ ...blue, oracle: market.enterGate }, market),
    -1,
  );
});

// ---------- roll advice ----------

const tgt = (over: Partial<Target> = {}): Target => ({
  maturity: 1n,
  apr: 0.05,
  termDays: 90,
  coverage: 10,
  lenders: 3,
  offerExpiryDays: 365,
  ...over,
});

test("apyToSimpleApr matches compounding over the period", () => {
  assert.ok(Math.abs(apyToSimpleApr(0.05, 1) - 0.05) < 1e-12);
  assert.ok(apyToSimpleApr(0.05, 0.25) < 0.05);
  assert.ok(Math.abs(apyToSimpleApr(0.05, 0) - Math.log1p(0.05)) < 1e-12);
});

test("evaluate: benefit and break-even rise", () => {
  const e = evaluate(
    tgt({ apr: 0.05, termDays: 90 }),
    30,
    0.05,
    DEFAULT_THRESHOLDS,
  );
  // Rolling 30 days early at the reference rate costs ~30 days of interest.
  assert.ok(Math.abs(e.benefit - (e.refApr * 60 - 0.05 * 90) / 365) < 1e-12);
  assert.ok(e.benefit < 0);
  assert.ok(Math.abs(e.breakEvenRise - 0.025) < 1e-12); // 5% x 30 / 60
});

test("advise: waits when rolling early costs more and liquidity is fine", () => {
  const a = advise({ daysLeft: 30, refApy: 0.05, targets: [tgt()] });
  assert.equal(a.action, "wait");
});

test("advise: rolls when the fixed rate is far enough below the reference", () => {
  const a = advise({
    daysLeft: 30,
    refApy: 0.08,
    targets: [tgt({ apr: 0.045 })],
  });
  assert.equal(a.action, "roll");
  assert.match(a.reasons[0], /^rate/);
});

test("advise: rolls at the deadline even above the reference", () => {
  const a = advise({
    daysLeft: 2,
    refApy: 0.03,
    targets: [tgt({ apr: 0.06 })],
  });
  assert.equal(a.action, "roll");
  assert.match(a.reasons[0], /deadline/);
});

test("advise: rolls early on thin liquidity when the rate is acceptable", () => {
  for (const over of [{ coverage: 1.2 }, { offerExpiryDays: 10 }]) {
    const a = advise({
      daysLeft: 30,
      refApy: 0.05,
      targets: [tgt({ apr: 0.045, ...over })],
    });
    assert.equal(a.action, "roll", JSON.stringify(over));
    assert.match(a.reasons[0], /^liquidity/);
  }
  // Above the reference and without --max-rate, thin liquidity alone does not trigger a roll.
  assert.equal(
    advise({
      daysLeft: 30,
      refApy: 0.05,
      targets: [tgt({ apr: 0.06, coverage: 1.2 })],
    }).action,
    "wait",
  );
});

test("advise: a single lender is a warning, not a reason to roll", () => {
  const a = advise({
    daysLeft: 30,
    refApy: 0.05,
    targets: [tgt({ apr: 0.045, lenders: 1 })],
  });
  assert.equal(a.action, "wait");
  assert.deepEqual(a.target!.warnings, ["1 lender quoting"]);
});

test("advise: picks the target with the largest benefit", () => {
  const a = advise({
    daysLeft: 20,
    refApy: 0.07,
    targets: [
      tgt({ maturity: 1n, termDays: 60, apr: 0.05 }),
      tgt({ maturity: 2n, termDays: 150, apr: 0.05 }),
    ],
  });
  assert.equal(a.action, "roll");
  assert.equal(a.target!.maturity, 2n);
});

test("advise: alerts when nothing can take the whole debt or the loan matured", () => {
  assert.equal(
    advise({ daysLeft: 10, refApy: 0.05, targets: [tgt({ coverage: 0.5 })] })
      .action,
    "alert",
  );
  assert.equal(
    advise({
      daysLeft: 10,
      refApy: 0.05,
      targets: [tgt({ apr: 0.07 })],
      maxRate: 0.06,
    }).action,
    "alert",
  );
  assert.equal(
    advise({ daysLeft: 0, refApy: 0.05, targets: [tgt()] }).action,
    "alert",
  );
  assert.equal(
    advise({ daysLeft: 10, refApy: 0.05, targets: [tgt({ termDays: 5 })] })
      .action,
    "alert",
  );
});
