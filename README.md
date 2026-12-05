# BTC Ledger Bot — Hybrid Core + Satellite

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/bergtvrs/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/bergtvrs/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Entry for [BTC Ledger: Trade 14 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) — a bot that starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute candles, scored on final BTC × (1 − worst drawdown).

## Strategy

Hybrid core + satellite, fully causal and fully deterministic (see [STRATEGY.md](STRATEGY.md) for the full write-up):

- **Core:** once, buy 67% of holdings in the asset with the best 12-step return when it is up ≥ +50 bps; exit on a trend break (z ≤ −80 bps vs SMA-20) or a 200 bps equity guard.
- **Satellite:** dip-buy 33% clips on non-core assets at z ≤ −100 bps vs SMA-20, sold on snap-back at z ≥ +100 bps.
- All arithmetic is exact integer (`BigInt`); the bot keeps a shadow ledger mirroring the engine so it never issues an order the replay would reject.

## Run

```sh
node main.ts
```

Reads candle lines from stdin (one JSON object per line), answers one JSON decision per line, exits at EOF. Node 22+, stdlib only, no dependencies, no network, no randomness.
