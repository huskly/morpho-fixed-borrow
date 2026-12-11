// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

// Uniswap SwapRouter02 (0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45 on Ethereum), exact-input single-pool swaps only.
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}
