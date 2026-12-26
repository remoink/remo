// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {InkReferenceReceiver as Receiver} from "../src/InkReferenceReceiver.sol";
import {InkSpotReceiver as Spot} from "../src/InkSpotReceiver.sol";
import {InkStockHubSetup, InkMarketTokenFixture as Token} from "./InkStockHub.t.sol";
import {CashUsdFixture, SequencerFixture, VerifierFixture} from "./InkReference.t.sol";

contract InkSpotTest is InkStockHubSetup {
    Spot spot;
    CashUsdFixture usd;
    uint256 constant ONE = 801;
    uint256 constant TWO = 802;

    function _setupOracle() internal override {
        address verifier = 0x60fAa7faC949aF392DFc858F5d97E3EEfa07E9EB;
        vm.etch(verifier, address(new VerifierFixture()).code);
        vm.etch(0xFB6acA74A4069b69C4383e8BE8f7D34e4aFeC3Fb, address(new SequencerFixture()).code);
        usd = CashUsdFixture(0x89991637dbaCd0999dE1bc8e86330302EAd2CD89);
        vm.etch(address(usd), address(new CashUsdFixture()).code);
        usd.set(1e8, block.timestamp - 5);
        Receiver.FeedConfig[] memory feeds = new Receiver.FeedConfig[](1);
        feeds[0] = Receiver.FeedConfig(a,Token(a).asset(),bytes32(uint256(10)<<240),18);
        spot = new Spot(verifier,address(usd),feeds,vm.addr(ONE),vm.addr(TWO));
        hub = _newHub(address(spot),60);
    }

    function quote() internal view returns (Spot.Snapshot memory) {
        return Spot.Snapshot(a,100e6,100e6,uint64(block.timestamp),uint64(usd.updatedAt()),1e18,1);
    }

    function digest(Spot.Snapshot memory q) internal view returns(bytes32) {
        bytes32 t = keccak256("Snapshot(address stock,uint64 primary,uint64 secondary,uint64 observedAt,uint64 cashAt,uint128 ratio,uint8 source)");
        return keccak256(abi.encodePacked(hex"1901",spot.domain(),keccak256(abi.encode(t,q))));
    }

    function post(Spot.Snapshot memory q, bool reject) internal {
        bytes32 h=digest(q);
        bytes memory first=_sign(ONE,h);
        bytes memory second=_sign(TWO,h);
        if(reject)vm.expectRevert();
        spot.submitSpot(q,first,second);
    }

    function testTwoReportersNoReplayOrLegacyBypass() public {
        Spot.Snapshot memory q=quote();
        bytes memory first=_sign(ONE,digest(q));
        vm.expectRevert(Receiver.UnauthorizedSource.selector);
        spot.submitSpot(q,first,first);
        vm.expectRevert();
        spot.submitReport(a,"authorized");
        post(q,false);
        post(q,true);
        require(hub.referencePrice(a)==100e6);
        vm.warp(block.timestamp+60);
        vm.expectRevert();
        hub.referencePrice(a);
        post(q,true);
        post(quote(),false);
    }

    function testStaleFutureMismatchAndCircuitBreaker() public {
        Spot.Snapshot memory q=quote();
        q.observedAt-=31;
        post(q,true);
        q.observedAt+=32;
        post(q,true);
        q=quote();
        q.secondary=98e6;
        post(q,true);
        post(quote(),false);
        vm.warp(block.timestamp+61);
        q=quote();
        q.primary=107e6;
        q.secondary=107e6;
        post(q,true);
        usd.set(96e6,block.timestamp);
        post(quote(),true);
    }

    function testStockAndCashChangesInvalidateSnapshot() public {
        post(quote(),false);
        Token(a).setRate(2e18);
        vm.expectRevert();
        hub.referencePrice(a);
        Token(a).setRate(1e18);
        usd.set(1e8,block.timestamp);
        vm.expectRevert();
        hub.referencePrice(a);
    }

    function testNativePriceHasPriorityAndOnlyExpiryAllowsSpot() public {
        address stock=0xa8ddb5Cd96b5222AFe198316E9A57CAA642850D5;
        vm.etch(stock,a.code);
        Token(stock).setAsset(Token(a).asset());
        Token(stock).setRate(1e18);
        Receiver.FeedConfig[] memory feeds=new Receiver.FeedConfig[](1);
        feeds[0]=Receiver.FeedConfig(stock,Token(a).asset(),bytes32((uint256(10)<<240)+1),18);
        spot.registerStocks(feeds);
        CashUsdFixture feed=CashUsdFixture(spot.directFeed(stock));
        vm.etch(address(feed),address(usd).code);
        Spot.Snapshot memory q=quote();
        q.stock=stock;
        feed.set(0,block.timestamp-700);
        post(q,true);
        feed.set(101e8,block.timestamp);
        post(q,true);
        (uint256 price,,)=spot.latestReference(stock);
        require(price==101e6);
        feed.set(101e8,block.timestamp-61);
        post(q,false);
        (price,,)=spot.latestReference(stock);
        require(price==100e6);
        feed.set(102e8,block.timestamp);
        (price,,)=spot.latestReference(stock);
        require(price==102e6);
    }
}
