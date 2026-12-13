# u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/daviddika/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/daviddika/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A risk-managed ensemble paper-trading bot for the Pump.fun 6h Free Paper Replay on make.fun. It trades 10 SOL of paper money only, splits risk across three small sleeves, and would rather finish near cash than chase a vertical curve into a dump.

## How it trades

The harness sends a `hello`, then one `batch` of chain events per slot; the bot answers each batch with its `orders`. The vendored shim in `vendor/makefun-bot.ts` owns that wire and keeps account, positions and curve reserves current; `strategy.ts` holds every trading decision.

Three sleeves share one set of rug filters — no coin whose creator has sold, whose creator bought more than 2.5 SOL of their own launch, or where lifetime sell volume already rivals buy volume:

- **Reserve climb** (the main risk): a coin whose real SOL reserve has reached 40–85 SOL with at least 5 distinct non-creator buyers gets a 0.5 SOL ticket, capped by the harness order limit. Exits: take profit at +15%, stop at −20%, a 600-slot time limit that stretches while the position is up 25% or more, and an immediate exit if the creator sells or one sell eats 30% of the reserve.
- **Crowd momentum** (small, selective): 40–1,200 slots old, 45+ distinct buyers, 70+ trades, sells at most a quarter of buys by count, at least 8 SOL of real reserves, price 1.15–2.2 times creation, and 1.5 SOL of fresh buys from 12+ wallets in the last 120 slots. Tickets are 0.05 SOL, or 0.08 when every signal is loud. Exits: +35% take profit, −18% stop, a trailing stop armed at +50%, stale and maximum-hold limits.
- **Sweep** (breadth for the 20-coin minimum bar): young coins (40 slots or less) with 3+ SOL of reserves, 5+ buyers and buy volume at least 1.5 times sell volume get one 0.02 SOL ticket with a fast +12% / −18% / 15-slot exit, capped at 25 trips and 3 open at once.

A probe backstop watches the pace toward 20 round-tripped coins; if the bot falls behind the clock it buys a minimum ticket in the most-traded liquid coin and sells it as soon as the buy lands. Global guards cap open positions at 8 and total cost exposure at 6 SOL, halve new risk when paper equity slips under 9.7 SOL, and stop opening real trades under 9.4 SOL. No coin is ever re-entered after an exit, and no order is split, so fees stay minimal.

## Determinism

No clock, no randomness, no network, no environment reads: orders are a pure function of the hello, batch and fills stream, so two runs over the same replay produce byte-identical action logs.

## Run it

```sh
node main.ts
```

It reads the replay protocol from stdin and writes one reply line per batch to stdout, as the harness expects.

## License

MIT — see [LICENSE](LICENSE).
