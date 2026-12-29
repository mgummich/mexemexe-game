/**
 * Local-only cosmetics catalog: table theme, card back, avatar. Plain data — no
 * classes/factories. Persistence lives in core/persistence.ts; UI in ui/cosmetics-panel.ts.
 */

import {
  AVATAR_IDS,
  CARD_BACK_IDS,
  DEFAULT_AVATAR,
  DEFAULT_CARD_BACK,
  DEFAULT_TABLE_THEME,
  TABLE_THEME_IDS,
} from '../internal/platform/persistence';

export { DEFAULT_AVATAR, DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME };

export interface CosmeticOption {
  id: string;
  /** Phaser texture key this option renders (matches assets/manifest.ts keys). */
  textureKey: string;
  /** i18n key for the display name. */
  labelKey: string;
}

export const TABLE_THEMES: CosmeticOption[] = TABLE_THEME_IDS.map((id) => ({
  id,
  textureKey: `bg-${id}`,
  labelKey: `cosmetics.table.${id}`,
}));

export const CARD_BACKS: CosmeticOption[] = CARD_BACK_IDS.map((id, i) => ({
  id,
  textureKey: `card-${id}`,
  labelKey: `cosmetics.back.${i}`,
}));

export const AVATARS: CosmeticOption[] = AVATAR_IDS.map((id) => ({
  id,
  textureKey: `avatar-${id}`,
  labelKey: `cosmetics.avatar.${id}`,
}));

/** Unknown/removed ids (stale save, deleted catalog entry) fall back to `fallback` instead of crashing. */
export function resolveCosmeticId(list: readonly CosmeticOption[], id: string, fallback: string): string {
  return list.some((o) => o.id === id) ? id : fallback;
}

function findOption(list: readonly CosmeticOption[], id: string, fallback: string): CosmeticOption {
  return list.find((o) => o.id === id) ?? list.find((o) => o.id === fallback)!;
}

/**
 * Texture key for a selected cosmetic id, degrading to the default option's texture when the
 * chosen option's real art failed to load (present in `missingAssets`, e.g. an asset the
 * generator hasn't shipped yet). Never returns a blank/broken key.
 */
export function cosmeticTextureKey(
  list: readonly CosmeticOption[],
  id: string,
  defaultId: string,
  missingAssets: readonly string[],
): string {
  const chosen = findOption(list, resolveCosmeticId(list, id, defaultId), defaultId);
  if (!missingAssets.includes(chosen.textureKey)) return chosen.textureKey;
  const fallback = findOption(list, defaultId, defaultId);
  return fallback.textureKey;
}
