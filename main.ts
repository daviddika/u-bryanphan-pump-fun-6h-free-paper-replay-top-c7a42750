// Entrypoint: the vendored shim owns the replay wire (hello, batches,
// fills, account and curve state); strategy.ts owns every trading call.
// Paper money only — this process never touches a real wallet or network.

import { runBot } from './vendor/makefun-bot.ts';
import { EnsembleBot } from './strategy.ts';

const bot = new EnsembleBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
