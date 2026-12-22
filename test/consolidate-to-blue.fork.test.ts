import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress } from "viem";
import { blueAbi, erc20Abi } from "../src/abi.ts";
import {
  LOANS,
  USDC,
  MORPHO_BLUE,
  MIDNIGHT,
  SWAP_ROUTER,
} from "../src/config.ts";
import { readBlue } from "../src/morpho.ts";
import { sourceId, readSource } from "../src/blue-sources.ts";
import { verifyBlueDeployment } from "../src/blue-deployment.ts";
import { permissions } from "../src/to-blue.ts";
import { parseUnits } from "../src/math.ts";
import { client, cli, USER, MATURITY, useAnvilFork } from "./fork-helpers.ts";

useAnvilFork();
async function state(key: string) {
  const blockNumber = (await client.getBlock()).number;
  const blue = await readBlue(
    client,
    LOANS[key].blueMarketId,
    USER,
    blockNumber,
  );
  const src = await readSource(
    client,
    sourceId(key.toUpperCase() + "_MIDNIGHT_ID"),
    USER,
    blue.marketParams,
    MATURITY,
    blockNumber,
  );
  return { blue, src };
}
test("RPC-only BTC consolidation and targeted recovery", async () => {
  process.env.NODE_OPTIONS = "--import=./test/local-fetch.ts";
  const args = ["consolidate-to-blue", "--from-maturity", MATURITY];
  const w = await state("wbtc"),
    c = await state("cbbtc"),
    eth = await state("wsteth");
  const before = await client.getTransactionCount({ address: USER });
  await cli(...args);
  assert.equal(await client.getTransactionCount({ address: USER }), before);
  await assert.rejects(
    cli("deploy-blue-consolidator"),
    /Deployment requires --execute/,
  );
  await assert.rejects(
    cli(...args, "--signer", "trezor"),
    /Interactive confirmation required/,
  );
  const deployment = await cli("deploy-blue-consolidator", "--execute");
  const operator = getAddress(
    /BLUE_CONSOLIDATOR=(0x[0-9a-fA-F]{40})/.exec(deployment)![1],
  );
  await assert.rejects(
    verifyBlueDeployment(client, operator, MORPHO_BLUE),
    /Wrong consolidator/,
  );
  await assert.rejects(
    verifyBlueDeployment(client, MIDNIGHT, getAddress(USER)),
    /Wrong consolidator/,
  );
  process.env.BLUE_CONSOLIDATOR = operator;
  const flags = () => permissions(client, USER, operator);
  assert.deepEqual(await flags(), [false, false]);
  const hash = await client.writeContract({
    address: MORPHO_BLUE,
    chain: null,
    account: USER,
    abi: blueAbi,
    functionName: "setAuthorization",
    args: [operator, true],
  });
  assert.equal(
    (await client.waitForTransactionReceipt({ hash })).status,
    "success",
  );
  assert.deepEqual(await flags(), [true, false]);
  // With Blue already granted, both failure paths should revoke only Midnight.
  for (const [fault, expected] of [
    ["receipt", /Authorization outcome unknown/],
    ["deadline", /Too close to the signed deadline/],
  ] as const) {
    const nonce = await client.getTransactionCount({ address: USER });
    process.env.BLUE_FORK_FAULT = fault;
    try {
      await assert.rejects(cli(...args, "--execute"), expected);
    } finally {
      delete process.env.BLUE_FORK_FAULT;
    }
    assert.equal(
      await client.getTransactionCount({ address: USER }),
      nonce + 2,
    );
    assert.deepEqual(await flags(), [true, false]);
    assert.deepEqual((await state("wbtc")).src, w.src);
  }
  await cli("revoke-blue-consolidator", "--protocol", "blue");
  assert.deepEqual(await flags(), [false, false]);
  const result = await cli(...args, "--execute");
  const minOut = parseUnits(/minimum ([\d.,]+) cbBTC/.exec(result)![1], 8);
  await cli("blue-consolidation-status", "--from-maturity", MATURITY);
  const after = await state("cbbtc"),
    other = await state("wbtc");
  assert.equal(
    other.src.debt +
      after.src.debt +
      other.src.collateral +
      after.src.collateral,
    0n,
  );
  assert.deepEqual((await state("wsteth")).src, eth.src);
  assert.ok(
    after.blue.collateral >= c.blue.collateral + c.src.collateral + minOut,
  );
  const payoff = w.src.debt + c.src.debt;
  assert.ok(after.blue.debt >= payoff && after.blue.debt <= payoff + 1n);
  assert.deepEqual(await flags(), [false, false]);
  for (const [token, spender] of [
    [USDC, MIDNIGHT],
    [USDC, MORPHO_BLUE],
    [c.blue.marketParams.collateralToken, MORPHO_BLUE],
    [w.blue.marketParams.collateralToken, SWAP_ROUTER],
  ] as const) {
    assert.equal(
      await client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [operator],
      }),
      0n,
    );
    assert.equal(
      await client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [operator, spender],
      }),
      0n,
    );
  }
});
