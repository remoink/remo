// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {InkReferenceReceiver as Receiver} from "../src/InkReferenceReceiver.sol";
import {InkAssets as Assets} from "../src/InkAssets.sol";
import {InkStockHub as Hub} from "../src/InkStockHub.sol";
import {InkStockHubSetup, InkMarketTokenFixture as Token} from "./InkStockHub.t.sol";

contract VerifierFixture {
    bytes private verified;

    function accept(bytes calldata report) external {
        verified = report;
    }

    function verify(bytes calldata envelope, bytes calldata params) external view returns (bytes memory) {
        require(keccak256(envelope) == keccak256("authorized") && params.length == 0, "unauthenticated");
        return verified;
    }
}

contract SequencerFixture {
    function latestRoundData() external pure returns (uint80, int256, uint256, uint256, uint80) {
        return (1, 0, 1, 1, 1);
    }
}

contract CashUsdFixture {
    uint8 public constant decimals = 8;
    int256 public answer = 98_000_000;
    uint256 public updatedAt = block.timestamp - 7;

    function set(int256 price, uint256 asOf) external {
        answer = price;
        updatedAt = asOf;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

contract InkReferenceTest is InkStockHubSetup {
    VerifierFixture constant VERIFIER = VerifierFixture(0x60fAa7faC949aF392DFc858F5d97E3EEfa07E9EB);
    bytes32 constant FEED = 0x000a7a12270b5a30236bf410679df0c6bb1bba2b40e5d86847748ff1c8f8452b;
    CashUsdFixture usd;
    Receiver receiver;

    function _setupOracle() internal override {
        vm.etch(address(VERIFIER), address(new VerifierFixture()).code);
        vm.etch(0xFB6acA74A4069b69C4383e8BE8f7D34e4aFeC3Fb, address(new SequencerFixture()).code);
        usd = CashUsdFixture(0x89991637dbaCd0999dE1bc8e86330302EAd2CD89);
        vm.etch(address(usd), address(new CashUsdFixture()).code);
        usd.set(98_000_000, block.timestamp - 7);
        Token(a).setRate(1.25e18);
        Receiver.FeedConfig[] memory feeds = new Receiver.FeedConfig[](1);
        feeds[0] = Receiver.FeedConfig(a, Token(a).asset(), FEED, 18);
        receiver = new Receiver(address(VERIFIER), address(usd), 60, feeds);
        hub = _newHub(address(receiver), 60);
    }

    function _report() private view returns (Receiver.Report memory r) {
        r.feedId = FEED;
        r.validFromTimestamp = uint32(block.timestamp - 1);
        r.observationsTimestamp = uint32(block.timestamp);
        r.expiresAt = uint32(block.timestamp + 300);
        r.lastUpdateTimestamp = uint64((block.timestamp - 1) * 1e9);
        r.price = 78.4e18;
        r.currentMultiplier = 1.25e18;
        r.marketStatus = 2;
        r.tokenizedPrice = 345e18;
    }

    function _publishReport(Receiver.Report memory r) private {
        VERIFIER.accept(abi.encode(r));
        receiver.submitReport(a, "authorized");
    }

    function _reject(Receiver.Report memory r) private {
        VERIFIER.accept(abi.encode(r));
        vm.expectRevert(Receiver.InvalidObservation.selector);
        receiver.submitReport(a, "authorized");
    }

    function testVerifiedReportThroughSponsoredSettlementAndWithdrawals() public {
        _publishReport(_report());
        (uint256 price, uint64 asOf, uint64 seq) = hub.referenceDetails(a);
        // $78.40 * 1.25 assets per share / $0.98 per USDC = 100 USDC.
        require(price == 100e6 && asOf == block.timestamp - 1 && seq == block.timestamp);
        Hub.SignedOrder[] memory orders = _orders(a, SELLER, 1, ID, 1);
        bytes memory auth = _sign(OP, hub.batchAuthorizationHash(a, ID, orders));
        hub.executeAuthorizedBatch(a, ID, orders, auth);
        _balances(a, BUYER, 1e18, 200e6);
        _balances(a, SELLER, 1e18, 100e6);
        vm.prank(BUYER);
        hub.withdraw(a, true, 1e18);
        vm.prank(SELLER);
        hub.withdraw(a, false, 100e6);
        require(Token(a).balanceOf(BUYER) == 1e18 && cash.balanceOf(SELLER) == 100e6);
        require(hub.totalQuoteLiability() == cash.balanceOf(address(hub)));
    }

    function testOnlyVerifiedFreshOpenEquityReportsAreUsable() public {
        vm.expectRevert();
        receiver.submitReport(a, abi.encode(_report()));
        Receiver.Report memory r = _report();
        r.feedId ^= bytes32(uint256(1));
        _reject(r);
        r = _report();
        r.marketStatus = 1;
        _reject(r);
        r = _report();
        r.price = -1;
        _reject(r);
        r = _report();
        r.lastUpdateTimestamp = uint64((block.timestamp - 61) * 1e9);
        _reject(r);
        r = _report();
        r.expiresAt = uint32(block.timestamp);
        _reject(r);
        r = _report();
        ++r.observationsTimestamp;
        _reject(r);
        r = _report();
        _publishReport(r);
        _reject(r);
        vm.warp(block.timestamp + 2);
        _publishReport(_report());
        _reject(r);
    }

    function testIndependentCashFeedAndWrapperGuard() public {
        usd.set(1e8, block.timestamp - 13 hours - 1);
        _reject(_report());
        usd.set(1e8, block.timestamp + 1);
        _reject(_report());
        usd.set(0, block.timestamp);
        _reject(_report());
        usd.set(1e8, block.timestamp);
        _publishReport(_report());
        require(hub.referencePrice(a) == 98e6);
        Token(a).setRate(1.5e18);
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.referencePrice(a);
    }

    function testSplitAndStaleReportsCannotClearButWithdrawalsRemainAvailable() public {
        Receiver.Report memory r = _report();
        r.activationDateTime = uint32(block.timestamp + 2);
        r.newMultiplier = 2e18;
        _publishReport(r);
        Hub.SignedOrder[] memory orders = _orders(a, SELLER, 1, ID, 1);
        vm.warp(block.timestamp + 2);
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.referencePrice(a);
        _publishReport(_report());
        vm.warp(block.timestamp + 61);
        vm.prank(vm.addr(OP));
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.executeBatch(a, ID, orders);
        require(!hub.usedBatch(a, ID));
        vm.prank(BUYER);
        hub.withdraw(a, false, 300e6);
        require(cash.balanceOf(BUYER) == 300e6);
    }

    function testRegistrationIsAppendOnlyAndPinnedToInk() public {
        Receiver.FeedConfig[] memory feeds = new Receiver.FeedConfig[](1);
        feeds[0] = Receiver.FeedConfig(b, Token(b).asset(), FEED, 18);
        vm.expectRevert(Receiver.InvalidConfig.selector);
        receiver.registerStocks(feeds);
        feeds[0].feedId ^= bytes32(uint256(1));
        vm.prank(BUYER);
        vm.expectRevert(Receiver.UnauthorizedSource.selector);
        receiver.registerStocks(feeds);
        receiver.registerStocks(feeds);
        require(receiver.supportedStockCount() == 2);
        vm.chainId(1);
        vm.expectRevert(Receiver.InvalidConfig.selector);
        new Receiver(address(VERIFIER), address(usd), 60, feeds);
    }

    function testNativeFeedReadsWrapperOnceAndRejectsStaleData() public {
        address stock = 0xa8ddb5Cd96b5222AFe198316E9A57CAA642850D5;
        vm.etch(stock, a.code);
        Token(stock).setAsset(Token(a).asset());
        Token(stock).setRate(1.25e18);
        Receiver.FeedConfig[] memory extra = new Receiver.FeedConfig[](1);
        extra[0] = Receiver.FeedConfig(stock, Token(a).asset(), bytes32(uint256(FEED) + 2), 18);
        receiver.registerStocks(extra);
        CashUsdFixture feed = CashUsdFixture(receiver.directFeed(stock));
        vm.etch(address(feed), address(usd).code);
        feed.set(98e8, block.timestamp - 1);
        usd.set(98_000_000, block.timestamp - 12 hours);
        (uint256 price,,) = receiver.latestReference(stock);
        require(price == 100e6);
        Hub.MarketConfig[] memory markets = new Hub.MarketConfig[](1);
        markets[0] = Hub.MarketConfig(Assets.AssetProfile(stock, Token(stock).asset(), stock.codehash, 18), vm.addr(OP));
        hub.registerMarkets(markets);
        _fund(stock);
        Hub.SignedOrder[] memory orders = _orders(stock, SELLER, 1, ID, 1);
        hub.executeAuthorizedBatch(stock, ID, orders, _sign(OP, hub.batchAuthorizationHash(stock, ID, orders)));
        _balances(stock, BUYER, 1e18, 200e6);
        _balances(stock, SELLER, 1e18, 100e6);
        vm.prank(BUYER);
        hub.withdraw(stock, true, 1e18);
        require(Token(stock).balanceOf(BUYER) == 1e18);
        vm.expectRevert(Receiver.InvalidConfig.selector);
        receiver.submitReport(stock, "authorized");
        receiver.reviewRate(stock, 0);
        vm.expectRevert(Receiver.InvalidObservation.selector);
        receiver.latestReference(stock);
        receiver.reviewRate(stock, 1.25e18);
        Token(stock).setRate(1.26e18);
        vm.expectRevert(Receiver.InvalidObservation.selector);
        receiver.latestReference(stock);
        receiver.reviewRate(stock, 1.26e18);
        vm.warp(block.timestamp + 61);
        vm.expectRevert(Receiver.InvalidObservation.selector);
        receiver.latestReference(stock);
    }

    function testSequencerDowntimeAndGraceBlockNewTrades() public {
        _publishReport(_report());
        address proxy = receiver.sequencer();
        bytes memory selector = abi.encodeWithSignature("latestRoundData()");
        vm.mockCall(proxy, selector, abi.encode(1, 1, 1, 1, 1));
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.referencePrice(a);
        vm.mockCall(proxy, selector, abi.encode(1, 0, block.timestamp - 3599, 1, 1));
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.referencePrice(a);
    }

    function testNewUsdcRoundInvalidatesStoredConversion() public {
        _publishReport(_report());
        usd.set(99_000_000, block.timestamp);
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.referencePrice(a);
    }
}
