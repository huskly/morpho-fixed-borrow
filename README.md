# morpho-fixed-borrow

Manages fixed-rate Morpho Midnight USDC loans (WBTC/USDC, cbBTC/USDC and wstETH/USDC on Ethereum; see below for wstETH), signing
with a Trezor through Foundry's `cast`:

1. **Migrate** a Morpho Blue variable-rate loan into a Midnight fixed-rate market (`migrate`, then `cleanup`).
2. **Roll** the Midnight loan into a later maturity before it matures (`roll`), as many times as needed.
3. **Consolidate** WBTC and cbBTC Midnight loans into one variable-rate cbBTC/USDC loan
   ([`consolidate-to-blue`](#consolidate-to-blue-unaudited)).
4. Inspect positions, quotes and authorizations at any time (`status`, `quote`), and remove the authorizations when
   done (`revoke`).

## Midnight to Blue

Preview a full migration to the configured variable-rate market (no existing Blue debt):

```sh
node src/cli.ts to-blue --loan cbbtc --from-maturity YYYY-MM-DD
```

Use `--market` to disambiguate positions. Review the destination oracle, liquidity, health factor and estimated
post-borrow APY. Rates are variable, not capped. Moving early pays the full Midnight debt and starts Blue interest immediately.
Add `--execute` only after review. Complete before maturity. No lender offer or upfront USDC is needed.

The [Ethereum BlueFallbackRolling](https://docs.morpho.org/developers/midnight/concepts/rolling-loans/)
contract is `0x6910E21c20a09BB3a2026a24585aF1E63d769fe6`. Expect seven transactions per position:
authorize on both protocols, enable the configuration, roll, disable the configuration, revoke both permissions.
Only the roll is atomic. **Enabling the configuration commits you to the move**: anyone can trigger the full roll
for zero incentive during the 15-minute window, even if you decline the next signature. No partial roll is allowed.

If interrupted, inspect `status` before retrying. Use `node src/cli.ts revoke-roller` for remaining roller permissions;
this does not erase configurations. Wait for any previous window to expire before reauthorizing. Verify both positions.
For a local Anvil rehearsal with eligible positions in all configured markets, export `ETH_FROM` and `MATURITY` and run
`node --test test/to-blue.fork.test.ts`.

## How it works

Both moves are a single `Midnight.take()` on a lender's bid (a fixed-rate borrow), with an audited, immutable Tenor
callback as the taker callback. Within one transaction the callback receives the borrowed USDC, repays the old loan,
and moves the collateral to the new Midnight market. Midnight checks the position's health at the end, and the
whole transaction reverts if anything fails. No Tenor frontend is involved, and the callback fee is set to 0.

| Step                               | Tenor callback (Ethereum)                                                    | Authorizations it needs |
| ---------------------------------- | ---------------------------------------------------------------------------- | ----------------------- |
| `migrate`: Blue -> Midnight        | `BorrowBlueToMidnightCallback` `0xbB91265Fd479094d7f1B1B20AF79A07442df9850`  | Blue and Midnight       |
| `roll`: Midnight -> later Midnight | `BorrowMidnightRenewalCallback` `0xAbae3A858f53C7010D07ee930b3a0621adcFBBA8` | Midnight                |

At startup the CLI checks on-chain that both callbacks are wired to the Morpho Blue and Midnight addresses below.
Tenor's address page also lists Base deployments, where the same addresses have **different** roles (for example
`0x7d4A…5F18` is `BorrowMidnightToBlueCallback` on Ethereum). Do not authorize any other callback.

Only Midnight markets that mirror the Blue market are used: same loan token, and a collateral slot with the same
collateral token, LLTV **and oracle**. Markets with other oracles are priced very differently.

## Requirements

- Node >= 22.18 (runs the TypeScript directly)
- Foundry (`cast`, `anvil`), tested with 1.9.0. Midnight uses the Osaka `CLZ` opcode, so anvil must
  default to Osaka or later. Older anvil (e.g. 1.5.1, which defaults to Prague) fails the `take`
  simulation with "An internal error was received" (`EVM error NotActivated` in anvil's log).
- Trezor with the Ethereum app, connected over USB (Linux: Trezor udev rules installed)

```sh
npm install
export ETH_FROM=0xYourAddress
export HD_PATH="m/44'/60'/0'/0/N"        # optional; defaults to m/44'/60'/0'/0/0
export ETH_RPC_URL=https://...           # optional; defaults to a public RPC
```

You can also place `ETH_FROM`, `HD_PATH`, and `ETH_RPC_URL` in a `.env` file in the project root (shell environment
variables and CLI flags take precedence). Find the account index with
`cast wallet address --trezor --mnemonic-derivation-path "m/44'/60'/0'/0/N"` for N = 0, 1, 2, ...

## Commands

```sh
node src/cli.ts status                                   # positions, days to maturity, authorizations
node src/cli.ts quote   --loan wbtc                      # fixed rates for every mirror maturity
node src/cli.ts migrate --loan wbtc --maturity 2026-12-25 --max-rate 4.5     # optionally --amount 50000
node src/cli.ts cleanup --loan wbtc --maturity 2026-12-25
node src/cli.ts roll    --loan wbtc --from-maturity 2026-12-25 --maturity 2027-03-26 --max-rate 6
node src/cli.ts repay   --loan wsteth --maturity 2026-12-25 --amount 10000   # partial early repayment
node src/cli.ts advise                                   # roll now or wait, and into which maturity
node src/cli.ts revoke
node src/cli.ts consolidate-to-blue --from-maturity 2026-12-25 --slippage 0.3  # preview only
node src/cli.ts blue-consolidation-status --from-maturity 2026-12-25           # positions and operator flags
```

See [consolidate-to-blue](#consolidate-to-blue-unaudited) for the required market IDs, deployment and recovery commands.

Every command that sends transactions prints a plan and asks for confirmation. It checks that the Trezor address
matches `ETH_FROM`, simulates each transaction from your address, and asks again before each one is signed. When
signing, check on the Trezor that `to` matches the printed address: Morpho Blue `0xBBBB…FFCb`, Midnight `0x4716…045f`,
or the token being approved (USDC `0xA0b8…eB48`, WBTC `0x2260…C599`, cbBTC `0xcbB7…33Bf`). The Trezor may warn that a
token or contract is unknown, because `cast` does not send it token metadata. Accept only if the address matches.

### migrate

Moves the Blue loan into the chosen maturity. Sends up to three transactions: authorize the migration callback on
Blue, authorize it on Midnight, then `take()`. It re-quotes right before `take()` and aborts if the rate is above
`--max-rate`. By default it migrates the Blue debt minus a `--buffer` of 1 USDC: the callback reverts if it would
repay more than the debt, and Blue debt grows every block. `--amount` migrates only part of the debt.

### cleanup

Finishes a migration. Repays the leftover Blue debt from your wallet's USDC (a few dollars; keep ~5 USDC in the
wallet), withdraws the leftover collateral, and supplies it to the same Midnight market. Needs an approval for each
token. Collateral already in the wallet (e.g. from an interrupted cleanup) is supplied too; the confirmation prompt
shows the amount. Safe to re-run.

After a partial `migrate --amount`, run `migrate` again without `--amount` before `cleanup`: `cleanup` would
otherwise try to repay the rest of the Blue debt from the wallet.

### roll

Moves the Midnight loan maturing on `--from-maturity` into the later `--maturity`. Sends up to two transactions:
authorize the renewal callback on Midnight, then `take()`.

Midnight debt does not grow before maturity, so the new loan is sized to repay the old debt **exactly**. The callback
then moves all collateral in the same transaction, and no cleanup is needed. The plan shows the new rate, the amount
owed at the new maturity, the resulting health factor, and the extra interest of rolling early (see below).
`--amount` rolls only part of the debt and moves collateral in proportion; a later `roll` without `--amount` moves the
rest.

If Midnight's settlement fee for USDC becomes non-zero (it is 0 today), the proceeds can change by one unit between
simulation and mining. The take then reverts with `ExcessRepayment` (only gas is lost); re-run `roll`.

### repay

Repays part of a Midnight loan before maturity from the wallet's USDC. Sends up to two transactions: approve USDC to
Midnight, then `repay()`. Collateral stays on the market.

Midnight records the debt as the amount owed at maturity, interest included, and `repay` retires it 1:1 in the loan
token: repaying early costs the same USDC as repaying at maturity, so it is a prepayment, not an interest saving. It
lowers the amount due at maturity and raises the health factor. That matters because a position becomes liquidatable
before maturity once its debt exceeds the maximum borrowable amount (`HF` below 1 in `status`); after maturity anyone
can liquidate it regardless. The plan prints the debt and health factor before and after. `--amount` is required (pass
the full debt to repay it all). If several markets share the maturity, the one holding your debt is used.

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
Fewer than 2 lenders quoting only prints a warning: today a single lender often provides all offers.

### revoke

Removes every authorization the tool granted: the migration callback on Blue and Midnight, and the renewal callback
on Midnight. Run it after migrating or rolling all loans (authorizations are per account, not per market).

## Fixed-term reminders

- Repay or roll **before** the maturity timestamp. After it, anyone can liquidate the position regardless of health,
  and the liquidation bonus reaches its maximum within 60 minutes. `status` shows the days left.
- The amount owed at maturity is the Midnight debt shown by `status` (it already includes the interest).
- `repay` (and therefore `roll`) costs face value, 1 USDC per unit, at any time. Rolling `d` days early costs roughly
  `debt × new rate × d / 365` of extra interest; `roll` prints the estimate. Rolling late is cheaper, but leave margin:
  liquidity can disappear (on 2026-11-03 a single lender provided all offers), and without fixed-rate offers the
  debt must be repaid in USDC. Check `quote` regularly as maturity approaches.

## Rehearse on a mainnet fork first

```sh
npm test            # offline unit tests (tick math, market ids, roll sizing)
npm run test:fork   # migrate -> cleanup (if Blue debt is left) -> roll -> revoke on an anvil fork
```

The fork test forks the current chain head (quotes are live signed offers) and impersonates `FORK_ACCOUNT` (default:
`ETH_FROM`). Other env overrides: `FORK_URL`, `MATURITY` (roll source, default 2026-12-25), `ROLL_MATURITY` (default
2027-03-26). Loans without Blue debt skip the migrate step; loans without debt at `MATURITY` skip the roll.

Or step through it by hand with exactly the same commands:

```sh
anvil --fork-url $ETH_RPC_URL --auto-impersonate
node src/cli.ts roll --loan wbtc --from-maturity 2026-12-25 --maturity 2027-03-26 --max-rate 6 \
  --rpc-url http://127.0.0.1:8545 --signer unlocked
```

## Future ideas

- **`unroll` (Midnight -> Blue).** A fallback for when no acceptable fixed-rate offers exist near maturity: move the
  Midnight loan back to the Blue variable-rate market instead of repaying it in USDC. Tenor's
  `BorrowMidnightToBlueCallback` on Ethereum (`0x7d4A92F88c22c6dD31F0fB67F27cAFC8e90f5F18`) is built for this. Not
  implemented yet; it would need its own source review, sizing rules and fork test before use.

## wstETH: reviewed Midnight oracle

wstETH uses 18 decimals. The Blue market is
`0xb323495f7e4148be5643a4ea4a8221eef163e4bccfdedc2a6f4696baacbc86cc`.
The first destination was `0x20db6336fa557dab4d29e3d6c3eaca63d99911b8d9106c4642c165b054ce4f03`,
maturing **2026-12-25 15:00 UTC**. Both use 86% LLTV, but the Midnight markets use a different oracle than the Blue market.
For this Blue market only, Midnight markets may use either the Blue oracle `0x48F7…40e2` or the reviewed Midnight oracle
below, at any maturity, so `quote`, `status`, `roll` and `advise` find them without `--market`. All other markets must
use the Blue market's own oracle. `--market` still restricts a command to one exact market.

Destination oracle `0xe087ad7fe989cf63f8383579d160a20ee7e69f9f` is verified MorphoChainlinkOracleV2:
base feeds `0x4F67e4d9BD67eFa28236013288737D39AeF48e79` (custom wstETH/ETH) and
`0xc0053f3FBcCD593758258334Dfce24C2A9A673aD` (ETH/USD), no quote feeds (USDC assumed $1).
The oracle does not enforce feed staleness. Source verification and live feed reads are not an audit of the feeds.
The migration plan shows both raw oracle prices and their percentage difference.

```sh
export ETH_FROM=0xYourAddress
export HD_PATH="m/44'/60'/0'/0/N" # replace N with your account index
export MARKET=0x20db6336fa557dab4d29e3d6c3eaca63d99911b8d9106c4642c165b054ce4f03
node src/cli.ts quote --loan wsteth --market "$MARKET"
node src/cli.ts migrate --loan wsteth --market "$MARKET" --maturity 2026-12-25 --max-rate 4.77 --hd-path "$HD_PATH"
node src/cli.ts cleanup --loan wsteth --market "$MARKET" --maturity 2026-12-25 --hd-path "$HD_PATH"
node src/cli.ts status --loan wsteth --market "$MARKET"
node src/cli.ts revoke --hd-path "$HD_PATH"
```

4.77 is an example maximum APR, not a guaranteed quote; 4.7608 rounds to 4.76 but exceeds an exact 4.76 cap.
Keep ETH for gas and a small USDC balance (~5 USDC) for cleanup. Cleanup also supplies any wstETH already in the
wallet, so inspect its confirmation amount. The wstETH approval transaction goes to
`0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0`.

Migration-only fork rehearsal (no Trezor, no mainnet writes):

```sh
LOAN=wsteth MARKET="$MARKET" SKIP_ROLL=1 npm run test:fork
```

Rehearse a roll into a later market that uses the reviewed oracle on a fork before running it for real, and do it
**before maturity**; post-maturity positions are liquidatable:

```sh
LOAN=wsteth MATURITY=2026-12-25 ROLL_MATURITY=2027-01-29 npm run test:fork
```

## consolidate (unaudited)

Closes two loans maturing on the same date (for example cbBTC and WBTC on 2026-12-25) and opens one fixed-rate loan in
the `--loan` market at a later maturity, in a single `take()`:

```sh
node src/cli.ts deploy-consolidator          # once; then set CONSOLIDATOR=0x... in .env
node src/cli.ts consolidate --loan cbbtc --merge wbtc --from-maturity 2026-12-25 --maturity 2027-03-26 \
  --max-rate 6 --slippage 0.3
node src/cli.ts revoke                       # also revokes $CONSOLIDATOR
```

The taker callback is `MidnightConsolidateCallback` in `contracts/`, deployed by you; it is not a Tenor contract and
has not been audited. Within the take it repays both source debts in full from the new borrow, moves the `--loan`
collateral to the target market, swaps the `--merge` collateral into the `--loan` collateral through the Uniswap v3
0.01% pool (SwapRouter02), and supplies it. The swap must return at least the quoted amount minus `--slippage`, or the
whole take reverts; Midnight then checks the new position's health. Before using a deployment, the CLI checks that its
runtime code matches the local `forge build` output and that it is wired to Midnight and SwapRouter02.

The plan shows the combined debt, the rate, the expected and minimum swap output, the resulting health factor, and the
extra interest of repaying early. Repaying before maturity costs face value, so run it close to maturity, like `roll`.

```sh
cd contracts && forge build && forge test -vv   # contract tests, synthetic positions on a mainnet fork
npm run test:fork:consolidate                   # CLI rehearsal with your positions (FORK_ACCOUNT/ETH_FROM) on anvil
```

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
node --env-file=.env src/cli.ts consolidate-to-blue --from-maturity 2026-12-25 --slippage 0.3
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

```sh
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
node --env-file=.env src/cli.ts deploy-blue-consolidator --execute
```

Save the printed `BLUE_CONSOLIDATOR` assignment in `.env`. Keep the exact local build: the CLI checks the deployed
runtime bytecode and owner before requesting permissions. Deployment alone grants no permissions.

```sh
node --env-file=.env src/cli.ts consolidate-to-blue --from-maturity 2026-12-25 --slippage 0.3 --execute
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
node --env-file=.env src/cli.ts blue-consolidation-status --from-maturity 2026-12-25
```

After success, both Midnight BTC positions should show zero debt and collateral. Check the new Blue position and
confirm that permissions match their pre-run values (`[false, false]` if neither was active). Set `BLUE_CONSOLIDATOR`
to see its flags. This status check uses RPC only and does not require a signature.

**If interrupted, check pending receipts before retrying.** A verification error does not mean the refinance reverted.
A grant can land after the CLI finishes checking for a lost receipt. Recheck status after all pending transactions
settle. For each outstanding **new** grant, run only the matching command with the same `BLUE_CONSOLIDATOR`:

```sh
node --env-file=.env src/cli.ts revoke-blue-consolidator --protocol blue
node --env-file=.env src/cli.ts revoke-blue-consolidator --protocol midnight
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
