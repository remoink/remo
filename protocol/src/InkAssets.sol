// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IAsset} from "./InkInterfaces.sol";

interface IXStockWrapper is IAsset {
    function asset() external view returns (address);
    function convertToAssets(uint256 shares) external view returns (uint256);
}

/// @dev Register only issuer-reviewed wrapperAddressV2 entries. V1 exposes the same ERC-4626 methods.
library InkAssets {
    uint256 internal constant CHAIN_ID = 57073;
    address internal constant USDC = 0x2D270e6886d130D724215A266106e6832161EAEd;

    struct AssetProfile {
        address token;
        address underlying;
        bytes32 runtimeHash;
        uint8 decimals;
    }

    error InvalidAsset();

    function validateCash(AssetProfile memory p) internal view {
        if (
            p.token != USDC || p.underlying != address(0) || p.decimals != 6 || USDC.code.length == 0
                || USDC.codehash != p.runtimeHash || IAsset(USDC).decimals() != 6
        ) revert InvalidAsset();
    }

    function validateWrapper(AssetProfile memory p) internal view returns (uint256 assetsPerShare) {
        IXStockWrapper wrapper = IXStockWrapper(p.token);
        if (
            p.token == USDC || p.token == p.underlying || p.token.code.length == 0 || p.token.codehash != p.runtimeHash
                || p.underlying.code.length == 0 || p.decimals != 18 || wrapper.decimals() != 18
                || wrapper.asset() != p.underlying || IAsset(p.underlying).decimals() != 18
        ) revert InvalidAsset();
        assetsPerShare = wrapper.convertToAssets(1e18);
        if (assetsPerShare == 0 || assetsPerShare > 1e30) revert InvalidAsset();
    }
}
