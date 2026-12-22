# Consolidate to Blue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refinance both BTC Midnight debts into a single variable-rate cbBTC Blue debt, without an order book.

**Architecture:** An RPC-only CLI builds a bounded operation and checks its effects. An immutable owner contract executes it inside one Blue flash loan. Deployment, permission changes and recovery are separate.

**Tech Stack:** Node 24, TypeScript, viem, Solidity 0.8.34, Foundry Osaka, Anvil.

**Spec:** `docs/superpowers/specs/2026-12-22-consolidate-to-blue-design.md`

## Global Constraints

- Read the spec and AGENTS.md before each task. Ethereum mainnet reads only; writes in tests only on local Anvil or Forge forks. No live deployment or signing during development.
- No Morpho HTTP API, wallet identifiers, live amounts, secrets or local paths in tracked files. Use runtime environment inputs. Inspect changes and metadata per AGENTS.md before each scoped commit. Never push automatically.
- Both loans must be active and unexpired, USDC, same maturity, no extra active collateral. No cbBTC Blue debt. Preserve existing Blue collateral and unrelated positions.
- Pin configured market IDs and protocol addresses. Uniswap V3 fee 100; default 0.3% below quote. No implicit relaxation of signed bounds. No new dependencies.

---

### Task 1: Resolve and validate sources without the API

Files: create `src/blue-sources.ts`, modify `src/morpho.ts`, `test/unit.test.ts`.
Interface: `decodeSource(id: Hex, code: Hex): MidnightMarket`, `readSource(client: PublicClient, id: Hex, user: Address, blue: BlueMarketParams, maturity: string, blockNumber: bigint)` returns `{id, market, index, debt, collateral}`. Reuse the exported market ABI and ID hash.

- [ ] In the existing market ID fixture add these checks and run `npm test` before implementing. Expect missing export, then green after implementation.

```ts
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
```

- [ ] Validate 32-byte IDs before RPC. Fetch code at the low 20 bytes using `client.getCode({address: getAddress(slice(id,12)), blockNumber})`. The runtime is the ABI tuple itself, not prefixed; confirmed on Ethereum for all three markets. Reject missing code. Decode canonically:

```ts
const [market] = decodeAbiParameters(marketAbiParams, code);
if (
  encodeAbiParameters(marketAbiParams, [market]) !== code.toLowerCase() ||
  midnightMarketId(market) !== id.toLowerCase() ||
  market.chainId !== CHAIN_ID ||
  market.midnight !== getAddress(MIDNIGHT) ||
  market.loanToken !== getAddress(USDC)
)
  throw Error("Invalid Midnight market");
return market;
```

- [ ] Require requested UTC date, `matchingCollateralIndex(blue,market) >= 0` and exact BTC oracle. Read `position` debt at index 4 and `collateral` for **every** slot. Reject zero debt, zero selected collateral or any nonzero other slot. Both real BTC markets have two slots. Add optional `blockNumber?: bigint` to `readBlue` and `oraclePrice` and pass it through all contract reads. Test wrong oracle, swapped IDs and occupied second slot. Run `npm test` and `npm run typecheck`; commit source resolution only.

### Task 2: Owner-only flash refinance

Files: create `contracts/src/interfaces/IBlue.sol`, `contracts/src/BlueConsolidator.sol`, `contracts/test/BlueConsolidator.t.sol`. Reuse `IMidnight.sol`, `ISwapRouter02.sol`. Interface: `owner()`, `execute(Operation calldata op)`, `onMorphoFlashLoan(uint256 assets, bytes calldata data)`. `Operation` is a fixed pair of sources, previous Blue collateral, output minimum, max debt and deadline. Source order WBTC then cbBTC.

- [ ] Add these negative cases to a Forge Test importing the new contract and run `cd contracts && forge test --match-contract BlueConsolidatorTest -vv`; expect missing contract first.

```solidity
function testNoUnsolicitedCallback() public {
    BlueConsolidator c = new BlueConsolidator();
    vm.expectRevert(BlueConsolidator.InvalidCallback.selector);
    vm.prank(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    c.onMorphoFlashLoan(1, hex"00");
}
function testOwnerOnly() public {
    BlueConsolidator c = new BlueConsolidator();
    BlueConsolidator.Operation memory op;
    vm.expectRevert(BlueConsolidator.NotOwner.selector);
    vm.prank(address(1));
    c.execute(op);
}
```

