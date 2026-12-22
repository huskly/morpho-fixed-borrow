# Consolidate two Midnight loans into cbBTC/USDC on Blue

## Scope

`node src/cli.ts consolidate-to-blue --from-maturity 2026-12-25 --slippage 0.3`
previews a full Ethereum mainnet refinance, without signing. Require both WBTC and cbBTC
Midnight debts at the specified maturity. Require no existing debt in the configured
cbBTC Blue market. Leave other markets, including wstETH, and wallet tokens alone.
The result is variable-rate debt, not a January fixed loan. Moving early pays face
value and starts variable interest immediately. A later fixed migration is separate.

## Read path

Use Ethereum RPC only, including during status checks, rehearsal and cleanup. Accept
public source market IDs from CLI arguments or environment, not wallet-specific fixtures.
Use the low 20 bytes of each ID to locate Midnight's market data contract. Verify the
runtime encoding on a fork, decode the parameters and recompute the complete ID with
`midnightMarketId`. Fail closed on missing code, mismatches or unsupported layouts.
Check chain, Midnight, maturity, USDC, configured BTC tokens, LLTVs and oracles.
Reject extra active collateral. Read positions and Blue parameters at a consistent block.

Quote the entire WBTC input via the existing Uniswap v3 0.01% route. Display the
exchange rate and minimum cbBTC output (default 0.3% below quote), combined payoff,
Blue liquidity, utilization, estimated uncapped APY, oracle, and projected health at
quoted and minimum output including existing Blue collateral. Reject insufficient
liquidity, invalid prices or unsafe minimum output. Show the effect of share rounding.
A quote-relative floor does not guarantee parity; require explicit review of the absolute floor.

## Execution boundary

Deploy a dedicated non-upgradeable contract with the deploying wallet as immutable owner.
Pin protocol, token, router, pool fee and destination market. Verify runtime bytecode,
including immutable values, before authorizing. No arbitrary calls or third-party receivers.
Only the owner can initiate; bind the Blue flash callback to an active, single-use
commitment to the exact operation, token context, amount and caller. Reject unsolicited,
nested, stale or repeated callbacks, even if sent by Blue on another user's behalf.

Require `--execute`, explicit confirmation and hardware-wallet signing for real operations.
Deployment and Blue and Midnight permissions are separate transactions. Record previous
permissions. Refresh reads and simulate the exact call after authorization. Stop on changed
source balances, expired deadline, weaker limits or failed simulation. Never silently
increase debt or lower minimum output. Enforce these bounds on chain, before maturity.

In one transaction:

1. Flash-borrow exactly both face debts in USDC from Blue.
2. Repay each Midnight loan for the owner, withdrawing all corresponding collateral.
3. Swap only withdrawn WBTC for cbBTC using exact input and the confirmed output floor.
4. Supply withdrawn and acquired cbBTC on Blue for the owner. Borrow only the payoff
   to the contract. Bound resulting debt including share rounding and verify health.
5. Allow Blue to collect the flash repayment. Use exact allowances and verify no
   operation-created residual balances or allowances. Revert the entire refinance on failure.

Verify both sources are empty, the destination matches the confirmed bounds and the
transaction succeeded before reporting success. Distinguish failed verification from
failed execution; check receipts and chain state before retrying. Offer targeted revocation
of newly granted permissions on success or interruption, including a standalone recovery
command. Never revoke unrelated permissions or require the API to recover.

## Release checks

Test with synthetic positions: unauthorized calls, forged callbacks, reentry, wrong markets,
expired inputs, changed debt, insufficient liquidity, failed swaps, health and rounding
limits, rollback and cleanup. On a fresh local Anvil fork rehearse from the runtime account,
including deployment, permissions, full refinance, independent balance and debt checks,
unchanged wstETH, and revocation. Block Morpho API calls in this test. No mainnet writes.
Do not proceed live on a skipped or failed rehearsal. This is unaudited code; require
review before deployment. If validation stalls, prioritize separate repayment or rollover
before expiry rather than relying on an unverified contract.
