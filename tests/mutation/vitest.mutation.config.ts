/// <reference types="vitest/config" />
import { defineConfig } from 'vite';

/**
 * The test set mutation testing runs against (`npm run test:mutation`).
 *
 * Not the whole suite on purpose. Stryker re-runs these tests once per mutant, so the only tests
 * worth including are the ones that can *observe* a mutated gameplay module: the rules, the draft
 * editor, the action layer, the replay reader and the generative properties. Suites that scan the
 * source tree or drive a socket cost minutes per run and can never kill a mutant in
 * `src/rules/rules.ts`.
 *
 * Coverage is off here — Stryker measures which tests touch which mutant itself.
 */
export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify('mutation') },
  test: {
    include: [
      'src/rules/rules.test.ts',
      'src/game-state/actions.test.ts',
      'src/mexe-mode/draft.test.ts',
      'src/game-state/match.test.ts',
      'src/ai/ai.test.ts',
      'src/net/*.test.ts',
      'tests/integration/replay.test.ts',
      'tests/integration/probes.test.ts',
      'tests/integration/property/*.test.ts',
    ],
    environment: 'node',
    // Tells `expectWithinMs` (tests/helpers/timing.ts) to stand down. Wall-clock budgets measure
    // the machine, and six concurrent sandboxes make them fail for lack of CPU — which Stryker
    // reads as a killed mutant and silently inflates the score. See that file for the evidence.
    env: { MEXE_MUTATION: '1' },
  },
});
