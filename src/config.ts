import type { Address, Hex } from "viem";

export const CHAIN_ID = 1n;

export const MORPHO_BLUE: Address =
  "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
export const MIDNIGHT: Address = "0x471686c42792F93528B000beF54bC10E3aa2045f";
// Tenor's BorrowBlueToMidnightCallback on Ethereum (docs.tenor.finance/smart-contract-docs/addresses).
export const CALLBACK: Address = "0xbB91265Fd479094d7f1B1B20AF79A07442df9850";
// Tenor's BorrowMidnightRenewalCallback on Ethereum: rolls a Midnight borrow into a later-maturity Midnight market.
// The same docs page lists Base addresses too, with different roles; this one is checked on-chain at startup.
export const RENEWAL_CALLBACK: Address =
  "0xAbae3A858f53C7010D07ee930b3a0621adcFBBA8";
export const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

// Uniswap v3 on Ethereum, used by the consolidation callback to swap collateral (e.g. WBTC into cbBTC).
export const SWAP_ROUTER: Address =
  "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
export const UNISWAP_QUOTER: Address =
  "0x61fFE014bA17989E743c5F6cB21bF9697530B21e";
// 0.01% fee tier: the only WBTC/cbBTC pool with real liquidity.
export const SWAP_POOL_FEE = 100;

export const MORPHO_API = "https://api.morpho.org";
export const DEFAULT_RPC = "https://ethereum-rpc.publicnode.com";

export type LoanConfig = {
  symbol: string;
  decimals: number;
  blueMarketId: Hex;
};

// wstETH Midnight markets may use WSTETH_MIDNIGHT_ORACLE (reviewed in ORACLE-REVIEW.md) instead of the Blue
// market's oracle. Every other market must use the Blue market's own oracle.
export const WSTETH_BLUE_ORACLE: Address =
  "0x48F7E36EB6B826B2dF4B2E630B62Cd25e89E40e2";
export const WSTETH_MIDNIGHT_ORACLE: Address =
  "0xe087ad7fe989cf63f8383579d160a20ee7e69f9f";

export const LOANS: Record<string, LoanConfig> = {
  wbtc: {
    symbol: "WBTC",
    decimals: 8,
    blueMarketId:
      "0x3a85e619751152991742810df6ec69ce473daef99e28a64ab2340d7b7ccfee49",
  },
  wsteth: {
    symbol: "wstETH",
    decimals: 18,
    blueMarketId:
      "0xb323495f7e4148be5643a4ea4a8221eef163e4bccfdedc2a6f4696baacbc86cc",
  },
  cbbtc: {
    symbol: "cbBTC",
    decimals: 8,
    blueMarketId:
      "0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64",
  },
};
