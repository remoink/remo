<p align="center"><img src="assets/remo-ink.svg" width="82" alt="REMO on Ink"></p>

# REMO on Ink

**Private limit orders for wrapped xStocks, settled in native USDC.**

[Open the workspace](https://remodex.app/app/#overview) · [Read the guide](https://remodex.app/app/#docs) · [Inspect the contracts](protocol/src) · [Security](SECURITY.md)

A trader sets limits in an Ink trading account. A local agent can sign orders within those limits. A market operator collects orders off-chain and submits compatible orders for settlement. The contracts check the signed terms before balances move.

![The REMO workspace on Ink with the stock catalog and trading controls](docs/workspace.jpg)

| Network | Markets | Quote asset | Network fees | Settlement |
|---|---:|---|---|---|
| Ink · 57073 | 14 wrapped xStocks | Native USDC · 6 decimals | ETH | One shared Hub and one spot receiver |

## Follow an order

Suppose a buyer authorizes one lot of wAAPLx at a maximum price of 350 USDC. The agent can submit that limit without publishing an order on a public book. A seller still has to offer a compatible price and quantity. If the only seller asks for 351, the orders do not cross. When they do cross, the Hub also checks the clearing price against a current reference.

```mermaid
flowchart LR
  W[Owner wallet] -->|Fund and set limits| A[Trading account]
  L[Local agent] -->|Signed limit order| O[Operator]
  O -->|Signed receipt| L
  O -->|Compatible batch| H[Ink settlement Hub]
  H -->|Check mandate| A
  H -->|Read reference| R[Ink spot receiver]
  R -->|Eligible price| H
  H -->|Confirmed events| V[Batch receipts]
```

| Step | What to check | Implementation |
|---|---|---|
| Authorize | Agent, expiry, per-order and total limits | [Trading account](protocol/src/InkStockRiskAccount.sol) |
| Sign | Chain, Hub, wrapper, side, quantity and limit | [Local agent](tools/private_agent.mjs) |
| Submit | Signed decision and batch identifier | [Admission](tools/admission_private.mjs) |
| Price | Source agreement, freshness and unit conversion | [Spot receiver](protocol/src/InkSpotReceiver.sol) |
| Settle | Clearing band, signatures and balances | [Stock Hub](protocol/src/InkStockHub.sol) |
| Verify | Compare the order result with the transaction logs | [Receipt reader](app/order-receipt.js) |

**What stays private?** The operator sees orders it receives. Other traders do not get a public pre-trade order book. Submitted transactions, calldata and settlement events can reveal order information. A signed admission receipt confirms the operator's decision. It does not guarantee a fill.

## Markets and pricing

[Full market catalog](app/private-stock-catalog.json) · [Verified deployment records](app/deployment.json) · [Pricing and custody notes](protocol/README.md)

| Route | Underlying symbols | How the price is obtained |
|---|---|---|
| Direct when fresh | NVDA, QQQ, SPY | Read the eligible Ink feed and convert to USDC. An absent or expired feed can use the signed route. |
| On demand | AAPL, AMZN, COIN, CRCL, GOOGL, HOOD, META, MSFT, MSTR, STRC, TSLA | Check two market observations, normalize the wrapper ratio and verify two signatures. |

The system accepts orders around the clock. Outside US equity hours the token price can diverge from the last share price. A displayed quote is for research. Only funded, matching orders can trigger a paid price update. Stale or conflicting prices can delay execution.

| Ink contract | Explorer |
|---|---|
| InkStockHub | [0x803ec3c1a0755E6C2614ea0831462dD42e72E288](https://explorer.inkonchain.com/address/0x803ec3c1a0755E6C2614ea0831462dD42e72E288) |
| InkSpotReceiver | [0xAf285e12D71b8018c1cf70443AEB2244e29Ab047](https://explorer.inkonchain.com/address/0xAf285e12D71b8018c1cf70443AEB2244e29Ab047) |

## Run locally

Use Node.js 22.13 or newer and Python 3. Install Foundry with Forge, Anvil and Solidity 0.8.37 for the local trading desk and contract tests.

```sh
python3 tools/ink_kit.py
node tools/ink_preview.mjs
```

Open [the local workspace](http://127.0.0.1:50273/app/#overview). The default configuration has no production order routes. The bundled agent kit is generated locally. External quotes depend on network access.

To run a simulated trade, stop the preview, run the following commands from the repository root and open [Trade](http://127.0.0.1:50273/app/?stock=NVDA#trade).

```sh
(cd protocol && forge build)
node tools/ink_preview.mjs --trade
```

Select **Use midpoint**, place a test buy, then place a matching test sell. The local desk uses temporary signing keys and test balances. Restarting clears the simulation. Never use a funded wallet in the demo.

<details>
<summary>Hosted order ticket</summary>

![REMO order ticket with an indicative quote and agent controls](docs/orders.jpg)

Screenshots show the hosted interface at a point in time. The local build uses static headings and generic artwork. The prices in screenshots are illustrative.

</details>

## Verify the implementation

```sh
(cd protocol && forge test --summary)
node --test tools/*.test.mjs
```

For an optional 14-market replay using external quotes, run `node tools/ink_live_acceptance.mjs`. Transactions in this replay run on local Anvil. A successful replay does not prove liquidity or a mainnet fill.

## Release scope

The source includes the web client, trading agent, settlement contracts, reference checks, admission and settlement code, local tooling and tests. Operator keys, live order routing, production service configuration, private user records and operational backups are excluded. The published address list allows independent verification.

[Contribute](CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
