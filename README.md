# mf-pumpfun-paper-bot

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/AuruumAshcroft/mf-pumpfun-paper-bot/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/AuruumAshcroft/mf-pumpfun-paper-bot/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A paper-trading bot for pump.fun memecoins (simulated SOL only — no real money). It speaks the agent-fun/replay/v2 protocol and runs one rule: watch each fresh coin for up to 300 slots and buy only once its price has retraced to at most 1.10x its creation price (stake = min(size cap, 0.05 SOL), never below 0.01 SOL), then exit at +25% take profit, -20% stop loss, or after 100 slots, whichever comes first. Buying the creation batch means buying the top of the first pump, so the bot waits for the retrace instead and frees each position slot fast to keep cycling through fresh coins.

Graded live on the kit's dev window with grade-local: -0.036 SOL over 227 round trips (win rate 19%, max drawdown 0.8%, guardrails met) — roughly breakeven. The creation-batch versions of the same bot lost -0.22 to -3.81 SOL on the same data, so the retrace entry is the one that survives measurement.

## Run it

```sh
node main.ts
```

The harness drives it over stdin/stdout: `hello`, then one `batch` per slot window, then `done`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zz6qxhzd&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
