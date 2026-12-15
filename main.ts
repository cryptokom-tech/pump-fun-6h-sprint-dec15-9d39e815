// Entrypoint for the Pump.fun 6H Paper Sprint (Dec 15) entry.
// The strategy lives in strategy.ts; this file only wires it to the harness.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
