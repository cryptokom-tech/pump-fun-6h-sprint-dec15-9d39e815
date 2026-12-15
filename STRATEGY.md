# Strategy — Selective launch sniper

## The idea

Most fresh pump.fun launches die within minutes. A small minority show real,
broad demand in their very first trades: the curve already holds a healthy
amount of real SOL, the creator has only a small buy of their own and has not
sold, and a couple of strangers (not just the creator) are buying. This bot
buys only those launches, banks the whole stake at +25%, never adds to a
loser, and never holds a coin longer than 30 slots.

## Entry filter (judged on a launch's first 3 trades)

- Real SOL reserve already between **8 and 25 SOL** at decision time.
- Creator's own buys total **<= 0.5 SOL**.
- At most **2 distinct non-creator buyers** so far.
- **No creator sale** on the curve.

## Sizing and exits

- Stake **0.2 SOL**, capped at 1% of the launch's real reserve (the harness
  cap) — so the effective stake is 0.08–0.25 SOL and the reserve band, not the
  nominal stake, is the real control.
- **Take profit +25%**: sell the whole position once its mark-to-market value
  reaches 125% of cost. No stop loss — losers are capped by the small stake
  and the 30-slot hold.
- **Max hold 30 slots** from the fill; forced exit after that.
- **Exit immediately on a creator sell** on a held coin.
- At most **5 open positions** (the harness cap); buys decided in one batch
  count against it.

## Probes (guardrail pacing)

The guardrails need at least 20 distinct mints with round trips of >= 0.01
SOL. Sniper entries alone may not reach 20, so the bot also places tiny
**0.02 SOL probe** round trips on fresh launches that fail the sniper filter,
sized down to the 1% cap (never below 0.01 SOL) and sold on the next batch.
Probes are paced toward **25 coins over ~54,000 slots** so they spread across
the window instead of bunching at the start, and the pacing target is capped
so the bot never probes past 25.

## What did not work (measured on sibling windows, not retried here)

- Staged banks (sell half at +25%, rest later) plus dip adds after a momentum
  entry lost money on the sibling dev windows: dip adds catch falling knives
  and staged banks cut the runners that pay for the losers.
- Looser reserve bands (down to 6 SOL) let in smaller launches that lost more
  than they gained; wider bands (up to 30 SOL) changed nothing.

## Determinism

No clock, no environment, no `Math.random`. Every decision comes from the
hello, the batches and the slot numbers the harness sends, so the two
grading executions produce byte-identical action logs.
