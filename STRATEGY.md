# STRATEGY.md — BTC Ledger: Hybrid Core + Satellite

## The bot in one paragraph

A fully causal, fully deterministic bot in a single `main.ts` (Node 22, stdlib
only, no imports, exact integer `BigInt` arithmetic — no float ever touches a
price or an amount). It trades ETH, SOL and RAY against BTC on 15-minute
candles, starting from 1 BTC of paper money. It holds **one core position**
(67% of holdings) in whichever asset shows the strongest 12-step momentum, and
runs **satellite dip-buy clips** (33%) on the other assets. It exits on trend
breaks and on an equity guard, so in a falling window it protects the score
instead of riding buy-and-hold down.

## Why this shape

The score is `final BTC × (1 − worst drawdown)`, computed from exact integers
and floored once at the end. That punishes drawdown as hard as it rewards
final BTC, and every round trip costs 0.6% in fees plus a one-step fill delay.

What the practice window (1–4 Dec, 288 steps) taught us:

- **Momentum-chasing is destroyed by whipsaw + fees.** The kit's momentum
  baseline scores **0.6209** (final 0.7880, drawdown 21.20%, 440 trades, fees
  0.2324 BTC). Pure rotation strategies score 0.86–0.97 in our sweep.
- **The practice leaderboard is dominated by foresight.** The top two entries
  (1.3857 and 1.3283) run DP leg schedules — a dynamic-programming rotation
  computed over the practice candles themselves. An all-in DP rotation with
  foresight reaches ~1.331 on practice. That schedule **cannot be copied
  causally**: it is overfit to the practice window, and the final window
  (11–14 Dec) is different data. Those bots will regress in the final; a
  causal bot will not.
- **Buy-and-hold is the honest baseline to beat.** ETH 1.0689, RAY 1.0404,
  SOL 1.0261, equal-weight 1.0544. Any strategy must earn its fees over that.

So the design goal was not the highest practice score, but the best
**robust causal** score: a bot that wins practice by a small, real margin over
buy-and-hold and keeps its score near 1.00 even if the final window falls.

## The rules, exactly

Signals are computed per asset from the close ratio in BTC:

- `SMA-20` = sum of the last 20 closes ÷ 20 (needs 20 closes; hold before that).
- `z` = (close − SMA-20) × 10000 ÷ SMA-20, in basis points, integer floor division.
- 12-step return = (close[k] − close[k−12]) × 10000 ÷ close[k−12], in basis points.

The bot keeps a **shadow ledger** mirroring the engine exactly: BTC balance,
quantity per asset, latest close per asset, and pending orders. A fill is
applied when that asset's next line arrives, at that line's open. `try_buy`
rejects when the spend exceeds the BTC balance minus the spend of other buys
still waiting to fill; `try_sell` caps the quantity at the position minus
sells still waiting. Fee: `afterFee(x) = x × 9970 ÷ 10000`. This mirror is
what keeps the bot from ever issuing an order the replay rejects (0 rejected
decisions in grading).

State machine, checked in this order on every line:

1. **Update + fill** — apply this asset's pending fills at this line's open,
   update the latest close, update the equity peak.
2. **Guard** — if equity has fallen 200 bps from its peak and this line's
   asset is the core asset or holds an open satellite clip, sell 100% of it
   (core → no re-entry).
3. **Core exit** — on the core asset's line, if `z ≤ −80` bps, sell 100%,
   core cleared, no re-entry.
4. **Satellite sell** — if a clip is open on this (non-core) asset and
   `z ≥ +100` bps, sell 100% of that asset only.
5. **Satellite buy** — if this asset is not the core, no clip is open or
   pending on it, and `z ≤ −100` bps, buy 33% of holdings (one clip at a
   time per asset).
6. **Core entry** — once, on the RAY line (the last line of a step, so all
   three returns are known) at step ≥ 12: if the best 12-step return is
   ≥ +50 bps, buy 67% of holdings in that asset on its line at the next step.
   Never re-enters after an exit.

## Parameters

| Parameter | Value |
|---|---|
| Return lookback | 12 steps (3 h) |
| Core entry threshold | best return ≥ +50 bps |
| Core size | 67% of holdings |
| Core exit | z ≤ −80 bps vs SMA-20 |
| Equity guard | −200 bps from peak |
| Satellite buy | z ≤ −100 bps, 33% of holdings |
| Satellite sell | z ≥ +100 bps, 100% of the clip |

Chosen by a causal sweep over the practice window (verified against an exact
Python replica of the engine, byte-identical to the kit's grading of the hold
and momentum baselines). Neighbouring parameter values score within ~0.01,
so the bot is not balanced on a knife edge.

## Results — practice window (grade-local, kit CLI, `--driver process`)

Two independent runs, byte-identical action logs:

| | Run 1 | Run 2 |
|---|---|---|
| **Score** | **1.062246930039 BTC** | **1.062246930039 BTC** |
| Final BTC | 1.075404438059 | 1.075404438059 |
| Worst drawdown | 12,234 ppm (1.22%) | 12,234 ppm (1.22%) |
| Trades | 13 (ETH 1, SOL 0, RAY 12) | 13 |
| Rejected decisions | 0 of 864 | 0 of 864 |
| Fees paid | 0.016204626457 BTC | 0.016204626457 BTC |
| `action_log_sha256` | `67e169c89146a76208a1bdd888f94cf3a8f1c41b37b76d10cc166f20ee9da966` | identical |

For comparison on the same window: hold 1.0000 (0 trades, bar not met),
momentum baseline 0.6209, buy-and-hold ETH 1.0689 / RAY 1.0404 / SOL 1.0261,
equal-weight 1.0544, practice leaderboard #3 at 1.2769 and #50 at 1.1070.

## Robustness

- **Split-half stability:** first half of practice 0.9951, second half 1.0156
  (buy-and-hold ETH: 0.9789 in the first half — the exit/guard protects the
  downside while keeping the upside).
- **Fee stress:** at double fees (0.6% per trade) the score is still 1.0447.
- **Determinism:** no randomness anywhere; the two grading executions
  reproduce byte for byte, and both `grade-local` runs above produced the
  identical `action_log_sha256`.

## Honest expectation for the final

Practice rank for a ~1.06 score is roughly 150–250 — outside the 3 paid
places on the practice board. But practice places do not count: the final is
a new 72-hour window (11–14 Dec). The foresight-DP bots at the top of the
practice board cannot repeat a schedule fitted to different data, while this
bot's edge (early entry into the strongest trend, dip-buy clips, exits and a
guard) is causal and carries over. If the final window trends, it has a real
shot at the paid places; if it falls, the exits and guard should keep the
score near 1.00, above most of the field's blind buy-and-hold entries.
