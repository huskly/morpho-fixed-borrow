// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity ^0.8.28;

struct Params {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

interface IBlue {
    function idToMarketParams(bytes32 id) external view returns (Params memory);
    function position(bytes32 id, address user) external view returns (uint256, uint128, uint128);
    function market(bytes32 id) external view returns (uint128, uint128, uint128, uint128, uint128, uint128);
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
    function supplyCollateral(Params calldata p, uint256 assets, address onBehalf, bytes calldata data) external;
    function borrow(Params calldata p, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external
        returns (uint256, uint256);
    function setAuthorization(address operator, bool allowed) external;
}
