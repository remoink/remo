# REMO on Ink

This workspace is for local Foundry tests. It contains no deployments or signer configuration. Ink has chain ID 57073 and uses ETH for gas. Settlement uses [Circle native USDC](https://developers.circle.com/stablecoins/usdc-contract-addresses) at `0x2D270e6886d130D724215A266106e6832161EAEd` with six decimals.

```sh
forge test --offline --isolate
```

## Markets and custody

- `InkStockHub` escrows 18-decimal wrapped xStocks and native USDC. Each lot represents one full wrapper share. Bid limits and trade prices use micro-USDC. The batch operator can submit directly or sign an exact ordered batch for a gas payer. The domain stays `Folio Private Market`, version `1`, with chain ID, Hub address and left-padded wrapper address as salt.
- `InkStockRiskAccount` binds an owner, Hub code hash, stock and session policy. It enforces spend ceilings, delayed policy expansion, drawdown checks and revocation. Owner withdrawals remain available when prices expire, subject to token transfer rules and custody balances.
- Register only [current xStocks V2 wrappers](https://docs.xstocks.fi/developers/wrapped-xstocks) matched to issuer metadata and the correct underlying and stream ID. The append-only registries rely on the owner's address review. ERC-4626 checks alone cannot distinguish V1 from V2. Runtime hashes pin proxy bytecode but cannot detect every implementation upgrade.

## Prices on Ink

The [Chainlink feed directory](https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-ink-1.json) lists three [wrapped xStock feeds](https://docs.chain.link/data-feeds/tokenized-equity-feeds/xstocks) used by this build. The receiver chooses by wrapper address. It rejects Data Streams submissions for these wrappers.

| Instrument | Ink proxy | Policy |
| --- | --- | --- |
| wNVDAx | `0x2328B6602e93d07f69099a8b120846409B9D3047` | 60 s local spot cutoff |
| wQQQx | `0x36E2BeFa7Ec599Bd30536c5F0f699818FDFE1Dd7` | 60 s local spot cutoff |
| wSPYx | `0x713e7F6f38779DC38a64B26862f2CfF1C10cADbf` | 60 s local spot cutoff |
| USDC/USD | `0x89991637dbaCd0999dE1bc8e86330302EAd2CD89` | 12 h heartbeat plus 1 h margin |
| Ink sequencer | `0xFB6acA74A4069b69C4383e8BE8f7D34e4aFeC3Fb` | Up for more than 1 h |

The wrapper quote already includes the multiplier. Divide by USDC/USD once. Price checks run inside the settlement read without a separate update transaction. The equity heartbeat can be one hour. The spot receiver switches to the signed route only for an absent binding or a properly formed but expired direct feed. Closed markets may retain the last close. This is a freshness check, not an exact market calendar.

Suspend a wrapper with `reviewRate(stock,0)` before corporate actions. A changed wrapper ratio blocks execution until the owner verifies the issuer and updated feed independently and acknowledges the exact current ratio. Review proxy upgrades and eligibility before activation.

## On-demand spot receiver

`InkSpotReceiver` uses the same shared Hub interface for all 14 stocks. It rejects the legacy `submitReport` subscription path. The server checks the sealed batch certificate, funding, signatures, mandate, nonce, expiry and matched limits. A second check runs after price retrieval. Cash and stock deposits are possible while the oracle is idle. The account tracks deposits awaiting valuation separately and adjusts its high-water mark at the first valid price. Partial withdrawals reduce pending capital. An order cannot settle on an expired mark.

The primary observation uses a 100 USDC Jupiter round trip, normalized to one Ink wrapper. The second observation uses Kraken's live xStock/USD book at 100 USD depth converted through Ink USDC/USD. For META and MSFT it reads separately pinned Orca pools. For STRC it reads a second Raydium CLMM pool. The alternate pool must be absent from both Jupiter routes. Two on-chain samples check virtual depth and short-term movement. Separate pools can still share a chain and infrastructure. Virtual depth does not guarantee an executable fill.

Two fixed reporters sign an EIP-712 snapshot bound to this receiver, chain, stock, ratio and USDC round time. The contract checks agreement within 0.5%, takes the midpoint, rejects submissions older than 30 seconds and expires observations at 60 seconds. A move above 5% within 15 minutes pauses new submissions. A new cash timestamp or wrapper change invalidates a stored mark. Trading requires a healthy sequencer and USDC within 1% of USD.

The local reservation store permits one submission per batch, at most six per principal per rolling minute and 1,440 per rolling day across markets. Attempts are throttled separately. A failed reserved task consumes capacity. These are local count limits, not a gas cost guarantee. The relay prepares and simulates calldata. The writer checks the target, chain, gas price and nonce, journals the signed transaction hash and checks receipts before proceeding. Two distinct signing keys and a dedicated gas key may run in one process. This protects against source divergence but provides no independent host security.

## Verification boundary

The legacy receiver remains separately tested with simulated v10 reports. The 14-asset spot test uses an isolated Anvil chain with fixture balances and a simulated sequencer. It can use real read-only prices. It does not establish Ink transfer eligibility, local order book liquidity or mainnet readiness.
