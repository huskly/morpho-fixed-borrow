// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;
import {Market, CollateralParams, IMidnight} from "./interfaces/IMidnight.sol";
import {IBlue, Params} from "./interfaces/IBlue.sol";
import {ISwapRouter02} from "./interfaces/ISwapRouter02.sol";

interface Token {
    function balanceOf(address user) external view returns (uint256);
    function allowance(address user, address spender) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface Oracle {
    function price() external view returns (uint256);
}

/// @notice Single-wallet Ethereum refinance. No arbitrary recipients, calls or token routes.
contract BlueConsolidator {
    address public immutable owner = msg.sender;
    IBlue constant BLUE = IBlue(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    IMidnight constant MIDNIGHT = IMidnight(0x471686c42792F93528B000beF54bC10E3aa2045f);
    ISwapRouter02 constant ROUTER = ISwapRouter02(0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45);
    Token constant USDC = Token(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
    Token constant WBTC = Token(0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599);
    Token constant CBBTC = Token(0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf);
    bytes32 public constant TARGET = 0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64;
    bytes32 constant WBTC_MARKET = 0x3a85e619751152991742810df6ec69ce473daef99e28a64ab2340d7b7ccfee49;

    struct Source {
        Market market;
        uint256 index;
        uint256 debt;
        uint256 collateral;
    }

    struct Operation {
        Source[2] sources;
        uint256 previousCollateral;
        uint256 minOut;
        uint256 maxDebt;
        uint256 deadline;
    }
    error InvalidCallback();
    error NotOwner();
    error UnsafeOperation();
    bytes32 private transient pending;
    bool private transient busy;

    function checkSource(Source calldata s, bytes32 blueId) private returns (bytes32 id) {
        Params memory p = BLUE.idToMarketParams(blueId);
        Market calldata m = s.market;
        require(
            m.chainId == 1 && m.midnight == address(MIDNIGHT) && m.loanToken == address(USDC)
                && s.index < m.collateralParams.length,
            UnsafeOperation()
        );
        CollateralParams calldata cp = m.collateralParams[s.index];
        require(cp.token == p.collateralToken && cp.lltv == p.lltv && cp.oracle == p.oracle, UnsafeOperation());
        id = MIDNIGHT.touchMarket(m);
        require(s.debt > 0 && s.collateral > 0 && MIDNIGHT.debt(id, owner) == s.debt, UnsafeOperation());
        for (uint256 i; i < m.collateralParams.length; i++) {
            require(MIDNIGHT.collateral(id, owner, i) == (i == s.index ? s.collateral : 0), UnsafeOperation());
        }
    }

    function balances() private view returns (bytes32) {
        return keccak256(
            abi.encode(USDC.balanceOf(address(this)), WBTC.balanceOf(address(this)), CBBTC.balanceOf(address(this)))
        );
    }

    function execute(Operation calldata op) external {
        require(msg.sender == owner, NotOwner());
        uint256 maturity = op.sources[0].market.maturity;
        require(
            !busy && block.chainid == 1 && op.minOut > 0 && block.timestamp <= op.deadline && op.deadline < maturity
                && op.sources[1].market.maturity == maturity,
            UnsafeOperation()
        );
        busy = true;
        bytes32 first = checkSource(op.sources[0], WBTC_MARKET);
        bytes32 second = checkSource(op.sources[1], TARGET);
        (, uint128 shares, uint128 collateral) = BLUE.position(TARGET, owner);
        require(first != second && shares == 0 && collateral == op.previousCollateral, UnsafeOperation());
        uint256 assets = op.sources[0].debt + op.sources[1].debt;
        require(assets <= op.maxDebt && USDC.balanceOf(address(BLUE)) >= 2 * assets, UnsafeOperation());
        bytes32 beforeBalances = balances();
        bytes memory data = abi.encode(op);
        pending = keccak256(abi.encode(assets, data));
        BLUE.flashLoan(address(USDC), assets, data);
        require(pending == 0 && balances() == beforeBalances, UnsafeOperation());
        require(
            MIDNIGHT.debt(first, owner) == 0 && MIDNIGHT.debt(second, owner) == 0
                && MIDNIGHT.collateral(first, owner, op.sources[0].index) == 0
                && MIDNIGHT.collateral(second, owner, op.sources[1].index) == 0,
            UnsafeOperation()
        );
        require(
            USDC.allowance(address(this), address(BLUE)) == 0 && USDC.allowance(address(this), address(MIDNIGHT)) == 0
                && WBTC.allowance(address(this), address(ROUTER)) == 0
                && CBBTC.allowance(address(this), address(BLUE)) == 0,
            UnsafeOperation()
        );
        busy = false;
    }

    // Blue's flash callback has no initiator field. Authenticate the entire owner-approved call once.
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        require(
            msg.sender == address(BLUE) && pending != 0 && pending == keccak256(abi.encode(assets, data)),
            InvalidCallback()
        );
        pending = 0;
        Operation memory op = abi.decode(data, (Operation));
        require(USDC.approve(address(MIDNIGHT), assets));
        for (uint256 i; i < 2; i++) {
            Source memory s = op.sources[i];
            MIDNIGHT.repay(s.market, s.debt, owner, address(0), "");
            MIDNIGHT.withdrawCollateral(s.market, s.index, s.collateral, owner, address(this));
        }
        uint256 input = op.sources[0].collateral;
        require(WBTC.approve(address(ROUTER), input));
        uint256 prior = CBBTC.balanceOf(address(this));
        uint256 output = ROUTER.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams(address(WBTC), address(CBBTC), 100, address(this), input, op.minOut, 0)
        );
        require(output >= op.minOut && CBBTC.balanceOf(address(this)) == prior + output, UnsafeOperation());
        uint256 supplied = op.sources[1].collateral + output;
        Params memory p = BLUE.idToMarketParams(TARGET);
        require(CBBTC.approve(address(BLUE), supplied));
        BLUE.supplyCollateral(p, supplied, owner, "");
        BLUE.borrow(p, assets, 0, owner, address(this));
        (, uint128 shares, uint128 collateral) = BLUE.position(TARGET, owner);
        (,, uint128 totalAssets, uint128 totalShares,,) = BLUE.market(TARGET);
        // Blue rounds borrow shares and debt up, with one virtual asset and 1e6 virtual shares.
        uint256 denominator = uint256(totalShares) + 1e6;
        uint256 debt = (uint256(shares) * (uint256(totalAssets) + 1) + denominator - 1) / denominator;
        uint256 limit = uint256(collateral) * Oracle(p.oracle).price() / 1e36 * p.lltv / 1e18;
        require(
            collateral == op.previousCollateral + supplied && debt >= assets && debt <= op.maxDebt && debt < limit,
            UnsafeOperation()
        );
        require(USDC.approve(address(BLUE), assets));
    }
}
