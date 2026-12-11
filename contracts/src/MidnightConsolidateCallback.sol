// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;

import {CALLBACK_SUCCESS, IMidnight, ISellCallback, Market} from "./interfaces/IMidnight.sol";
import {ISwapRouter02} from "./interfaces/ISwapRouter02.sol";

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title MidnightConsolidateCallback
/// @notice Taker callback for Midnight.take() on a lender's bid: closes one or more source Midnight positions of the
/// borrower and moves all their collateral into the target market of the take, swapping collateral the target does
/// not list into the target's collateral at `targetIndex` through one Uniswap v3 pool.
/// @dev The borrower must authorize this contract on Midnight. The take must use this contract as both
/// receiverIfTakerIsSeller and takerCallback, so the borrowed loan tokens arrive here before onSell runs.
/// @dev Each source debt is repaid in full from the take proceeds; proceeds left over are sent to the borrower.
/// Midnight checks the health of the target position after this callback returns.
/// @dev Holds no funds between transactions and has no owner.
contract MidnightConsolidateCallback is ISellCallback {
    struct CallbackData {
        Market[] sources;
        uint256 targetIndex;
        uint24 poolFee;
        uint256 minSwapOut;
    }

    error OnlyMidnight();
    error InvalidReceiver();
    error LoanTokenMismatch();
    error SameMarket();
    error InsufficientProceeds();
    error SlippageExceeded();
    error PartialSwap();
    error TokenCallFailed();

    IMidnight public immutable MIDNIGHT;
    ISwapRouter02 public immutable ROUTER;

    constructor(IMidnight midnight, ISwapRouter02 router) {
        MIDNIGHT = midnight;
        ROUTER = router;
    }

    function onSell(
        bytes32 id,
        Market memory market,
        uint256 sellerAssets,
        uint256,
        uint256,
        address seller,
        address receiver,
        bytes memory data
    ) external returns (bytes32) {
        if (msg.sender != address(MIDNIGHT)) revert OnlyMidnight();
        if (receiver != address(this)) revert InvalidReceiver();
        CallbackData memory d = abi.decode(data, (CallbackData));

        uint256 repaid;
        uint256 swapOut;
        for (uint256 s; s < d.sources.length; ++s) {
            Market memory source = d.sources[s];
            if (source.loanToken != market.loanToken) revert LoanTokenMismatch();
            bytes32 sourceId = MIDNIGHT.touchMarket(source);
            if (sourceId == id) revert SameMarket();

            uint256 debt = MIDNIGHT.debt(sourceId, seller);
            if (debt > 0) {
                repaid += debt;
                if (repaid > sellerAssets) revert InsufficientProceeds();
                _approve(source.loanToken, address(MIDNIGHT), debt);
                MIDNIGHT.repay(source, debt, seller, address(0), "");
            }
            swapOut += _moveCollateral(source, sourceId, market, seller, d.targetIndex, d.poolFee);
        }
        if (swapOut < d.minSwapOut) revert SlippageExceeded();

        uint256 leftover = sellerAssets - repaid;
        if (leftover > 0) _call(market.loanToken, abi.encodeCall(IERC20.transfer, (seller, leftover)));
        return CALLBACK_SUCCESS;
    }

    /// @dev Moves all of the seller's collateral from `source` to `target`; returns the target collateral bought.
    function _moveCollateral(
        Market memory source,
        bytes32 sourceId,
        Market memory target,
        address seller,
        uint256 targetIndex,
        uint24 poolFee
    ) private returns (uint256 swapOut) {
        for (uint256 i; i < source.collateralParams.length; ++i) {
            uint256 amount = MIDNIGHT.collateral(sourceId, seller, i);
            if (amount == 0) continue;
            MIDNIGHT.withdrawCollateral(source, i, amount, seller, address(this));

            address token = source.collateralParams[i].token;
            (bool found, uint256 index) = _findCollateral(target, token);
            if (!found) {
                address targetToken = target.collateralParams[targetIndex].token;
                uint256 expectedBalance = IERC20(token).balanceOf(address(this)) - amount;
                _approve(token, address(ROUTER), amount);
                amount = ROUTER.exactInputSingle(
                    ISwapRouter02.ExactInputSingleParams({
                        tokenIn: token,
                        tokenOut: targetToken,
                        fee: poolFee,
                        recipient: address(this),
                        amountIn: amount,
                        amountOutMinimum: 0,
                        sqrtPriceLimitX96: 0
                    })
                );
                // A v3 swap can stop early at the price limit; the whole amount must be sold.
                if (IERC20(token).balanceOf(address(this)) != expectedBalance) revert PartialSwap();
                swapOut += amount;
                token = targetToken;
                index = targetIndex;
            }
            _approve(token, address(MIDNIGHT), amount);
            MIDNIGHT.supplyCollateral(target, index, amount, seller);
        }
    }

    function _findCollateral(Market memory market, address token) private pure returns (bool, uint256) {
        for (uint256 i; i < market.collateralParams.length; ++i) {
            if (market.collateralParams[i].token == token) return (true, i);
        }
        return (false, 0);
    }

    function _approve(address token, address spender, uint256 amount) private {
        _call(token, abi.encodeCall(IERC20.approve, (spender, amount)));
    }

    function _call(address token, bytes memory callData) private {
        (bool ok, bytes memory ret) = token.call(callData);
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TokenCallFailed();
    }
}
