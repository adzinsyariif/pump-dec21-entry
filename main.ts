// Pump.fun 6H Paper Sprint entry: late-stage flow follower (see strategy.ts).
// Run by the grader as `node /bot/main.ts`; the protocol shim is vendored in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
