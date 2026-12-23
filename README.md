# morpho-cli

Manage USDC loans on Ethereum across Morpho Blue (variable rate) and Morpho Midnight (fixed term).
Supported collateral: WBTC, cbBTC and [wstETH](#wsteth-reviewed-midnight-oracle).

| Goal                                                           | Command                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------- |
| Inspect positions, fixed rates or roll timing                  | `status`, `quote`, [`advise`](#advise)                              |
| Move from Blue to Midnight                                     | [`migrate`](#migrate), then [`cleanup`](#cleanup)                   |
| Stay on Midnight at a later maturity                           | [`roll`](#roll)                                                     |
| Pay down Midnight debt with wallet USDC                        | [`repay`](#repay)                                                   |
| Return one Midnight loan to Blue without a lender offer        | [`to-blue`](#midnight-to-blue)                                      |
| Combine loans into a later fixed term                          | [`consolidate`](#consolidate-unaudited) (unaudited)                 |
| Combine WBTC and cbBTC loans into one variable-rate cbBTC loan | [`consolidate-to-blue`](#consolidate-to-blue-unaudited) (unaudited) |
| Remove operator permissions                                    | [Revocation commands](#revoking-permissions)                        |

**Act before the maturity timestamp.** Midnight debt includes interest. Paying early does not discount it,
and after maturity the position can be liquidated regardless of health factor. Leave time for signatures,
mining and recovery. If fixed offers dry up, check `to-blue` eligibility or arrange USDC for repayment.

## Requirements

- Node.js >= 22.18 (runs TypeScript directly; CI uses Node 24). Run `npm ci` from the repository root.
- For reads: an Ethereum mainnet RPC (defaults to a public endpoint) and an account address. Market discovery
  and fixed-rate offers also use the Morpho API. No hardware wallet is needed for reads.
- For mainnet writes: ETH for gas, Foundry `cast` and a USB-connected Trezor (install Trezor udev rules on Linux).
- For rehearsals: `cast` and `anvil` with Osaka support (Foundry 1.9.0 tested). Older Anvil defaults such as
  Prague cannot simulate Midnight's `CLZ` opcode. Both consolidation routes also use local `forge` builds.

```sh
export ETH_FROM=0xYourAddress
node src/cli.ts --help
node src/cli.ts status
```

The CLI reads `.env` from the repository root. Shell variables override the file; CLI flags override both.
Keep `.env` and account-specific output private.

Optionally set `MORPHO_API_KEY` in `.env` for higher rate limits on Morpho GraphQL requests.
Without a key, the CLI uses public GraphQL. REST requests always use the public API without the key.

| Flag        | Variable      | Purpose                                                        |
| ----------- | ------------- | -------------------------------------------------------------- |
| `--from`    | `ETH_FROM`    | Required account, even for quotes                              |
| `--rpc-url` | `ETH_RPC_URL` | Ethereum RPC endpoint                                          |
| `--hd-path` | `HD_PATH`     | Optional Trezor derivation path; otherwise uses cast's default |

If you set a path, verify the account with `cast wallet address --trezor --mnemonic-derivation-path "$HD_PATH"`.

## Commands

Start with read-only checks. Use `wbtc`, `cbbtc` or `wsteth` for `--loan`.

```sh
node src/cli.ts status
node src/cli.ts quote --loan wbtc
node src/cli.ts advise --loan wbtc
node src/cli.ts to-blue --loan cbbtc --from-maturity 2026-12-25  # preview
```

`status` shows all configured loans, health factors, days left and callback and roller permissions.
`quote` sizes offers to the current Blue debt, or 1,000 USDC if none. Use `advise` for coverage of actual
Midnight debt. Neither a quote nor a recommendation reserves liquidity.

**Only `to-blue` and `consolidate-to-blue` default to a preview of the move.** Add `--execute` to proceed.
`deploy-blue-consolidator` also requires `--execute`. Other write commands, including the examples below,
can send real transactions **without** that flag. [Rehearse on a fork first](#rehearse-on-a-mainnet-fork-first).

```sh
node src/cli.ts migrate --loan wbtc --maturity 2026-12-25 --max-rate 4.5
node src/cli.ts cleanup --loan wbtc --maturity 2026-12-25
node src/cli.ts roll --loan wbtc --from-maturity 2026-12-25 --maturity 2027-03-26 --max-rate 6
node src/cli.ts repay --loan wsteth --maturity 2026-12-25 --amount 100
```

Dates and amounts are examples, not a sequence to run blindly. Use UTC dates (`YYYY-MM-DD`) from `status` and
`quote`. `--amount` and `--buffer` are USDC; `--max-rate 4.5` means 4.5% simple APR. The cap applies before
rounding for display. Blue APYs are estimates, not caps.

By default the CLI checks the Trezor address, simulates each transaction and asks before sending. Verify the
operation and full destination on the device against the expected contract, not just the printed address.
Expect Blue or Midnight for protocol calls, the token for approvals, the roller or your own deployment for
route-specific calls, and contract creation for deployments. Use `--signer unlocked` and `--yes` only on a
local Anvil fork. `--yes` skips CLI confirmations and is rejected with Trezor for Blue consolidation.

### Selecting a market

Midnight markets must match the Blue loan token and have a collateral slot with the same token, LLTV and
oracle, except for the [reviewed wstETH oracle](#wsteth-reviewed-midnight-oracle). See [src/config.ts](src/config.ts)
for Blue market IDs and contract addresses.

- `--market` takes a Midnight market ID. For `migrate` and `cleanup`, pin the **same ID** if several markets
  share a date. Otherwise each command independently selects the highest bid tick for that date.
- `quote` can target one market. For `status`, pair `--market` with `--loan`; other loans are still shown.
- `repay` and `to-blue` require `--market` if multiple markets on that date hold debt.
- For `roll` and `consolidate`, `--market` selects the **destination**, not the source. `roll` uses the first
  matching source with debt. Verify the source before signing. Blue consolidation uses separate IDs below.

### Fixed-rate borrowing

`migrate` and `roll` each use a single `Midnight.take()` on a lender's bid (a fixed-rate borrow), with a Tenor
callback. Within one transaction the callback receives the borrowed USDC, repays the old loan,
and moves the collateral to the new Midnight market. Midnight checks the position's health at the end, and the
whole transaction reverts if anything fails. No Tenor frontend is involved, and the callback fee is set to 0.

| Step                               | Tenor callback (Ethereum)                                                    | Authorizations it needs |
| ---------------------------------- | ---------------------------------------------------------------------------- | ----------------------- |
| `migrate`: Blue -> Midnight        | `BorrowBlueToMidnightCallback` `0xbB91265Fd479094d7f1B1B20AF79A07442df9850`  | Blue and Midnight       |
| `roll`: Midnight -> later Midnight | `BorrowMidnightRenewalCallback` `0xAbae3A858f53C7010D07ee930b3a0621adcFBBA8` | Midnight                |

The CLI checks the migration callback against both protocols and the renewal callback against Midnight.
Authorizations and any later cleanup are separate transactions; they do not revert if the take fails.

### migrate

Moves the Blue loan into the chosen maturity. Sends up to three transactions: authorize the migration callback on
Blue, authorize it on Midnight, then `take()`. It re-quotes right before `take()` and aborts if the rate is above
`--max-rate`. By default it migrates the Blue debt minus a `--buffer` of 1 USDC: the callback reverts if it would
repay more than the debt, and Blue debt grows every block. `--amount` migrates only part of the debt.

### cleanup

Finishes a migration. Repays **all remaining Blue debt** from your wallet's USDC, withdraws the collateral and supplies it to
Midnight. Keep enough USDC for the remainder plus accrued interest. The CLI requests token approvals only if
needed. It also supplies **all matching collateral already in your wallet**. Check the amount before confirming,
including when retrying an interrupted cleanup.

After a partial `migrate --amount`, run `migrate` again without `--amount` before `cleanup`: `cleanup` would
otherwise try to repay the rest of the Blue debt from the wallet.

### roll

Moves the Midnight loan maturing on `--from-maturity` into the later `--maturity`. Sends up to two transactions:
authorize the renewal callback on Midnight, then `take()`.

Midnight debt does not grow before maturity, so the new loan is sized to repay the old debt **exactly**. The callback
then moves all collateral in the same transaction, and no cleanup is needed. The plan shows the new rate, the amount
owed at the new maturity, the resulting health factor and the extra interest of rolling early.
`--amount` rolls only part of the debt and moves collateral in proportion; a later `roll` without `--amount` moves the
rest.

With a nonzero settlement fee, proceeds can change by one unit between simulation and mining.
The take can then revert with `ExcessRepayment` (only gas is lost); re-run `roll`.

### repay

Repays some or all of a Midnight loan before maturity from the wallet's USDC. Sends up to two transactions: approve USDC to
Midnight, then `repay()`. Collateral stays on the market.

Midnight records the debt as the amount owed at maturity, interest included, and `repay` retires it 1:1 in the loan
token: repaying early costs the same USDC as repaying at maturity, so it is a prepayment, not an interest saving. It
lowers the amount due at maturity and raises the health factor. That matters because a position becomes liquidatable
before maturity once its debt exceeds the maximum borrowable amount (`HF` below 1 in `status`); after maturity anyone
can liquidate it regardless. The plan prints the debt and health factor before and after. `--amount` is required (pass
the full debt to repay it all). For a full repayment, verify the exact debt to six decimals on chain:
`status` truncates USDC to two decimals and can hide a residual balance.

### advise

Read-only. For each Midnight loan (all loans, or `--loan`), says whether to roll now or wait, and into which maturity:

```sh
node src/cli.ts advise                     # reference: Blue 7-day average borrow rate
node src/cli.ts advise --loan wbtc --ref 1m --max-rate 6
```

Rolling `d` days early costs those `d` days at the new rate. The Blue variable rate (7D or 1M average, `--ref`)
stands in for the rate available if you wait until maturity. For every later maturity with offers it shows the fixed
APR, the reference, how much rolling now saves (negative = costs) versus rolling at maturity at the reference rate,
the rate rise that would make waiting a loss, how many times the best single offer covers the debt, and the number
of lenders quoting. Then it checks, in order:

1. Matured, or no offer can take the whole debt (under `--max-rate`, if given): **ALERT**.
2. 3 days or less left: **ROLL** into the best target, even above the reference.
3. Liquidity is thin for the best target at or below the reference (any rate with `--max-rate`): best offer covers less
   than 1.5x the debt, or the best offer expires before maturity: **ROLL**.
4. Rolling now saves money versus waiting at the reference rate: **ROLL**.
5. Otherwise **WAIT**.

The best target is the one where rolling now saves the most. For a ROLL it prints the matching `roll` command.
Fewer than two lenders triggers a warning, not a roll by itself. `advise` evaluates fixed-rate rolls only;
it does not check whether you qualify for `to-blue`.

## Midnight to Blue

Preview a full migration to the configured variable-rate market (no existing Blue debt):

```sh
node src/cli.ts to-blue --loan cbbtc --from-maturity 2026-12-25
```

Use `--market` to disambiguate positions. Review the destination oracle, liquidity, health factor and estimated
post-borrow APY. Rates are variable, not capped. Moving early pays the full Midnight debt and starts Blue interest immediately.
Execution requires both roller permissions to be off initially. Add `--execute` only after review.
Complete before maturity. No lender offer or upfront USDC is needed.

The [Ethereum BlueFallbackRolling](https://docs.morpho.org/developers/midnight/concepts/rolling-loans/)
contract is `0x6910E21c20a09BB3a2026a24585aF1E63d769fe6`. Expect seven transactions per position:
authorize on both protocols, enable the configuration, roll, disable the configuration, revoke both permissions.
Only the roll is atomic. **Enabling the configuration commits you to the move**: anyone can trigger the full roll
for zero incentive during the 15-minute window, even if you decline the next signature. No partial roll is allowed.

If interrupted, inspect `status` before retrying. Use `node src/cli.ts revoke-roller` for remaining roller permissions;
this does not erase configurations. Wait for any previous window to expire before reauthorizing. Verify both positions.

## Revoking permissions

Operator permissions apply to the account, not just one market. Check for pending transactions and verify
permissions after revocation. These commands do not reset ERC-20 allowances.

| Operator                                                                                          | Check                                                  | Remove                                                                         |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Tenor migration (Blue and Midnight), renewal (Midnight), and configured `CONSOLIDATOR` (Midnight) | `status`                                               | `node src/cli.ts revoke`                                                       |
| BlueFallbackRolling                                                                               | `status`                                               | `node src/cli.ts revoke-roller`                                                |
| `BLUE_CONSOLIDATOR`                                                                               | `blue-consolidation-status --from-maturity YYYY-MM-DD` | [`revoke-blue-consolidator --protocol blue` or `midnight`](#verify-or-recover) |

Keep the deployment addresses configured until you have verified cleanup. `revoke` does not cover the roller
or `BLUE_CONSOLIDATOR`.

## Rehearse on a mainnet fork first

Fork tests start local Anvil at the current chain head and impersonate `FORK_ACCOUNT` (defaults to `ETH_FROM`).
Export the account in your shell: only `npm run test:fork:blue` explicitly loads `.env` for the test runner.
`FORK_URL` defaults to a public RPC, not `ETH_RPC_URL`. `MATURITY` defaults to `2026-12-25` and `ROLL_MATURITY`
to `2027-03-26`. Override them to match your positions and available offers.

```sh
npm run test:fork
node --test test/to-blue.fork.test.ts
```

- `test:fork` covers migration, cleanup, roll, partial repayment and revocation. Set `LOAN` to focus on one
  collateral or `SKIP_ROLL=1` to omit rolling. Some tests skip when positions are missing. Check the output.
- The `to-blue` suite expects eligible positions for **all three** loans at `MATURITY` and no roller permissions.
  For one position, rehearse manually instead. See each consolidation section for its own tests.

For a manual rehearsal, start Anvil with an exported RPC URL. In a second terminal, use the local URL and
unlocked signer on **every** command:

```sh
# Terminal 1
anvil --fork-url "$ETH_RPC_URL" --auto-impersonate

# Terminal 2 (with ETH_FROM set)
node src/cli.ts to-blue --loan cbbtc --from-maturity 2026-12-25 --execute \
  --rpc-url http://127.0.0.1:8545 --signer unlocked
```

## wstETH: reviewed Midnight oracle

wstETH uses 18 decimals. The Blue market is
`0xb323495f7e4148be5643a4ea4a8221eef163e4bccfdedc2a6f4696baacbc86cc`.
An example Midnight market is `0x20db6336fa557dab4d29e3d6c3eaca63d99911b8d9106c4642c165b054ce4f03`,
maturing **2026-12-25 15:00 UTC**. Both use 86% LLTV, but this Midnight market uses a different oracle than the Blue market.
For this Blue market only, Midnight markets may use either the Blue oracle `0x48F7…40e2` or the reviewed Midnight oracle
below, at any maturity, so `quote`, `status`, `roll` and `advise` find them without `--market`. All other markets must
use the Blue market's own oracle. See the [oracle review](ORACLE-REVIEW.md).

Destination oracle `0xe087ad7fe989cf63f8383579d160a20ee7e69f9f` is verified MorphoChainlinkOracleV2:
base feeds `0x4F67e4d9BD67eFa28236013288737D39AeF48e79` (custom wstETH/ETH) and
`0xc0053f3FBcCD593758258334Dfce24C2A9A673aD` (ETH/USD), no quote feeds (USDC assumed $1).
The oracle does not enforce feed staleness. Source verification and live feed reads are not an audit of the feeds.
The migration plan shows both raw oracle prices and their percentage difference.

```sh
MARKET=0x20db6336fa557dab4d29e3d6c3eaca63d99911b8d9106c4642c165b054ce4f03
node src/cli.ts quote --loan wsteth --market "$MARKET"
node src/cli.ts migrate --loan wsteth --market "$MARKET" --maturity 2026-12-25 --max-rate 4.77
node src/cli.ts cleanup --loan wsteth --market "$MARKET" --maturity 2026-12-25
node src/cli.ts status --loan wsteth --market "$MARKET"
node src/cli.ts revoke
```

4.77 is an example maximum APR, not a guaranteed quote; 4.7608 rounds to 4.76 but exceeds an exact 4.76 cap.
Keep ETH for gas and enough USDC for cleanup. Cleanup also supplies any wstETH already in the
wallet, so inspect its confirmation amount. The wstETH approval transaction goes to
`0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0`.

Fork rehearsal without rolling (no Trezor, no mainnet writes):

```sh
LOAN=wsteth MARKET="$MARKET" SKIP_ROLL=1 npm run test:fork
```

Rehearse a roll into a later market that uses the reviewed oracle on a fork before running it for real, and do it
**before maturity**; post-maturity positions are liquidatable:

```sh
LOAN=wsteth MATURITY=2026-12-25 ROLL_MATURITY=2027-01-29 npm run test:fork
```

## consolidate (unaudited)

Moves the `--merge` position and, if present, the `--loan` position from the same date into a later fixed-rate
`--loan` market in one `take()`. The combined debt must be positive. The target must not already list the
`--merge` token. For example, swap WBTC into cbBTC and combine it with an existing cbBTC position.

Build and rehearse before deployment (the same contract build steps apply to `consolidate-to-blue`):

```sh
git submodule update --init --recursive
(cd contracts && forge build && forge test -vv)
npm run test:fork:consolidate
```

After independent review, deploy once, set `CONSOLIDATOR` in `.env` (or pass `--consolidator`), then use
`consolidate`. **These are write commands.**

```sh
node src/cli.ts deploy-consolidator          # once; then set CONSOLIDATOR=0x... in .env
node src/cli.ts consolidate --loan cbbtc --merge wbtc --from-maturity 2026-12-25 --maturity 2027-03-26 \
  --max-rate 6 --slippage 0.3
node src/cli.ts revoke                       # also revokes $CONSOLIDATOR
```

The taker callback is `MidnightConsolidateCallback` in `contracts/`, deployed by you; it is not a Tenor contract and
has not been audited. Within the take it repays the source debt in full from the new borrow, moves the `--loan`
collateral to the target market, swaps the `--merge` collateral into the `--loan` collateral through the Uniswap v3
0.01% pool (SwapRouter02), and supplies it. The swap must return at least the quoted amount minus `--slippage`, or the
whole take reverts; Midnight then checks the new position's health. Before using a deployment, the CLI checks that its
runtime code matches the local `forge build` output and that it is wired to Midnight and SwapRouter02.

Review the combined debt, rate, expected and minimum swap output, health factor and cost of rolling early.
`--slippage` defaults to 0.3% and accepts 0–5%. A fresh quote cannot lower the minimum you confirmed.

## consolidate-to-blue (unaudited)

Use `consolidate-to-blue` to replace two fixed-rate Midnight USDC loans backed by WBTC and cbBTC with **one
variable-rate cbBTC/USDC loan on Morpho Blue**. For a single loan, use `to-blue`. To stay on Midnight and move
into a later fixed maturity, see [`consolidate`](#consolidate-unaudited).

Both loans must have the same unexpired maturity and no additional active collateral. The destination may already
hold cbBTC collateral but must have no debt. The owner-only contract flash-borrows USDC, repays both debts at face
value, swaps the withdrawn WBTC for cbBTC through Uniswap v3 (0.01% pool), supplies the combined cbBTC and borrows
USDC to repay the flash loan. **Only the refinance is atomic.** Variable interest starts immediately. A later move
back to fixed rates is a separate step and depends on available offers.

### Configure and preview

This route uses Ethereum RPC, not the Morpho HTTP API. Set `ETH_FROM` and optionally `HD_PATH` and `ETH_RPC_URL`
in your local `.env` as described in [Requirements](#requirements). Add the source **market IDs**, not token
addresses. These public IDs are for **December 25, 2026 only**. For another maturity, replace the IDs and dates.

```dotenv
WBTC_MIDNIGHT_ID=0x3323abf2d2a3ec804f46552db920d900bb9c7ffd3f48143ab879a918fd6c0977
CBBTC_MIDNIGHT_ID=0xcf447db8cff164867b02edbf7ee7af06d241d4f3a44b34d6e3a3ea872ddea5d6
# Required only by the fork test to verify that wstETH is untouched:
WSTETH_MIDNIGHT_ID=0x20db6336fa557dab4d29e3d6c3eaca63d99911b8d9106c4642c165b054ce4f03
```

Preview is read-only and does not require a deployed contract or a connected Trezor:

```sh
node src/cli.ts consolidate-to-blue --from-maturity 2026-12-25 --slippage 0.3
```

- `--slippage 0.3` (default) means 0.3% below the **original swap quote**, not below 1:1 parity. Check the absolute
  minimum against independent pricing. For example, a quote of 1 cbBTC gives a minimum of 0.997 cbBTC. A refreshed
  quote of 0.999 cbBTC passes; 0.996 cbBTC does not. The CLI never applies slippage a second time.
- Check the destination oracle, liquidity, health factor at minimum output and estimated APY. The rate is uncapped.
  The debt cap at origination is the combined payoff plus one micro-USDC for rounding, not a cap on future interest.
- The original deadline is 15 minutes after the preview block or one second before maturity, whichever comes first.
  The CLI requires more than 60 seconds remaining before handing off the refinance to the signer. It can still
  expire during hardware confirmation or mining.

### Rehearse on a local fork

This npm script requires a local `.env` file.

```sh
git submodule update --init --recursive
(cd contracts && forge build && forge test -vv)
npm run test:fork:blue
```

The Anvil rehearsal uses `FORK_ACCOUNT` or `ETH_FROM` and requires the matching `WSTETH_MIDNIGHT_ID` to check
that the wstETH position is unchanged. Set `MATURITY` for other dates. Keep output private. Do not proceed on a
failed or skipped rehearsal.

### Deploy and execute on mainnet

**These commands send real transactions.** Review the unaudited contract independently and check each Trezor prompt.
If you already have a verified deployment for the same owner and build, skip deployment.

```sh
node src/cli.ts deploy-blue-consolidator --execute
```

Save the printed `BLUE_CONSOLIDATOR` assignment in `.env`. Keep the exact local build: the CLI checks the deployed
runtime bytecode and owner before requesting permissions. Deployment alone grants no permissions.

```sh
node src/cli.ts consolidate-to-blue --from-maturity 2026-12-25 --slippage 0.3 --execute
```

Review the new preview printed by this invocation. With neither permission already active, expect **five transactions**:

1. Authorize the consolidator on Blue.
2. Authorize it on Midnight.
3. Execute the refinance on `BLUE_CONSOLIDATOR`. The CLI refreshes the quote and rechecks the positions before
   requesting this signature. The original minimum output and deadline still apply.
4. Revoke the Blue authorization.
5. Revoke the Midnight authorization.

These operator permissions are broad. The CLI skips existing grants and attempts to revoke only newly granted
permissions, even if the refinance is canceled or fails. Review the cleanup prompts before closing the terminal.

### Verify or recover

```sh
node src/cli.ts blue-consolidation-status --from-maturity 2026-12-25
```

After success, both Midnight BTC positions should show zero debt and collateral. Check the new Blue position and
confirm that permissions match their pre-run values (`[false, false]` if neither was active). Set `BLUE_CONSOLIDATOR`
to see its flags. This status check uses RPC only and does not require a signature.

**If interrupted, check pending receipts before retrying.** A verification error does not mean the refinance reverted.
A grant can land after the CLI finishes checking for a lost receipt. Recheck status after all pending transactions
settle. For each outstanding **new** grant, run only the matching command with the same `BLUE_CONSOLIDATOR`:

```sh
node src/cli.ts revoke-blue-consolidator --protocol blue
node src/cli.ts revoke-blue-consolidator --protocol midnight
```

These revocations require signatures but do not require active source loans. Recheck status afterward.

## Local CI checks

GitHub Actions runs on pushes and pull requests with Node 24. Run the same offline checks locally:

```sh
npm ci
npm run lint
npm run format:check
npm run typecheck
npm test
```

Use `npm run format` to apply formatting. CI does not require wallet details, RPC credentials, Foundry, or a Trezor; mainnet-fork rehearsals remain manual.
