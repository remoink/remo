// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {InkAssets as Assets} from "./InkAssets.sol";
import {IAsset} from "./InkInterfaces.sol";

interface IVerifierProxy {
    function verify(bytes calldata signedReport, bytes calldata parameterPayload)
        external
        payable
        returns (bytes memory);
}

interface IUsdcUsd {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @notice Permissionless delivery of authenticated open-market equity reports on Ink.
/// @dev quoteToken / verifier are pinned. The USDC/USD aggregator and V2 feed bindings require independent review.
contract InkReferenceReceiver {
    struct FeedConfig {
        address stock;
        address underlying;
        bytes32 feedId;
        uint8 priceDecimals;
    }

    // https://docs.chain.link/data-streams/reference/report-schema-v10
    struct Report {
        bytes32 feedId;
        uint32 validFromTimestamp;
        uint32 observationsTimestamp;
        uint192 nativeFee;
        uint192 linkFee;
        uint32 expiresAt;
        uint64 lastUpdateTimestamp;
        int192 price;
        uint32 marketStatus;
        int192 currentMultiplier;
        int192 newMultiplier;
        uint32 activationDateTime;
        int192 tokenizedPrice;
    }

    struct Observation {
        uint64 priceMicros;
        uint64 sourceTimestamp;
        uint64 sequence;
        uint32 expiresAt;
        uint64 lastUpdateTimestamp;
        uint128 assetsPerShare;
    }

    address public constant quoteToken = Assets.USDC;
    address public constant verifier = 0x60fAa7faC949aF392DFc858F5d97E3EEfa07E9EB;
    address public constant cashFeed = 0x89991637dbaCd0999dE1bc8e86330302EAd2CD89;
    address public constant sequencer = 0xFB6acA74A4069b69C4383e8BE8f7D34e4aFeC3Fb;
    uint256 public constant cashMaxAge = 13 hours;
    mapping(address => uint128) public reviewedRate;
    address public immutable owner;
    IUsdcUsd public immutable usdcUsd;
    uint8 public immutable usdcUsdDecimals;
    uint32 public immutable maxAge;
    bytes32 private immutable verifierHash;
    bytes32 private immutable usdcUsdHash;
    uint256 public supportedStockCount;
    mapping(address => FeedConfig) public feeds;
    mapping(address => bytes32) private wrapperHash;
    mapping(address => Observation) internal stored;
    mapping(address => uint64) internal cashTimestamp;
    mapping(bytes32 => address) public feedStock;

    error InvalidConfig();
    error InvalidObservation();
    error UnauthorizedSource();

    event StockRegistered(address indexed stock, address indexed underlying, bytes32 indexed feedId);
    event ReferenceReceived(
        address indexed stock, uint64 priceMicros, uint64 sourceTimestamp, uint64 sequence, uint32 expiresAt
    );

    constructor(address verifier_, address usdcUsd_, uint32 maxAge_, FeedConfig[] memory initial) {
        if (
            block.chainid != Assets.CHAIN_ID || verifier_ != verifier || verifier.code.length == 0
                || usdcUsd_ != cashFeed || usdcUsd_.code.length == 0 || usdcUsd_ == verifier || usdcUsd_ == quoteToken
                || maxAge_ == 0 || maxAge_ > 1 hours || IAsset(quoteToken).decimals() != 6
        ) revert InvalidConfig();
        owner = msg.sender;
        verifierHash = verifier.codehash;
        usdcUsd = IUsdcUsd(usdcUsd_);
        usdcUsdHash = usdcUsd_.codehash;
        usdcUsdDecimals = usdcUsd.decimals();
        if (usdcUsdDecimals != 8) revert InvalidConfig();
        maxAge = maxAge_;
        _register(initial);
    }

    function supportedStock(address stock) public view returns (bool) {
        return feeds[stock].feedId != bytes32(0);
    }

    function registerStocks(FeedConfig[] calldata configs) external {
        if (msg.sender != owner) revert UnauthorizedSource();
        _register(configs);
    }

    function _register(FeedConfig[] memory configs) private {
        if (configs.length == 0) revert InvalidConfig();
        for (uint256 i; i < configs.length; ++i) {
            FeedConfig memory f = configs[i];
            if (
                supportedStock(f.stock) || feedStock[f.feedId] != address(0) || bytes2(f.feedId) != 0x000a
                    || f.priceDecimals != 18
            ) revert InvalidConfig();
            wrapperHash[f.stock] = f.stock.codehash;
            uint128 ratio = _rate(f);
            reviewedRate[f.stock] = ratio;
            feeds[f.stock] = f;
            feedStock[f.feedId] = f.stock;
            ++supportedStockCount;
            emit StockRegistered(f.stock, f.underlying, f.feedId);
        }
    }

    function _rate(FeedConfig memory f) internal view returns (uint128) {
        return uint128(Assets.validateWrapper(Assets.AssetProfile(f.stock, f.underlying, wrapperHash[f.stock], 18)));
    }

    function _fresh(uint256 timestamp) internal view returns (bool) {
        return timestamp != 0 && timestamp <= block.timestamp && block.timestamp - timestamp <= maxAge;
    }

    // Published wrapper prices already include the issuer multiplier.
    function directFeed(address stock) public pure returns (address) {
        if (stock == 0xa8ddb5Cd96b5222AFe198316E9A57CAA642850D5) return 0x2328B6602e93d07f69099a8b120846409B9D3047;
        if (stock == 0x4C1AE29c159838fC1b224636E28E086EB69101f7) return 0x36E2BeFa7Ec599Bd30536c5F0f699818FDFE1Dd7;
        if (stock == 0xE7E553Cd128F0011777323A0b44a7b96EA1CB540) return 0x713e7F6f38779DC38a64B26862f2CfF1C10cADbf;
        return address(0);
    }

    event RateReviewed(address indexed stock, uint128 ratio);

    // Zero suspends a wrapper during a corporate action. Nonzero must equal the current onchain rate.
    function reviewRate(address stock, uint128 ratio) external {
        if (msg.sender != owner) revert UnauthorizedSource();
        if (!supportedStock(stock) || (ratio != 0 && _rate(feeds[stock]) != ratio)) {
            revert InvalidConfig();
        }
        reviewedRate[stock] = ratio;
        emit RateReviewed(stock, ratio);
    }

    function _online() internal view {
        (, int256 status, uint256 since,,) = IUsdcUsd(sequencer).latestRoundData();
        if (status != 0 || since == 0 || since + 1 hours >= block.timestamp) revert InvalidObservation();
    }

    function _cashUsd() internal view returns (uint256 usd18, uint64 timestamp) {
        if (address(usdcUsd).codehash != usdcUsdHash || usdcUsd.decimals() != usdcUsdDecimals) revert InvalidConfig();
        (uint80 roundId, int256 answer,, uint256 updatedAt, uint80 answeredInRound) = usdcUsd.latestRoundData();
        if (
            roundId == 0 || answeredInRound < roundId || answer <= 0 || uint256(answer) > type(uint128).max
                || updatedAt == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > cashMaxAge
        ) revert InvalidObservation();
        return (uint256(answer) * 10 ** uint256(18 - usdcUsdDecimals), uint64(updatedAt));
    }

    function submitReport(address stock, bytes calldata signedReport) external virtual {
        if (block.chainid != Assets.CHAIN_ID || !supportedStock(stock) || verifier.codehash != verifierHash) {
            revert InvalidConfig();
        }
        if (directFeed(stock) != address(0)) revert InvalidConfig();
        _online();
        // Subscription billing. Decode only the verifier output, never caller-supplied price fields.
        bytes memory verified = IVerifierProxy(verifier).verify(signedReport, bytes(""));
        if (verified.length != 13 * 32) revert InvalidObservation();
        _store(stock, abi.decode(verified, (Report)));
    }

    function _store(address stock, Report memory r) private {
        FeedConfig memory f = feeds[stock];
        Observation memory prior = stored[stock];
        uint64 tradedAt = r.lastUpdateTimestamp / 1e9;
        if (
            r.feedId != f.feedId || r.marketStatus != 2 || r.price <= 0 || uint192(r.price) > type(uint128).max
                || r.currentMultiplier <= 0 || r.validFromTimestamp > r.observationsTimestamp
                || !_fresh(r.observationsTimestamp) || !_fresh(tradedAt) || tradedAt > r.observationsTimestamp
                || r.observationsTimestamp <= prior.sequence || r.lastUpdateTimestamp < prior.lastUpdateTimestamp
        ) {
            revert InvalidObservation();
        }
        // A pre-split observation cannot survive the announced activation even if it is otherwise fresh.
        uint32 cutoff = r.expiresAt;
        if (r.activationDateTime != 0 && r.activationDateTime < cutoff) cutoff = r.activationDateTime;
        if (cutoff <= block.timestamp) revert InvalidObservation();

        (uint256 cashUsd, uint64 cashAt) = _cashUsd();
        uint128 rate = _rate(f);
        // Both USD values have 18 decimals. V2 already applies the live multiplier to its ERC-4626 rate.
        uint256 micros = uint256(uint192(r.price)) * rate / (cashUsd * 1e12);
        uint64 timestamp = tradedAt;
        uint32 cashExpiry = uint32(cashAt + cashMaxAge);
        if (cashExpiry < cutoff) cutoff = cashExpiry;
        if (micros == 0 || micros > type(uint64).max || timestamp < prior.sourceTimestamp) revert InvalidObservation();
        cashTimestamp[stock] = cashAt;
        stored[stock] =
            Observation(uint64(micros), timestamp, r.observationsTimestamp, cutoff, r.lastUpdateTimestamp, rate);
        emit ReferenceReceived(stock, uint64(micros), timestamp, r.observationsTimestamp, cutoff);
    }

    function _direct(address stock, address proxy) internal view returns (Observation memory) {
        _online();
        uint128 ratio = _rate(feeds[stock]);
        if (ratio != reviewedRate[stock] || IUsdcUsd(proxy).decimals() != 8) revert InvalidObservation();
        (uint80 round, int256 price,, uint256 asOf, uint80 answered) = IUsdcUsd(proxy).latestRoundData();
        if (round == 0 || answered < round || price <= 0 || uint256(price) > type(uint128).max || !_fresh(asOf)) {
            revert InvalidObservation();
        }
        (uint256 cash, uint64 cashAt) = _cashUsd();
        uint256 micros = uint256(price) * 1e16 / cash;
        if (micros == 0 || micros > type(uint64).max) revert InvalidObservation();
        uint256 deadline = asOf + maxAge;
        if (cashAt + cashMaxAge < deadline) deadline = cashAt + cashMaxAge;
        return Observation(uint64(micros), uint64(asOf), uint64(asOf), uint32(deadline), uint64(asOf * 1e9), ratio);
    }

    function observation(address stock) public view virtual returns (Observation memory) {
        address proxy = directFeed(stock);
        if (proxy == address(0)) return stored[stock];
        if (!supportedStock(stock) || block.chainid != Assets.CHAIN_ID) revert InvalidConfig();
        return _direct(stock, proxy);
    }

    function latestReference(address stock)
        external
        view
        returns (uint256 priceMicros, uint64 sourceTimestamp, uint64 sequence)
    {
        Observation memory o = observation(stock);
        if (directFeed(stock) == address(0)) {
            _online();
            (, uint64 cashAt) = _cashUsd();
            if (cashAt != cashTimestamp[stock]) revert InvalidObservation();
        }
        if (
            block.chainid != Assets.CHAIN_ID || !_fresh(o.sourceTimestamp) || block.timestamp >= o.expiresAt
                || _rate(feeds[stock]) != o.assetsPerShare
        ) revert InvalidObservation();
        return (o.priceMicros, o.sourceTimestamp, o.sequence);
    }
}
