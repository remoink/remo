// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {InkReferenceReceiver, IUsdcUsd} from "./InkReferenceReceiver.sol";
import {InkAssets as Assets} from "./InkAssets.sol";

/// @notice Native Ink first. Two trusted, distinct signers must attest to the same cross-venue snapshot.
/// @dev Signatures authenticate reporters. The contract cannot independently observe off-chain markets.
contract InkSpotReceiver is InkReferenceReceiver {
    struct Snapshot {
        address stock;
        uint64 primary;
        uint64 secondary;
        uint64 observedAt;
        uint64 cashAt;
        uint128 ratio;
        uint8 source;
    }

    bytes32 private constant TYPE_HASH = keccak256(
        "Snapshot(address stock,uint64 primary,uint64 secondary,uint64 observedAt,uint64 cashAt,uint128 ratio,uint8 source)"
    );
    bytes32 public immutable domain;
    address public immutable reporter;
    address public immutable witness;

    constructor(address verifier_, address cash_, FeedConfig[] memory initial, address first, address second)
        InkReferenceReceiver(verifier_, cash_, 60, initial)
    {
        if (first == address(0) || second == address(0) || first == second) revert InvalidConfig();
        reporter = first;
        witness = second;
        domain = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("REMO Ink Spot"), keccak256("1"), block.chainid, address(this)
        ));
    }

    // No bypass through the legacy subscription path.
    function submitReport(address, bytes calldata) external pure override { revert InvalidConfig(); }

    function _checkSigner(bytes32 digest, address expected, bytes calldata sig) private pure {
        if (sig.length != 65) revert UnauthorizedSource();
        bytes32 r = bytes32(sig[:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0
            || (v != 27 && v != 28) || ecrecover(digest, v, r, s) != expected) revert UnauthorizedSource();
    }

    function _useDirect(address stock) private view returns (bool) {
        address proxy = directFeed(stock);
        if (proxy == address(0)) return false;
        // Only a correctly formed, expired answer permits the alternative path.
        (uint80 round, int256 price,, uint256 ts, uint80 answered) = IUsdcUsd(proxy).latestRoundData();
        if (round == 0 || answered < round || ts == 0 || ts > block.timestamp || price <= 0
            || IUsdcUsd(proxy).decimals() != 8) revert InvalidObservation();
        return _fresh(ts);
    }

    function _checkState(address stock, uint128 ratio) private view returns (uint64) {
        if (block.chainid != Assets.CHAIN_ID || !supportedStock(stock)) revert InvalidConfig();
        _online();
        (uint256 usd, uint64 cashAt) = _cashUsd();
        if (usd < 0.99e18 || usd > 1.01e18 || ratio == 0 || reviewedRate[stock] != ratio ||
            _rate(feeds[stock]) != ratio) revert InvalidObservation();
        return cashAt;
    }

    function submitSpot(Snapshot calldata q, bytes calldata first, bytes calldata second) external {
        address stock = q.stock;
        if (_checkState(stock, q.ratio) != q.cashAt || _useDirect(stock)) revert InvalidObservation();
        if (q.observedAt > block.timestamp || block.timestamp - q.observedAt > 30 ||
            q.source < 1 || q.source > 3 || q.primary == 0 || q.secondary == 0) revert InvalidObservation();
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", domain, keccak256(abi.encode(TYPE_HASH, q))));
        _checkSigner(digest, reporter, first);
        _checkSigner(digest, witness, second);
        uint256 delta = q.primary > q.secondary ? q.primary - q.secondary : q.secondary - q.primary;
        if (delta * 10000 > uint256(q.secondary) * 50) revert InvalidObservation();
        uint64 mark = uint64((uint256(q.primary) + q.secondary) / 2);
        Observation memory last = stored[stock];
        if (q.observedAt <= last.sequence || (block.timestamp < last.expiresAt && cashTimestamp[stock] == q.cashAt))
            revert InvalidObservation();
        if (last.sequence != 0 && block.timestamp < last.sequence + 15 minutes) {
            uint256 move = mark > last.priceMicros ? mark - last.priceMicros : last.priceMicros - mark;
            if (move * 100 > uint256(last.priceMicros) * 5) revert InvalidObservation();
        }
        uint32 deadline = uint32(q.observedAt + 60);
        if (q.cashAt + cashMaxAge < deadline) deadline = uint32(q.cashAt + cashMaxAge);
        if (deadline <= block.timestamp) revert InvalidObservation();
        cashTimestamp[stock] = q.cashAt;
        stored[stock] = Observation(mark, q.observedAt, q.observedAt, deadline, q.observedAt * 1e9, q.ratio);
        emit ReferenceReceived(stock, mark, q.observedAt, q.observedAt, deadline);
    }

    function observation(address stock) public view override returns (Observation memory) {
        uint64 cashAt = _checkState(stock, reviewedRate[stock]);
        if (_useDirect(stock)) return _direct(stock, directFeed(stock));
        Observation memory row = stored[stock];
        if (cashTimestamp[stock] != cashAt || row.assetsPerShare != reviewedRate[stock]) {
            return Observation(0,0,0,0,0,0);
        }
        return row;
    }
}
