# Surge Breakout — strategy

Paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`, 10 SOL paper capital, max 5 open positions, max order
1% of a curve's real SOL reserve, max 16 orders per batch, 2-slot latency).

## Entry: range breakout + volume surge

A curve becomes a buy when all of these hold on a batch:

- **Mature, not fresh**: at least 120 slots since its CreateEvent (launch
  dumps are over, but the coin is still early — the momentum pilot waits 500).
- **Liquid, not huge**: real SOL reserve between 2 and 60 SOL.
- **Breakout**: the latest price clears the high of the last 120 slots
  (excluding the last 5 slots) by at least 1.5%.
- **Volume surge**: SOL traded in the last 60 slots is at least 1.8x the SOL
  traded in the 60 slots before that.
- **Broad buying**: at least 3 distinct buyers in the recent window, and no
  single buyer over 60% of its buy SOL (not one wallet painting the tape).

Size: 0.12 SOL first buy, one 0.08 SOL pyramid add if the price steps 4%
above the last buy's decision price while the position is not underwater.
At most 2 entries per coin, 200-slot cooldown after an exit, at most 4
breakout positions open at once (the 5th slot is kept for probes).

## Exits: get out fast

A position is sold whole on the first of:

- take-profit at +30% of cost value,
- stop-loss at −8% of cost value,
- trailing stop of 10% once the position is up 10%,
- net flow under −1 SOL over the last 30 slots (buyers leaving),
- any single recorded sell of 2 SOL or more,
- 400 slots held.

Liquidation value is the bonding-curve sell value minus the 1.25% curve fee
and one tx fee, exactly as the harness prices it.

## Guardrail pacing

The run must close round trips of at least 0.01 SOL on at least 20 coins.
Fast rotation usually clears that on its own; if closed coins or fills lag
the slot-paced target (30 coins / 70 fills over the 6-hour final window),
the bot opens a 0.02 SOL probe on a liquid traded curve and sells it as soon
as the buy lands.

## Determinism

Pure function of the hello message and the batch stream: no clock, no
randomness, no I/O, iteration only over insertion-ordered maps. The two
graded executions produce byte-identical action logs.

## Dev-window results (grade-local, process driver, Node 24 vs server Node 22)

| version | change | net PnL | round trips | win rate |
| --- | --- | --- | --- | --- |
| v1 | 0.30 SOL stake, TP 15% / SL 10%, hold 900 | −2.03 SOL | 194 | 19.1% |
| v2 | 0.12 SOL, TP 30% / SL 8%, hold 400, tighter entry | −0.64 SOL | 161 | 18.6% |
| v3 | even tighter entry, TP 40%, hold 600 | −0.80 SOL | 115 | 13.9% |
| v4 | confirmed breakout (15-slot hold) | −0.77 SOL | 217 | 17.1% |
| v5 | no fixed take-profit, trailing stop only | −0.85 SOL | 161 | 16.8% |
| v6 | partial take-profit (half at +15%) | −0.72 SOL | 161 | 18.0% |
| v7 (shipped) | v2 + real-SOL band 5–40 | −0.65 SOL | 145 | 17.2% |

For calibration, the kit's own pilots on the same dev window: momentum
−9.48 SOL (guardrails failed), reversion −4.49 SOL (guardrails failed),
sniper −0.49 SOL (guardrails met). The dev window punishes every approach —
most coins bleed — so the shipped settings are the best of the tried
variants, not a claim of a positive edge: the final window is a fresh 6-hour
sample, and the prize needs net PnL above 0 there.
