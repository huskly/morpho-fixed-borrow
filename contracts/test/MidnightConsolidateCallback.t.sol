// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {MidnightConsolidateCallback} from "../src/MidnightConsolidateCallback.sol";
import {CALLBACK_SUCCESS, CollateralParams, IMidnight, IRatifier, Market, Offer} from "../src/interfaces/IMidnight.sol";
import {ISwapRouter02} from "../src/interfaces/ISwapRouter02.sol";

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract AcceptAllRatifier is IRatifier {
    function isRatified(Offer memory, bytes memory, address) external pure returns (bytes32) {
        return CALLBACK_SUCCESS;
    }
}

/// Mainnet-fork test with a synthetic borrower and lender: opens a WBTC and a cbBTC position maturing 2026-12-25,
/// then consolidates both into the cbBTC market maturing 2027-03-26 in one take().
abstract contract MidnightFixture is Test {
    IMidnight constant MIDNIGHT = IMidnight(0x471686c42792F93528B000beF54bC10E3aa2045f);
    ISwapRouter02 constant ROUTER = ISwapRouter02(0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45);
    address constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address constant WBTC = 0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599;
    address constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address constant USDC_ORACLE = 0x8d1A84515B54C58bAc3b18315B6b1f17dA5cf6ca;
    address constant WBTC_ORACLE = 0xDddd770BADd886dF3864029e4B377B5F6a2B6b83;
    address constant CBBTC_ORACLE = 0xA6D6950c9F177F1De7f7757FB33539e3Ec60182a;
    uint256 constant DEC_25 = 1798210800; // 2026-12-25 15:00 UTC
    uint256 constant MAR_26 = 1806073200; // 2027-03-26 15:00 UTC
    // Price ~0.987 per unit at maturity; any tick that is a multiple of the tick spacing (4) works.
    uint256 constant TICK = 4240;

    MidnightConsolidateCallback callback;
    address ratifier;
    address borrower = makeAddr("borrower");
    address lender = makeAddr("lender");
    Market wbtcDec;
    Market cbbtcDec;
    Market cbbtcMar;

    function setUp() public virtual {
        vm.createSelectFork(vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com")));
        callback = new MidnightConsolidateCallback(MIDNIGHT, ROUTER);
        ratifier = address(new AcceptAllRatifier());
        _storeMarket(wbtcDec, _wbtcCollaterals(), DEC_25);
        _storeMarket(cbbtcDec, _cbbtcCollaterals(), DEC_25);
        _storeMarket(cbbtcMar, _cbbtcCollaterals(), MAR_26);

        deal(USDC, lender, 1_000_000e6);
        vm.startPrank(lender);
        MIDNIGHT.setIsAuthorized(ratifier, true, lender);
        IERC20(USDC).approve(address(MIDNIGHT), type(uint256).max);
        vm.stopPrank();

        // Existing loans: 2 WBTC backing ~60k USDC, 1 cbBTC backing ~30k USDC.
        deal(WBTC, borrower, 2e8);
        deal(CBBTC, borrower, 1e8);
        vm.startPrank(borrower);
        IERC20(WBTC).approve(address(MIDNIGHT), 2e8);
        IERC20(CBBTC).approve(address(MIDNIGHT), 1e8);
        MIDNIGHT.supplyCollateral(wbtcDec, 0, 2e8, borrower);
        MIDNIGHT.supplyCollateral(cbbtcDec, 1, 1e8, borrower);
        MIDNIGHT.take(_bid(wbtcDec, 0), "", 60_000e6, borrower, borrower, address(0), "");
        MIDNIGHT.take(_bid(cbbtcDec, 1), "", 30_000e6, borrower, borrower, address(0), "");
        MIDNIGHT.setIsAuthorized(address(callback), true, borrower);
        vm.stopPrank();
    }

    function _bid(Market memory market, uint256 group) internal view returns (Offer memory) {
        return Offer({
            market: market,
            buy: true,
            maker: lender,
            start: block.timestamp,
            expiry: block.timestamp + 1 days,
            tick: TICK,
            group: bytes32(group),
            callback: address(0),
            callbackData: "",
            receiverIfMakerIsSeller: address(0),
            ratifier: ratifier,
            reduceOnly: false,
            maxUnits: 1_000_000e6,
            maxAssets: 0,
            continuousFeeCap: type(uint256).max
        });
    }

    function _debt(Market memory market) internal returns (uint256) {
        return MIDNIGHT.debt(MIDNIGHT.touchMarket(market), borrower);
    }

    function _collateral(Market memory market, uint256 index) internal returns (uint256) {
        return MIDNIGHT.collateral(MIDNIGHT.touchMarket(market), borrower, index);
    }

    function _wbtcCollaterals() internal pure returns (CollateralParams[] memory c) {
        c = new CollateralParams[](2);
        c[0] = CollateralParams(WBTC, 0.86e18, 0.3e18, WBTC_ORACLE);
        c[1] = CollateralParams(USDC, 0.98e18, 0.3e18, USDC_ORACLE);
    }

    function _cbbtcCollaterals() internal pure returns (CollateralParams[] memory c) {
        c = new CollateralParams[](2);
        c[0] = CollateralParams(USDC, 0.98e18, 0.3e18, USDC_ORACLE);
        c[1] = CollateralParams(CBBTC, 0.86e18, 0.3e18, CBBTC_ORACLE);
    }

    function _storeMarket(Market storage m, CollateralParams[] memory collaterals, uint256 maturity) internal {
        m.chainId = 1;
        m.midnight = address(MIDNIGHT);
        m.loanToken = USDC;
        for (uint256 i; i < collaterals.length; ++i) {
            m.collateralParams.push(collaterals[i]);
        }
        m.maturity = maturity;
        m.rcfThreshold = 300000000000;
    }
}

contract MidnightConsolidateCallbackTest is MidnightFixture {
    function testConsolidatesBothLoansIntoOneCbbtcPosition() public {
        uint256 debts = _debt(wbtcDec) + _debt(cbbtcDec);
        // Borrows ~4% more than needed at price ~0.987; the callback returns the surplus to the borrower.
        uint256 units = debts * 1050 / 1000;
        uint256 usdcBefore = IERC20(USDC).balanceOf(borrower);

        vm.prank(borrower);
        (, uint256 proceeds) =
            MIDNIGHT.take(_bid(cbbtcMar, 2), "", units, borrower, address(callback), address(callback), _data(1.99e8));

        assertEq(_debt(wbtcDec), 0);
        assertEq(_debt(cbbtcDec), 0);
        assertEq(_collateral(wbtcDec, 0), 0);
        assertEq(_collateral(cbbtcDec, 1), 0);
        assertEq(_debt(cbbtcMar), units);
        assertGe(_collateral(cbbtcMar, 1), 1e8 + 1.99e8);
        assertEq(IERC20(USDC).balanceOf(borrower) - usdcBefore, proceeds - debts);
        assertEq(IERC20(USDC).balanceOf(address(callback)), 0);
        assertEq(IERC20(WBTC).balanceOf(address(callback)), 0);
        assertEq(IERC20(CBBTC).balanceOf(address(callback)), 0);
    }

    function testRevertsWhenSwapReturnsLessThanMinimum() public {
        uint256 units = (_debt(wbtcDec) + _debt(cbbtcDec)) * 1050 / 1000;
        vm.prank(borrower);
        vm.expectRevert(MidnightConsolidateCallback.SlippageExceeded.selector);
        MIDNIGHT.take(_bid(cbbtcMar, 2), "", units, borrower, address(callback), address(callback), _data(2.01e8));
    }

    function testRevertsWhenProceedsDoNotCoverDebts() public {
        uint256 units = _debt(wbtcDec) + _debt(cbbtcDec);
        vm.prank(borrower);
        vm.expectRevert(MidnightConsolidateCallback.InsufficientProceeds.selector);
        MIDNIGHT.take(_bid(cbbtcMar, 2), "", units, borrower, address(callback), address(callback), _data(1.99e8));
    }

    function testOnlyMidnightCanCall() public {
        vm.expectRevert(MidnightConsolidateCallback.OnlyMidnight.selector);
        callback.onSell(bytes32(0), cbbtcMar, 0, 0, 0, borrower, address(callback), _data(0));
    }

    function _data(uint256 minSwapOut) internal view returns (bytes memory) {
        Market[] memory sources = new Market[](2);
        sources[0] = wbtcDec;
        sources[1] = cbbtcDec;
        return abi.encode(MidnightConsolidateCallback.CallbackData(sources, 1, 100, minSwapOut));
    }
}