- [ ] Define Blue market params in the order loanToken, collateralToken, oracle, irm, lltv. Expose `idToMarketParams`, `market`, `position`, `flashLoan`, `supplyCollateral`, `borrow`. Use constants from `src/config.ts` and token addresses from the existing Forge test. Only owner is immutable. Use these types:

```solidity
struct Source { Market market; uint256 index; uint256 debt; uint256 collateral; }
struct Operation { Source[2] sources; uint256 previousCollateral; uint256 minOut; uint256 maxDebt; uint256 deadline; }
```

- [ ] In `execute`, require owner, Ethereum, idle, positive minimum, current time not past deadline and deadline strictly before both identical maturities. Validate each source against the respective pinned Blue market token, LLTV, oracle, chain, protocol and USDC. Obtain ID using `touchMarket`; check exact nonzero debt and collateral, empty other slots, unchanged Blue collateral and zero borrow shares. Track starting token balances. Bind a single-use callback before invoking Blue:

```solidity
uint256 assets = op.sources[0].debt + op.sources[1].debt;
bytes memory data = abi.encode(op);
pending = keccak256(abi.encode(assets, data));
BLUE.flashLoan(USDC, assets, data);
require(pending == bytes32(0));
```

- [ ] In callback require caller Blue and matching nonzero commitment **before decoding**, consume it before any calls. Keep a separate busy lock through flash repayment. Repay each source without callback, withdraw to self, exact-input swap WBTC to cbBTC with recipient self and `amountOutMinimum = op.minOut`. Check received delta and full input consumption. Supply only withdrawn cbBTC plus output for owner. Borrow `assets` with zero shares on behalf of owner to self; approve Blue for exact repayment. Use checked token calls, no unlimited approvals.
- [ ] Verify final Blue collateral, debt and oracle health, both source balances, zero operation allowances and unchanged starting contract balances. Blue debt rounds up with virtual shares and assets:

```solidity
uint256 debt = (uint256(shares) * (uint256(totalBorrowAssets) + 1) + uint256(totalBorrowShares) + 999999) / (uint256(totalBorrowShares) + 1000000);
require(debt <= op.maxDebt);
```

- [ ] Extend synthetic tests using the existing fork test's token funding and Midnight position setup. Use `vm.expectRevert` with specific errors for deadline, callback reuse, nested calls, mismatched source, changed debt, insufficient liquidity, too-high floor and too-low debt cap. Compare pre/post debt and collateral for rollback. Run `cd contracts && forge build && forge test --match-contract BlueConsolidatorTest -vv`; require no skips. Commit the contract and tests.

### Task 3: Build the read-only preview

Files: `src/consolidate-to-blue.ts` (new), `src/consolidator.ts`, `src/cli.ts`, `test/unit.test.ts`. Consume Task 1. Export `swapFloor(quote: bigint, percent: string): bigint` and `previewBlue(client: PublicClient, user: Address, maturity: string, slippage: string)` returning values matching Task 2 and the quote block.

- [ ] Add tests then run `npm test` expecting missing export:

```ts
assert.equal(swapFloor(10001n, "0.3"), 9970n);
for (const value of ["-1", "5.01", "0.001", "NaN"])
  assert.throws(() => swapFloor(10000n, value));
```

- [ ] Use the existing 0–5% CLI range with at most two decimal places; require nonzero output. Add optional block number to `quoteSwap` simulation.

```ts
if (!/^\d+(?:\.\d{1,2})?$/.test(percent)) throw Error("Invalid percent");
const bps = parseUnits(percent, 2);
if (bps > 500n) throw Error("Slippage exceeds 5%");
const floor = (quote * (10000n - bps)) / 10000n;
if (!floor) throw Error("Zero minimum");
return floor;
```

- [ ] Read `WBTC_MIDNIGHT_ID` and `CBBTC_MIDNIGHT_ID` at runtime. Pin all reads to `client.getBlock()` number. Check full timestamps and unexpired sources, no destination borrow shares, available liquidity and Blue USDC balance. Set proposed deadline to earlier of block time plus 15 minutes or maturity minus one second. Set `maxDebt = payoff + 1n` for one micro-USDC rounding allowance; reject if actual rounded debt exceeds that bound. Use `maxDebt(collateral,price,lltv)` from math under a distinct alias for HF. Require strictly healthy at minimum and nonzero price.
- [ ] Adapt the post-borrow IRM estimate in `src/to-blue.ts` to a shared block-pinned helper. Print variable APY, utilization, liquidity, oracle, both source amounts, early face repayment, quote ratio, exact output floor, both HFs, existing Blue collateral, cap and deadline. Route preview before API discovery and generic status. Run `npm test`, `npm run typecheck`, and `node --env-file=.env src/cli.ts consolidate-to-blue --from-maturity 2026-12-25` with runtime IDs. Expect preview without wallet prompts. Commit preview.

