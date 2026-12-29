/**
 * Row geometry for the settings panel (src/ui/settings-panel.ts), split into a Phaser-free module
 * so tests and e2e specs can import exact row y-coordinates instead of hardcoding a layout
 * snapshot that silently rots whenever a row is added or removed (settings-panel.ts itself
 * imports Phaser at module scope, which crashes outside a browser/canvas context).
 *
 * The panel is a short main menu plus one sub-panel per section (Game / Audio / Accessibility /
 * Cosmetics / AI / Advanced). The previous single 14-row list was the whole settings surface at once —
 * audio sliders, accessibility toggles, a language switch and a COPY TEST LOG button stacked
 * together — which read as a debug screen and left no room for the panel to grow.
 */
import { settings } from '../internal/platform/settings';
import { controlH } from './tokens';
import { view } from './viewport';

/** Vertical centre of the current world — same value menu-layout's `cy()` returns. Computed from
 * viewport.ts directly rather than imported from menu-layout, which pulls in Phaser at module
 * scope: this module has to stay loadable from Node (unit tests and the cross-browser spec both
 * import these row formulas instead of re-deriving them by hand, which is how they last drifted). */
function cy(): number {
  return view().h / 2;
}

/** Vertical pitch between settings rows. */
export const ROW_PITCH = 17;

/** Row order in the main settings panel. Keep in sync with settings-panel.ts's showMain. */
export enum SettingsRow {
  Mute = 0,
  /** Table theme / card back / avatar — fun, not configuration, so it sits at the top of the list. */
  Cosmetics = 1,
  Game = 2,
  Audio = 3,
  Access = 4,
  Ai = 5,
  Advanced = 6,
  Close = 7,
}

/** Rows in the AI sub-panel (local/AI play only — no effect on an online match). */
export enum AiRow {
  Difficulty = 0,
  Speed = 1,
  Explain = 2,
  Back = 3,
}

/** Rows in the Game sub-panel. */
export enum GameRow {
  HelperMode = 0,
  Lang = 1,
  /** Turn length for a custom local Blitz match. Lives here, not on the setup screen: at four
   * seats that panel has one free row, and it is spent on the difficulty itself. */
  BlitzTurn = 2,
  /** Commit play: no undo/redo/reset while building a turn. */
  CommitPlay = 3,
  Back = 4,
}

/** Rows in the Audio sub-panel. */
export enum AudioRow {
  Sfx = 0,
  Music = 1,
  MusicEnabled = 2,
  MusicContext = 3,
  TimerTick = 4,
  Back = 5,
}

/** Rows in the Accessibility sub-panel. */
export enum AccessRow {
  Motion = 0,
  BatterySaver = 1,
  LargeText = 2,
  Haptics = 3,
  Back = 4,
}

/** Rows in the Advanced sub-panel — testing/debug affordances, off the player's main path. */
export enum AdvancedRow {
  Export = 0,
  ResetData = 1,
  Version = 2,
  Back = 3,
}

/** First row's offset from a panel's own top edge — leaves room for the panel title. */
const FIRST_ROW_OFFSET = 22;
/** Slack under the last row so the frame doesn't crop it. */
const BOTTOM_PAD = 10;

/** Height of a panel holding `rows` rows. */
export function panelHForRows(rows: number): number {
  return FIRST_ROW_OFFSET + rows * ROW_PITCH + BOTTOM_PAD;
}

/** Offset of row `index` from its panel's own top edge — every panel lays rows out with this
 * exact call, so a panel and the y-coordinates tests click can never drift apart. */
export function rowOffset(index: number): number {
  return FIRST_ROW_OFFSET + index * ROW_PITCH;
}

/** Top edge of a panel holding `rows` rows — same formula buildOverlay uses (`cy() - h / 2`). */
export function panelTopForRows(rows: number): number {
  return cy() - panelHForRows(rows) / 2;
}

/** y of row `index` in a panel holding `rows` rows. */
export function subRowY(rows: number, index: number): number {
  return panelTopForRows(rows) + rowOffset(index);
}

/** Number of rows in each panel, for the sub-panel row helpers below. */
export const MAIN_ROWS = SettingsRow.Close + 1;
export const GAME_ROWS = GameRow.Back + 1;
export const AUDIO_ROWS = AudioRow.Back + 1;
export const ACCESS_ROWS = AccessRow.Back + 1;
export const AI_ROWS = AiRow.Back + 1;
export const ADVANCED_ROWS = AdvancedRow.Back + 1;

