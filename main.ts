// Two Dollars, One Replay: Paper Bots, Thirty Minutes — Surge Breakout bot.
//
// Entrypoint the grader runs as `node /bot/main.ts` (Node 22.18+, TypeScript
// run as-is). The wire protocol — the hello message, one batch per slot, one
// reply of orders per batch echoing the batch seq — is owned by the vendored
// SDK shim (vendor/makefun-bot.ts, a byte-identical copy of the kit's
// sdk/ts/makefun-bot.ts); the trading logic lives in strategy.ts.
//
// The bot trades 10 SOL of paper money on the pump.fun bonding-curve replay:
// it buys range breakouts confirmed by a volume surge, sizes each position at
// 0.12 SOL with one 0.08 SOL pyramid add, and exits fast on a take-profit, a
// stop, a trailing stop, fading flow, a big sell, or a short time limit, so the
// capital rotates across many coins and clears the 20-coin guardrail.
//
// Determinism: pure function of the hello and batch messages — no clock, no
// randomness, no I/O. The two graded executions produce byte-identical logs.
// Diagnostics go to stderr only; stdout carries replies and nothing else.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const bot = createStrategy();

await runBot({
  onBatch: bot.onBatch,
  onDone(state, done) {
    // Final report on stderr: cash, open positions, and the account the
    // harness closes. The replay flattens whatever is left at done.
    const cashSol = Number(state.account.cash_lamports) / 1e9;
    const open = state.account.positions.length;
    console.error(
      `[surge-breakout] done seq=${done.seq} cash=${cashSol.toFixed(6)} SOL open_positions=${open}`,
    );
  },
});

// Run it locally against the kit's dev window:
//   node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
// Grade-local runs the bot twice on the dev replay and prints the net PnL,
// the guardrails, and the result_sha256 the server will record. See
// STRATEGY.md for the full description of the entry signal and the exits.
