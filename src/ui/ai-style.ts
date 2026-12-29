import type { Personality } from '../ai/ai';
import type { AiSpeed } from '../internal/platform/persistence';

export type EmoteKey = 'excited' | 'thinking' | 'annoyed' | 'happy' | 'sleepy' | 'confident';

/**
 * Per-personality presentation constants — pace and emotes (see i18n `ai.line.*`).
 * Data only; no gameplay or search branching lives here (ARCH-015).
 * `thinkMs` is a base for GameScene's turn delay (presentation-only, capped, skipped under
 * reducedMotion/headless — see GameScene.aiThinkDelay).
 */
export const PERSONALITY_STYLE: Record<
  Personality,
  { thinkMs: number; emoteBig: EmoteKey; emoteSmall: EmoteKey; emoteDraw: EmoteKey; thinkEmote: EmoteKey }
> = {
  // AI-02: `thinkEmote` is the pre-move "considering the table" tell (GameScene.onTurnStart),
  // distinct per personality instead of one generic pause.
  cida: { thinkMs: 900, emoteBig: 'happy', emoteSmall: 'thinking', emoteDraw: 'thinking', thinkEmote: 'thinking' },
  juninho: { thinkMs: 250, emoteBig: 'confident', emoteSmall: 'excited', emoteDraw: 'annoyed', thinkEmote: 'excited' },
  bia: { thinkMs: 600, emoteBig: 'happy', emoteSmall: 'excited', emoteDraw: 'thinking', thinkEmote: 'confident' },
  ze: { thinkMs: 700, emoteBig: 'confident', emoteSmall: 'happy', emoteDraw: 'sleepy', thinkEmote: 'sleepy' },
};

/** Presentation-only multiplier on an AI's pre-move "thinking" pause. Never touches the search
 * budget: a faster pace shows the same decision sooner, it does not make the AI weaker. */
export const AI_SPEED_SCALE: Record<AiSpeed, number> = { instant: 0, fast: 0.5, normal: 1, slow: 1.8 };

export const AI_LINEUP: readonly { name: string; personality: Personality }[] = [
  { name: 'Dona Cida', personality: 'cida' },
  { name: 'Juninho', personality: 'juninho' },
  { name: 'Bia', personality: 'bia' },
  { name: 'Seu Zé', personality: 'ze' },
];