/** Main settings panel height — see settings-panel.ts's showMain `h`. */
export const SETTINGS_PANEL_H = panelHForRows(MAIN_ROWS);

/** Top edge of the main settings panel. */
export function settingsPanelTop(): number {
  return panelTopForRows(MAIN_ROWS);
}

/** y of a main-panel row (see SettingsRow). */
export function settingsRowY(row: SettingsRow): number {
  return subRowY(MAIN_ROWS, row);
}

/** y of a Game sub-panel row. */
export function gameRowY(row: GameRow): number {
  return subRowY(GAME_ROWS, row);
}

/** y of an Audio sub-panel row. */
export function audioRowY(row: AudioRow): number {
  return subRowY(AUDIO_ROWS, row);
}

/** y of an AI sub-panel row. */
export function aiRowY(row: AiRow): number {
  return subRowY(AI_ROWS, row);
}

/** y of an Advanced sub-panel row. */
export function advancedRowY(row: AdvancedRow): number {
  return subRowY(ADVANCED_ROWS, row);
}

/** Vertical pitch between rows in the cosmetics sub-panel (table theme / card back / avatar). */
export const COSMETICS_ROW_PITCH = 30;

/** Cosmetics sub-panel height — see settings-panel.ts's showCosmetics `h`. */
export function cosmeticsPanelH(): number {
  return Math.round(150 * settings.fontScale());
}

/** Top edge of the cosmetics sub-panel. */
export function cosmeticsPanelTop(): number {
  return cy() - cosmeticsPanelH() / 2;
}

/** Cosmetics row offset from that sub-panel's own top edge — showCosmetics() uses this directly,
 * same single-formula rule as rowOffset. */
export function cosmeticsRowOffset(index: number): number {
  return 32 + index * COSMETICS_ROW_PITCH;
}

/** y of cosmetics sub-panel row `index` (0 = table theme, 1 = card back, 2 = avatar). */
export function cosmeticsRowY(index: number): number {
  return cosmeticsPanelTop() + cosmeticsRowOffset(index);
}

/**
 * Rules panel geometry (src/ui/rules-panel.ts). Same rule as the settings rows above: the panel
 * and the e2e clicks read these formulas instead of each hardcoding a layout snapshot. The
 * content area is a fixed box (scaled with large text) that scrolls when the copy is taller —
 * that is what keeps `top` derivable from Node, where measuring rendered text is impossible.
 */
const RULES_TITLE_H = 22;
const RULES_CONTENT_H = 140;

/** Horizontal offset of each rules tab from the panel centre (BASICS left, CONTROLS right). */
export const RULES_TAB_DX = 46;

/** Topic pills inside the full-rules drill-down view, spaced 58 units apart (>= 34 touch floor). */
export const RULES_TOPICS = ['melds', 'mexe', 'turn', 'speed'] as const;
export type RulesTopic = (typeof RULES_TOPICS)[number];
export const RULES_TOPIC_W = 54;
export const RULES_TOPIC_DX = [-87, -29, 29, 87] as const;

/** Button height in the rules panel — a real 24-unit tap target on a coarse pointer. */
export function rulesBtnH(): number {
  return controlH('compact', view().touch);
}

/** Rules panel box; `hasSecondary` is the extra footer button (full-rules drill-down / back). */
export function rulesBox(hasSecondary: boolean): {
  h: number; top: number; tabY: number; contentTop: number; contentAreaH: number;
  topicY: number; topicContentTop: number; topicAreaH: number;
  secondaryY: number; closeY: number;
} {
  const btnH = rulesBtnH();
  const tabsH = btnH + 6;
  const topicBarH = btnH + 6;
  const footerH = btnH + 10 + (hasSecondary ? btnH + 4 : 0);
  const h = Math.round(Math.min(
    view().h - 16,
    RULES_TITLE_H + tabsH + RULES_CONTENT_H * settings.fontScale() + footerH,
  ));
  const top = cy() - h / 2;
  const contentTop = top + RULES_TITLE_H + tabsH;
  const contentAreaH = h - RULES_TITLE_H - tabsH - footerH;
  return {
    h,
    top,
    tabY: top + RULES_TITLE_H + tabsH / 2 - 3,
    contentTop,
    contentAreaH,
    topicY: contentTop + btnH / 2 + 1,
    topicContentTop: contentTop + topicBarH,
    topicAreaH: contentAreaH - topicBarH,
    secondaryY: top + h - footerH + btnH / 2 + 2,
    closeY: top + h - btnH / 2 - 6,
  };
}