### Task 4: Deployment, execution and targeted recovery

Files: create `src/blue-deployment.ts`; modify `src/cli.ts`, `src/consolidate-to-blue.ts`, `src/to-blue.ts`, `test/unit.test.ts`. Consume Task 2 Forge artifact and Task 3 preview. Export `verifyBlueDeployment(client: PublicClient, address: Address, owner: Address): Promise<void>`.

- [ ] Test verifier against local runtime, wrong owner, altered code and missing references. For a pure `expectedRuntime(code: Hex, offsets: number[], owner: Address): Hex` helper test byte offsets before implementing:

```ts
assert.equal(
  expectedRuntime(("0x60" + "00".repeat(32)) as Hex, [1], USDC),
  concatHex(["0x60", padHex(USDC)]),
);
assert.throws(() => expectedRuntime("0x60", [], USDC));
```

- [ ] Load Forge ABI and bytecode using `src/consolidator.ts` as the pattern. Require exactly one immutable reference group, 32-byte widths and valid offsets; substitute owner in local runtime, compare every byte and read `owner()`. Require verification before authorizing. `deploy-blue-consolidator --execute` deploys from the signer after explicit confirmation. Use `BLUE_CONSOLIDATOR` for subsequent operations.
- [ ] Generalize roller permissions helpers to accept an explicit operator and label, preserving roller defaults. Add `revoke-blue-consolidator` with explicit protocol selection and confirmation, independent of market and quote availability. Print recovery instructions and original flags before first change. Never revoke unrelated or previously active grants automatically.
- [ ] On `consolidate-to-blue --execute`, confirm preview, verify signer, grant missing permissions, refresh sources and verify unchanged plan. Never rebuild looser bounds. Simulate the same calldata before `send`:

```ts
const data = encodeFunctionData({ abi, functionName: "execute", args: [op] });
await client.call({ account: sender.from, to: address, data });
await send(client, sender, "Consolidate into Blue", address, data);
```

- [ ] Independently verify source balances, debt at receipt block and collateral delta. Distinguish success, reverted, unknown receipt and postcheck failure; never automatically retry. In cleanup offer to restore only new grants even on interruption; report outstanding permissions. Run `npm test`, `npm run typecheck`, `npm run lint`. Commit execution and recovery.

### Task 5: End-to-end fork gate and runbook

Files: `test/consolidate-to-blue.fork.test.ts` (new), `test/fork-helpers.ts`, `package.json`, `README.md`. Reuse local client and signer; never rely on shared API-driven position helpers.

- [ ] Guard the test before any write: require loopback, fresh owned Anvil process, successful `anvil_nodeInfo` and impersonation only on the fork. Block non-loopback HTTP in CLI children via a test-only Node preload. Set `WSTETH_MIDNIGHT_ID` for the independent untouched-market check. Missing inputs must fail, not skip. Test preview and recovery after partial authorization before full execution.
- [ ] Run deployment, parse address into child-only environment, run execution, and assert independently read state. Use position fields from Task 1 and `readBlue` for Blue. Check balances, permissions and contract allowances separately.

```ts
assert.equal(wbtcAfter.debt + cbAfter.debt, 0n);
assert.equal(wbtcAfter.collateral + cbAfter.collateral, 0n);
assert.deepEqual(ethAfter, ethBefore);
assert.ok(
  blueAfter.collateral >= blueBefore.collateral + cbBefore.collateral + minOut,
);
assert.ok(blueAfter.debt >= payoff && blueAfter.debt <= payoff + 1n);
assert.deepEqual(permissionsAfter, permissionsBefore);
```

- [ ] Document input IDs, preview, independent floor review, deployment, wallet prompts, revocation and timeout recovery; state no fixed rate guarantee. Run `node --env-file=.env --test test/consolidate-to-blue.fork.test.ts`, `npm test`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `cd contracts && forge test -vv`. Record pass/fail and skipped counts without private output. Commit tests and docs only after review. Stop before mainnet.
