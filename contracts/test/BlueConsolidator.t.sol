// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;
import {MidnightFixture, IERC20} from "./MidnightConsolidateCallback.t.sol";
import {BlueConsolidator} from "../src/BlueConsolidator.sol";
import {ISwapRouter02} from "../src/interfaces/ISwapRouter02.sol";
import {IBlue} from "../src/interfaces/IBlue.sol";

contract BlueConsolidatorTest is MidnightFixture {
    IBlue constant BLUE = IBlue(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    BlueConsolidator c;

    function setUp() public override {
        super.setUp();
        vm.startPrank(borrower);
        c = new BlueConsolidator();
        BLUE.setAuthorization(address(c), true);
        MIDNIGHT.setIsAuthorized(address(c), true, borrower);
        vm.stopPrank();
    }

    function operation() internal returns (BlueConsolidator.Operation memory op) {
        op.sources[0] = BlueConsolidator.Source(wbtcDec, 0, _debt(wbtcDec), 2e8);
        op.sources[1] = BlueConsolidator.Source(cbbtcDec, 1, _debt(cbbtcDec), 1e8);
        op.minOut = 1.99e8;
        op.maxDebt = op.sources[0].debt + op.sources[1].debt + 1;
        op.deadline = block.timestamp + 900;
    }

    function testOwnerOnly() public {
        BlueConsolidator.Operation memory op = operation();
        vm.expectRevert(BlueConsolidator.NotOwner.selector);
        c.execute(op);
    }

    function testNoUnsolicitedCallback() public {
        vm.expectRevert(BlueConsolidator.InvalidCallback.selector);
        vm.prank(address(BLUE));
        c.onMorphoFlashLoan(1, hex"00");
    }

    function testConsolidate() public {
        BlueConsolidator.Operation memory op = operation();
        vm.prank(borrower);
        c.execute(op);
        assertEq(_debt(wbtcDec) + _debt(cbbtcDec), 0);
        (, uint128 shares, uint128 collateral) = BLUE.position(c.TARGET(), borrower);
        assertGt(shares, 0);
        assertGe(collateral, 1e8 + op.minOut);
    }

    function testRollback() public {
        BlueConsolidator.Operation memory op = operation();
        op.minOut = 4e8;
        vm.expectRevert();
        vm.prank(borrower);
        c.execute(op);
        assertEq(_debt(wbtcDec), op.sources[0].debt);
        assertEq(_collateral(cbbtcDec, 1), 1e8);
    }

    function reject(BlueConsolidator.Operation memory op) internal {
        vm.expectRevert(BlueConsolidator.UnsafeOperation.selector);
        vm.prank(borrower);
        c.execute(op);
    }

    function testExpired() public {
        BlueConsolidator.Operation memory op = operation();
        op.deadline = block.timestamp - 1;
        reject(op);
    }

    function testChangedDebt() public {
        BlueConsolidator.Operation memory op = operation();
        op.sources[0].debt--;
        reject(op);
    }

    function testRoundedDebtAboveCap() public {
        BlueConsolidator.Operation memory op = operation();
        uint256 snapshot = vm.snapshotState();
        vm.prank(borrower);
        c.execute(op);
        (, uint128 shares,) = BLUE.position(c.TARGET(), borrower);
        (,, uint128 assets, uint128 totalShares,,) = BLUE.market(c.TARGET());
        uint256 denominator = uint256(totalShares) + 1e6;
        uint256 roundedDebt = (uint256(shares) * (uint256(assets) + 1) + denominator - 1) / denominator;
        assertEq(roundedDebt, op.maxDebt);
        assertTrue(vm.revertToState(snapshot));
        // Identical borrow, but disallow even the one micro-USDC of rounding just observed.
        op.maxDebt--;
        vm.expectCall(address(BLUE), abi.encodeWithSelector(IBlue.borrow.selector));
        reject(op);
        assertEq(_debt(wbtcDec), op.sources[0].debt);
    }

    bytes private operationData;
    BlueConsolidatorTest private immutable fixture = this;
    error NestedCallsRejected();

    function testNestedCalls() public {
        BlueConsolidator.Operation memory op = operation();
        operationData = abi.encode(op);
        vm.mockFunction(address(ROUTER), address(this), abi.encodeWithSelector(ROUTER.exactInputSingle.selector));
        vm.prank(borrower);
        (bool ok, bytes memory reason) = address(c).call(abi.encodeCall(c.execute, (op)));
        assertFalse(ok);
        assertEq(reason, abi.encodeWithSelector(NestedCallsRejected.selector));
    }

    // Run inside the swap, while the original callback is still active.
    function exactInputSingle(ISwapRouter02.ExactInputSingleParams calldata) external {
        fixture.assertNestedCallsRejected();
    }

    function assertNestedCallsRejected() external {
        BlueConsolidator.Operation memory op = abi.decode(operationData, (BlueConsolidator.Operation));
        reject(op);
        vm.expectRevert(BlueConsolidator.InvalidCallback.selector);
        vm.prank(address(BLUE));
        c.onMorphoFlashLoan(op.maxDebt - 1, operationData);
        revert NestedCallsRejected();
    }

    function testExistingBorrowShares() public {
        BlueConsolidator.Operation memory op = operation();
        vm.mockCall(address(BLUE), abi.encodeCall(IBlue.position, (c.TARGET(), borrower)), abi.encode(0, 1, 0));
        reject(op);
    }

    function testChangedBlueCollateral() public {
        BlueConsolidator.Operation memory op = operation();
        op.previousCollateral = 1;
        reject(op);
    }

    function testDuplicateSource() public {
        BlueConsolidator.Operation memory op = operation();
        op.sources[1] = op.sources[0];
        reject(op);
    }

    function testSwappedSources() public {
        BlueConsolidator.Operation memory op = operation();
        (op.sources[0], op.sources[1]) = (op.sources[1], op.sources[0]);
        reject(op);
    }

    function testDifferentMaturities() public {
        BlueConsolidator.Operation memory op = operation();
        op.sources[1].market.maturity++;
        reject(op);
    }

    function testIlliquidMarketRollsBack() public {
        BlueConsolidator.Operation memory op = operation();
        vm.mockCallRevert(address(BLUE), abi.encodeWithSelector(IBlue.borrow.selector), bytes("illiquid market"));
        vm.expectRevert(bytes("illiquid market"));
        vm.prank(borrower);
        c.execute(op);
        assertEq(_debt(cbbtcDec), op.sources[1].debt);
        assertEq(_collateral(wbtcDec, 0), op.sources[0].collateral);
    }

    function testHealthCheckRejectsPriceDrop() public {
        BlueConsolidator.Operation memory op = operation();
        // First price is used by Blue during borrow, second by the consolidator.
        bytes[] memory prices = new bytes[](2);
        prices[0] = abi.encode(uint256(1e39));
        prices[1] = abi.encode(uint256(1));
        vm.mockCalls(CBBTC_ORACLE, abi.encodeWithSignature("price()"), prices);
        reject(op);
        assertEq(_debt(wbtcDec), op.sources[0].debt);
    }

    function testPayoffAboveCap() public {
        BlueConsolidator.Operation memory op = operation();
        op.maxDebt -= 2;
        reject(op);
    }

    function testInsufficientCashForBothLoans() public {
        BlueConsolidator.Operation memory op = operation();
        deal(USDC, address(BLUE), op.maxDebt);
        reject(op);
    }

    function testUnexpectedCollateral() public {
        BlueConsolidator.Operation memory op = operation();
        vm.startPrank(borrower);
        IERC20(USDC).approve(address(MIDNIGHT), 1e6);
        MIDNIGHT.supplyCollateral(wbtcDec, 1, 1e6, borrower);
        vm.stopPrank();
        reject(op);
    }

    function testCannotReplayCallback() public {
        BlueConsolidator.Operation memory op = operation();
        vm.prank(borrower);
        c.execute(op);
        vm.expectRevert(BlueConsolidator.InvalidCallback.selector);
        vm.prank(address(BLUE));
        c.onMorphoFlashLoan(op.maxDebt - 1, abi.encode(op));
    }

    function testWrongOracle() public {
        BlueConsolidator.Operation memory op = operation();
        op.sources[0].market.collateralParams[0].oracle = address(1);
        reject(op);
    }
}
