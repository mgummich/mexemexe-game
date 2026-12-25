import Phaser from 'phaser';
import type { Personality } from '../ai/ai';
import { AI_SPEED_SCALE, PERSONALITY_STYLE, type EmoteKey } from '../ui/ai-style';
import { helperFlags } from '../ui/helpers';
import { playSfx } from '../audio/sfx';
import { setMusicContext } from '../audio/music';
import { CARD_H, CARD_W } from '../assets/manifest';
import { rankLabel, SUIT_CHAR } from '../assets/fallbacks';
import { settings } from '../core/settings';
import { bus } from '../core/events';
import { onAppHidden, onAppVisible } from '../core/lifecycle';
import { isOffline } from '../core/pwa';
import { haptic } from '../core/haptics';
import { playlog } from '../core/playlog';
import type { ActionOutcome, GameAction } from '../game-state/actions';
import { LocalMatch } from '../game-state/match';
import { buildShowcaseState } from '../demo/showcase';
import { isComeback, matchIntensity, threatOf } from '../core/intensity';
import { doneChecklist, formatChecklist, objectiveKey, objectivePhase } from '../core/objective';
import { lastMoveKey, playerStats, summarizeMoveKey } from '../core/results-summary';
import { AVATARS, CARD_BACKS, cosmeticTextureKey, DEFAULT_AVATAR, DEFAULT_CARD_BACK, DEFAULT_TABLE_THEME, TABLE_THEMES } from '../cosmetics';
import { plural, t } from '../localization/i18n';
import { DraftEditor } from '../mexe-mode/draft';
import type { ConnStatus, NetClient } from '../net/client';
import {
  assistStateFor, BLITZ_PRESETS, enterLastBreath, heatLevel, NEW_TEMPO, NO_ASSISTS, NO_RHYTHM,
  noteTempoTurn, noteTurnTaken, noteTurnUsed, spendClock, startTurn, TEMPO_DEFAULTS, TEMPO_HEAT,
  TEMPO_START_CLOCK_MS, TEMPO_WARN_MS, tempoCost, usePanic, useTempo,
  type AssistState, type Assists, type Rhythm, type TempoAbility, type TempoState, type TurnClock,
} from '../game-state/timing';
import { isTimeAttack, type ErrorMsg, type GameOverMsg, type GameView, type SubmitTurnMeld } from '../net/protocol';
import { OnlineSession } from '../net/online-session';
import { createRng } from '../rules/rng';
import { analyzeMeld, createNewGame, sortMeldCards } from '../rules/rules';
import type { Card, GameState, JokerAssignment, Meld, MeldReason, ReasonCode, RulesConfig } from '../rules/types';
import {
  clampScroll,
  editorZones,
  hitTestMeldListRow,
  meldListContentHeight,
  meldListRows,
  meldListRowY,
  MELD_LIST_ROW_H,
  type MeldListRow,
} from '../table/editor-layout';
import { computeMeldLayout, type MeldLayoutInput } from '../table/layout';
import { computeSnapTargets, meldStatus, snapTargetFor, STATUS_COLOR, type SnapStatus, type SnapTarget } from '../table/snap';
import { invalidMeldDetail, type InvalidDetail } from '../table/invalid-detail';
import {
  bestHandMeldContaining,
  classifyHandGesture,
  handOverflowCounts,
  sortHandByMelds,
  unambiguousTableTarget,
} from '../table/hand-melds';
import { resolveCardTapDestination } from '../table/tap-destination';
import { meldSplitIndices, pinchZoomStep, ZOOM_FLOORS, zoomStepIn, zoomStepOut } from '../table/zoom';
import { buildTutorialState, tutorialOpponentAction } from '../tutorial/fixture';
import { TutorialDirector, type TutorialAction } from '../tutorial/director';
import { FEEL, feelMs, moveWeight, WEIGHT_BAND, type FeelBand } from '../ui/feel';
import { openPauseMenu } from '../ui/pause-menu';
import { gameRegions, wideReason, type GameRegions } from '../ui/regions';
import { openRulesPanel } from '../ui/rules-panel';
import { view } from '../ui/viewport';
import { coverBackground } from '../ui/menu-layout';
import { ACTION, CHROME_GOLD, CHROME_GOLD_TEXT, fitTextScale, FOCUS, STATE_FILL, SURFACE, TEXT } from '../ui/tokens';
import { onlineTurnBudgetMs, turnClockReadout } from '../ui/turn-clock';
import { fontStyle, gotoScene, label, PixelButton } from '../ui/widgets';
import { debugApi, urlSeed } from '../verification/debug-api';
import { matchDebugSurface } from '../verification/online-debug';

/** Pointer kind for the play log: the viewport profile is presentation's to read, not the log's
 * (the log module is platform-free). */
const pointerKind = (): 'coarse' | 'fine' => (view().touch ? 'coarse' : 'fine');

/**
 * The corner dot marking a card an opponent just touched. Board content, not chrome: it lives in
 * the amber band *between* `STATUS_COLOR.incomplete` gold and `illegal` red on purpose, so
 * "recently moved" can never be read as either verdict, and it must not follow a chrome token
 * that a later art pass re-points. See the call site's note in renderTable.
 */
const RECENT_TOUCH_MARK = 0xf0a030;

/** A mask's fill is coverage, not colour: fully opaque white means "this area shows". Never rendered. */
const MASK_FILL = 0xffffff;

type SortMode = 'suit' | 'rank' | 'melds';

function nextSortMode(current: SortMode): SortMode {
  return current === 'suit' ? 'rank' : current === 'rank' ? 'melds' : 'suit';
}

function sortGlyph(mode: SortMode): string {
  return mode === 'suit' ? '⇅' : mode === 'rank' ? '123' : '★';
}


export interface GameSceneConfig {
  seed: number;
  players: { name: string; isAi: boolean; personality?: Personality }[];
  /** Interactive teach-by-doing tutorial: hand-crafted fixture + step overlay instead of a real deal. */
  tutorial?: boolean;
  /** Present only for an online match — server drives state, this scene never computes it locally. */
  online?: { client: NetClient; view: GameView; seat: number; code: string };
}

/** Config used to (re)launch GameScene in tutorial mode — shared by TutorialScene and the in-scene REPLAY button. */
export function buildTutorialLaunchConfig(): GameSceneConfig {
  return {
    seed: 0,
    players: [
      { name: t('menu.you'), isAi: false },
      { name: 'Dona Cida', isAi: true, personality: 'cida' },
    ],
    tutorial: true,
  };
}

const MELD_PAD = 4;
const CONFIRM_GUARD_MS = 250;
/** Bound on how long onlinePending may lock input: a healthy FEITO/COMPRAR round trip is well
 * under this. If neither state_sync nor proposal_rejected arrives in time (dropped/ignored
 * proposal, no socket close), the lock releases itself and a resync is requested. */
const ONLINE_PENDING_TIMEOUT_MS = 10000;
/** Last seconds of an online turn, where the clock escalates from warning to critical. */
/** How long an opponent stays quiet after reacting — see `lastEmoteBySeat`. */
const EMOTE_COOLDOWN_MS = 2500;

/** What one `DraftEditor.analyze()` pass returns — the single legality read a render frame makes. */
type DraftAnalysis = ReturnType<DraftEditor['analyze']>;
/**
 * Ceiling on how many cards move at once. A packed table can hold 80+, and animating all of them
 * both costs frames and tells the player nothing they can follow — past a couple of dozen it is
 * noise. The rest are simply placed, which is where they were going anyway.
 */
const MAX_ANIMATED_CARDS = 24;
/**
 * Narrowest a hand may fan before it scrolls instead. At this spacing the rank and suit corner of
 * every card is still visible, which is the only part that has to be readable to pick one.
 */
const MIN_HAND_GAP = 9;
/** Band at the top and bottom of a zoomed table where holding a dragged card scrolls it. */
const EDGE_PAN_ZONE = 24;
/** Fastest edge-pan step per drag event, in world units. */
const EDGE_PAN_MAX_STEP = 4;
/** How far a dragged card rides above a finger, so the thumb never covers it or its target. */
const FINGER_LIFT_TOUCH = 18;
/** Degrees of lean per world-unit of drag velocity, and the hard cap on it. Readability first. */
const DRAG_TILT_PER_UNIT = 0.5;
const DRAG_TILT_MAX = 6;
/** Squared distance below which a card is considered not to have travelled (repacking jitter). */
const MIN_TRAVEL_SQ = 4;
/** Gap between consecutive cards in the opening deal. Keeps a full 4-player deal under ~2s. */
const DEAL_STAGGER_MS = 22;
/** Quiet for this long on your own turn and the game offers a hint. See `armHesitationHint`. */
const HESITATION_MS = 18_000;
/** MEXE-14/RECOVERY-09: a draft this many edits deep arms Reset instead of firing it immediately —
 * below this, undo/reset are interchangeable enough that a confirm step would only be friction. */
const RESET_CONFIRM_EDITS = 4;
/** How long a confirm-armed Reset stays armed before it quietly disarms again. */
const RESET_ARM_MS = 3000;


/** What each joker in a resolved meld is standing in for, keyed by card id, for the hint badge. */
function jokerLabelsOf(assignments: readonly JokerAssignment[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of assignments) out.set(a.cardId, a.suit ? `${SUIT_CHAR[a.suit]}${rankLabel(a.rank)}` : rankLabel(a.rank));
  return out;
}

/**
 * The same labels resolved from a meld on the table. `resolvable` is the caller's own judgement
 * that this meld is worth asking about (an illegal meld has no role to show); analyzeMeld stays
 * the only thing that ever decides what a joker is standing in for.
 */
function jokerLabelsForMeld(meld: Meld, resolvable: boolean): Map<string, string> {
  if (!resolvable || !meld.cards.some((c) => c.isJoker)) return new Map();
  const analysis = analyzeMeld(meld.cards);
  return analysis.valid ? jokerLabelsOf(analysis.assignments) : new Map();
}

interface MeldZone {
  meldId: string;
  rect: Phaser.Geom.Rectangle;
}

/**
 * One stop in the select-then-place ring. With nothing selected the ring holds every playable
 * card; with a card selected it holds every destination. Drives both the keyboard path (arrows +
 * Enter) and the touch path (the same rects become tappable drop zones), so neither needs a
 * separate model of "where can this card go".
 */
interface FocusTarget {
  kind: 'card' | 'meld' | 'new' | 'hand';
  id?: string;
  rect: Phaser.Geom.Rectangle;
}

/**
 * Everything the screen remembers *within one match*: the selection and focus ring, the portrait
 * editor's open/scroll state, the zoom/pan view, the one-shot announce latches, and the flags that
 * gate input while something is being presented.
 *
 * It exists so that a new match is `new MatchViewState()` rather than a list of ~30 fields somebody
 * has to remember to extend (ARCH-018). A field added here is fresh for the next match by
 * construction; a field added to `GameScene` itself is, by that same construction, a deliberate
 * statement that it survives a match — today only the hand-sort preference and the Phaser objects
 * and timers the scene tears down explicitly in `shutdown`.
 *
 * Shipped bugs from getting the old checklist wrong include a dead board on every second match
 * (`sceneGone`) and silent last-card/threat moments (the announce latches, never cleared at all).
 */
class MatchViewState {
  /** Set on shutdown so an in-flight sliced AI decision never acts on a dead scene. */
  sceneGone = false;
  /** Which zone the ghost preview currently reflects: undefined = none, '' = empty table area, else a meldId. Lets hover redraw only on actual change, never per pointer-move. */
  hoverKey: string | undefined = undefined;
  // FEITO accidental-confirm guard
  validSince: number | null = null;
  lastValidOk = false;
  /** MEXE-14/RECOVERY-09: the `time.now` a Reset tap armed a confirm until, or 0 when unarmed. */
  resetArmedUntil = 0;
  pauseOpen = false;
  /** D12: close() handle for the currently open pause overlay, so relayout() can rebuild it
   * centred on the new world instead of leaving it stranded over a relaid-out board. */
  pauseMenuClose: (() => void) | null = null;
  tutorialCompletedRecorded = false;
  /** Set in onOnlineTurnTimeout when a timeout is about to push a seat to missedTurnLimit, so the
   * room_closed that follows can show the specific "match ended" copy instead of the generic one. */
  pendingMissedLimitClose = false;
  /** Last whole second already ticked, so the warning cue fires once per second, not per frame. */
  lastTickSecond = -1;
  /** Last status seen by onOnlineStatusChange — only used to detect the reconnecting -> open
   * edge, so a self-reconnect gets the same "you're back" notice the opponent's already gets. */
  lastOnlineStatus: ConnStatus | null = null;
  /** Wall-clock instant the current drop started, so the reconnect notice can count down the
   * room's reconnect grace — the window the server holds this seat for. 0 when connected. */
  reconnectStartedAt = 0;
  /** Which table cards the last opponent action touched. A rearranging opponent changes the
   * puzzle's structure, so the new position needs to be readable rather than guessed. */
  lastMoveIds = new Set<string>();
  /**
   * What each opponent seat last reacted with, and when. A character who reacts to every single
   * thing stops reading as a character, and the same line twice in a row reads as a bug — so a
   * seat stays quiet for a beat after speaking, and never repeats its previous line back to back.
   */
  lastEmoteBySeat = new Map<number, { line: string | null; at: number }>();
  /** Which seat the last render showed as active, so a handover can be staged rather than swapped. */
  lastRenderedActiveSeat = -1;
  /** Turn number the Time Attack budget was last latched for — see the state_sync handler. */
  lastBudgetTurn = -1;
  /** Readback of the most recently *confirmed* (meld) turn — read by onWin() to build the
   * results-screen "winning move" line. Cleared on a draw, since a stalemate win has no meld play
   * to describe. Set before the confirmTurn action, since dispatch() runs onWin() synchronously. */
  lastConfirmedMoveText: string | null = null;
  /** Reason tag of the move the AI just made (`ai.why.*` suffix), or null when the last move was
   * a person's. Drives the `aiExplain` setting — a human opponent's move is never suppressed. */
  lastAiReason: string | null = null;
  /** Seats whose last card has already been announced, so the moment fires once, not every render. */
  lastCardAnnounced = new Set<number>();
  /** END-15: seats already given the subtle 2-cards tension cue, so it plays once per entry into
   * `threat`, not every render — mirrors `lastCardAnnounced` one rung down the escalation. */
  threatAnnounced = new Set<number>();
  /** While an opponent's move is still being shown (or the initial deal is still flying in), the
   * board is read-only — see presentAiMove and dealIn/create. An absolute `time.now` deadline,
   * which is exactly why it belongs to a per-match holder rather than to the scene. */
  presentingUntil = 0;
  // select-then-place — the drag-free way to play (keyboard and touch both route through it)
  selectedCardId: string | null = null;
  focusIndex = 0;
  /** Focus ring is drawn only once the keyboard has been used, so mouse players never see it. */
  focusVisible = false;
  /** Open/closed toggle. Never discards draft state — the draft lives in DraftEditor regardless. */
  mexeEditorOpen = false;
  /** Which meld-list row is the workspace's subject: an existing meld id, null for the "new meld"
   * row, or undefined when nothing has been focused yet this turn. */
  mexeEditorMeldId: string | null | undefined = undefined;
  /** The meld list's vertical scroll offset in the portrait editor (Phase 14 Wave C). */
  mexeEditorScroll = 0;
  /** Hand-strip horizontal scroll offset — separate axis/field from the meld list's. */
  mexeHandScroll = 0;
  /** Horizontal scroll offset of the main hand, for hands too long to fit — see enableHandScroll. */
  handScroll = 0;
  /** R1 verification: the status each meld was actually PAINTED with on the last render, filled by
   * whichever table renderer ran (layoutMelds or renderMexeEditor) and exposed via debugApi. */
  renderedMeldStatus = new Map<string, SnapStatus>();
  /** R3/R4: which meld cycleProblem() last pointed at — a static (reduced-motion-safe), non-modal
   * ring layoutMelds draws, distinct in both colour and shape from `focusedMeldId`'s full-screen
   * modal and from the gold dashed "incomplete" meld outline. Cleared once that meld stops being
   * invalid, so a fixed meld never keeps wearing a stale "look here" ring. */
  problemHighlightMeldId: string | null = null;
}

export class GameScene extends Phaser.Scene {
  /** Per-match screen state — replaced wholesale on every match start (see MatchViewState). */
  private ui = new MatchViewState();
  /**
   * Who owns the match this scene is rendering. Exactly one of the two is set: `match` for a
   * local/tutorial game (it owns committed state, the turn cycle and AI routing), `online` for a
   * server-driven one (it owns the projection of the server's view and every policy over it).
   * Neither holds any Phaser, so both are unit-testable; this scene renders and forwards intents
   * (ARCH-001, ARCH-002).
   */
  private match: LocalMatch | null = null;
  private online: OnlineSession | null = null;
  /** The socket for an online match. Transport, owned by the lobby and handed over — the session
   * deliberately does not hold it, so its policy can be tested with no network. */
  private net: NetClient | null = null;

  /** Committed state for whichever owner is live. The one read path for every renderer below. */
  private state(): GameState {
    return (this.online ?? this.match!).state();
  }

  /** This client's dense player index: 0 for every local/AI/tutorial game, the server's seat
   * mapping online. Derived from the owner, never a field this scene has to remember to reset. */
  private get localSeat(): number {
    return this.online?.localSeat ?? this.match?.config.localSeat ?? 0;
  }
  private editor: DraftEditor | null = null;
  private config!: GameSceneConfig;
  private personalities: (Personality | null)[] = [];
  private r!: GameRegions;
  /** Every object buildStaticUi() creates, so relayout() can destroy and rebuild the lot on an orientation flip. */
  private staticUi: Phaser.GameObjects.GameObject[] = [];

  private cardSprites: Phaser.GameObjects.Image[] = [];
  private meldZones: MeldZone[] = [];
  private meldGlowRects: { meldId: string; rect: Phaser.GameObjects.Rectangle }[] = [];
  private hud: Phaser.GameObjects.GameObject[] = [];
  private meldTooltip: Phaser.GameObjects.GameObject[] = [];
  private feitoBtn!: PixelButton;
  private comprarBtn!: PixelButton;
  private reasonText!: Phaser.GameObjects.Text;
  private reasonBg!: Phaser.GameObjects.Rectangle;
  private banner!: Phaser.GameObjects.Text;
  private bannerBg!: Phaser.GameObjects.Rectangle;
  private unsubs: (() => void)[] = [];
  private aiTimer: Phaser.Time.TimerEvent | null = null;

  // drag feel
  private dragShadow: Phaser.GameObjects.Ellipse | null = null;
  private dragZoneHighlights: {
    meldId: string;
    status: SnapStatus;
    solid: Phaser.GameObjects.Rectangle | null;
    dashed: Phaser.GameObjects.Graphics | null;
  }[] = [];
  private dragTableOutline: Phaser.GameObjects.Graphics | null = null;
  /** Snap targets for the card currently being dragged — computed once on dragstart (Phase 12). */
  private snapTargets: SnapTarget[] = [];
  /** Snap targets for the currently *selected* (tap/keyboard) card — computed once on select/render,
   * never per frame (Phase 14 Wave B). Empty unless helperFlags().legalDestinationsOnSelect is on. */
  private selectionTargets: SnapTarget[] = [];
  /** Non-mutating ghost preview panel shown while hovering a drop zone. */
  private ghostPreview: Phaser.GameObjects.GameObject[] = [];



  // tutorial mode
  private tutorialDirector: TutorialDirector | null = null;

  private sortMode: SortMode = 'suit';
  private ambienceSound: (Phaser.Sound.BaseSound & { volume: number }) | null = null;
  /** D12: {locale, largeText, tableTheme} the static UI/board were last built with, so the one
   * settings.onChange subscriber can tell a layout-affecting change from a volume tweak and only
   * pay for a relayout() when the board/HUD would actually look wrong otherwise. */
  private layoutSettingsKey = '';

  /** True from FEITO/COMPRAR submit until state_sync or proposal_rejected — locks all input.
   * Set/cleared only via setOnlinePending() so the timeout timer never drifts from the flag. */
  private onlinePending = false;
  /** Fires ONLINE_PENDING_TIMEOUT_MS after onlinePending goes true; released whenever it goes
   * false first (the normal case). */
  private onlinePendingTimer: Phaser.Time.TimerEvent | null = null;
  private onlineStatusDot: Phaser.GameObjects.Arc | null = null;
  /** The one-line notice strip: connection news online, Blitz/Tempo news in a local timed match. */
  private onlineNoticeText: Phaser.GameObjects.Text | null = null;
  /** Clears (or follows up) the current notice; replaced with it, so it never touches a newer one. */
  private noticeTimer: Phaser.Time.TimerEvent | null = null;
  private onlineTimerText: Phaser.GameObjects.Text | null = null;
  /** Local wall-clock instant the server's remaining time maps to, re-anchored on every
   * state_sync. Online it is display only — the client counting to zero does nothing; the server
   * decides. In a local Blitz match there is no server, so this scene owns the deadline and is
   * the one that spends it (see updateTurnTimer). */
  private turnDeadlineAt: number | null = null;
  private turnWarnMs = 0;
  /** Ends the hold a backgrounded app put on a local clock, or null when there is none. */
  private resumeFromHidden: (() => void) | null = null;
  /** Per-turn budget of a local Blitz match, or 0 for the untimed classic game. */
  private blitzMs = 0;
  /** This turn's full budget, whoever owns the clock. 0 in an untimed match. */
  private turnBudgetMs = 0;
  /** Perfect Rhythm for the local seat. Native to a timed match, never a setting, and it changes
   * nothing about what a move is worth — see src/game-state/timing.ts. */
  private rhythm: Rhythm = NO_RHYTHM;
  /** Blitz assistance this match was started with, and what is left of it. Both parts are off
   * (zeroed) unless the player asked for them. */
  private assists: Assists = NO_ASSISTS;
  private assistState: AssistState = assistStateFor(NO_ASSISTS);
  /** Whether this turn already took its Last Breath. Per turn: cleared by onTurnStart. */
  private lastBreathTaken = false;
  /** Local Tempo match: the human seat's survival clock, or 0 when this is not a Tempo match. */
  private tempoClockMs = 0;
  /** Local Tempo match: Tempo, Heat and Surge for the human seat. */
  private tempo: TempoState = NEW_TEMPO;
  /** The Tempo row: its readout and its three ability buttons, destroyed and rebuilt together. */
  private tempoRow: Phaser.GameObjects.GameObject[] = [];
  /** Repaints the reconnect notice once a second while the socket is down. One ticker for the
   * whole scene: a per-component timer is exactly the leak this phase is meant to avoid. */
  private reconnectTicker: Phaser.Time.TimerEvent | null = null;

  /** True only while `create()` is dealing, so the first turn's SUA VEZ waits for the cards. */
  private dealPending = false;
  private hesitationTimer: Phaser.Time.TimerEvent | null = null;
  /** Pending re-render for when the accidental-confirm guard expires — see renderAll. */
  private guardTimer: Phaser.Time.TimerEvent | null = null;
  /** Kept so a refused FEITO can briefly point at Undo — see checkMyWork. */
  private undoBtn?: PixelButton;
  private redoBtn?: PixelButton;
  private resetBtn?: PixelButton;
  private sortBtn?: PixelButton;
  /** D6: the online turn-clock ticker's handle, so relayout() (buildStaticUi on every
   * viewport:changed) removes the previous one instead of leaking a second 250ms looper. */
  private onlineTimerEvent: Phaser.Time.TimerEvent | null = null;
  /** D16: per-seat handle for the currently on-screen think/emote bubble, so a fast personality
   * (or an `aiSpeed: instant` / reduced-motion match) never stacks a second bubble on the same
   * seat before the first's 900ms timer clears it. */
  private activeEmotes = new Map<number, { objs: Phaser.GameObjects.GameObject[]; timer: Phaser.Time.TimerEvent }>();
  private hesitationHint: Phaser.GameObjects.Text | null = null;
  private lastMoveBg: Phaser.GameObjects.Rectangle | null = null;
  private lastMoveText: Phaser.GameObjects.Text | null = null;
  /** Geometry mask + container clipping overflowing hand cards cleanly to `r.handZone` so edge
   * cards peek rather than popping out whole. Destroyed at the top of every renderAll(). */
  private handMaskGfx: Phaser.GameObjects.Graphics | null = null;
  private handContainer: Phaser.GameObjects.Container | null = null;
  private currentHandOverflow = 0;
  private currentHandPositions: number[] = [];
  private pinchStartDist: number | null = null;

  private focusTargets: FocusTarget[] = [];

  /** Absent in tutorial mode — the step panel owns that column (see buildStaticUi). */
  private mexeToggleBtn?: PixelButton;

  // table zoom/pan (Phase 14 Wave D — crowded table legibility)
  /** Index into ZOOM_FLOORS; 0 is "auto", today's shrink-to-fit computeMeldLayout call. */
  private zoomLevel = 0;
  /** Vertical scroll into the (possibly taller-than-the-table-area) zoomed layout, clamped every
   * render to [0, content height - tableAreaH] — never lets zoomed content drift off-screen. */
  private tablePan = 0;
  /** Real content height of the last layoutMelds() pass, used to clamp tablePan. */
  private tableContentH = 0;
  private zoomInBtn!: PixelButton;
  private zoomOutBtn!: PixelButton;
  /** Meld focus view (Phase 14 Wave C landscape counterpart — see layoutMelds): id of the meld
   * currently shown large in the read-only overlay, or null when closed. Only ever set by the
   * explicit 🔍 icon (layoutMelds) — kept separate from `problemHighlightMeldId` (R3/R4) so
   * cycleProblem's "show next problem" ping never opens this modal on top of the FEITO button it
   * was tapped from. */
  private focusedMeldId: string | null = null;
  /** Geometry mask clipping zoomed/panned table content to the table area — recreated each
   * layoutMelds() pass (only while zoomed; at the default zoom nothing is masked, so today's
   * landscape rendering is untouched), destroyed at the top of the next renderAll(). */
  private tableMaskGfx: Phaser.GameObjects.Graphics | null = null;
  /** Holds every masked table object as one Container so the mask is applied once, not per
   * object (CI perf fix: a crowded zoomed table used to setMask() hundreds of separate sprites,
   * each forcing its own stencil pass — ~2.3x slower than the same table unmasked on a software
   * renderer, enough to drop a CI run under the fps floor). Positioned at (0,0) with no scale, so
   * every child keeps the exact same world coordinates layoutMelds() already computed for it —
   * meldZones/hit-tests never had to change. Destroyed and recreated each layoutMelds() pass. */
  private tableContainer: Phaser.GameObjects.Container | null = null;
  /** Pan-drag anchor (world Y + tablePan at pointerdown). Every pan tick calls renderAll(), which
   * destroys and recreates the pan surface (and would reset a same-pass local closure) — these
   * must survive across that recreation for the whole gesture, hence instance fields, not locals. */
  private panDragStartY = 0;
  private panDragStartPan = 0;
  /** Objects whose y depends on tablePan (every masked table object layoutMelds() draws) — a pan
   * tick shifts these directly instead of re-running renderAll()/analyze() per pointermove (see
   * finding 1, Phase 14 review): nothing about the draft changes while panning, so nothing needs
   * re-analyzing mid-gesture. Repopulated every layoutMelds() pass; the full renderAll() still runs
   * once on pointerup to settle everything (clamping, meldZones, etc.) authoritatively. */
  private tablePanTargets: Array<Phaser.GameObjects.GameObject & Phaser.GameObjects.Components.Transform> = [];
  /** Same idea as tablePanTargets, for the portrait Mexe editor's meld-list vertical scroll. */
  private mexeListPanTargets: Array<Phaser.GameObjects.GameObject & Phaser.GameObjects.Components.Transform> = [];
  /** Same idea, for the portrait Mexe editor's hand-strip horizontal scroll. */
  private mexeHandPanTargets: Array<Phaser.GameObjects.GameObject & Phaser.GameObjects.Components.Transform> = [];

  /**
   * Everything a reused scene instance must not inherit from the match before it.
   *
   * Phaser keeps ONE GameScene instance for the whole page load and calls create() again on every
   * `scene.start`, so a field initializer runs once per page — not once per match. That used to
   * make this a ~45-line checklist somebody had to remember to extend. It is now three owners
   * being replaced (`MatchViewState` here, `LocalMatch`/`OnlineSession` in create()) plus the
   * Phaser resources below, which have to be *stopped*, not re-initialised (ARCH-018).
   *
   * Deliberately NOT reset: `sortMode`, the player's hand-sort choice, which is a preference and
   * survives for the session.
   */
  private resetForNewMatch(): void {
    // The screen state *is* the reset: a new holder, so nothing from the last match can survive.
    this.ui = new MatchViewState();
    // What is left is the handful of live Phaser resources the scene owns directly. They are not
    // values to re-initialise, they are things to stop.
    // Stopped here, not merely forgotten: today `create()` always follows a `shutdown` that
    // removed them, so dropping the handle was enough — but that makes the reset depend on a
    // lifecycle ordering nothing checks. Removing first is idempotent and holds either way.
    this.setOnlinePending(false);
    this.onlineTimerEvent?.remove();
    this.onlineTimerEvent = null;
    this.reconnectTicker?.remove();
    this.reconnectTicker = null;
    for (const e of this.activeEmotes.values()) e.timer.remove();
    this.activeEmotes.clear();
    this.guardTimer?.remove();
    this.guardTimer = null;
    // Built only for online and timed matches, so an untimed one must not inherit destroyed objects.
    this.noticeTimer?.remove();
    this.noticeTimer = null;
    this.onlineNoticeText = null;
    this.onlineTimerText = null;
    this.resetZoomPan();
    // Timing state is per match, and a reused scene instance would otherwise carry the previous
    // match's clock and streak into a rematch (ARCH-018).
    this.blitzMs = 0;
    this.turnBudgetMs = 0;
    this.turnWarnMs = 0;
    this.turnDeadlineAt = null;
    this.resumeFromHidden = null;
    this.rhythm = NO_RHYTHM;
    this.assists = NO_ASSISTS;
    this.assistState = assistStateFor(NO_ASSISTS);
    this.tempoClockMs = 0;
    this.tempo = NEW_TEMPO;
    this.tempoRow = [];
  }


  constructor() {
    super('game');
  }

  /** Multiplies cosmetic tween durations; 0 (instant) when reduced motion is on. */
  private motion(ms: number): number {
    return ms * settings.motionScale();
  }

  create(config: GameSceneConfig): void {
    this.config = config;
    // One owner per match, created fresh here: nothing about the previous match can survive into
    // this one, because the object that held it is gone (ARCH-018).
    this.online = config.online
      ? new OnlineSession({ view: config.online.view, seat: config.online.seat, code: config.online.code })
      : null;
    this.net = config.online?.client ?? null;
    this.resetForNewMatch();
    debugApi.scene = config.tutorial ? 'tutorial' : 'game';
    debugApi.seed = config.seed;
    if (!config.tutorial && !config.online) {
      settings.setLastSeed(config.seed);
      settings.noteGameStarted();
      // A reused scene instance carries the previous match's confirms/draws/cardsPlayed
      // (player ids are always p0/p1) — start each local match with a clean log so the results
      // panel and matchStoryKey read this match's numbers, not the sum of both.
      playlog.clear();
      // Which game this is for this browser, so the playtest log can tell a first match from a
      // rematch. Two counts, no identifier — read after noteGameStarted so this match is included.
      playlog.setSessionContext({
        gamesStarted: settings.progress().gamesStarted,
        tutorialCompleted: settings.progress().tutorialCompleted,
      });
    }

    if (config.online) {
      // Online: never construct AI seats. State comes from the server's redacted view only —
      // see src/net/viewToState.ts for why opponent hand/draw-pile are placeholders here.
      this.personalities = [];
      // Anchor the clock off the view the match started with — waiting for the next state_sync
      // would leave the first turn showing nothing.
      this.turnWarnMs = config.online.view.settings.warnMs;
      this.latchTurnBudget(config.online.view);
      this.turnDeadlineAt = config.online.view.turnMsLeft === null ? null : Date.now() + config.online.view.turnMsLeft;
    } else {
      this.personalities = config.players.map((p) => (p.isAi ? (p.personality ?? 'juninho') : null));
      const playerCfgs = config.players.map((p) => ({
        name: p.name,
        isAi: p.isAi,
        aiType: (p.personality === 'bia' || p.personality === 'ze' ? 'rearranger' : 'simple') as 'simple' | 'rearranger',
      }));
      const state = config.tutorial
        ? buildTutorialState()
        : debugApi.showcase === 'mexe'
          ? buildShowcaseState(config.seed, playerCfgs, debugApi.crowd ?? undefined)
          : createNewGame(config.seed, playerCfgs);
      this.match = new LocalMatch(state, { localSeat: 0, personalities: this.personalities });
      // Not the tutorial: a lesson being read is not a turn being taken, and a clock would time
      // out the step the player is still reading.
      const mode = settings.get().speedMode;
      if (mode === 'tempo' && !config.tutorial) {
        // Tempo runs on a personal clock like Time Attack, but nothing tops it up on its own:
        // Recover is the increment, and it has to be earned.
        this.tempoClockMs = TEMPO_START_CLOCK_MS;
        this.tempo = NEW_TEMPO;
        this.turnWarnMs = TEMPO_WARN_MS;
      } else if (mode !== 'off' && mode !== 'tempo' && !config.tutorial) {
        const preset = BLITZ_PRESETS[mode];
        this.blitzMs = mode === 'custom' ? settings.get().blitzTurnMs : preset.turnMs;
        this.turnBudgetMs = this.blitzMs;
        // The warning covers the back half of the turn, whatever the difficulty picked: a fixed
        // 4s would be the whole of an Expert turn and a third of an Easy one.
        this.turnWarnMs = Math.round(this.blitzMs * 0.5);
        // The difficulty sets how strong each assist is; the two switches decide whether it is
        // there at all. Neither can take the other's decision away.
        this.assists = {
          ...NO_ASSISTS,
          panicMs: settings.get().blitzPanic ? preset.assists.panicMs : 0,
          panicUses: settings.get().blitzPanic ? preset.assists.panicUses : 0,
          lastBreathMs: settings.get().blitzLastBreath ? preset.assists.lastBreathMs : 0,
        };
        this.assistState = assistStateFor(this.assists);
      }
      // The play log listens for this match only, and stops when it ends — see the shutdown
      // handler below. A finished match can never record into the next one (ARCH-007).
      this.unsubs.push(playlog.attachMatch(this.match));
    }
    debugApi.state = () => this.state();
    // Offline only: online, the session holds the server's redacted view, not a match this client
    // played (see MexeDebugApi.replay).
    debugApi.replay = this.match ? () => this.match!.replay() : () => null;
    this.tutorialDirector = config.tutorial ? new TutorialDirector() : null;
    debugApi.tutorialStep = this.tutorialDirector?.stepIndex ?? null;
    debugApi.a11y = { ...debugApi.a11y, tutorialRefusalShown: false }; // never leaks past the lesson it belongs to

    this.r = this.regionsForMode();

    // D5: the background/dim/top-bar/landscape-dressing chrome used to be built once here in
    // create() and never touched again — relayout() (buildStaticUi + renderAll on every
    // viewport:changed) had no handle on it, so a rotation left a cover-fit background sized for
    // the wrong world, a dim rect centred on the old world's midpoint, and landscape-only felt
    // dressing stranded in portrait. It now lives in buildStaticUi() itself, tracked in staticUi
    // like every other piece of chrome, so a flip destroys and rebuilds it same as the buttons.
    this.buildStaticUi();
    this.startAmbience();
    this.layoutSettingsKey = this.layoutKey();
    this.unsubs.push(
      settings.onChange(() => {
        if (this.ambienceSound) this.ambienceSound.volume = settings.musicVolume();
        // D12: large text, language and table theme are all read once at build time (regionsForMode
        // sizing, buildStaticUi's t()-built captions, the cover-fit background) and never applied
        // mid-match before this — the settings panel showed the new value while the board quietly
        // kept the old scale/locale/felt until some unrelated action happened to trigger a relayout.
        // relayout() already rebuilds all of that from current settings; only pay for it when one of
        // those three actually changed, not on every sfx/volume tweak this same handler also fires for.
        const key = this.layoutKey();
        if (key !== this.layoutSettingsKey) {
          this.layoutSettingsKey = key;
          this.relayout();
        }
      }),
      bus.on('viewport:changed', () => this.relayout()),
      // App sleep/resume (phone lock, tab switch, app switch): a stranded mid-drag card or a
      // stale selection must never survive to the resumed session, and a single relayout on
      // resume covers whatever changed (orientation, safe-area insets) while backgrounded.
      onAppHidden(() => {
        this.cancelActiveDrag();
        this.clearSelection();
        // Same hold as the pause overlay: a phone call must not cost a turn. `??=` because one
        // backgrounding can fire twice (visibilitychange and pagehide), and an overlay that is
        // already open keeps its own hold, which covers this time too.
        if (this.locallyTimed()) this.resumeFromHidden ??= this.holdForOverlay();
      }),
      onAppVisible(() => {
        this.resumeFromHidden?.();
        this.resumeFromHidden = null;
        this.relayout();
        // Mobile browsers throttle/suspend sockets and timers while hidden — the C1 reconnect
        // timer may never have fired, or the connection may look open but be dead. Reuse the
        // existing reconnecting/resync path rather than inventing a new one: nudge a fresh state
        // if the socket claims to still be open, or kick the existing connect()/reconnect flow
        // (which drives onOnlineStatusChange's own notice text) if it isn't.
        if (this.online && !isOffline()) {
          const status = this.net!.getStatus();
          if (status === 'open') this.net!.requestResync();
          // Already mid-loop: pull the next attempt forward rather than opening a second socket
          // beside the one the loop owns. retryNow() still spends an attempt, so repeated
          // background/resume cycles cannot make the bounded loop unbounded.
          else if (status === 'reconnecting') this.net!.retryNow();
          else this.net!.connect();
        }
      }),
    );
    if (config.online) this.wireOnline(config.online.client);
    // Phaser's drag plugin has no pointercancel handling (only pointerup/pointerupoutside), so a
    // pointer the OS steals mid-drag (system gesture, notification) never fires either and leaves
    // a card stranded with dragging=true. The browser does emit pointercancel — listen for it
    // directly on the canvas and restore the card exactly like an out-of-bounds drop would.
    const cancelDragOnPointerCancel = () => this.cancelActiveDrag();
    this.game.canvas.addEventListener('pointercancel', cancelDragOnPointerCancel);
    if (this.input.manager.pointersTotal < 3) this.input.addPointer(1);
    const onScenePointerMove = () => this.handleTablePinch();
    const onScenePointerUp = () => {
      if (!this.input.pointer1.isDown || !this.input.pointer2.isDown) this.pinchStartDist = null;
    };
    this.input.on('pointermove', onScenePointerMove);
    this.input.on('pointerup', onScenePointerUp);
    this.events.once('shutdown', () => {
      this.input.off('pointermove', onScenePointerMove);
      this.input.off('pointerup', onScenePointerUp);
      this.handMaskGfx?.destroy();
      this.handMaskGfx = null;
      this.handContainer?.destroy();
      this.handContainer = null;
      this.ui.sceneGone = true;
      // The match stops accepting actions and drops its listeners here, so a yielding AI search
      // or a late timer cannot act on a scene that is gone (ARCH-007, ARCH-018).
      this.match?.dispose();
      this.unsubs.forEach((u) => u());
      this.unsubs = [];
      this.aiTimer?.remove();
      this.onlinePendingTimer?.remove();
      this.onlineTimerEvent?.remove();
      this.reconnectTicker?.remove();
      for (const e of this.activeEmotes.values()) e.timer.remove();
      this.activeEmotes.clear();
      // destroy(), not stop(): see MenuScene.startAmbience — a stopped sound is still held by the
      // sound manager, so one per match would accumulate for the life of the page (Phase 77).
      this.ambienceSound?.destroy();
      this.ambienceSound = null;
      this.resetZoomPan();
      this.game.canvas.removeEventListener('pointercancel', cancelDragOnPointerCancel);
      this.cancelActiveDrag();
      this.clearHesitationHint();
      this.guardTimer?.remove();
      playlog.setHumanPlayer(null);
    });

    this.input.keyboard?.on('keydown-ESC', () => {
      if (this.ui.selectedCardId !== null) {
        this.clearSelection();
        return;
      }
      this.togglePause();
    });
    this.input.keyboard?.on('keydown', (e: KeyboardEvent) => this.handleShortcut(e));

    // The playtest log splits human from AI turns, which it cannot do until it knows which seat
    // is the player. It stores the seat's game-scoped id only — never a name.
    playlog.setHumanPlayer(this.state().players[this.localSeat]?.id ?? null);
    setMusicContext('game');
    playSfx(this, 'sfx-deal');
    this.dealPending = true;
    // D13: onTurnStart() below (which builds the DraftEditor and renders the hand as draggable,
    // if this is the human's turn) runs before dealIn() even exists to report how long the deal's
    // flight animation takes — the exact duration used to only become known, and only get applied
    // to `interactive`, after that first render had already made every hand card draggable and
    // COMPRAR live mid-tween. A conservative upper bound (worst case ~380ms flight + 24 cards *
    // 22ms stagger ~= 900ms, see dealIn/MAX_ANIMATED_CARDS/DEAL_STAGGER_MS) gates that first render
    // correctly; it is corrected to the real duration a few lines down, all inside the same
    // synchronous tick, so no input can land in between.
    this.ui.presentingUntil = this.time.now + 1000;
    this.onTurnStart();
    const dealMs = this.dealIn();
    this.dealPending = false;
    // The deal and SUA VEZ are two separate beats: landing them together reads as noise, so the
    // turn announcement waits for the cards to arrive. Reduced motion collapses this to nothing,
    // because dealIn() then has no flight time to wait for (dealMs === 0 here expires the gate
    // immediately, same as the announcement).
    this.ui.presentingUntil = this.time.now + dealMs;
    const dealUntil = this.ui.presentingUntil;
    debugApi.dealing = dealMs > 0;
    if (dealMs > 0) {
      // The first turn's local clock starts when the cards land, not while they are still in the
      // air: a seven-second turn cannot spend its first second on an animation.
      if (this.locallyTimed() && this.turnDeadlineAt !== null) this.turnDeadlineAt = Date.now() + dealMs + this.turnBudgetMs;
      this.time.delayedCall(dealMs, () => {
        this.announceTurn();
        debugApi.dealing = false;
        // Cards were built non-interactive for the flight above — re-render once it actually lands
        // so a still-human turn picks up dragging/COMPRAR now that presentingUntil has passed.
        this.endPresentation(dealUntil);
        if (!this.ui.sceneGone && this.state().phase === 'playing') this.renderAll();
      });
    }
    debugApi.ready = true;
  }

  /** Socket wiring + debug-api surface for an online match. Never runs offline. */
  private wireOnline(client: NetClient): void {
    this.unsubs.push(
      client.on('state_sync', (msg) => this.onOnlineStateSync(msg.view)),
      client.on('proposal_rejected', (msg) => this.onOnlineRejected(msg.reasons)),
      client.on('game_over', (msg) => this.onOnlineGameOver(msg)),
      // A room frame is the only thing a client that was disconnected over the finish ever gets:
      // the server answers its reconnect with the room, not with a match (`game_over` went out
      // while the socket was down). The session decides whether that means the match is over.
      client.on('room_state', (msg) => {
        if (this.online!.roomState(msg.locked).missedFinish) return this.onOnlineMissedFinish();
        // Only mid-match: after the finish the results screen owns the news about who left.
        const left = msg.locked ? this.online!.departure(msg.party.activity) : null;
        if (left !== null) this.setOnlineNotice(t('online.activity.left', { name: left }), 4000);
      }),
      // Room seats on the wire, player indices in this scene — translated once, here.
      client.on('turn_timeout', (msg) => this.onOnlineTurnTimeout(msg.seat)),
      client.on('player_disconnected', (msg) => this.onOnlineOpponentEvent(this.online!.playerIndexOf(msg.seat), true)),
      client.on('player_reconnected', (msg) => this.onOnlineOpponentEvent(this.online!.playerIndexOf(msg.seat), false)),
      client.on('error', (msg) => this.onOnlineTerminalError(msg)),
      client.onStatus((s) => this.onOnlineStatusChange(s)),
    );
    // The e2e surface is built from the session and the socket, not assembled out of this scene's
    // private fields — only the three genuinely rendered facts come from here (ARCH-011).
    debugApi.online = matchDebugSurface(this.online!, client, {
      notice: () => this.onlineNoticeText?.text ?? '',
      turnMsLeft: () => (this.turnDeadlineAt === null ? null : Math.max(0, this.turnDeadlineAt - Date.now())),
      comprar: () => this.onComprar(),
    });
    this.onOnlineStatusChange(client.getStatus());
  }

  // ---------- online reconciliation (docs/MULTIPLAYER.md §6) ----------

  /** Single set/clear point for onlinePending — keeps the timeout timer in lockstep with the
   * flag instead of letting scattered raw assignments each need their own timer bookkeeping. */
  private setOnlinePending(on: boolean): void {
    this.onlinePending = on;
    this.onlinePendingTimer?.remove();
    this.onlinePendingTimer = on ? this.time.delayedCall(ONLINE_PENDING_TIMEOUT_MS, () => this.onOnlinePendingTimeout()) : null;
  }

  /** No state_sync or proposal_rejected arrived in time — the proposal was dropped or ignored
   * with no socket close, so nothing else would ever release the lock. Release it, tell the
   * player, and ask for a fresh authoritative snapshot rather than leaving a dead board. */
  private onOnlinePendingTimeout(): void {
    this.setOnlinePending(false);
    this.setOnlineNotice(t('online.resyncing'));
    this.net?.requestResync();
    // The lock is read at render time, and the message that would normally trigger the next
    // render is the one that never came — so re-render here or the board stays visibly dead.
    this.renderAll();
  }

  /**
   * One authoritative frame from the server. Every decision it needs — is this stale, does the
   * local reconstruction still hash to the server's, did the player just lose a draft, was the
   * Mexe bonus granted — is the session's (`src/net/online-session.ts`); what is left here is
   * telling the player and repainting (ARCH-002).
   */
  private onOnlineStateSync(view: GameView): void {
    if (!this.online) return;
    const before = this.state();
    // historyLength() starts at 1 (the DraftEditor constructor snapshots the turn's starting
    // position before any edit) — see onReset's `historyLength() - 1` for the same convention.
    // Bug found alongside ONLINE-09: comparing against 0 here meant a state_sync mid-own-turn
    // with zero edits (which is exactly what a Mexe bonus claim's broadcast now causes) always
    // read as a dropped draft.
    const result = this.online.applySync(view, (this.editor?.historyLength() ?? 0) > 1);
    if (result.kind === 'stale') return;
    if (result.kind === 'invalid') {
      console.warn(`unprojectable state_sync at rev ${view.rev}: ${result.problem}`);
      playlog.record('desync', { rev: view.rev });
      // Nothing was applied, so the previous state is still the one on screen. Lock input and ask
      // for a fresh snapshot rather than reading a clock or a seat off a frame we rejected.
      this.setOnlinePending(true);
      this.setOnlineNotice(t('online.resyncing'));
      this.net?.requestResync();
      return;
    }
    this.setOnlinePending(false);
    this.setOnlineNotice('');
    this.ui.lastAiReason = null; // every online seat is a person
    this.turnDeadlineAt = view.turnMsLeft === null ? null : Date.now() + view.turnMsLeft;
    this.turnWarnMs = view.settings.warnMs;
    this.latchTurnBudget(view);
    this.ui.lastTickSecond = -1;
    this.editor = null;
    if (result.kind === 'desync') {
      console.warn(`state desync at rev ${view.rev}: local ${result.localHash} != server ${result.serverHash}`);
      playlog.record('desync', { rev: view.rev });
      // This client can no longer be trusted to render or propose: lock input and take the
      // server's word for the whole board instead of continuing from a bad state.
      this.setOnlinePending(true);
      this.setOnlineNotice(t('online.resyncing'));
      this.net?.requestResync();
      return;
    }
    if (result.actingSeat === this.localSeat) this.clearLastMove();
    else this.noteOpponentMove(before, this.state(), result.actingSeat);
    if (result.draftDropped) this.setOnlineNotice(t('online.draftDropped'));
    else if (result.mexeBonusMs !== null) {
      this.setOnlineNotice(t('online.mexeBonusGranted', { s: Math.round(result.mexeBonusMs / 1000) }), 4000);
    }
    if (result.playing) this.onTurnStart();
  }

  private onOnlineRejected(reasons: ReasonCode[]): void {
    if (!this.online) return;
    this.setOnlinePending(false);
    playSfx(this, 'sfx-invalid');
    if (this.online.rejection(reasons).requestResync) this.net?.requestResync();
    // Discard the draft entirely and rebuild from the last synced (committed) state — never a
    // half-applied draft survives a rejection.
    const state = this.state();
    this.editor = state.activePlayerIndex === this.localSeat ? new DraftEditor(state) : null;
    this.renderAll();
    this.reasonText.setText(reasons[0] ? t(reasons[0]) : '');
  }

  private onOnlineGameOver(msg: GameOverMsg): void {
    if (!this.online) return;
    const state = this.online.applyGameOver(msg.view);
    const winner = state.players.find((p) => p.id === msg.winnerId) ?? null;
    playSfx(this, 'sfx-win');
    // Aggregate per-seat round counters come from the server's `game_over.stats` payload (never
    // from the local playlog, which only observes offline matches).
    const statsByIndex = new Map<number, { turnsPlayed: number; cardsPlayed: number; draws: number }>();
    for (const s of msg.stats ?? []) {
      const idx = this.online.playerIndexOf(s.seat);
      if (idx >= 0) statsByIndex.set(idx, s);
    }
    const results = state.players.map((p, i) => {
      const s = statsByIndex.get(i);
      return {
        name: p.name,
        cardsLeft: p.hand.length,
        isWinner: p.id === msg.winnerId,
        avatarKey: this.avatarKey(i),
        turnsPlayed: s?.turnsPlayed ?? 0,
        cardsPlayed: s?.cardsPlayed ?? 0,
        draws: s?.draws ?? 0,
      };
    });
    const client = this.net!;
    const { code, seat } = this.online;
    // The room survives a finished match now, so the results screen needs the way back into it.
    // The winning move is named in public terms (cards played + public table cards rearranged).
    const mover = msg.winningMove ? state.players[this.online!.playerIndexOf(msg.winningMove.seat)] : undefined;
    const moved = msg.winningMove?.cardsMoved ?? 0;
    const winningMoveText = mover && msg.winningMove
      ? t(lastMoveKey(msg.winningMove.cardsPlayed, moved), {
          name: mover.name,
          n: msg.winningMove.cardsPlayed,
          m: moved,
        })
      : '';
    this.time.delayedCall(400, () => {
      gotoScene(this, 'win', {
        winnerName: winner?.name ?? '',
        stalemate: msg.stalemate,
        config: this.config,
        online: { client, code, seat },
        results,
        winningMoveText,
        finalTable: state.table,
      });
    });
  }

  /** The match ended while this client was away, so there is no result screen to show for it —
   * only the lobby the room recycled into. Say what happened, then hand back to that lobby on the
   * live socket, the same re-entry WinScene's REMATCH uses. Without this the board the drop froze
   * stays on screen as if it were live, and this seat can never cast the ready bit the room's next
   * match needs. The party score and history are on the server, so the lobby shows the result. */
  private onOnlineMissedFinish(): void {
    this.setOnlineNotice(t('online.matchEndedAway'));
    const client = this.net!;
    const { code, seat } = this.online!;
    this.time.delayedCall(2500, () => {
      if (!this.online) return;
      gotoScene(this, 'online', { client, code, seat });
    });
  }

  /** Terminal server error mid-match: room reaped/opponent gone for good (S1/S2), or the C1
   * reconnect attempt was refused (`invalid_token` — the grace window expired server-side).
   * Either way: a clear localized notice, then back to the menu — never a silent scene switch. */
  private onOnlineTerminalError(msg: ErrorMsg): void {
    if (!this.online || (msg.code !== 'room_closed' && msg.code !== 'invalid_token')) return;
    const missedLimitClose = msg.code === 'room_closed' && this.ui.pendingMissedLimitClose;
    this.ui.pendingMissedLimitClose = false;
    this.setOnlineNotice(
      missedLimitClose
        ? t('online.timeout.missedLimit')
        : msg.code === 'room_closed'
          ? t('online.roomClosed')
          : t('online.connectionLost'),
    );
    this.leaveOnlineToMenu(2000);
  }

  private onOnlineOpponentEvent(seat: number, disconnected: boolean): void {
    if (!this.online || seat === this.localSeat || !this.onlineNoticeText) return;
    // At three and four players "an opponent" is not enough to act on — say who, so the remaining
    // players know whose clock they are waiting on. Falls back to the anonymous copy if the seat
    // has no name yet (a very early drop).
    const name = this.state().players[seat]?.name;
    this.setOnlineNotice(
      name
        ? t(disconnected ? 'online.playerDisconnected' : 'online.playerReconnected', { name })
        : t(disconnected ? 'online.opponentDisconnected' : 'online.opponentReconnected'),
      disconnected ? 0 : 3000,
    );
  }

  /** Corner connection dot +, on an unexpected close, one C1 reconnect attempt ("reconnecting..."),
   * then — only if that attempt also fails — the non-modal notice and a return to the menu. */
  private onOnlineStatusChange(status: ConnStatus): void {
    if (!this.onlineStatusDot) return;
    const color =
      status === 'open' ? STATE_FILL.success : status === 'connecting' || status === 'reconnecting' ? SURFACE.accent : STATE_FILL.error;
    this.onlineStatusDot.setFillStyle(color);
    // D14: `interactive` (renderAll) reads lastOnlineStatus, but nothing else re-renders on a
    // status change — without this, a drop mid-turn left every control exactly as interactive as
    // it was the instant before the socket died, until some unrelated event happened to redraw.
    // Read and write lastOnlineStatus up front so every branch below sees the NEW status and the
    // re-render (once connectedness actually flips) reads it too, not the stale value.
    const wasConnected = this.ui.lastOnlineStatus === null || this.ui.lastOnlineStatus === 'open';
    const nowConnected = status === 'open';
    const prevStatus = this.ui.lastOnlineStatus;
    this.ui.lastOnlineStatus = status;
    if (wasConnected !== nowConnected && this.state().phase === 'playing') this.renderAll();
    if (status === 'reconnecting') {
      // Only the first 'reconnecting' of a drop starts the clock — the bounded retry loop passes
      // through this status once per attempt, and restarting the countdown on each would make the
      // held-seat window look infinite.
      if (prevStatus !== 'reconnecting') {
        this.ui.reconnectStartedAt = Date.now();
        playSfx(this, 'sfx-invalid', 0.3);
      }
      this.startReconnectTicker();
      return;
    }
    this.stopReconnectTicker();
    // Only the opponent's reconnect is announced elsewhere (onOnlineOpponentEvent) — this own
    // socket coming back from a reconnect attempt was silent, leaving the player to guess
    // whether they're actually back in the room.
    if (status === 'open' && prevStatus === 'reconnecting') {
      playSfx(this, 'sfx-feito', 0.3);
      // The socket is back but this client's board is whatever it was when the network died —
      // possibly many turns stale. Lock input until the server's post-reconnect state_sync lands
      // and replaces it; onOnlineStateSync clears the lock and the notice. The pending watchdog
      // is the safety net for a reconnect that attaches but never syncs.
      this.setOnlineNotice(t('online.selfReconnected'));
      this.setOnlinePending(true);
      this.renderAll();
    }
    if (status === 'closed' || status === 'error') {
      this.setOnlineNotice(t('online.connectionLost'));
      playSfx(this, 'sfx-invalid', 0.5);
      this.leaveOnlineToMenu(2500);
    }
  }

  /**
   * While the socket is down, tell the player the two things they actually need: the game is
   * trying to get back, and their seat is being held. The number is the room's reconnect grace
   * counted down locally from the drop — the server owns the real deadline, so this is an
   * estimate and reaching zero decides nothing. Past zero the seat is still theirs to reclaim,
   * but the server starts playing its turns (draw and pass), which is what the second line says.
   */
  private startReconnectTicker(): void {
    this.paintReconnectNotice();
    if (this.reconnectTicker) return;
    this.reconnectTicker = this.time.addEvent({
      delay: 1000, loop: true, callback: () => this.paintReconnectNotice(),
    });
  }

  private stopReconnectTicker(): void {
    this.reconnectTicker?.remove();
    this.reconnectTicker = null;
    this.ui.reconnectStartedAt = 0;
  }

  private paintReconnectNotice(): void {
    const graceMs = this.online?.settings.reconnectGraceMs ?? 0;
    const leftMs = graceMs - (Date.now() - this.ui.reconnectStartedAt);
    this.setOnlineNotice(
      leftMs > 0
        ? t('online.reconnectingHeld', { secs: Math.ceil(leftMs / 1000) })
        : t('online.reconnectingStill'),
    );
  }

  /** Reading the notice takes a moment, so the drop back to the menu is delayed — and skipped
   * entirely if the scene has already moved on by then. */
  private leaveOnlineToMenu(delayMs: number): void {
    this.time.delayedCall(delayMs, () => {
      if (!this.online) return;
      this.net!.disconnect();
      debugApi.online = null;
      gotoScene(this, 'menu');
    });
  }

  private startAmbience(): void {
    if (!this.cache.audio.exists('ambience')) return;
    try {
      this.ambienceSound = this.sound.add('ambience', { loop: true, volume: settings.musicVolume() }) as Phaser.Sound.BaseSound & { volume: number };
      this.ambienceSound.play();
    } catch {
      // audio blocked — silent no-op
    }
  }

  // ---------- turn flow ----------

  /**
   * The one local gameplay-action path. Human FEITO/COMPRAR, the AI, the tutorial opponent and
   * the `window.__MEXE__` hooks all commit through here and nowhere else — nothing in this scene
   * calls a `src/rules` transition directly.
   *
   * The transition, its preconditions and the announcement belong to `LocalMatch`; what is left
   * here is the presentation that follows from the returned outcome. Online is deliberately
   * absent — an online client never commits authoritative state, it sends an intent and waits for
   * `state_sync` (see `onFeitoOnline`/`onComprarOnline`).
   */
  private dispatch(action: GameAction): ActionOutcome {
    if (action.actorIndex === this.localSeat) {
      this.noteRhythm();
      this.noteTempoTurn(action.type === 'confirmTurn');
    }
    const outcome = this.match!.dispatch(action);
    if (!outcome.ok) {
      // Nothing local should reach this: the human path is gated by feitoAccepted() and the AI
      // only proposes drafts it checked. Make the refusal visible instead of silently no-opping.
      debugApi.errors.push(`action ${action.type} rejected: ${outcome.reasons.join(',')}`);
      playSfx(this, 'sfx-invalid');
      return outcome;
    }
    this.afterLocalAction(outcome);
    return outcome;
  }

  /** What the screen does once an action landed. Split out so the AI path, whose presentation runs
   * between the decision and the repaint, advances the cycle through exactly the same two calls. */
  private afterLocalAction(outcome: ActionOutcome): void {
    if (!outcome.ok) return;
    if (outcome.finished) this.onWin();
    else this.onTurnStart();
  }

  private onTurnStart(): void {
    const state = this.state();
    if (state.phase !== 'playing') return;
    const player = state.players[state.activePlayerIndex]!;
    const isMyTurn = !player.isAi && state.activePlayerIndex === this.localSeat;
    // Fresh per-turn UI state: a new turn gets a fresh DraftEditor, so the editor's own view
    // (which row is focused, scroll position, open/closed) starts fresh alongside it.
    this.ui.mexeEditorOpen = false;
    this.ui.mexeEditorMeldId = undefined;
    this.ui.mexeEditorScroll = 0;
    this.ui.mexeHandScroll = 0;
    this.ui.resetArmedUntil = 0;
    this.resetBtn?.setSelected(false);
    this.resetZoomPan();
    // One board sample per turn (not per render): hand size, deck left and table complexity, which
    // is how the playtest log answers "when did this match get heavy?".
    playlog.recordBoard({
      deckRemaining: state.drawPile.length,
      handSize: state.players[this.localSeat]?.hand.length ?? 0,
      tableMelds: state.table.length,
      tableCards: state.table.reduce((n, m) => n + m.cards.length, 0),
    });

    // A local Blitz clock runs on the human's turn only: an AI seat already has its own pace
    // (aiThinkDelay), and timing it out would just be the scene racing itself.
    if (this.tempoClockMs > 0) {
      // Tempo's turn is as long as the seat's own clock still is, like Time Attack — the mode's
      // pressure is the clock running out, not a per-turn buzzer.
      this.turnDeadlineAt = isMyTurn ? Date.now() + this.tempoClockMs : null;
      this.turnBudgetMs = this.tempoClockMs;
      this.lastBreathTaken = false;
      this.ui.lastTickSecond = -1;
      this.renderTempoButtons();
    } else if (this.blitzMs > 0) {
      this.turnDeadlineAt = isMyTurn ? Date.now() + this.blitzMs : null;
      // Budget and breath are per turn: a turn that was extended must not hand the extension, or
      // its spent breath, to the next one.
      this.turnBudgetMs = this.blitzMs;
      this.lastBreathTaken = false;
      this.ui.lastTickSecond = -1;
    }

    if (isMyTurn) {
      setMusicContext('mexe');
      this.editor = new DraftEditor(state);
      this.bindMexeHooks();
      this.renderAll();
      if (!this.dealPending) this.announceTurn();
      playSfx(this, 'sfx-deal', 0.35);
      this.armHesitationHint();
      return;
    }

    setMusicContext('game');
    this.editor = null;
    debugApi.mexe = null;
    this.clearHesitationHint(); // not your turn any more — a hint about your move would be stale
    this.renderAll();
    if (this.online) return; // opponent's turn online: read-only, never an AI timer

    // AI-01: the opponent's turn gets its own brief start, same beat as the player's own, minus
    // the "board becomes editable" wash (see announceTurn) — the seat/avatar activation ring and
    // the receded hand (layoutHand) are already handled by renderAll above.
    if (!this.dealPending) this.announceTurn(false);

    if (this.tutorialDirector) {
      // Tutorial opponent: Dona Cida plays a scripted meld on Turn 2 and draws on Turn 4.
      this.aiTimer = this.time.delayedCall(500, () => {
        const action = tutorialOpponentAction(this.state());
        if (action.type === 'confirmTurn') playSfx(this, 'sfx-snap', 0.45);
        this.dispatch(action);
        if (this.state().phase === 'playing') this.renderAll();
      });
    } else {
      const personality = this.personalities[state.activePlayerIndex]!;
      // AI-02: a personality-flavored pre-move tell (see PERSONALITY_STYLE.thinkEmote) instead of
      // a generic pause — wordless and cooldown-exempt so it never eats the post-move reaction.
      this.showEmote(state.activePlayerIndex, PERSONALITY_STYLE[personality].thinkEmote, null, undefined, true);
      this.aiTimer = this.time.delayedCall(this.aiThinkDelay(personality, state), () => void this.runAiTurn(personality));
    }
  }

  /** Presentation-only "thinking" pause before an AI's move lands — never affects the AI's own
   * search budget (a trial count, not a deadline). Bia's pace grows with table complexity (more melds to weigh); every
   * personality is capped and scaled by settings.motionScale() (0 under reducedMotion). */
  private aiThinkDelay(personality: Personality, state: GameState): number {
    const style = PERSONALITY_STYLE[personality];
    const complexityBonus = personality === 'bia' ? Math.min(400, state.table.length * 60) : 0;
    const base = this.motion((style.thinkMs + complexityBonus) * AI_SPEED_SCALE[settings.get().aiSpeed]);
    return Math.round(base * this.speedPaceScale());
  }

  /**
   * How much of its usual thinking beat an AI seat keeps in a Speed match. A 7s Blitz turn next to
   * an opponent that pauses a full second before every move is a game where most of the clock
   * belongs to someone who is not on one — so the pause shrinks with the human's own budget.
   *
   * Presentation only. The AI's search budget is a trial count and stays untouched (ARCH: no clock
   * inside move selection), so the move it makes is the move it would have made untimed, and no
   * seat learns anything it could not already see.
   */
  private speedPaceScale(): number {
    if (this.tempoClockMs > 0) return 0.5;
    if (this.blitzMs <= 0) return 1;
    // Roughly proportional to the turn, floored so a personality never becomes instant: the tells
    // are how the four characters read as people.
    return Math.max(0.3, Math.min(1, this.blitzMs / 12_000));
  }

  /** Draft undo/redo/reset — shared by the toolbar buttons, keyboard shortcuts and the e2e hook,
   * so the playlog record lives in one place instead of five. */
  private onUndo(): void {
    const before = this.cardPositions();
    if (this.editor?.undo()) {
      playSfx(this, 'sfx-pickup', 0.35);
      playlog.record('undo');
      this.refreshDraft(before);
    }
  }

  private onRedo(): void {
    const before = this.cardPositions();
    if (this.editor?.redo()) {
      playSfx(this, 'sfx-snap', 0.35);
      playlog.record('redo');
      this.refreshDraft(before);
    }
  }

  /**
   * MEXE-14/RECOVERY-09: a small draft resets immediately — undo already covers that case, so a
   * confirm step would just be friction. A draft with real work in it (RESET_CONFIRM_EDITS+ edits)
   * arms instead of firing: the reason line names it, and a second tap within RESET_ARM_MS commits
   * it. No modal — experimentation stays uninterrupted, the cost of a mistake is just one more tap.
   */
  private onReset(): void {
    if (!this.editor) return;
    const edits = this.editor.historyLength() - 1;
    const armed = this.ui.resetArmedUntil > this.time.now;
    if (edits >= RESET_CONFIRM_EDITS && !armed) {
      const until = this.time.now + RESET_ARM_MS;
      this.ui.resetArmedUntil = until;
      this.reasonText.setText(t('mobile.resetConfirm'));
      this.fitReasonBackdrop();
      debugApi.reasonLine = this.reasonText.text;
      // N7: arming is a neutral "are you sure", not a rejection — sfx-invalid is the punishment
      // sound used elsewhere for a blocked action, wrong cue for this. sfx-pickup is the same
      // neutral cue MEXE-17's reverse-commit already reuses.
      playSfx(this, 'sfx-pickup', 0.35);
      // N7: a visible armed state on the button itself (reused from the "chosen" ring elsewhere),
      // plus the timer that clears both it and the reason line when the arm window lapses — before
      // this, the line kept claiming the button was armed long after it had silently disarmed.
      this.resetBtn?.setSelected(true);
      this.time.delayedCall(RESET_ARM_MS, () => {
        if (this.ui.resetArmedUntil !== until || this.ui.sceneGone) return; // re-armed or reset already fired
        this.ui.resetArmedUntil = 0;
        this.resetBtn?.setSelected(false);
        if (this.editor) this.renderAll();
      });
      return;
    }
    this.ui.resetArmedUntil = 0;
    this.resetBtn?.setSelected(false);
    const before = this.cardPositions();
    playSfx(this, 'sfx-drop', 0.4);
    this.editor.reset();
    playlog.record('reset');
    this.refreshDraft(before);
  }

  /** Back to 1x / offset 0 / no focus — called on turn start, an orientation flip, and scene
   * shutdown so zoomed/panned/focused view state never survives past the board it described. */
  private resetZoomPan(): void {
    this.zoomLevel = 0;
    this.tablePan = 0;
    this.tableContentH = 0;
    this.focusedMeldId = null;
    this.pinchStartDist = null;
  }

  private handleTablePinch(): void {
    if (this.config.tutorial || this.ui.mexeEditorOpen || this.focusedMeldId !== null) return;
    const p1 = this.input.pointer1;
    const p2 = this.input.pointer2;
    if (!p1?.isDown || !p2?.isDown) {
      this.pinchStartDist = null;
      return;
    }
    const midX = (p1.worldX + p2.worldX) / 2;
    const midY = (p1.worldY + p2.worldY) / 2;
    if (!this.inTableArea(midX, midY)) return;
    this.cancelActiveDrag();
    const dist = Math.hypot(p1.worldX - p2.worldX, p1.worldY - p2.worldY);
    if (this.pinchStartDist === null) {
      this.pinchStartDist = dist;
      return;
    }
    const step = pinchZoomStep(this.pinchStartDist, dist, this.zoomLevel);
    if (!step.consumed) return;
    this.pinchStartDist = dist;
    this.zoomLevel = step.level;
    haptic('tick');
    playlog.record('zoom', { level: step.level });
    this.renderAll();
  }

  private onZoomIn(): void {
    const next = zoomStepIn(this.zoomLevel);
    if (next === this.zoomLevel) return;
    playlog.record('zoom', { level: next });
    this.zoomLevel = next;
    this.renderAll();
  }

  private onZoomOut(): void {
    const next = zoomStepOut(this.zoomLevel);
    if (next === this.zoomLevel) return;
    playlog.record('zoom', { level: next });
    this.zoomLevel = next;
    this.renderAll();
  }

  /** Entry/exit for the focused Mexe editor. A no-op with no live editor (opponent's turn, or an
   * online player mid-pending) — same interactive gate every other draft mutation honours. Never
   * discards draft state: the draft lives in DraftEditor, untouched by this toggle either way. */
  private toggleMexeEditor(): void {
    if (!this.editor) return;
    this.ui.mexeEditorOpen = !this.ui.mexeEditorOpen;
    // Claim the room's one-off Mexe extension. The server grants it at most once per turn and to
    // the active seat only, so re-opening the editor cannot be used to hold a turn open.
    if (this.ui.mexeEditorOpen && this.online && this.state().activePlayerIndex === this.localSeat) {
      this.net!.mexeStarted();
    }
    this.ui.selectedCardId = null;
    playSfx(this, 'sfx-snap', 0.3);
    playlog.record(this.ui.mexeEditorOpen ? 'mexe:editorOpen' : 'mexe:editorClose');
    this.renderAll();
  }

  /** e2e hooks: drive the live editor from Playwright and re-render. */
  private bindMexeHooks(): void {
    const wrap = <A extends unknown[]>(fn: (...args: A) => boolean) => (...args: A): boolean => {
      const ok = fn(...args);
      this.renderAll();
      return ok;
    };
    debugApi.mexe = {
      playHandCard: wrap((cardId: string, meldId: string | null) => {
        // Same refusal the pointer paths get — the hook exists to drive the real gate, not a
        // quieter copy of it, so an e2e can assert what a player would actually see.
        if (!this.tutorialPermits({ type: 'playHandCard', cardId })) return this.tutorialRejected();
        return this.editor?.playHandCard(cardId, meldId) ?? false;
      }),
      moveTableCard: wrap((cardId: string, meldId: string | null) => {
        if (!this.tutorialPermits({ type: 'moveTableCard', cardId })) return this.tutorialRejected();
        return this.editor?.moveTableCard(cardId, meldId) ?? false;
      }),
      undo: wrap(() => {
        const ok = this.editor?.undo() ?? false;
        if (ok) playlog.record('undo');
        return ok;
      }),
      feito: () => {
        if (!this.tutorialPermits({ type: 'feito' })) return this.tutorialRejected();
        const ok = this.editor?.canConfirm().ok ?? false;
        if (ok) this.onFeito();
        return ok;
      },
      comprar: () => this.onComprar(),
      getDraft: () => this.editor?.getDraft() ?? null,
      // Verification-only reads (Phase 12) — mirror what the drag highlights use, never mutate anything.
      cardPos: (cardId: string) => {
        const s = this.cardSprites.find((c) => c.getData('cardId') === cardId);
        return s ? { x: s.x, y: s.y } : null;
      },
      meldPos: (meldId: string) => {
        const z = this.meldZones.find((m) => m.meldId === meldId);
        return z ? { x: z.rect.centerX, y: z.rect.centerY } : null;
      },
      selection: () => this.ui.selectedCardId,
      snapTargets: (cardId: string) =>
        this.computeSnapTargetsFor(cardId).map((tg) => ({ meldId: tg.meldId, status: tg.status, reason: tg.reason })),
      // Phase 14 Wave B — verification-only reads for the helper-mode UI.
      helperMode: () => settings.helperMode(),
      selectionTargets: () =>
        this.selectionTargets.map((tg) => ({ meldId: tg.meldId, status: tg.status, reason: tg.reason })),
      // Phase 14 Wave C — focused Mexe editor (portrait).
      editorOpen: () => this.ui.mexeEditorOpen,
      openEditor: () => {
        if (this.editor && !this.ui.mexeEditorOpen) this.toggleMexeEditor();
      },
      closeEditor: () => {
        if (this.editor && this.ui.mexeEditorOpen) this.toggleMexeEditor();
      },
      editorMeldId: () => this.ui.mexeEditorMeldId ?? null,
      editorScroll: () => this.ui.mexeEditorScroll,
      handScroll: () => this.ui.handScroll,
      // Phase 14 Wave D — table zoom/pan/focus, verification-only reads.
      zoomLevel: () => this.zoomLevel,
      panOffset: () => this.tablePan,
      focusedMeldId: () => this.focusedMeldId,
      problemHighlightMeldId: () => this.ui.problemHighlightMeldId,
      // Phase 14 Wave E: whether a card sprite currently carries the zoomed-table geometry mask —
      // lets e2e prove a dragged sprite drops the mask mid-drag instead of visually clipping.
      cardMasked: (cardId: string) => {
        const s = this.cardSprites.find((c) => c.getData('cardId') === cardId);
        // Masking now lives on the shared tableContainer, not per-sprite (CI perf fix) — a card
        // is effectively masked exactly when it's still a child of that container.
        if (!s) return null;
        return this.tableContainer != null && s.parentContainer === this.tableContainer;
      },
      // D4: proves a mid-drag orientation flip (or any other render) never orphans the drag
      // layer — see cancelActiveDrag's call inside renderAll().
      dragArtifactCount: () => this.dragZoneHighlights.length + (this.dragShadow ? 1 : 0) + (this.dragTableOutline ? 1 : 0),
      // D13: sprite.input only exists once makeCardSprite() was told `interactive: true` — the
      // one true readout of whether a card actually accepts pointer input right now.
      cardInteractive: (cardId: string) => {
        const s = this.cardSprites.find((c) => c.getData('cardId') === cardId);
        return s ? s.input != null : null;
      },
    };
  }

  /** Resolves `cardId` against the live draft (table melds, then remaining hand) and runs the pure
   * snap model once. Shared by dragstart and the debug-api readback so they can never disagree. */
  private computeSnapTargetsFor(cardId: string): SnapTarget[] {
    if (!this.editor) return [];
    const draft = this.editor.getDraft();
    const card =
      draft.melds.flatMap((m) => m.cards).find((c) => c.id === cardId) ??
      this.editor.getRemainingHand().find((c) => c.id === cardId);
    if (!card) return [];
    return computeSnapTargets(draft, card);
  }

  /**
   * Board regions for this scene. Portrait has no spare column for the tutorial panel, so in
   * tutorial mode the table starts below the panel's band instead of underneath it — otherwise
   * the panel (depth 300) would cover the very melds the step is talking about.
   */
  private regionsForMode(): GameRegions {
    const r = gameRegions(view());
    if (!this.tutorialDirector) return r;
    if (!r.portrait) {
      // Landscape parks the step panel in the right column (y2-178), which is where the reason
      // line is bottom-anchored at y191 — its upper lines drew through the panel. Same strip the
      // touch layout already uses.
      return { ...r, reason: wideReason(r.w) };
    }
    const shift = r.tutorialPanel.y + r.tutorialPanel.h + 4 - r.tableTop;
    return { ...r, tableTop: r.tableTop + shift, tableAreaH: r.tableAreaH - shift };
  }

  /** Tutorial-mode action gate — always true outside a tutorial. */
  private tutorialAllows(action: TutorialAction): boolean {
    if (!this.tutorialDirector) return true;
    return this.tutorialDirector.isAllowed(action);
  }

  /**
   * The gate every *action* path uses. Same answer as `tutorialAllows`, plus the one side effect
   * that belongs to acting rather than rendering: a permitted action retires the refusal notice,
   * because the player has moved on from whatever the lesson turned down. Kept separate from
   * `tutorialAllows` because that one also runs during render (button enablement), where clearing
   * would erase the notice before the same frame drew it.
   */
  private tutorialPermits(action: TutorialAction): boolean {
    if (!this.tutorialAllows(action)) return false;
    this.tutorialDirector?.clearBlocked();
    return true;
  }

  /**
   * What a refused tutorial interaction does. The sound alone said "no" to nobody playing muted,
   * and said nothing at all about what to do instead — so the refusal is also written into the
   * step panel (renderTutorialOverlay) and stays there until the player does something the step
   * accepts. The draft is untouched: refusing is not undoing, so retrying costs nothing.
   */
  private tutorialReject(): void {
    this.tutorialDirector?.noteBlocked();
    playSfx(this, 'sfx-invalid', 0.15);
    this.renderAll();
  }

  /** `tutorialReject()` for the debug hooks, which have to answer "did anything happen" — always
   * false, because a refusal changes nothing. */
  private tutorialRejected(): false {
    this.tutorialReject();
    return false;
  }

  /** cardId -> meld it currently sits in, for diffing one table position against the next. */
  private static meldOf(state: GameState): Map<string, string> {
    const m = new Map<string, string>();
    for (const meld of state.table) for (const c of meld.cards) m.set(c.id, meld.id);
    return m;
  }

  /**
   * Record what the opponent just did: every table card that is new or changed meld, plus a
   * one-line summary. Both stay on screen for the whole of the local player's turn (the moment
   * they edit or end it, the note is stale and gets cleared), so a rearranged table can be read
   * rather than re-derived.
   */
  private noteOpponentMove(before: GameState, after: GameState, seat: number): void {
    const prev = GameScene.meldOf(before);
    const changed = new Set<string>();
    for (const [id, meldId] of GameScene.meldOf(after)) if (prev.get(id) !== meldId) changed.add(id);
    this.ui.lastMoveIds = changed;
    const name = after.players[seat]?.name ?? '';
    const played = (before.players[seat]?.hand.length ?? 0) - (after.players[seat]?.hand.length ?? 0);
    const moved = Math.max(0, changed.size - Math.max(0, played));
    const explain = settings.get().aiExplain;
    // 'off' hides only AI narration — a hot-seat or online opponent's move still gets its line,
    // because there the text is the only record of what the other person did.
    if (this.ui.lastAiReason !== null && explain === 'off') {
      this.setLastMoveLine('');
      return;
    }
    let text = t(lastMoveKey(played, moved), { name, n: Math.max(0, played), m: moved });
    if (this.ui.lastAiReason !== null && explain === 'detailed') text += ` ${t(`ai.why.${this.ui.lastAiReason}`)}`;
    this.setLastMoveLine(text);
  }

  private setLastMoveLine(text: string): void {
    this.lastMoveText?.setText(text);
    if (!this.lastMoveBg || !this.lastMoveText) return;
    if (!text) {
      this.lastMoveBg.setVisible(false);
      return;
    }
    this.lastMoveBg.setSize(this.lastMoveText.width + 10, this.lastMoveText.height + 4).setVisible(true);
  }

  private clearLastMove(): void {
    if (this.ui.lastMoveIds.size === 0 && !this.lastMoveText?.text) return;
    this.ui.lastMoveIds = new Set();
    this.setLastMoveLine('');
  }

  /**
   * One AI turn: the decision and its routing to an action belong to `LocalMatch`, which is why
   * this method contains nothing but the pacing, the character's line and the animation. A search
   * that yielded past the end of the match comes back `stale` and paints nothing.
   */
  private async runAiTurn(personality: Personality): Promise<void> {
    const before = this.state();
    const player = before.players[before.activePlayerIndex]!;
    const actingSeat = before.activePlayerIndex;
    // Where the cards sit before the AI touches anything, so its move can be replayed as movement
    // rather than simply appearing as a different board.
    const boardBefore = this.cardPositions();
    const result = await this.match!.runAiTurn(personality, settings.get().aiDifficulty);
    if (result.kind === 'stale' || this.ui.sceneGone) return;
    if (result.kind === 'fallback') {
      // The AI must never be able to break the match; it drew instead. Say so out loud.
      debugApi.errors.push(`ai fallback: ${result.error}`);
      this.showEmote(actingSeat, 'annoyed');
    } else {
      const { decision } = result;
      debugApi.lastAiThought = decision.explanation;
      this.ui.lastAiReason = decision.reason?.key ?? 'draw';
      const style = PERSONALITY_STYLE[personality];
      if (decision.kind === 'confirm') {
        const played = decision.draft.handCardsPlayed.length;
        const remaining = player.hand.length - played;
        const playedMany = played >= 3;
        const lineMoment = remaining <= 2 ? 'nearWin' : playedMany ? 'bigPlay' : null;
        this.showEmote(actingSeat, playedMany ? style.emoteBig : style.emoteSmall, lineMoment, personality);
        playSfx(this, 'sfx-feito');
        const { key, params } = summarizeMoveKey(before.table, decision.draft.melds, played);
        this.ui.lastConfirmedMoveText = t(key, { name: player.name, ...params });
      } else {
        this.showEmote(actingSeat, style.emoteDraw, 'forcedDraw', personality);
        playSfx(this, 'sfx-draw');
        this.ui.lastConfirmedMoveText = null; // a stalemate win has no meld play to describe
      }
    }
    // Set the readback above *before* this: onWin() reads lastConfirmedMoveText synchronously.
    this.afterLocalAction(result.outcome);
    this.noteOpponentMove(before, this.state(), actingSeat);
    // presentAiMove does the re-render itself, so that the new board can be animated in from the
    // old positions rather than replacing it.
    this.presentAiMove(before, this.state(), actingSeat, boardBefore);
  }

  private onWin(): void {
    const state = this.state();
    const winner = state.players.find((p) => p.id === state.winnerId)!;
    // JUICE-06: a short held beat before the BATER sting, so it reads as an earned impact instead
    // of firing in the same frame the winning card touched the table. Scales to 0 under reduced
    // motion — the sound still plays, it just loses the wind-up, which carries no information.
    this.time.delayedCall(feelMs('fast'), () => playSfx(this, 'sfx-win'));
    if (this.tutorialDirector) {
      // stay in-scene: the overlay shows the BATEU banner + REPLAY/SKIP instead of leaving to WinScene
      this.renderAll();
      return;
    }
    const perPlayer = playlog.summary().perPlayer;
    const stalemate = winner.hand.length > 0;
    const results = state.players.map((p, i) => ({
      name: p.name,
      cardsLeft: p.hand.length,
      isWinner: p.id === state.winnerId,
      avatarKey: this.avatarKey(i),
      personality: this.personalities[i] ?? undefined,
      ...playerStats(p.id, perPlayer),
    }));
    // Local matches keep a running tally per character, so a rematch can say who is ahead.
    // Skipped online and in the tutorial: neither is a match against one of the four characters.
    if (!this.online) {
      const humanWon = state.winnerId === state.players[this.localSeat]?.id;
      for (const [i, personality] of this.personalities.entries()) {
        if (personality && i !== this.localSeat) settings.recordMatchResult(personality, humanWon);
      }
    }
    // END-12: FEEL's own docs name victory as a `major`-band moment (FEEL's `major` comment:
    // "FEITO, BATER, victory") — reusing that band instead of a bespoke 400ms gives the winning
    // move's own animation (now fully played out, see presentAiMove/playFeitoConfirmFx) room to
    // actually land on screen before results appear, and it still respects reduced motion since
    // feelMs already scales by motionScale.
    this.time.delayedCall(Math.max(400, feelMs('major')), () => {
      gotoScene(this, 'win', {
        winnerName: winner.name,
        stalemate,
        config: this.config,
        results,
        winningMoveText: stalemate ? '' : (this.ui.lastConfirmedMoveText ?? ''),
        // The board as it finished, so the results screen can show what the match actually ended on.
        finalTable: state.table,
      });
    });
  }

  // ---------- static UI ----------

  private buildStaticUi(): void {
    this.staticUi = [];
    this.mexeToggleBtn = undefined; // stale handle after a relayout destroys the previous build

    const playerCount = this.state().players.length;
    // Local cosmetic choice — purely visual, never affects rules/protocol. Missing art (theme
    // not shipped yet) degrades to the default table rather than a broken/blank image. Read here
    // (not cached) so a mid-match table-theme change (D12) picks it up on the next relayout.
    const tableKey = cosmeticTextureKey(TABLE_THEMES, settings.cosmetics().tableTheme, DEFAULT_TABLE_THEME, debugApi.missingAssets);
    // Cover-fit, not stretch: the table art is authored 480x270, and squashing it into the
    // 270x480 portrait world smears the baked-in props. Identity in landscape.
    const bg = coverBackground(this, tableKey);
    // calm the busy tablecloth/props so cards and HUD stay readable
    const dim = this.add.rectangle(this.r.w / 2, this.r.h / 2, this.r.w, this.r.h, SURFACE.base, playerCount > 2 ? 0.22 : 0.08);
    // near-opaque top bar: baked-in table props (mug/etc.) sit right behind this strip in some
    // backgrounds — keep it solid enough that avatars/names never fight prop art for legibility.
    const topBar = this.add.rectangle(this.r.w / 2, this.r.barH / 2, this.r.w, this.r.barH, SURFACE.base, 0.88);
    this.staticUi.push(bg, dim, topBar);
    if (!this.r.portrait) {
      // Landscape-only felt dressing, both keyed to the 480x270 art: a dim patch behind the
      // right-hand action column, and a prop covering a paint smudge on the boteco felt. Portrait
      // reframes that art entirely (and puts the action bar along the bottom), so neither lands
      // where it was drawn for — the portrait board dims the whole table instead.
      this.staticUi.push(this.add.rectangle(this.r.w - 36, 226, 72, 96, SURFACE.base, 0.55));
      if (playerCount <= 2) {
        this.staticUi.push(this.add.image(60, 60, 'prop-dominoes').setDisplaySize(32, 24).setDepth(1));
      }
    }

    // opaque backdrop behind the whole FEITO/COMPRAR/undo cluster: table backgrounds bake props
    // (e.g. a cookie plate in the 4p kitchen) right under this column, and the disabled-reason
    // tooltip must stay readable regardless of what's drawn there.
    const ap = this.r.actionPanel;
    const panel = this.add.graphics();
    panel.fillStyle(SURFACE.overlay, 0.82);
    if (this.r.portrait) {
      // portrait's bottom bar is a plain full-width strip, not a floating card — a rounded rect
      // there would leave visible corners of table art poking through.
      panel.fillRect(ap.x, ap.y, ap.w, ap.h);
      panel.lineStyle(1, CHROME_GOLD, 0.35);
      panel.strokeRect(ap.x, ap.y, ap.w, ap.h);
    } else {
      panel.fillRoundedRect(ap.x, ap.y, ap.w, ap.h, 4);
      panel.lineStyle(1, CHROME_GOLD, 0.35);
      panel.strokeRoundedRect(ap.x, ap.y, ap.w, ap.h, 4);
    }

    // Same backdrop for the touch-landscape top cluster (gear / zoom / reset / Mexe toggle),
    // which sits on bare table art. Skipped in tutorial mode: the step panel already owns that
    // column there, and gear/zoom aren't built at all (see below).
    const cp = this.r.controlPanel;
    if (cp && !this.config.tutorial) {
      panel.fillStyle(SURFACE.overlay, 0.82);
      panel.fillRoundedRect(cp.x, cp.y, cp.w, cp.h, 4);
      panel.lineStyle(1, CHROME_GOLD, 0.35);
      panel.strokeRoundedRect(cp.x, cp.y, cp.w, cp.h, 4);
    }

    this.feitoBtn = new PixelButton(this, this.r.feito.x, this.r.feito.y, t('game.feito'), () => this.onFeito(), {
      textureBase: 'btn-feito', w: this.r.feito.w, h: this.r.feito.h, size: this.r.feito.size, tooltip: t('tooltip.feito'),
      onBlocked: () => this.onFeitoBlocked(),
    });
    this.comprarBtn = new PixelButton(this, this.r.comprar.x, this.r.comprar.y, t('game.comprar'), () => this.onComprar(), {
      textureBase: 'btn-comprar', w: this.r.comprar.w, h: this.r.comprar.h, size: this.r.comprar.size, tooltip: t('tooltip.comprar'),
    });
    // COMMIT-01: commit play removes the history controls outright rather than greying them. A
    // dead button on a 7s turn is a target a player will still hit; an absent one is an answered
    // question. Online rooms never take part — the server advertises no such ruleset yet.
    const commitPlay = settings.get().commitPlay && !this.online;
    const undoBtn = new PixelButton(this, this.r.undo.x, this.r.undo.y, '↶', () => this.onUndo(), { textureBase: 'btn-small', w: this.r.undo.w, h: this.r.undo.h, size: this.r.undo.size, color: ACTION.icon, tooltip: t('tooltip.undo') });
    this.undoBtn = undoBtn;
    const redoBtn = new PixelButton(this, this.r.redo.x, this.r.redo.y, '↷', () => this.onRedo(), { textureBase: 'btn-small', w: this.r.redo.w, h: this.r.redo.h, size: this.r.redo.size, color: ACTION.icon, tooltip: t('tooltip.redo') });
    this.redoBtn = redoBtn;
    // N8: tooltip flips below the button — "above" (the default) sits right over DRAW/COMPRAR,
    // which reset's row is directly beneath in every layout.
    const resetBtn = new PixelButton(this, this.r.reset.x, this.r.reset.y, '⟲', () => this.onReset(), { textureBase: 'btn-small', w: this.r.reset.w, h: this.r.reset.h, size: this.r.reset.size, color: ACTION.discard, tooltip: t('tooltip.reset'), tooltipSide: 'below' });
    this.resetBtn = resetBtn;
    if (commitPlay) {
      for (const btn of [undoBtn, redoBtn, resetBtn]) btn.setVisible(false).disableInteractive();
    }

    // shifted off the corner: at (18,254) the table-frame art clipped this icon on both edges.
    // Remains interactive off-turn too so players can cycle Suit -> Rank -> Melds while waiting.
    const sortBtn = new PixelButton(this, this.r.sort.x, this.r.sort.y, sortGlyph(this.sortMode), () => {
      this.sortMode = nextSortMode(this.sortMode);
      sortBtn.setLabel(sortGlyph(this.sortMode));
      haptic('tick');
      this.renderAll();
    }, { textureBase: 'btn-small', w: this.r.sort.w, h: this.r.sort.h, size: this.r.sort.size, color: ACTION.icon, tooltip: t('tooltip.sort') });
    this.sortBtn = sortBtn;

    this.staticUi.push(panel, this.feitoBtn, this.comprarBtn, undoBtn, redoBtn, resetBtn, sortBtn);

    if (!this.config.tutorial) {
      // Focused Mexe editor toggle (Phase 14 Wave C; landscape support added later) — both
      // orientations. Skipped in tutorial mode for the same reason as the gear and zoom buttons
      // below: the step panel covers this strip (r.tutorialPanel spans y2-178), so the button
      // would sit under it and be untappable.
      this.mexeToggleBtn = new PixelButton(this, this.r.mexeToggle.x, this.r.mexeToggle.y, t('mobile.editorToggle'), () => this.toggleMexeEditor(), {
        textureBase: 'btn-small', w: this.r.mexeToggle.w, h: this.r.mexeToggle.h, size: this.r.mexeToggle.size, color: ACTION.icon, tooltip: t('tooltip.mexeEditor'),
      });
      this.staticUi.push(this.mexeToggleBtn);

      // tutorial mode uses the whole right column for its step panel — no room for the gear there (Esc still opens pause)
      const gearBtn = new PixelButton(this, this.r.gear.x, this.r.gear.y, '⚙', () => this.togglePause(), {
        textureBase: 'btn-small', w: this.r.gear.w, h: this.r.gear.h, size: this.r.gear.size, color: ACTION.icon, tooltip: t('tooltip.settings'),
      });
      // Table zoom (Phase 14 Wave D) — tutorial melds are always few, so tutorial mode keeps this
      // free strip for its step panel instead (same gate as the gear button above).
      this.zoomInBtn = new PixelButton(this, this.r.zoomIn.x, this.r.zoomIn.y, '+', () => this.onZoomIn(), {
        textureBase: 'btn-small', w: this.r.zoomIn.w, h: this.r.zoomIn.h, size: this.r.zoomIn.size, color: ACTION.icon, tooltip: t('tooltip.zoomIn'),
      });
      this.zoomOutBtn = new PixelButton(this, this.r.zoomOut.x, this.r.zoomOut.y, '−', () => this.onZoomOut(), {
        textureBase: 'btn-small', w: this.r.zoomOut.w, h: this.r.zoomOut.h, size: this.r.zoomOut.size, color: ACTION.icon, tooltip: t('tooltip.zoomOut'),
      });
      this.staticUi.push(gearBtn, this.zoomInBtn, this.zoomOutBtn);
    }

    // Opaque backdrop, sized to the text in renderAll: the reason can grow to several lines (the
    // beginner checklist) and then reaches past its band onto table art, where yellow-on-green is
    // not readable on its own.
    this.reasonBg = this.add.rectangle(this.r.reason.x, this.r.reason.y, 10, 10, SURFACE.overlay, 0.8).setDepth(48).setVisible(false);
    this.reasonText = this.add
      .text(this.r.reason.x, this.r.reason.y, '', { ...fontStyle(this.r.reason.size, CHROME_GOLD_TEXT), align: 'center', wordWrap: { width: this.r.reason.wrap } })
      .setOrigin(0.5, this.r.reason.originY)
      .setDepth(49);
    this.reasonBg.setOrigin(0.5, this.r.reason.originY);
    // bolder turn prompt: its own row below the avatar strip (not overlapping opponent name/avatar
    // cells at 3-4p) with an opaque pill behind the text (resized in renderAll) so "Sua vez" / the
    // AI's name always reads clearly regardless of what's behind it.
    this.bannerBg = this.add.rectangle(this.r.banner.x, this.r.banner.y, 10, 10, SURFACE.overlay, 0.78).setDepth(49);
    this.banner = label(this, this.r.banner.x, this.r.banner.y, '', 11, CHROME_GOLD_TEXT).setDepth(50);
    // one-line readback of the opponent's last action, just above the table (with a pill backdrop
    // so light table props like the folded napkin never wash the text out).
    const prevMoveLine = this.lastMoveText?.text ?? '';
    this.lastMoveBg = this.add.rectangle(this.r.lastMove.x, this.r.lastMove.y, 10, 10, SURFACE.overlay, 0.72).setDepth(49).setVisible(false);
    this.lastMoveText = this.add
      .text(this.r.lastMove.x, this.r.lastMove.y, '', { ...fontStyle(8, TEXT.muted), align: 'center', wordWrap: { width: this.r.lastMove.wrap } })
      .setOrigin(0.5)
      .setDepth(50);
    this.setLastMoveLine(prevMoveLine);
    this.staticUi.push(this.reasonBg, this.reasonText, this.bannerBg, this.banner, this.lastMoveBg, this.lastMoveText);

    // The turn clock is not an online-only widget any more: a local Blitz match runs the same
    // readout off its own deadline. Built before the online block so both paths share one ticker.
    // Rebuilt with the rest of the static UI: buildStaticUi re-runs on every orientation flip, and
    // a Tempo row left behind would sit at the previous layout's coordinates (D6).
    if (this.tempoClockMs > 0) this.renderTempoButtons();
    if (this.online || this.locallyTimed()) {
      const slot = this.online ? this.r.onlineTimer : this.r.speedClock;
      this.onlineTimerText = label(this, slot.x, slot.y, '', this.online ? 8 : 10, TEXT.muted)
        .setOrigin(0, 0.5)
        .setDepth(600)
        .setVisible(false);
      this.staticUi.push(this.onlineTimerText);
      // The clock face is the Panic Button offline: one more button on a HUD this tight buys a
      // collision, and the thing a panicking player is already looking at is the clock. Sized to
      // the coarse-pointer target (44x34) so it stays clear of portrait's top-right gear button.
      this.onlineTimerText
        .setInteractive(new Phaser.Geom.Rectangle(-6, -17, 44, 34), Phaser.Geom.Rectangle.Contains)
        .on('pointerdown', () => this.onPanic());
      // 250 ms, not a per-frame update: the readout has one-second resolution, and a timer event
      // stops with the scene instead of outliving it the way a bare setInterval would.
      // D6: buildStaticUi() re-runs on every viewport:changed (relayout) — without removing the
      // previous ticker first, each rotation left the old one running forever alongside the new
      // one, one extra 250ms loop per flip.
      this.onlineTimerEvent?.remove();
      this.onlineTimerEvent = this.time.addEvent({ delay: 250, loop: true, callback: () => this.updateTurnTimer() });
      // Backing strip, not bare text: the notice sits over baked-in table props (napkin, mug) and
      // the longer connection sentences were unreadable against them. Hidden entirely while empty,
      // so the strip never shows as a stray blob (see paintNotice).
      this.onlineNoticeText = this.add
        .text(this.r.onlineNotice.x, this.r.onlineNotice.y, '', {
          // TEXT.accent, not STATUS_COLOR.incomplete's gold: this strip carries connection news,
          // not a meld's legality — reusing a status colour as chrome is what the token layer exists
          // to stop (src/ui/tokens.ts).
          ...fontStyle(8, TEXT.accent),
          align: 'center',
          wordWrap: { width: this.r.onlineNotice.wrap },
          backgroundColor: 'rgba(26,15,10,0.85)',
          padding: { x: 4, y: 2 },
        })
        .setOrigin(0.5)
        .setDepth(600)
        .setVisible(false);
      this.staticUi.push(this.onlineNoticeText);
    }

    if (this.online) {
      // small corner connection indicator — never a modal
      this.onlineStatusDot = this.add.circle(this.r.onlineDot.x, this.r.onlineDot.y, 3, STATE_FILL.success).setDepth(600);
      // named, not just a colored dot: a local/AI/tutorial match never shows this, so its mere
      // presence — not just its color — is the "you are online" tell (task: never ambiguous).
      const onlineLabel = label(this, this.r.onlineDot.x + 10, this.r.onlineDot.y, t('game.onlineBadge'), 6, TEXT.dim).setOrigin(0, 0.5).setDepth(600);
      this.staticUi.push(this.onlineStatusDot, onlineLabel);
    }
  }

  /** Single set point for the online notice: an empty message hides the whole object, so its
   * backing strip never lingers as an empty box over the table. */
  /**
   * The server ended someone's turn for them. The authoritative result already arrived as a
   * state_sync (which threw away whatever draft this client had), so this is only the sentence
   * that explains it — a different one when the local player still had a draft on screen, because
   * from their side the table visibly snapped back.
   */
  private onOnlineTurnTimeout(roomSeat: number): void {
    if (!this.online) return;
    // ONLINE-14: whether this timeout is the one that ends the match, and how much allowance is
    // left if it is not, is the session's policy over the last synced frame — not a rule this
    // screen re-derives.
    const result = this.online.timeout(roomSeat);
    const seat = result.seat;
    if (seat === this.localSeat) {
      const hadDraft = (this.editor?.getDraft().handCardsPlayed.length ?? 0) > 0 || this.ui.mexeEditorOpen;
      this.setOnlineNotice(t(hadDraft ? 'online.timeout.selfReset' : 'online.timeout.self'));
    } else {
      const name = this.state().players[seat]?.name ?? '';
      this.setOnlineNotice(t('online.timeout.other', { name }));
    }
    // Remembered so the `room_closed` that follows can show the specific "match ended" copy
    // instead of the generic one.
    this.ui.pendingMissedLimitClose = result.endsMatch;
    if (result.warning) {
      const name = this.state().players[seat]?.name ?? '';
      const { missed, left } = result.warning;
      this.noticeTimer = this.time.delayedCall(2500, () =>
        this.setOnlineNotice(t('online.missedWarning', { name, n: missed, left }), 2500));
    } else {
      this.noticeTimer = this.time.delayedCall(4000, () => this.setOnlineNotice(''));
    }
  }

  /** One-second-resolution readout of the server's clock. Never authoritative: it renders
   * `turnDeadlineAt`, which only a server state_sync can move, and reaching zero here does
   * nothing but show 0s until the server's own tick lands. */
  private updateTurnTimer(): void {
    if (!this.onlineTimerText) return;
    // The pause overlay stops a local clock, and it is only credited back when the overlay closes.
    if (this.ui.pauseOpen && this.locallyTimed()) return;
    // The arithmetic — and every threshold in it — lives in src/ui/turn-clock.ts, where it is
    // unit-tested at its boundaries. What stays here is the two things only a scene can do:
    // paint the readout, and decide whether to make a sound.
    const clock = turnClockReadout(this.turnDeadlineAt, Date.now(), this.turnWarnMs, this.turnBudgetMs);
    // A local clock has no server tick to fall back on, so reaching zero here is the timeout. In
    // Blitz that is the outcome the server gives an online seat (MULTIPLAYER.md §7b): draw one card,
    // pass, any draft dropped with the turn. In Tempo the clock is survival, so it ends the match.
    if (this.locallyTimed() && clock.visible && clock.secs === 0 && this.state().phase === 'playing') {
      // Last Breath first: one extra window per turn, granted by the clock itself rather than by
      // anything the player has to press. Once per turn by construction (the flag rides on the
      // clock), so it cannot chain into a turn that never ends.
      if (this.tempoClockMs > 0) {
        // Tempo's Last Breath costs Tempo: a seat that banked power survives on it, once per turn,
        // and a seat that spent everything on Surge does not. Same conversion Recover uses, which
        // is also Tempo's Panic Button — one mechanic, not three.
        const saved = this.lastBreathTaken ? null : useTempo(this.tempo, TEMPO_DEFAULTS, 'recover');
        if (saved?.granted) {
          this.tempo = saved.state;
          this.tempoClockMs = saved.clockMs;
          this.turnDeadlineAt = Date.now() + saved.clockMs;
          this.turnBudgetMs = saved.clockMs;
          this.lastBreathTaken = true;
          playlog.record('speed:lastBreath', { mode: 'tempo' });
          this.setOnlineNotice(t('speed.lastBreath'), 2000);
          haptic('bump');
          this.renderTempoButtons();
          return;
        }
        // Out of time and out of power: Tempo's clock is survival, so that is the match.
        this.tempoClockMs = 0;
        this.turnDeadlineAt = null;
        this.onTempoLoss();
        return;
      }
      const breath = enterLastBreath(this.localClock(), this.assists);
      if (breath.entered) {
        this.turnDeadlineAt = Date.now() + this.assists.lastBreathMs;
        this.lastBreathTaken = true;
        playlog.record('speed:lastBreath', { mode: 'blitz' });
        this.setOnlineNotice(t('speed.lastBreath'), 2000);
        haptic('bump');
        return;
      }
      // Fold the timeout in before clearing the deadline: a turn the clock took is exactly the
      // turn that breaks the streak, and a cleared deadline would make the fold a no-op.
      this.noteRhythm();
      playlog.record('speed:timeout', { budgetMs: this.turnBudgetMs, streak: this.rhythm.streak });
      this.turnDeadlineAt = null;
      playSfx(this, 'sfx-invalid', 0.3);
      this.dispatch({ type: 'drawAndEndTurn', actorIndex: this.state().activePlayerIndex });
      return;
    }
    if (!clock.visible) {
      this.onlineTimerText.setVisible(false);
      return;
    }
    this.onlineTimerText
      .setVisible(true)
      .setText(t('online.turnTimeLeft', { secs: clock.secs }) + this.panicMarker() + this.speedMarkers() + this.rhythmMarker())
      .setColor(clock.tone === 'critical' ? TEXT.error : clock.tone === 'warning' ? TEXT.warning : TEXT.muted)
      .setScale(clock.scale);
    if (clock.tone !== 'muted' && clock.secs !== this.ui.lastTickSecond && clock.secs > 0) {
      this.ui.lastTickSecond = clock.secs;
      // Own turn only: a cue for someone else's clock is noise, and the setting is off by choice.
      if (this.state().activePlayerIndex === this.localSeat) {
        // Adrenaline: the cue leans harder as the window burns down, instead of one flat beep for
        // the whole of it. Volume only — the sound, the readout size and the buzz all stay
        // available, so a muted device and a reduced-motion device each keep a full channel.
        if (settings.get().timerTickSound) playSfx(this, 'sfx-snap', 0.2 + 0.25 * clock.adrenaline);
        // Third channel, never the only one: the readout already says it in size and in colour, so
        // a device that cannot vibrate (every iOS browser) loses nothing. Critical only — a buzz
        // every second of a 10s warning is a nag, not a cue.
        if (clock.tone === 'critical') haptic('tick');
      }
    }
  }

  /**
   * The local clock as the timing domain sees it. The scene tracks a deadline rather than a start
   * instant (that is what the readout needs), so this rebuilds the domain's view of it for the
   * one place that needs the whole clock rather than the time left.
   */
  private localClock(): TurnClock {
    return {
      startedAt: this.turnDeadlineAt === null ? null : 0,
      budgetMs: this.turnBudgetMs,
      bonusClaimed: false,
      lastBreathUsed: this.lastBreathTaken,
    };
  }

  /**
   * The Panic Button: one emergency extension, spent by tapping the clock. Refused by the domain
   * when it is disabled, already spent, or pressed with no turn on the clock, so a double tap
   * cannot buy two — and the refusal is silent by design, because the button is a clock face.
   */
  private onPanic(): void {
    if (this.turnDeadlineAt === null || this.state().activePlayerIndex !== this.localSeat) return;
    if (this.online) {
      // Online the button only asks: the server owns the clock, refuses a spent budget, and the
      // next state_sync is what actually moves the deadline. One control, two powers, in the order
      // a player wants them: the emergency extension first, and the freeze once that is spent.
      if (this.panicLeftHere() > 0) this.net?.usePanic();
      else if ((this.online.freezeLeft[this.localSeat] ?? 0) > 0) this.net?.useFreeze();
      return;
    }
    const result = usePanic(this.localClock(), this.assistState, this.assists);
    if (!result.granted) return;
    this.assistState = result.state;
    playlog.record('speed:panic', { leftMs: Math.max(0, this.turnDeadlineAt - Date.now()) });
    this.turnDeadlineAt += this.assists.panicMs;
    this.turnBudgetMs += this.assists.panicMs;
    playSfx(this, 'sfx-feito', 0.4);
    haptic('bump');
    this.setOnlineNotice(t('speed.panicUsed', { s: Math.round(this.assists.panicMs / 1000) }), 2000);
    this.updateTurnTimer();
  }

  /**
   * One decision, folded into Perfect Rhythm. Reads the clock this scene is already rendering, so
   * an untimed match (no deadline) simply leaves the streak alone. A timeout goes through here too
   * and breaks the streak, which is the point: the clock ran out.
   */
  private noteRhythm(): void {
    if (this.turnDeadlineAt === null || this.turnBudgetMs <= 0) return;
    const msLeft = Math.max(0, this.turnDeadlineAt - Date.now());
    const roomSettings = this.online?.settings;
    if (roomSettings && isTimeAttack(roomSettings)) {
      // No per-turn budget to take a fraction of: Time Attack keeps rhythm by the increment, so a
      // turn that paid for itself is a turn in rhythm.
      this.rhythm = noteTurnUsed(this.rhythm, this.turnBudgetMs - msLeft, roomSettings.incrementMs);
      return;
    }
    this.rhythm = noteTurnTaken(this.rhythm, startTurn(0, this.turnBudgetMs), msLeft);
  }

  /**
   * The local seat's Tempo clock hit zero. Survival is the whole mode, so the match is over: the
   * next seat is credited with the win, the result screen is the ordinary one, and nothing about
   * the board is rewritten — the cards stay exactly as the clock left them.
   */
  private onTempoLoss(): void {
    const state = this.state();
    const winner = state.players.find((_, i) => i !== this.localSeat);
    playSfx(this, 'sfx-invalid');
    this.setOnlineNotice(t('tempo.clockOut'));
    // The match is decided: no card may be played in the beat before the result screen.
    this.ui.presentingUntil = Infinity;
    this.editor = null;
    this.renderTempoButtons();
    this.renderAll();
    const perPlayer = playlog.summary().perPlayer;
    const results = state.players.map((p, i) => ({
      name: p.name,
      cardsLeft: p.hand.length,
      isWinner: p.id === winner?.id,
      avatarKey: this.avatarKey(i),
      personality: this.personalities[i] ?? undefined,
      ...playerStats(p.id, perPlayer),
    }));
    for (const [i, personality] of this.personalities.entries()) {
      if (personality && i !== this.localSeat) settings.recordMatchResult(personality, false);
    }
    this.time.delayedCall(Math.max(400, feelMs('major')), () => {
      gotoScene(this, 'win', {
        winnerName: winner?.name ?? '',
        stalemate: false,
        config: this.config,
        results,
        finalTable: state.table,
      });
    });
  }

  /** Tempo's three abilities, as a row of buttons that says what each one costs. Rebuilt per turn
   * (costs do not change, affordability does), and absent entirely outside a Tempo match. */
  private renderTempoButtons(): void {
    for (const o of this.tempoRow) o.destroy();
    this.tempoRow = [];
    if (this.tempoClockMs <= 0 || this.state().activePlayerIndex !== this.localSeat) return;
    const abilities: { key: TempoAbility; glyph: string }[] = [
      { key: 'freeze', glyph: '\u2744' },
      { key: 'recover', glyph: '+' },
      { key: 'surge', glyph: '\u26a1' },
    ];
    // Tempo's two other numbers, in words, on the same row as the powers they pay for.
    const level = heatLevel(this.tempo.heat, TEMPO_HEAT);
    const hud = label(this, this.r.tempoHud.x, this.r.tempoHud.y,
      t('tempo.hud', { tempo: this.tempo.tempo, heat: t(`tempo.heat.${level}`) }), 8,
      level === 'overheat' ? TEXT.error : level === 'hot' ? TEXT.warning : TEXT.muted).setOrigin(0, 0.5);
    this.tempoRow.push(hud);
    abilities.forEach(({ key, glyph }, i) => {
      const spec = this.r.tempoButtons[i]!;
      const cost = tempoCost(TEMPO_DEFAULTS, key);
      const afford = this.tempo.tempo >= cost && heatLevel(this.tempo.heat, TEMPO_HEAT) !== 'overheat';
      // The cost is on the face, so what a power takes is never a thing to remember.
      const btn = new PixelButton(this, spec.x, spec.y, `${glyph}${cost}`, () => this.onTempoAbility(key), {
        textureBase: 'btn-small', w: spec.w, h: spec.h, size: spec.size,
        color: afford ? ACTION.primary : ACTION.secondary,
        tooltip: t(`tempo.${key}`),
      });
      btn.setAlpha(afford ? 1 : 0.55);
      this.tempoRow.push(btn);
    });
  }

  /** Spend Tempo. The domain refuses what cannot be paid for, what is already running and
   * anything at all while the seat is overheated — the lockout Overheat exists to be. */
  private onTempoAbility(ability: TempoAbility): void {
    if (this.tempoClockMs <= 0 || this.state().activePlayerIndex !== this.localSeat) return;
    const result = useTempo(this.tempo, TEMPO_DEFAULTS, ability);
    if (!result.granted) {
      playSfx(this, 'sfx-invalid', 0.3);
      return;
    }
    this.tempo = result.state;
    // Clock, budget and deadline move together: the turn is charged `budget - left`, so a deadline
    // moved alone would refund the time already spent on this turn as well.
    this.tempoClockMs += result.clockMs;
    this.turnBudgetMs += result.clockMs;
    // Local evidence only: the session play log the player can export, never an upload
    // (tests/no-telemetry.test.ts). Counts and durations, no identifiers.
    playlog.record('tempo:spend', { ability, tempoLeft: result.state.tempo, clockMs: this.tempoClockMs });
    if (this.turnDeadlineAt !== null) this.turnDeadlineAt += result.clockMs;
    playSfx(this, 'sfx-feito', 0.4);
    haptic('bump');
    this.setOnlineNotice(t(`tempo.used.${ability}`), 2000);
    this.renderTempoButtons();
    this.updateTurnTimer();
  }

  /**
   * One completed Tempo turn: the clock is charged what the turn cost, and Tempo, Heat and Surge
   * are folded from what the turn was. Adrenaline rides on the clock share, so a seat near zero
   * earns double and heats double — the comeback and the risk are the same lever.
   */
  private noteTempoTurn(played: boolean): void {
    if (this.tempoClockMs <= 0 || this.turnDeadlineAt === null) return;
    const left = Math.max(0, this.turnDeadlineAt - Date.now());
    const used = Math.max(0, this.turnBudgetMs - left);
    const closeCall = turnClockReadout(this.turnDeadlineAt, Date.now(), this.turnWarnMs, this.turnBudgetMs).adrenaline > 0;
    // At least 1 ms: a turn finished on the last instant was still finished, and 0 means "not a
    // Tempo match" everywhere else in this scene.
    this.tempoClockMs = Math.max(1, spendClock(this.tempoClockMs, used, 0).clockMs);
    this.tempo = noteTempoTurn(this.tempo, TEMPO_DEFAULTS, TEMPO_HEAT, {
      played,
      inRhythm: this.rhythm.streak > 0,
      closeCall,
      clockShare: this.tempoClockMs / TEMPO_START_CLOCK_MS,
    });
  }

  /** A seat's Time Attack clock in ms, or null in any mode that has no personal clocks. The
   * active seat's own figure comes from the running deadline instead, so it ticks rather than
   * standing still until the next frame lands. */
  private seatClockMs(playerIndex: number): number | null {
    const clocks = this.online?.clocksMs ?? [];
    const stored = clocks[playerIndex];
    if (stored === undefined) return null;
    if (playerIndex === this.state().activePlayerIndex && this.turnDeadlineAt !== null) {
      return Math.max(0, this.turnDeadlineAt - Date.now());
    }
    return stored;
  }

  /** The Panic Button as text on the clock face: `+5s` while one is available, nothing once it is
   * spent or switched off. A word, not a colour, so it survives every colour-vision setting. */
  private panicMarker(): string {
    if (this.turnDeadlineAt === null || this.state().activePlayerIndex !== this.localSeat) return '';
    if (this.panicLeftHere() <= 0) return '';
    const ms = this.online ? this.online.settings.panicMs : this.assists.panicMs;
    return ` +${Math.round(ms / 1000)}s`;
  }

  /** What else the clock face is carrying: a freeze still available, and time already borrowed.
   * Both are words and numbers, never a colour on its own. */
  private speedMarkers(): string {
    if (this.tempoClockMs > 0) return '';
    if (!this.online || this.state().activePlayerIndex !== this.localSeat) return '';
    let out = '';
    if (this.panicLeftHere() <= 0 && (this.online.freezeLeft[this.localSeat] ?? 0) > 0) {
      out += ` \u2744${Math.round(this.online.settings.freezeMs / 1000)}s`;
    }
    const debt = this.online.debtMs[this.localSeat] ?? 0;
    if (debt > 0) out += ` \u2212${Math.round(debt / 1000)}s`;
    return out;
  }

  /** Panic Buttons this seat has left — the server's count online, the scene's own offline. */
  private panicLeftHere(): number {
    if (!this.online) return this.assistState.panicLeft;
    return this.online.panicLeft[this.localSeat] ?? 0;
  }

  /** The streak as a quiet run of pips beside the clock — never a number, never a colour of its
   * own, and nothing at all below two in a row, so it reads as a rhythm rather than a score. */
  private rhythmMarker(): string {
    if (this.rhythm.streak < 2) return '';
    return ' ' + '\u25aa'.repeat(Math.min(5, this.rhythm.streak));
  }

  private setOnlineNotice(message: string, clearAfterMs = 0): void {
    this.noticeTimer?.remove();
    this.noticeTimer = clearAfterMs > 0 ? this.time.delayedCall(clearAfterMs, () => this.setOnlineNotice('')) : null;
    this.paintNotice(message);
  }

  private paintNotice(message: string): void {
    this.onlineNoticeText?.setText(message).setVisible(message !== '');
  }

  private latchTurnBudget(view: GameView): void {
    const latched = view.turn === this.ui.lastBudgetTurn ? this.turnBudgetMs : null;
    this.turnBudgetMs = onlineTurnBudgetMs(view.settings, view.turnMsLeft, latched);
    this.ui.lastBudgetTurn = view.turn;
  }

  /** A local match on a clock (Blitz or Tempo): this scene owns the deadline, not a server. */
  private locallyTimed(): boolean {
    return this.blitzMs > 0 || this.tempoClockMs > 0;
  }

  /** D12: the subset of settings that change how the board/HUD are built (as opposed to how they
   * sound) — see the settings.onChange subscriber in create(). */
  private layoutKey(): string {
    const s = settings.get();
    return `${s.locale}|${s.largeText}|${settings.cosmetics().tableTheme}`;
  }

  /** Re-lays-out the live scene on an orientation/pointer flip (bus 'viewport:changed') without
   * restarting it — the match owner/this.editor/the online client all hold live match state. */
  private relayout(): void {
    if (!this.scene.isActive()) return;
    this.r = this.regionsForMode();
    // MOBILE-14: the zoom *level* is an index into the fixed, orientation-independent ZOOM_FLOORS
    // table, so it survives the flip even though resetZoomPan() below also clears tablePan (a raw
    // pixel offset, meaningless once the table geometry changes size) and focusedMeldId (the
    // landscape-only meld-focus popup, which portrait has no equivalent of).
    const zoomLevel = this.zoomLevel;
    this.resetZoomPan();
    this.zoomLevel = zoomLevel;
    // An orientation flip invalidates the portrait editor's scroll/focus state same as zoom/pan —
    // leaving it stale let a reopen after the flip restore a scroll offset or focused meld from
    // before it (finding 3, Phase 14 review).
    this.ui.mexeEditorMeldId = undefined;
    this.ui.mexeEditorScroll = 0;
    this.ui.mexeHandScroll = 0;
    const savedNotice = this.onlineNoticeText?.text ?? '';
    for (const o of this.staticUi) o.destroy();
    this.buildStaticUi();
    this.paintNotice(savedNotice); // repaint only: whatever timer it was on keeps running
    this.renderAll();
    // D12: the pause overlay (and any panel nested in it) is centred on the world size current at
    // the moment it was built and never told about a later viewport:changed — left open, it sat
    // off-centre (and its dim backdrop mis-sized) over the board relayout() just rebuilt. Rebuilding
    // it fresh is simplest: it drops back to the main pause page, which is a fair trade against
    // shipping a stranded panel.
    if (this.ui.pauseOpen && this.ui.pauseMenuClose) {
      this.ui.pauseMenuClose();
      this.togglePause();
    }
  }

  /**
   * @param before card positions captured before the mutation. Passing them lets the cards travel
   * to their new places instead of the board being torn down and rebuilt underneath the player,
   * which is what makes a multi-step undo followable rather than a sequence of jump cuts.
   */
  private refreshDraft(before?: Map<string, { x: number; y: number }>): void {
    playSfx(this, 'sfx-snap', 0.3);
    this.renderAll();
    if (before) this.animateBoardFrom(before, 'normal');
    this.armHesitationHint(); // the player is clearly working — reset the clock on offering help
  }

  /**
   * Progressive help for a player who has gone quiet on their own turn: nothing at first, then one
   * short line. Which line depends on where they are stuck — with nothing played yet the useful
   * answer is that drawing is always available; mid-edit it is whatever is actually blocking FEITO.
   *
   * Re-armed on every draft change, so it only ever fires at someone who has genuinely stopped.
   */
  private armHesitationHint(): void {
    this.clearHesitationHint();
    if (!this.editor || this.config.tutorial) return;
    this.hesitationTimer = this.time.delayedCall(HESITATION_MS, () => {
      if (!this.editor) return;
      // D10: historyLength() is seeded with one snapshot at construction (the turn's starting
      // position), so it is never 0 — "untouched" means only that seed snapshot, i.e. length 1.
      const untouched = this.editor.historyLength() === 1;
      const text = untouched ? t('game.hint.noPlay') : this.blockingReasonText();
      if (!text) return;
      this.hesitationHint = this.add
        .text(this.r.handCenterX, this.r.handY - CARD_H, text, fontStyle(7, TEXT.accent))
        .setOrigin(0.5)
        .setDepth(500);
    });
  }

  private clearHesitationHint(): void {
    this.hesitationTimer?.remove();
    this.hesitationTimer = null;
    this.hesitationHint?.destroy();
    this.hesitationHint = null;
  }

  /** Esc key or gear button: pauses the AI turn timer (guarded — tutorial's own timer just resumes when closed) while the pause overlay (Continue/Settings/Help/Quit) is open. */
  private togglePause(): void {
    const resume = this.holdForOverlay();
    if (!resume) return;
    this.ui.pauseMenuClose = openPauseMenu(this, { onQuit: () => this.quitToMenu(), online: this.online !== null }, () => {
      this.ui.pauseMenuClose = null;
      resume();
    });
  }

  /**
   * Opening a full-screen overlay: refuses a second one, and freezes the AI turn timer for as
   * long as it is up (guarded — the tutorial's own timer just resumes when the overlay closes).
   * Returns the resume fn to call on close, or null if an overlay is already open.
   */
  private holdForOverlay(): (() => void) | null {
    if (this.ui.pauseOpen) return null;
    this.ui.pauseOpen = true;
    const wasPaused = this.aiTimer?.paused ?? false;
    if (this.aiTimer) this.aiTimer.paused = true;
    const heldAt = Date.now();
    return () => {
      this.ui.pauseOpen = false;
      if (this.aiTimer) this.aiTimer.paused = wasPaused;
      // A local clock stops while the pause overlay is up: the overlay is the one blocking
      // thing in a timed match, and losing a turn to reading the rules screen is a bug, not
      // pressure. Online the deadline is the server's and is never touched here.
      if (this.locallyTimed() && this.turnDeadlineAt !== null) this.turnDeadlineAt += Date.now() - heldAt;
    };
  }

  /**
   * Abandoning the match. An online seat must tell the server on the way out: otherwise its
   * socket and reconnect token stay live and the opponent waits on a player who is never coming
   * back. Nulling `this.online` also stops the connection-lost watchdog from racing this exit.
   */
  private quitToMenu(): void {
    if (this.online) {
      this.net!.leaveRoom();
      this.online = null;
      debugApi.online = null;
    }
    gotoScene(this, 'menu');
  }

  /**
   * Z=undo, Y/Shift+Z=redo, R=reset, C=comprar, F=feito, S=sort, H=help.
   * Human turn only, ignored while a panel/pause is open or it's the AI's turn.
   * C/F already gate on tutorial-allowed actions inside onComprar/onFeito.
   */
  private handleShortcut(e: KeyboardEvent): void {
    if (this.ui.pauseOpen) return;
    const state = this.state();
    if (state.phase !== 'playing') return;
    const active = state.players[state.activePlayerIndex];
    if (!active || active.isAi || !this.editor) return;
    switch (e.key.toLowerCase()) {
      case 'z':
        if (e.shiftKey) this.onRedo();
        else this.onUndo();
        break;
      case 'y':
        this.onRedo();
        break;
      case 'r':
        this.onReset();
        break;
      case 'c':
        this.onComprar();
        break;
      case 'f':
        this.onFeito();
        break;
      case 's':
        this.sortMode = this.sortMode === 'suit' ? 'rank' : 'suit';
        this.renderAll();
        break;
      case 'h':
        this.openHelp();
        break;
      case 'arrowleft':
      case 'arrowup':
        this.moveFocus(-1);
        e.preventDefault();
        break;
      case 'arrowright':
      case 'arrowdown':
        this.moveFocus(1);
        e.preventDefault();
        break;
      case 'enter':
      case ' ':
        this.ui.focusVisible = true;
        this.activateFocus();
        e.preventDefault();
        break;
      default:
        break;
    }
  }

  // ---------- select-then-place (keyboard + touch) ----------

  private moveFocus(delta: number): void {
    if (this.focusTargets.length === 0) return;
    this.ui.focusVisible = true;
    this.ui.focusIndex = (this.ui.focusIndex + delta + this.focusTargets.length) % this.focusTargets.length;
    this.renderAll();
  }

  /** Enter on the focused ring entry: pick a card up, or drop the held card here. */
  private activateFocus(): void {
    const target = this.focusTargets[this.ui.focusIndex];
    if (!target || !this.editor) return;
    if (target.kind === 'card') {
      this.selectCard(target.id!);
      return;
    }
    this.placeSelected(target.kind, target.id ?? null);
  }

  private selectCard(cardId: string): void {
    this.ui.selectedCardId = this.ui.selectedCardId === cardId ? null : cardId;
    this.ui.focusIndex = 0;
    playSfx(this, this.ui.selectedCardId ? 'sfx-pickup' : 'sfx-snap', 0.4);
    this.renderAll();
  }

  private clearSelection(): void {
    if (this.ui.selectedCardId === null) return;
    this.ui.selectedCardId = null;
    this.ui.focusIndex = 0;
    this.renderAll();
  }

  /**
   * Commit the held card to a destination. Mirrors `onCardDropped`'s rules exactly — same
   * tutorial gate, same hand-vs-table branch — so tapping and dragging can never disagree.
   */
  private placeSelected(kind: FocusTarget['kind'], meldId: string | null): void {
    const cardId = this.ui.selectedCardId;
    if (!cardId || !this.editor) return;
    const fromHand = this.editor.getRemainingHand().some((c) => c.id === cardId);
    const action: TutorialAction = fromHand
      ? { type: 'playHandCard', cardId }
      : kind === 'hand'
        ? { type: 'returnToHand' }
        : { type: 'moveTableCard', cardId };
    if (!this.tutorialPermits(action)) {
      this.tutorialReject();
      return;
    }
    let acted = false;
    const returning = !fromHand && kind === 'hand';
    if (fromHand) {
      if (kind !== 'hand') acted = this.editor.playHandCard(cardId, kind === 'meld' ? meldId : null);
    } else if (kind === 'hand') {
      acted = this.editor.returnHandCard(cardId); // only cards played this turn can go back
    } else {
      acted = this.editor.moveTableCard(cardId, kind === 'meld' ? meldId : null);
    }
    // MEXE-17: a returned card gets the "picked back up" cue, same as the drag path.
    playSfx(this, acted ? (returning ? 'sfx-pickup' : 'sfx-drop') : 'sfx-invalid', 0.5);
    if (acted) this.clearLastMove();
    this.ui.selectedCardId = null;
    this.ui.focusIndex = 0;
    this.renderAll();
  }

  /** Tap on a card while holding another: the tapped card names the destination (its meld, or the hand). */
  private onCardTapped(cardId: string): void {
    if (!this.editor) return;
    if (this.ui.selectedCardId === null || this.ui.selectedCardId === cardId) {
      this.selectCard(cardId);
      return;
    }
    const dest = resolveCardTapDestination(this.editor, this.ui.selectedCardId, cardId);
    if (dest.kind === 'switch') this.selectCard(cardId);
    else if (dest.kind === 'meld') this.placeSelected('meld', dest.meldId);
    else this.placeSelected('hand', null);
  }

  /** H shortcut: opens the rules panel directly (same AI-timer pause/resume dance as the gear/Esc pause menu). */
  private openHelp(): void {
    const resume = this.holdForOverlay();
    if (!resume) return;
    // Someone opening Help in the middle of their own turn almost always has one specific
    // question, and the game already knows the answer — lead with it instead of making them find
    // the right paragraph.
    const hint = this.editor ? this.blockingReasonText() : '';
    openRulesPanel(this, resume, hint ? { hint } : undefined);
  }

  /**
   * Shared FEITO gate for both the local and the online path. The draft must be confirmable AND
   * have been confirmable for CONFIRM_GUARD_MS, so a card landing under an already-moving finger
   * cannot complete a turn the player never chose to end.
   */
  private feitoAccepted(editor: DraftEditor): boolean {
    const check = editor.canConfirm();
    const heldLongEnough = this.ui.validSince !== null && this.time.now - this.ui.validSince >= CONFIRM_GUARD_MS;
    if (check.ok && heldLongEnough) return true;
    playSfx(this, 'sfx-invalid');
    if (!check.ok) playlog.record('feito:blocked', { reasons: check.reasons.join(',') });
    return false;
  }

  private onFeito(): void {
    if (!this.editor) return;
    if (this.online) {
      this.onFeitoOnline();
      return;
    }
    if (!this.tutorialPermits({ type: 'feito' })) {
      this.tutorialReject();
      return;
    }
    if (!this.feitoAccepted(this.editor)) return;
    playSfx(this, 'sfx-feito');
    haptic('thud');
    this.clearLastMove();
    const draft = this.editor.getDraft();
    const handCardIds = new Set(draft.handCardsPlayed);
    const sparkleTargets = this.cardSprites
      .filter((s) => handCardIds.has(s.getData('cardId') as string))
      .map((s) => ({ x: s.x, y: s.y }));
    const beforeState = this.state();
    const activePlayer = beforeState.players[beforeState.activePlayerIndex]!;
    const { key, params } = summarizeMoveKey(beforeState.table, draft.melds, draft.handCardsPlayed.length);
    this.ui.lastAiReason = null; // a local player's own confirmed turn, not an AI move
    this.ui.lastConfirmedMoveText = t(key, { name: activePlayer.name, ...params });
    this.editor = null;
    this.dispatch({ type: 'confirmTurn', actorIndex: beforeState.activePlayerIndex, draft });
    // Weighed from the committed before/after only, so a player who drags a card back and forth
    // twenty times gets exactly the same recognition as one who did it in two moves.
    const afterState = this.state();
    const prev = GameScene.meldOf(beforeState);
    let moved = 0;
    for (const [id, meldId] of GameScene.meldOf(afterState)) if (prev.has(id) && prev.get(id) !== meldId) moved++;
    if (moveWeight(draft.handCardsPlayed.length, moved) === 'huge') {
      // PACE-14/END-14: same comeback check as the AI's own huge moves, and — unlike before —
      // shown on a winning huge move too (END-13's fix did the same for the AI side), not just
      // ones that leave the match still playing.
      this.flashMoment(t(isComeback(beforeState, beforeState.activePlayerIndex) ? 'game.moment.comeback' : 'game.moment.mexeu'));
      if (afterState.phase === 'playing') this.reactToPlayerMexe(afterState); // an opponent reacting to being just defeated would read oddly
    }
    this.playFeitoConfirmFx(sparkleTargets, () => {
      if (this.state().phase === 'playing') this.renderAll();
    });
  }

  /** Purely cosmetic: pulse the just-confirmed melds and fly sparkles to the new cards. Runs after the store already committed the turn. */
  private playFeitoConfirmFx(sparkleTargets: { x: number; y: number }[], onDone: () => void): void {
    for (const g of this.meldGlowRects) {
      this.tweens.add({ targets: g.rect, alpha: 0.7, duration: Math.max(1, this.motion(100)), yoyo: true, repeat: 1 });
    }
    sparkleTargets.forEach((pos, i) => {
      const spark = this.add.image(pos.x, pos.y, 'sparkle').setDisplaySize(6, 6).setAlpha(0.95).setDepth(500);
      this.tweens.add({
        targets: spark,
        scale: 1.8,
        alpha: 0,
        duration: Math.max(1, this.motion(260)),
        delay: this.motion(i * 15),
        onComplete: () => spark.destroy(),
      });
    });
    this.time.delayedCall(settings.get().reducedMotion ? 0 : 320, onDone);
  }

  private onComprar(): void {
    if (!this.editor) return;
    if (this.online) {
      this.onComprarOnline();
      return;
    }
    if (!this.tutorialPermits({ type: 'comprar' })) {
      this.tutorialReject();
      return;
    }
    playSfx(this, 'sfx-draw');
    this.clearLastMove();
    this.ui.lastConfirmedMoveText = null; // a stalemate win has no meld play to describe
    this.editor = null;
    const before = this.cardPositions();
    this.dispatch({ type: 'drawAndEndTurn', actorIndex: this.state().activePlayerIndex });
    if (this.state().phase !== 'playing') return;
    this.renderAll();
    // The new card is the only one without a previous position, so it is the only one that moves:
    // it comes off the deck and the hand re-fans around it.
    this.animateBoardFrom(before, 'normal', { x: this.r.deckImg.x, y: this.r.deckImg.y });
  }

  /** FEITO online: submit-and-wait. Never mutates the store locally — only a server state_sync does. */
  private onFeitoOnline(): void {
    if (!this.editor || !this.online || this.onlinePending) return;
    if (!this.feitoAccepted(this.editor)) return;
    playSfx(this, 'sfx-feito');
    const draft = this.editor.getDraft();
    const melds: SubmitTurnMeld[] = draft.melds.map((m) => ({ id: m.id, cardIds: m.cards.map((c) => c.id) }));
    this.noteRhythm();
    this.setOnlinePending(true);
    if (this.net!.submitTurn(this.online.lastRev, melds) === null) this.onOnlineSendFailed();
    this.renderAll();
  }

  /** The socket was not open, so the proposal never left the device. Release the submit lock and
   * say so, instead of leaving the board locked until the pending timeout expires on a reply that
   * can never arrive. The draft itself is untouched — the player can retry once reconnected. */
  private onOnlineSendFailed(): void {
    this.setOnlinePending(false);
    this.setOnlineNotice(t('online.sendFailed'));
    playSfx(this, 'sfx-invalid');
  }

  /** COMPRAR online: same submit-and-wait discipline as FEITO. */
  private onComprarOnline(): void {
    if (!this.editor || !this.online || this.onlinePending) return;
    playSfx(this, 'sfx-draw');
    this.setOnlinePending(true);
    if (this.net!.drawEndTurn(this.online.lastRev) === null) this.onOnlineSendFailed();
    this.renderAll();
  }

  // ---------- rendering ----------

  /** Single choke point for DraftEditor.analyze() — instruments debugApi.analyzeCount so e2e can
   * assert panning/scrolling never re-triggers it mid-gesture (finding 1, Phase 14 review). */
  private analyzeDraft(): DraftAnalysis {
    debugApi.analyzeCount++;
    return this.editor!.analyze();
  }

  // ---------- presentation: replaying a board change as movement ----------

  /**
   * Where every card sprite currently sits, keyed by card id. Take this *before* changing state.
   *
   * `renderAll()` destroys and recreates every sprite, so there is no object continuity to tween
   * across a change. Rather than rewrite the renderer around persistent sprites — which would
   * touch every layout path in the scene — we remember the old coordinates and, once the new
   * board exists, put each new sprite back where its card was and let it slide into place.
   */
  private cardPositions(): Map<string, { x: number; y: number }> {
    const out = new Map<string, { x: number; y: number }>();
    for (const s of this.cardSprites) out.set(String(s.getData('cardId')), { x: s.x, y: s.y });
    return out;
  }

  /**
   * Slides the freshly rendered cards in from wherever they were in `before`. Cards with no
   * previous position (drawn, or dealt at match start) come from `origin` — normally the deck,
   * which is what makes a draw read as "that card came off the pile".
   *
   * The board is already correct and interactive before this runs; under reduced motion nothing
   * moves at all, and the player sees the same final state either way.
   *
   * @param stagger ms between consecutive cards, for sequences that should read as a sequence.
   */
  private animateBoardFrom(
    before: Map<string, { x: number; y: number }>,
    band: FeelBand,
    origin?: { x: number; y: number },
    stagger = 0,
  ): void {
    const duration = feelMs(band);
    if (duration <= 0) return; // reduced motion: the board is already right, just don't move
    let newcomers = 0;
    let animated = 0;
    for (const sprite of this.cardSprites) {
      if (animated >= MAX_ANIMATED_CARDS) break;
      const from = before.get(String(sprite.getData('cardId'))) ?? origin;
      if (!from) continue;
      const dx = from.x - sprite.x;
      const dy = from.y - sprite.y;
      // Repacking nudges most of a crowded table by a pixel or two. That carries no information and
      // costs a tween per card, so only real travel is animated.
      if (dx * dx + dy * dy < MIN_TRAVEL_SQ) continue;
      const toX = sprite.x;
      const toY = sprite.y;
      const delay = before.has(String(sprite.getData('cardId'))) ? 0 : newcomers++ * stagger;
      sprite.setPosition(from.x, from.y);
      this.tweens.add({ targets: sprite, x: toX, y: toY, delay, duration, ease: FEEL[band].ease });
      animated++;
    }
  }

  /**
   * Replays what an opponent just did, at a length proportional to how much it actually changed.
   *
   * Cards it laid down fly out of its seat, cards it rearranged travel from where they were, and
   * the board then holds for a beat so the player can read the new arrangement before it becomes
   * their problem. A draw is over almost instantly; a table-wide rebuild earns the long version.
   * This is the rule that stops routine AI turns feeling slow while keeping the interesting ones
   * legible — the pause is never there to make the AI look clever.
   */
  private presentAiMove(before: GameState, after: GameState, seat: number, boardBefore: Map<string, { x: number; y: number }>): void {
    // END-13: this used to bail out entirely once `after.phase` left 'playing', so an opponent's
    // WINNING move never animated at all — the board sat frozen on last turn's state until
    // WinScene simply cut in. The board still needs to resolve visibly first (END-12), so this
    // now renders and animates the winning move exactly like any other; only the "hold, then
    // re-render for the next turn" tail below is moot once the match is over (its own guard —
    // `this.state().phase === 'playing'` — already makes that a safe no-op).
    const changed = GameScene.meldOf(after);
    const prev = GameScene.meldOf(before);
    let moved = 0;
    for (const [id, meldId] of changed) if (prev.has(id) && prev.get(id) !== meldId) moved++;
    const played = (before.players[seat]?.hand.length ?? 0) - (after.players[seat]?.hand.length ?? 0);
    const weight = moveWeight(Math.max(0, played), moved);
    this.renderAll();
    this.animateBoardFrom(boardBefore, WEIGHT_BAND[weight], this.seatPosition(seat));
    // PACE-14: a huge Mexe from whoever was trailing hardest reads as a comeback, not just a
    // tidy table — no score is kept, this only ever looks at the one before/after pair in hand.
    if (weight === 'huge') this.flashMoment(t(isComeback(before, seat) ? 'game.moment.comeback' : 'game.moment.mexeu'));

    // Hold the board for a beat after the movement lands. Without this the turn is handed over on
    // the same frame the cards arrive, and a big rearrangement is gone before it can be read.
    const hold = feelMs(WEIGHT_BAND[weight]);
    if (hold <= 0) return;
    this.ui.presentingUntil = this.time.now + hold * 2;
    const until = this.ui.presentingUntil;
    this.time.delayedCall(hold * 2, () => {
      this.endPresentation(until);
      if (!this.ui.sceneGone && this.state().phase === 'playing') this.renderAll();
    });
  }

  /**
   * Ends the presentation hold a just-fired timer was scheduled for.
   *
   * `presentingUntil` is an absolute `time.now` deadline, but the timer that wakes the board up
   * counts smoothed frame deltas instead — the two clocks drift, so the wake-up can land a frame
   * *short* of its own deadline. The re-render then still reads the board as presenting, leaves
   * FEITO/COMPRAR and every card disabled, and nothing is left scheduled to try again: the turn
   * stays dead until some unrelated input happens to force another render (tapping a card was the
   * workaround players found). Clearing the deadline in the waker removes the race instead of
   * re-comparing two clocks that disagree. Guarded on the deadline this timer was created for, so
   * a newer, longer hold set in the meantime is never cut short.
   */
  private endPresentation(until: number): void {
    if (this.ui.presentingUntil === until) this.ui.presentingUntil = 0;
  }

  /**
   * A rare banner for a moment worth naming. Deliberately short, above the table rather than over
   * it, and never used for anything routine — its value is entirely in how seldom it appears.
   */
  private flashMoment(text: string, x = this.r.banner.x, y = this.r.banner.y + 16): void {
    const dur = feelMs('expressive');
    if (dur <= 0) return;
    const label = this.add
      .text(x, y, text, fontStyle(13, TEXT.accent))
      .setOrigin(0.5)
      .setDepth(600)
      .setAlpha(0.01);
    this.tweens.add({
      targets: label,
      alpha: 1,
      scale: { from: 0.7, to: 1 },
      duration: dur,
      ease: FEEL.major.ease,
      yoyo: true,
      hold: dur * 2,
      onComplete: () => label.destroy(),
    });
  }

  /**
   * Announces a seat reaching its last card, exactly once per seat per match. It is the loudest
   * single fact in the endgame — somebody can win on their next turn — and it fires at that seat,
   * so the player learns who to worry about rather than just that something happened.
   */
  private announceLastCards(state: GameState): void {
    state.players.forEach((p, i) => {
      if (threatOf(p.hand.length) !== 'last' || p.hand.length === 0) {
        if (p.hand.length > 1) this.ui.lastCardAnnounced.delete(i); // drew back up — it can happen again
        return;
      }
      if (this.ui.lastCardAnnounced.has(i)) return;
      this.ui.lastCardAnnounced.add(i);
      const at = this.seatPosition(i);
      this.flashMoment(t('game.moment.lastCard'), at.x, at.y + 22);
      playSfx(this, 'sfx-invalid', 0.3); // the sharpest cue the game ships; not an error here
    });
  }

  /**
   * END-15: a quieter cue than `announceLastCards` for the rung just below it — 2 cards is worth
   * noticing, not alarming. No banner (that would compete with the 1-card moment for attention);
   * the existing size/colour bump (threatOf) already carries the visual half.
   */
  private announceThreat(state: GameState): void {
    state.players.forEach((p, i) => {
      if (threatOf(p.hand.length) !== 'threat') {
        if (p.hand.length !== 2) this.ui.threatAnnounced.delete(i); // moved off 2 either way — can fire again
        return;
      }
      if (this.ui.threatAnnounced.has(i)) return;
      this.ui.threatAnnounced.add(i);
      playSfx(this, 'sfx-drop', 0.2);
    });
  }

  /** Where a seat sits on screen: the avatar strip for opponents, the hand for the local player. */
  private seatPosition(index: number): { x: number; y: number } {
    if (index === this.localSeat) return { x: this.r.handCenterX, y: this.r.handY };
    let slot = 0;
    for (let i = 0; i < index; i++) if (i !== this.localSeat) slot++;
    return { x: this.r.opponentX0 + slot * this.r.opponentStep, y: this.r.opponentY };
  }

  /**
   * The opening deal. Every card flies off the deck to where it belongs, and a card back flies to
   * each opponent's seat, so the first thing a player learns is where the pile is, which cards are
   * theirs and who else is at the table — without a line of explanation.
   */
  private dealIn(): number {
    const deck = { x: this.r.deckImg.x, y: this.r.deckImg.y };
    // Only hands are dealt. A real match starts with an empty table, so anything already on it is
    // a showcase fixture and should simply be there — giving each card a "previous position" of
    // exactly where it already is leaves it untouched, and keeps the deal to the cards that were
    // actually handed out.
    const alreadyOnTable = new Map<string, { x: number; y: number }>();
    for (const sprite of this.cardSprites) {
      if (sprite.getData('origin') === 'table') alreadyOnTable.set(String(sprite.getData('cardId')), { x: sprite.x, y: sprite.y });
    }
    this.animateBoardFrom(alreadyOnTable, 'expressive', deck, DEAL_STAGGER_MS);
    const flightMs = feelMs('expressive');
    if (flightMs <= 0) return 0;
    const cardBackKey = cosmeticTextureKey(CARD_BACKS, settings.cosmetics().cardBack, DEFAULT_CARD_BACK, debugApi.missingAssets);
    this.state().players.forEach((_, i) => {
      if (i === this.localSeat) return;
      const seat = this.seatPosition(i);
      const back = this.add.image(deck.x, deck.y, cardBackKey).setDisplaySize(14, 19).setDepth(300);
      this.tweens.add({
        targets: back,
        x: seat.x,
        y: seat.y,
        alpha: 0,
        delay: i * DEAL_STAGGER_MS * 3,
        duration: flightMs,
        ease: FEEL.expressive.ease,
        onComplete: () => back.destroy(),
      });
    });
    return flightMs + Math.min(MAX_ANIMATED_CARDS, this.cardSprites.length) * DEAL_STAGGER_MS;
  }

  /**
   * `SUA VEZ` arrives as its own beat and then settles into the HUD line it normally is, so the
   * handover is something you notice once rather than a label that was always there.
   */
  private announceTurn(editable = true): void {
    const dur = feelMs('expressive');
    if (dur <= 0) return;
    this.tweens.killTweensOf([this.banner, this.bannerBg]);
    this.banner.setScale(1.6);
    this.bannerBg.setScale(1.6);
    this.tweens.add({
      targets: [this.banner, this.bannerBg],
      scale: 1,
      delay: dur, // hold the big form first — the whole beat lands in roughly 400-600ms
      duration: dur,
      ease: FEEL.expressive.ease,
    });
    // AI-01: an opponent's turn gets the same brief name/turn cue as the player's own — just
    // without the "board becomes editable" wash below, which would be a lie while it's not
    // actually editable.
    if (!editable) return;
    // MEXE-01: "the board becomes editable" gets a beat of its own too, not just the banner — a
    // soft wash across the table that fades as the turn settles in, standing in for a physical
    // lift without needing new art. Self-destroying, so it needs no renderAll teardown entry.
    // N5: sized to the whole felt band (top bar to hand strip, edge to edge) rather than the
    // narrower meld-layout box (tableTop/tableLeft/tableAreaW) — that box's edges don't coincide
    // with anything visible, so a translucent rect stopping there read as a rendering glitch
    // (cutting mid-surface, across the move toast). The top-bar/hand-strip seams are real edges.
    const washTop = this.r.barH;
    const washBottom = this.r.handY - CARD_H / 2 - 4;
    const wash = this.add
      .rectangle(this.r.w / 2, (washTop + washBottom) / 2, this.r.w, washBottom - washTop, CHROME_GOLD, 0.1)
      .setDepth(1);
    this.tweens.add({ targets: wash, alpha: 0, scaleY: 1.015, duration: dur * 2, ease: FEEL.expressive.ease, onComplete: () => wash.destroy() });
  }

  /**
   * The short beat that marks a seat taking over the turn — see the handover note in renderAll.
   * Only the rings animate: the avatar is sized with setDisplaySize (the art ships at 3x), so
   * touching its scale would blow it up to native size rather than pop it.
   */
  private activateSeat(rings: Phaser.GameObjects.Rectangle[]): void {
    const dur = feelMs('fast');
    if (dur <= 0) return;
    for (const ring of rings) {
      const restAlpha = ring.strokeAlpha;
      ring.setScale(0.8).setAlpha(0.01); // not 0: Phaser skips input hit-testing on transparent objects
      this.tweens.add({ targets: ring, scale: 1, alpha: restAlpha, delay: dur, duration: dur, ease: FEEL.normal.ease });
    }
  }

  /**
   * The moment the last unresolved meld comes good. Every meld settles together and a crisp cue
   * lands, so solving the table is something you feel rather than something you notice by checking
   * whether the button went green. Deliberately the only synchronized whole-table effect in the
   * game — it is what makes this the signature moment of a Mexe.
   */
  private playTableResolved(): void {
    // PACE-06: the same cue, a touch louder once the table's own state (not the clock) says the
    // match is hot — a busy/close-to-the-wire table lands with a bit more weight.
    const hot = matchIntensity(this.state()).level === 'hot';
    playSfx(this, 'sfx-snap', hot ? 0.8 : 0.65);
    const dur = feelMs('fast');
    if (dur <= 0) return; // reduced motion: the cue and the woken-up button still say it resolved
    for (const { rect } of this.meldGlowRects) {
      this.tweens.add({ targets: rect, scaleX: 1.04, scaleY: 1.04, duration: dur, yoyo: true, ease: FEEL.fast.ease });
    }
  }

  private renderAll(): void {
    if (this.tutorialDirector) this.checkTutorialProgress();
    // D4: every caller that changes the board routes through here, and this destroys and rebuilds
    // every card sprite below — including one mid-drag (e.g. an orientation flip while dragging).
    // Phaser's drag plugin only cleans up on its own dragend/pointerup, which a destroyed sprite
    // can never fire, so without this the drag layer (dragShadow, drop-zone highlights,
    // snapTargets) survived the render as permanent stray UI. Same restore onAppHidden already
    // does on backgrounding — cancelActiveDrag() is a no-op when nothing is dragging.
    this.cancelActiveDrag();
    this.clearGhostPreview();
    // D7: any real edit (undo/redo/drag/drop) re-renders and would otherwise silently overwrite
    // the reset-confirm warning text below while leaving resetArmedUntil (and the button's armed
    // ring) still live — the next single tap on Reset would then wipe the draft with no visible
    // warning. Disarm here, in the one place every such render passes through: the guard's own
    // expiry (onReset's delayedCall) and a committed reset both already zero resetArmedUntil
    // before calling renderAll, so this never fires for those.
    if (this.ui.resetArmedUntil > this.time.now) {
      this.ui.resetArmedUntil = 0;
      this.resetBtn?.setSelected(false);
    }
    // The tooltip's objects live outside `hud`, and a latched (tapped) one has no pointerout to
    // close it — a re-render must not leave it floating over a board it no longer describes.
    this.hideMeldReasonTooltip();
    for (const s of this.cardSprites) s.destroy();
    this.cardSprites = [];
    for (const h of this.hud) h.destroy();
    this.hud = [];
    this.handMaskGfx?.destroy();
    this.handMaskGfx = null;
    this.handContainer?.destroy();
    this.handContainer = null;
    this.currentHandOverflow = 0;
    this.currentHandPositions = [];
    this.meldZones = [];
    this.hideMeldReasonTooltip();

    const state = this.state();
    const active = state.activePlayerIndex;
    const human = this.editor !== null; // editor only exists on the local seat's own turn
    // D14: online input stays live-editable while the socket is reconnecting/closed — nothing
    // desyncs (client.ts returns null and onOnlineSendFailed recovers), but the player only
    // learns the table wasn't actually theirs to edit after FEITO fails, instead of the control
    // being visibly disabled the moment the connection isn't open. Same shape as presentingUntil.
    const connected = this.online === null || this.ui.lastOnlineStatus === 'open';
    const interactive =
      human && connected && !this.onlinePending && !(this.online?.resyncing ?? false) && this.time.now >= this.ui.presentingUntil;

    // top bar: opponents — the active seat gets a bigger avatar + double gold ring, a static (not
    // animated) highlight so it stays reduced-motion-safe with zero extra tweens per render.
    let x = this.r.opponentX0;
    state.players.forEach((p, i) => {
      if (i === this.localSeat) return; // local seat rendered at bottom
      const key = this.avatarKey(i);
      // C6: once winnerId is set the match is over and no seat is "up next" — activePlayerIndex
      // can still point at whoever's turn advance landed on right before the win was detected
      // (e.g. the human goes out, turn flips to the next seat, then winnerId is checked), which
      // left that seat's avatar wearing the active-seat gold ring after the human had already won.
      const isActiveP = i === active && state.winnerId === null;
      const avSize = isActiveP ? 25 : 20;
      // text offset follows the avatar's outer extent (rings included) so it clears them at every
      // size instead of a fixed offset that a short name can end up hiding behind (L3).
      const outer = isActiveP ? avSize + 11 : avSize;
      const textX = x + outer / 2 + 4;
      const av = this.add.image(x, this.r.opponentY, key).setDisplaySize(avSize, avSize);
      const name = this.add.text(textX, this.r.opponentY - 11, p.name, fontStyle(9, isActiveP ? CHROME_GOLD_TEXT : TEXT.primary));
      // Hand counts grow and change wording as a seat closes in, so the race is legible from the
      // HUD instead of needing to be counted. Size and the word carry it, never colour alone.
      const threat = threatOf(p.hand.length);
      const countText = threat === 'last' ? t('game.lastCard') : `x${p.hand.length}`;
      const countSize = threat === 'last' ? 11 : threat === 'threat' ? 10 : threat === 'watch' ? 9 : 8;
      const count = this.add.text(textX, this.r.opponentY + 2, countText, fontStyle(countSize, threat === 'none' ? TEXT.primary : TEXT.warning));
      // AI-11: the size/word/colour jump above is the reduced-motion-safe fact of "2 or 1 cards
      // left" — this pulse is the extra decoration on top for a near-win opponent, never the only
      // carrier of the information.
      if (threat === 'threat' || threat === 'last') {
        const pulseDur = feelMs('normal');
        if (pulseDur > 0) this.tweens.add({ targets: count, scale: 1.18, duration: pulseDur, yoyo: true, repeat: -1, ease: FEEL.normal.ease });
      }
      // MEXE-01: "surrounding HUD quiets" while the board is yours to edit — an opponent who is
      // neither active nor a threat recedes a little so attention reads as belonging to the table.
      // Never dims the threat count itself: that signal has to stay legible regardless of whose turn it is.
      if (human && !isActiveP && threat === 'none') { av.setAlpha(0.7); name.setAlpha(0.7); }
      if (isActiveP) {
        const ring = this.add.rectangle(x, this.r.opponentY, avSize + 6, avSize + 6).setStrokeStyle(2, CHROME_GOLD, 1);
        const glow = this.add.rectangle(x, this.r.opponentY, avSize + 11, avSize + 11).setStrokeStyle(1, CHROME_GOLD, 0.4);
        this.hud.push(glow, ring);
        // Handing over is a sequence, not a swap: the hand has just receded, so the seat taking
        // over lights up a beat later rather than at the same instant.
        if (active !== this.ui.lastRenderedActiveSeat) this.activateSeat([ring, glow]);
      }
      // Time Attack: a personal clock is the thing the table watches, so it rides with the seat it
      // belongs to rather than living in one corner. Seconds only — this is a read on how much
      // room an opponent has left, not a countdown to act on.
      const seatClock = this.seatClockMs(i);
      if (seatClock !== null) {
        this.hud.push(this.add.text(textX + 34, this.r.opponentY + 2,
          t('online.turnTimeLeft', { secs: Math.ceil(seatClock / 1000) }),
          fontStyle(8, seatClock <= 10_000 ? TEXT.warning : TEXT.muted)));
      }
      this.hud.push(av, name, count);
      x += this.r.opponentStep;
    });
    this.ui.lastRenderedActiveSeat = active;
    this.announceThreat(state);
    this.announceLastCards(state);

    // deck counter
    const cardBackKey = cosmeticTextureKey(CARD_BACKS, settings.cosmetics().cardBack, DEFAULT_CARD_BACK, debugApi.missingAssets);
    const intensity = matchIntensity(state);
    // The pile visibly thins as it drains: running out is one of the two ways a match ends, and it
    // used to be readable only by reading a number.
    const deckHeight = intensity.deckCritical ? 13 : intensity.deckLow ? 16 : 19;
    const deckImg = this.add.image(this.r.deckImg.x, this.r.deckImg.y, cardBackKey).setDisplaySize(14, deckHeight);
    const deckTxt = this.add.text(this.r.deckText.x, this.r.deckText.y, String(state.drawPile.length), fontStyle(intensity.deckLow ? 10 : 9, intensity.deckLow ? TEXT.warning : TEXT.primary));
    this.hud.push(deckImg, deckTxt);
    if (intensity.deckCritical) {
      // Names the ending that is now in play, parked cleanly below the top bar (right-aligned in
      // portrait to clear onlineDot/onlineTimer on the left, left-aligned in landscape where
      // onlineDot lives at the bottom edge) so it never collides with Opponent 0's card count.
      const endX = this.r.portrait ? this.r.w - 6 : 6;
      const endY = this.r.barH + 4;
      const originX = this.r.portrait ? 1 : 0;
      const endTxt = this.add.text(endX, endY, t('game.deckEnding'), fontStyle(7, TEXT.warning)).setOrigin(originX, 0).setDepth(50);
      const padX = 4;
      const bgX = this.r.portrait ? endX - endTxt.width / 2 : endX + endTxt.width / 2;
      const endBg = this.add.rectangle(bgX, endY + endTxt.height / 2, endTxt.width + padX * 2, endTxt.height + 2, SURFACE.overlay, 0.78).setDepth(49);
      this.hud.push(endBg, endTxt);
    }

    // banner
    const activeName = state.players[active]!.name;
    // T-C: once someone has gone out, "Vez de X" is stale for however long the win overlay/scene
    // transition takes to land (the tutorial stays in-scene on a win, see onWin) — the victory beat
    // owns the banner instead of a turn announcement nobody is waiting on.
    this.banner.setText(
      state.winnerId !== null
        ? t('win.title')
        : human
          ? t('game.yourTurn')
          : this.online
            ? t('game.opponentTurn', { name: activeName })
            : t('game.turnOf', { name: activeName }),
    );
    this.bannerBg.setSize(this.banner.width + 14, this.banner.height + 6);

    // table melds (draft when human editing, committed otherwise). One shared analysis pass —
    // invalid-badge display and the FEITO gate below both need it, and each walks every meld.
    const melds = this.editor ? this.editor.getDraft().melds : state.table;
    const analysis = this.editor ? this.analyzeDraft() : null;
    // A meld can carry more than one reason (e.g. the analysis reason plus reason.duplicateCard) —
    // collect all of them, not just the last one a Map key would keep.
    const invalidReasons = new Map<string, string[]>();
    this.ui.renderedMeldStatus.clear();
    for (const r of analysis?.invalidMelds ?? []) {
      const list = invalidReasons.get(r.meldId) ?? [];
      list.push(t(r.reason));
      invalidReasons.set(r.meldId, list);
    }
    // R4: the "show problem" ring never lingers on a meld the player has already fixed — clear it
    // the moment that meld stops being invalid, same render pass, no separate edit hook needed.
    if (this.ui.problemHighlightMeldId && !invalidReasons.has(this.ui.problemHighlightMeldId)) {
      this.ui.problemHighlightMeldId = null;
    }
    // local seat's hand
    const hand = this.editor ? this.editor.getRemainingHand() : state.players[this.localSeat]!.hand;

    // Focused Mexe editor (Phase 14 Wave C, both orientations): only while a live draft exists —
    // losing the editor (turn change) drops back to the normal board. An orientation flip
    // re-lays-out (relayout()) but must not close the editor or touch the draft itself.
    const editorMode = this.ui.mexeEditorOpen && this.editor !== null;
    if (editorMode) {
      this.renderMexeEditor(melds, hand, invalidReasons, interactive, state.config, analysis?.invalidMelds ?? []);
    } else {
      this.layoutMelds(melds, invalidReasons, interactive, state.config, analysis?.invalidMelds ?? []);
      this.layoutHand(hand, interactive, human);
    }

    // buttons + reason
    // D13 follow-up: this used to be gated on `interactive` too, which made debugApi.validation/
    // reasonLine (and the e2e/debug-API mutation helpers that read them right after a
    // debug-triggered renderAll) go dark for the whole deal-lock window, not just the real
    // FEITO/COMPRAR buttons the lock is actually about — those two are still gated below.
    if (this.editor && analysis) {
      const check = analysis.check;
      const becameValid = check.ok && !this.ui.lastValidOk;
      if (becameValid) this.ui.validSince = this.time.now;
      if (!check.ok) this.ui.validSince = null;
      this.ui.lastValidOk = check.ok;
      playlog.noteTableValidity(check.ok, check.ok ? [] : check.reasons);
      // FEITO must not look pressable before it *is* pressable. onFeito refuses a confirm inside
      // CONFIRM_GUARD_MS of the table becoming valid (so a drop that happens to land on the button
      // can't end the turn), and for that quarter second the button used to look live and do
      // nothing. It now stays disabled until the guard is up, and re-renders once when it is.
      const heldLongEnough = this.ui.validSince !== null && this.time.now - this.ui.validSince >= CONFIRM_GUARD_MS;
      if (check.ok && !heldLongEnough && !this.guardTimer) {
        this.guardTimer = this.time.delayedCall(CONFIRM_GUARD_MS, () => {
          this.guardTimer = null;
          // Same clock drift endPresentation() documents: this can fire a frame short of
          // `validSince + CONFIRM_GUARD_MS`, which would re-render FEITO still disabled with
          // nothing left to wake it. Backdate the mark so the guard is unambiguously up.
          if (this.ui.validSince !== null) this.ui.validSince = Math.min(this.ui.validSince, this.time.now - CONFIRM_GUARD_MS);
          if (this.editor) this.renderAll();
        });
      }
      if (becameValid) this.playTableResolved();
      this.setFeitoEnabled(interactive && check.ok && heldLongEnough && this.tutorialAllows({ type: 'feito' }), hand.length === 0);
      this.comprarBtn.setEnabled(interactive && this.tutorialAllows({ type: 'comprar' }));
      // Always live, in every helper mode: "why is DONE greyed out" is the single question the
      // old expert mode left unanswered, and the button no longer carries a ✕ of its own. Expert
      // still gets less than the others — no legal-target glow, no auto-opened badge tooltip, no
      // checklist. The gate itself never changes with the mode: it's canConfirmTurn via check.ok.
      this.reasonText.setText(this.reasonLineText(check.ok, analysis));
      this.fitReasonBackdrop();
      debugApi.reasonLine = this.reasonText.text;
      debugApi.validation = { ok: check.ok, reasons: check.ok ? [] : check.reasons };
    } else {
      this.setFeitoEnabled(false);
      this.comprarBtn.setEnabled(false);
      this.reasonText.setText(human && this.onlinePending ? t('game.pending') : '');
      this.fitReasonBackdrop();
      debugApi.reasonLine = this.reasonText.text;
      debugApi.validation = null;
      this.ui.validSince = null;
      this.ui.lastValidOk = false;
    }
    // Task 4 (Wave C carry-over): the portrait editor toggle looked live to an inactive online
    // player and silently no-op'd on tap. Drive it from the same gate comprarBtn already uses.
    this.mexeToggleBtn?.setEnabled(interactive);
    const hasEdits = (this.editor?.historyLength() ?? 1) > 1;
    this.undoBtn?.setEnabled(interactive).setAlpha(interactive ? (hasEdits ? 1 : 0.65) : 0.45);
    this.redoBtn?.setEnabled(interactive).setAlpha(interactive ? 0.85 : 0.45);
    this.resetBtn?.setEnabled(interactive).setAlpha(interactive ? (hasEdits ? 1 : 0.65) : 0.45);
    this.sortBtn?.setLabel(sortGlyph(this.sortMode));
    if (!this.config.tutorial) {
      this.zoomInBtn.setEnabled(!editorMode && this.zoomLevel < ZOOM_FLOORS.length - 1);
      this.zoomOutBtn.setEnabled(!editorMode && this.zoomLevel > 0);
    }

    if (editorMode) {
      // The editor drives its own tap-to-select-then-place targets (see renderMexeEditor) instead
      // of the normal board's drag zones / keyboard focus ring.
      this.focusTargets = [];
      this.clearDropZoneHighlights();
    } else {
      this.renderSelectionLayer(interactive, invalidReasons.size > 0);
    }
    debugApi.a11y = { ...debugApi.a11y, invalidBadges: invalidReasons.size };
    debugApi.invalidMeldReasons = () => [...invalidReasons].map(([meldId, reasons]) => ({ meldId, reasons }));
    // R1: expose what was actually painted, not what the draft says — the resting-board counterpart
    // of mexe.snapTargets()'s drag-time status, so the two can be asserted to agree.
    debugApi.renderedMeldStatus = () => [...this.ui.renderedMeldStatus].map(([meldId, status]) => ({ meldId, status }));

    // Beginner: auto-open the first invalid meld's tooltip so the reason is visible without a
    // tap/hover. Only one at a time (first meld in table order) so a crowded table doesn't get covered.
    if (interactive && helperFlags(settings.helperMode()).autoShowInvalidReason) {
      const firstInvalid = melds.find((m) => invalidReasons.has(m.id));
      const zone = firstInvalid && this.meldZones.find((z) => z.meldId === firstInvalid.id);
      if (firstInvalid && zone) {
        const rawReason = analysis?.invalidMelds.find((r) => r.meldId === firstInvalid.id)?.reason ?? null;
        this.showMeldReasonTooltip(zone.rect, invalidReasons.get(firstInvalid.id)!.join('\n'), meldStatus(rawReason));
      }
    }

    // Meld focus view: works in both landscape and portrait (skipping only when the full-screen
    // Mexe editor is already open), with 1-tap split handles when editing a 4+ card meld.
    if (!editorMode) this.renderMeldFocus(melds, invalidReasons, state.config, analysis?.invalidMelds ?? [], interactive);

    if (this.tutorialDirector) this.renderTutorialOverlay();
  }

  /** D11: `invalidMelds` is in table-position order, not severity order — a lone real
   * contradiction (duplicate suit, second joker, unassignable joker) sitting next to several
   * trivially-fixable under-3-card melds used to lose to whichever one happened to sit first on
   * the table. `meldStatus()` (src/table/snap.ts) is the one classifier for illegal-vs-incomplete;
   * this only orders by its result, it never re-decides it. Stable otherwise — a tie keeps table
   * order, same as before. Shared by blockingReasonText (the reason line) and cycleProblem (the
   * "show next problem" ring), so the two can never point at a different meld first. */
  private bySeverity(reasons: readonly MeldReason[]): MeldReason[] {
    const rank = (r: MeldReason) => (meldStatus(r.reason) === 'illegal' ? 0 : 1);
    return [...reasons].sort((a, b) => rank(a) - rank(b));
  }

  /**
   * What's blocking FEITO right now: top invalid-meld reason, else the objective-phase text, else
   * the raw canConfirm() reason. Single source for both the on-screen reasonText and the disabled
   * FEITO button's tap feedback, so the two can never disagree.
   *
   * @param known the render pass's own analysis, when there is one. Analysing is the expensive part
   * of a frame, so the reason line, the checklist and the unresolved count all share the single
   * pass renderAll already made rather than each recomputing it.
   */
  private blockingReasonText(known?: DraftAnalysis): string {
    if (!this.editor) return '';
    // While an online socket is down the board is locked, so "play cards or draw one" is an
    // instruction the player cannot follow and that contradicts the reconnect notice sitting
    // above it. The notice is the only thing to say until the table is authoritative again.
    if (this.online && this.ui.lastOnlineStatus !== null && this.ui.lastOnlineStatus !== 'open') return '';
    const analysis = known ?? this.analyzeDraft();
    const check = analysis.check;
    // "what does the game want right now": ready-to-confirm / fix-the-invalid-meld / play-or-draw
    // cover almost every turn; the rare remainder (e.g. a returned table card) falls back to the
    // specific canConfirm() reason, same text as before.
    const phase = objectivePhase(
      check.ok,
      analysis.invalidMelds.length > 0,
      this.editor.getDraft().handCardsPlayed.length > 0,
      this.ui.selectedCardId !== null,
      this.editor.getRemainingHand().length === 0,
    );
    // D11: the real contradiction outranks a merely-incomplete meld for which reason names the
    // problem, even though both keep equal weight in `phase` above (any invalid meld blocks FEITO
    // the same way either way).
    const topInvalidReason = this.bySeverity(analysis.invalidMelds)[0]?.reason ?? null;
    // Emptying your hand outranks whatever else is wrong: "you are one fix from winning" is the
    // headline, and the specific reason rides behind it rather than replacing it.
    if (phase === 'handEmptyInvalid' || phase === 'canBater') {
      const detail = topInvalidReason ? ` ${t(topInvalidReason)}` : '';
      return `${t(objectiveKey(phase))}${detail}`;
    }
    return topInvalidReason ? t(topInvalidReason) : phase ? t(objectiveKey(phase)) : check.ok ? '' : t(check.reasons[0] ?? '');
  }

  /** Matches the reason backdrop to the text currently in it, and hides it when there is none. */
  private fitReasonBackdrop(): void {
    const shown = this.reasonText.text.length > 0;
    this.reasonBg.setVisible(shown);
    if (shown) this.reasonBg.setSize(this.reasonText.width + 8, this.reasonText.height + 4);
  }

  /**
   * How much is left to close, for the reason line. A player mid-Mexe wants to know they are two
   * melds from done, not just that something is currently not a meld — the count turns a verdict
   * into progress, which is the point of temporary invalidity being normal here.
   */
  private unresolvedCountText(open: number): string {
    if (open === 0) return '';
    return plural('objective.unresolved', open);
  }

  /**
   * The reason line under/next to FEITO: the top blocking reason, plus (beginner mode, and only
   * where the line has room to wrap) the three-condition DONE checklist. The checklist is a
   * restatement of what canConfirmTurn already reported — see doneChecklist — never its own
   * legality judgement.
   */
  private reasonLineText(ok: boolean, analysis: DraftAnalysis): string {
    const reason = this.blockingReasonText(analysis);
    if (ok || !this.editor) return reason;
    if (!helperFlags(settings.helperMode()).doneChecklist) {
      // Without the checklist, the reason line is the only place the count can live.
      const tail = this.unresolvedCountText(analysis.invalidMelds.length);
      return tail ? `${reason} ${tail}` : reason;
    }
    // The desktop landscape reason lives in a 72-unit-wide column (see regions.ts) where three
    // checklist lines wrap into an unreadable stack. Portrait and the touch-landscape wide strip
    // both have room.
    if (this.r.reason.wrap < 150) return reason;
    const reasons = analysis.check.ok ? [] : analysis.check.reasons;
    let items = doneChecklist(this.editor.getDraft().handCardsPlayed.length, analysis.invalidMelds.length, reasons);
    // Portrait has one narrow band between the hand and the action bar. A full three-line checklist
    // stacked under a wrapped reason overruns it and covers either the buttons or the player's own
    // cards, so there we list only what is still outstanding — which is the part a beginner acts
    // on. Landscape's wide strip has the room, and keeps all three so the conditions stay learnable.
    if (this.r.portrait) items = items.filter((i) => !i.ok);
    return `${reason}\n${formatChecklist(items, t)}`;
  }

  /** Tap on a disabled FEITO: silently ignoring the press hides the reason it's blocked, so surface
   * it explicitly instead of only via the (hover-only, desktop) tint. */
  private onFeitoBlocked(): void {
    const reason = this.blockingReasonText() || t('tooltip.feito');
    this.reasonText.setText(`${t('mobile.feitoBlocked')} ${reason}`);
    playSfx(this, 'sfx-invalid', 0.15);
    // R3: cycleProblem() first — it ends in renderAll(), which destroys and rebuilds the whole
    // `hud` array (meldGlowRects included). checkMyWork() tweens those rects, so it must run
    // *after* renderAll() has rebuilt them, never before — the old order started tweens on
    // objects renderAll destroyed in the same tick, and the "valid melds step back, open ones
    // stay lit" beat never played.
    this.cycleProblem();
    this.checkMyWork();
  }

  /**
   * RECOVERY-13's `show problem` interaction: each blocked-FEITO tap steps to the next unresolved
   * meld, wrapping around, so a crowded table's problems can be walked one at a time instead of
   * only ever naming the first. Opens whichever per-meld detail view is already on screen — the
   * touch editor's own workspace inside it — or, outside the editor, points the static
   * `problemHighlightMeldId` ring at it (R3: deliberately NOT `focusedMeldId` — that field also
   * opens renderMeldFocus's full-screen modal backdrop, which would sit at depth 700 over the
   * FEITO button this was tapped from and swallow the very next "show me the next problem" tap).
   */
  private cycleProblem(): void {
    if (!this.editor) return;
    const analysis = this.analyzeDraft();
    if (analysis.invalidMelds.length === 0) return;
    // D11: same severity order as blockingReasonText, so "show next problem" and the reason line
    // never disagree about which meld is the real contradiction versus a merely-incomplete one.
    // A meld can carry more than one reason (e.g. also reason.duplicateCard) — dedupe by meld id,
    // keeping each meld's place from its worst (first-sorted) entry.
    const seen = new Set<string>();
    const order: string[] = [];
    for (const r of this.bySeverity(analysis.invalidMelds)) {
      if (seen.has(r.meldId)) continue;
      seen.add(r.meldId);
      order.push(r.meldId);
    }
    if (order.length === 0) return;
    const current = this.ui.mexeEditorOpen ? this.ui.mexeEditorMeldId : this.ui.problemHighlightMeldId;
    const idx = current ? order.indexOf(current) : -1;
    const next = order[(idx + 1) % order.length]!;
    if (this.ui.mexeEditorOpen) {
      this.ui.mexeEditorMeldId = next;
    } else {
      // B3: portrait outside the editor has no popup detail view (renderMeldFocus is landscape-only,
      // see its call site), but layoutMelds still draws a static ring around whichever meld is
      // `problemHighlightMeldId` — that ring is the portrait "show problem" feedback, and unlike
      // checkMyWork()'s pulse it needs no motion to read, so it is the reduced-motion fallback too.
      // Landscape gets the same ring, non-modal, so a repeated tap keeps landing on FEITO.
      this.ui.problemHighlightMeldId = next;
    }
    this.renderAll();
  }

  /**
   * A refused FEITO behaves like asking someone to check your work, not like an error dialog: the
   * melds that are fine step back, the ones still open stay lit and nudge, the button shakes once,
   * and Undo brightens for a moment in case the last edit was the mistake.
   *
   * Everything here is temporary and self-reverting. Nothing latches, because a table mid-Mexe is
   * allowed to be unfinished — this is a stronger answer to a direct question, not a punishment.
   */
  private checkMyWork(): void {
    const dur = feelMs('normal');
    // B3: reduced motion drops the pulse/shake below, but onFeitoBlocked() calls cycleProblem()
    // right after this — its static focus ring (layoutMelds) is the non-animated equivalent, so
    // returning early here does not leave the tap with no feedback at all.
    if (dur <= 0) return;
    const open = new Set(this.analyzeDraft().invalidMelds.map((m) => m.meldId));
    for (const { meldId, rect } of this.meldGlowRects) {
      if (open.has(meldId)) {
        this.tweens.add({ targets: rect, scaleX: 1.06, scaleY: 1.06, duration: dur, yoyo: true, repeat: 1, ease: FEEL.fast.ease });
      } else {
        const rest = rect.alpha;
        this.tweens.add({ targets: rect, alpha: rest * 0.25, duration: dur, yoyo: true, ease: FEEL.fast.ease });
      }
    }
    // A short horizontal shake, not a red flash: the press registered, it just cannot go through.
    const x = this.feitoBtn.x;
    this.tweens.add({ targets: this.feitoBtn, x: x + 2, duration: Math.max(1, Math.round(dur / 4)), yoyo: true, repeat: 2, onComplete: () => this.feitoBtn.setX(x) });
    // D10: historyLength() starts at 1 (the turn's seed snapshot) — never 0 — so this always fired
    // even when undo had nothing to undo. > 1 means at least one real edit has been pushed.
    if ((this.editor?.historyLength() ?? 1) > 1) {
      this.undoBtn?.setScale(1);
      this.tweens.add({ targets: this.undoBtn, scale: 1.18, duration: dur, yoyo: true, repeat: 1, ease: FEEL.fast.ease });
    }
  }

  /**
   * FEITO enabled state. The label stays plain FEITO/DONE in both states: the old "✕ FEITO"
   * prefix mixed a cancel glyph into a confirm button and playtesters read it as "press this to
   * cancel". The non-color cue for "blocked" is the reason line right next to the button, which
   * `renderAll` now keeps filled in every helper mode, plus the ✕/✓ checklist in beginner mode.
   */
  /**
   * Three states, not two. Before the player has touched anything there is nothing to confirm, so
   * the button sits back rather than presenting itself as a thing that is refusing to work; once a
   * draft exists it takes normal weight; and when confirming would empty the hand it stops saying
   * FEITO and says BATER, because that press ends the match.
   */
  private setFeitoEnabled(on: boolean, winning = false): void {
    this.feitoBtn.setEnabled(on);
    // D10: same historyLength() baseline as above — 1, not 0, means "nothing played yet".
    const dormant = !on && (this.editor?.historyLength() ?? 1) === 1;
    this.feitoBtn.setAlpha(dormant ? 0.45 : on ? 1 : 0.75);
    this.feitoBtn.setLabel(winning && on ? t('game.bater') : t('game.feito'));
  }

  // ---------- tutorial mode ----------

  /** Advance the script if the current step's fixture goal was reached; keeps debugApi in sync. */
  private checkTutorialProgress(): void {
    const dir = this.tutorialDirector;
    if (!dir) return;
    dir.checkComplete(this.state(), this.editor?.getDraft() ?? null);
    if (debugApi.tutorialStep !== dir.stepIndex) playlog.record('tutorial:step', { step: dir.stepIndex });
    debugApi.tutorialStep = dir.stepIndex;
    if (dir.finished && !this.ui.tutorialCompletedRecorded) {
      this.ui.tutorialCompletedRecorded = true;
      settings.setTutorialCompleted();
    }
  }

  /** Speech-bubble panel (right column in landscape, a band over the top of the table in portrait
   * — see r.tutorialPanel): step text, counter, highlights, SKIP/NEXT/REPLAY. */
  private renderTutorialOverlay(): void {
    const dir = this.tutorialDirector;
    if (!dir) return;
    const p = this.r.tutorialPanel;
    const cx = p.x + p.w / 2;
    const panelTop = p.y;
    const panelH = p.h;
    // Portrait's panel is wide and short, so its buttons sit side by side on one row instead of
    // stacked — a stacked pair would eat the whole band and leave no room for the step text.
    const sideBySide = this.r.portrait;
    const btnW = 74;
    const nextX = sideBySide ? cx - 42 : cx;
    const skipX = sideBySide ? cx + 42 : cx;
    const nextY = sideBySide ? panelTop + panelH - 12 : panelTop + panelH - 34;
    const skipY = sideBySide ? panelTop + panelH - 12 : panelTop + panelH - 16;

    const g = this.add.graphics().setDepth(300);
    g.fillStyle(SURFACE.overlay, 0.88);
    g.fillRoundedRect(p.x, panelTop, p.w, panelH, 4);
    g.lineStyle(1, CHROME_GOLD, 0.7);
    g.strokeRoundedRect(p.x, panelTop, p.w, panelH, 4);
    this.hud.push(g);

    // above the panel graphic (depth 300), or the 0.88-alpha fill washes the text out
    this.hud.push(label(this, cx, panelTop + 10, t('tutorial.title'), 7, CHROME_GOLD_TEXT).setDepth(301));
    // TUTORIAL-15: the counter names the phase it's in ("MEXE · 9/12"), not just a bare N/total —
    // the 12 internal steps read as belonging to a turn's real BAIXAR/MEXE/COMPRAR/BATER shape.
    // Finished carries no current step (T-B: dir.step still reports step 12's stale data), so the
    // phase is dropped there rather than showing a phase the lesson is no longer in.
    const counter = dir.finished ? `${dir.stepIndex + 1}/${dir.total}` : `${t(`tutorial.phase.${dir.step.phase}`)} · ${dir.stepIndex + 1}/${dir.total}`;
    this.hud.push(
      label(this, sideBySide ? cx + 60 : cx, sideBySide ? panelTop + 10 : panelTop + 20, counter, 6, TEXT.muted).setDepth(301),
    );

    // T-A: the completion beat gets its own line instead of the leftover step-12 instruction
    // ("drag the 9♦/7♦ and press DONE") — telling the player to do something they just finished.
    const txt = this.add
      .text(cx, panelTop + (sideBySide ? 20 : 34), t(dir.finished ? 'tutorial.complete' : dir.step.textKey), {
        ...fontStyle(7), align: 'center', wordWrap: { width: p.w - 10 },
      })
      .setOrigin(0.5, 0)
      .setDepth(301);
    this.hud.push(txt);

    // One line under the instruction, shared by the two things worth saying between steps. The
    // refusal wins the slot when both apply: it answers something the player just did.
    const noteY = Math.min(txt.y + txt.height + 6, nextY - 12);
    debugApi.a11y = { ...debugApi.a11y, tutorialRefusalShown: dir.blocked && !dir.finished };
    if (dir.blocked && !dir.finished) {
      // A11Y-007: the refusal is text plus a glyph, not just the rejection sound and not just a
      // colour — a muted player, a colour-blind player and a screen-magnifier user all get it.
      const note = this.add
        .text(cx, noteY, `✗ ${t('tutorial.blocked')}`, { ...fontStyle(6, TEXT.error), align: 'center', wordWrap: { width: p.w - 10 } })
        .setOrigin(0.5, 0).setDepth(301);
      // The panel is a fixed band and the instruction above is already as long as its lesson needs
      // — so the refusal has to make its own room rather than land on top of the text or under the
      // buttons. The instruction yields first (the player has just read it); it shrinks only as far
      // as `fitTextScale`'s readability floor, same rule button captions follow.
      const room = nextY - 8 - txt.y - note.height - 4;
      if (txt.height > room) txt.setScale(fitTextScale(txt.height, room, 0));
      note.y = txt.y + txt.displayHeight + 4;
      this.hud.push(note);
    } else if (!dir.finished && !this.editor && this.state().phase === 'playing') {
      // While the opponent is playing, every board control is disabled — say so, or a step that
      // asks for DRAW/DONE reads as a broken button for as long as that turn lasts.
      const active = this.state().players[this.state().activePlayerIndex]!;
      this.hud.push(label(this, cx, noteY, t('game.turnOf', { name: active.name }), 6, TEXT.accent).setDepth(301));
    }

    if (dir.finished) {
      // TUTORIAL-13: land straight in the first real match instead of stranding the player on a
      // replay-only screen — REPLAY stays for anyone who wants to redo the lesson.
      this.hud.push(label(this, cx, nextY - 14, t('win.title'), 10, TEXT.accent).setDepth(301));
      this.hud.push(new PixelButton(this, nextX, nextY, t('tutorial.play'), () => this.startFirstMatch(), {
        textureBase: 'btn-feito', w: btnW, h: 14, size: 6, primary: true,
      }).setDepth(302));
      this.hud.push(new PixelButton(this, skipX, skipY, t('tutorial.replay'), () => this.restartTutorial(), {
        textureBase: 'btn-comprar', w: btnW, h: 12, size: 6, color: ACTION.tertiary,
      }).setDepth(302));
    } else {
      if (dir.step.allowed.some((a) => a.type === 'next')) {
        this.hud.push(new PixelButton(this, nextX, nextY, t('tutorial.next'), () => {
          dir.next();
          debugApi.tutorialStep = dir.stepIndex;
          this.renderAll();
        }, { textureBase: 'btn-comprar', w: btnW, h: 14, size: 6, color: ACTION.primary }).setDepth(302));
      }
      this.hud.push(new PixelButton(this, skipX, skipY, t('tutorial.skip'), () => {
        playlog.record('tutorial:skip', { step: dir.stepIndex });
        gotoScene(this, 'menu');
      }, {
        textureBase: 'btn-comprar', w: btnW, h: 12, size: 6, color: ACTION.tertiary,
      }).setDepth(302));
    }

    // T-B: no step is "current" once the script is finished — dir.step still reports step 12's
    // data (highlightCardIds/highlightButtons included), so without this gate the FEITO arrow and
    // card glow kept pointing at a button/cards from a lesson that's already over.
    const highlightIds = dir.finished ? new Set<string>() : new Set(dir.step.highlightCardIds ?? []);
    if (highlightIds.size > 0) {
      for (const s of this.cardSprites) {
        if (!highlightIds.has(s.getData('cardId') as string)) continue;
        const glow = this.add.rectangle(s.x, s.y, CARD_W + 6, CARD_H + 6).setStrokeStyle(1, CHROME_GOLD, 0.9).setDepth(290);
        // reduced motion: the outline itself already marks the card — the pulse is decoration, not information.
        if (settings.motionScale() > 0) this.tweens.add({ targets: glow, alpha: 0.3, duration: 400, yoyo: true, repeat: -1 });
        this.hud.push(glow);
      }
    }

    // highlight named buttons (T-B: none once finished — see the card-highlight gate above)
    for (const btnName of dir.finished ? [] : (dir.step.highlightButtons ?? [])) {
      const btn = btnName === 'feito' ? this.feitoBtn : btnName === 'comprar' ? this.comprarBtn : this.undoBtn;
      if (!btn) continue;
      const arrow = label(this, btn.x - 40, btn.y, '▶', 10, TEXT.accent).setDepth(290);
      // reduced motion: the static arrow already points at the button — the wiggle is decoration.
      if (settings.motionScale() > 0) this.tweens.add({ targets: arrow, x: btn.x - 34, duration: 400, yoyo: true, repeat: -1 });
      this.hud.push(arrow);
    }
  }

  private restartTutorial(): void {
    gotoScene(this, 'game', buildTutorialLaunchConfig());
  }

  /** TUTORIAL-13/14: the tutorial's JOGAR button — same mentor (Dona Cida) as the lesson, straight
   * into a real match instead of back to the menu. TUTORIAL-14: a genuinely first-ever match
   * (gamesStarted still 0 — checked before the new scene's init() counts this one) starts with
   * Beginner assistance so the highlights/checklist keep teaching; a REPLAY-then-JOGAR player who
   * already has a match under their belt keeps whatever helper mode they already chose. */
  private startFirstMatch(): void {
    if (settings.progress().gamesStarted === 0) settings.update({ helperMode: 'beginner' });
    gotoScene(this, 'game', {
      seed: urlSeed(),
      players: [{ name: t('menu.you'), isAi: false }, { name: 'Dona Cida', isAi: true, personality: 'cida' }],
    });
  }

  /**
   * Hover-only reason tooltip for an invalid meld (rounded dark rect + yellow text). Shown only
   * while the pointer is over the meld's ✗ badge, so it never permanently occludes a neighboring
   * meld the way an always-on label would at crowded tables — the position is still clamped
   * fully inside the table/HUD area as a defensive belt-and-braces measure.
   */
  /**
   * @param status R2: when this tooltip is naming an actual meld-invalid reason, the text colour
   * must match the outline/badge colour for that same meld — both now come from the one
   * STATUS_COLOR map (src/table/snap.ts) keyed by meldStatus(). Omitted for purely informational hints
   * (joker-stands-for, the 🔍 focus icon) that carry no legal/illegal verdict of their own; those
   * keep the neutral gold they always had.
   */
  private showMeldReasonTooltip(rect: Phaser.Geom.Rectangle, text: string, status?: SnapStatus): void {
    this.hideMeldReasonTooltip();
    const maxW = this.r.tooltip.maxW;
    const txt = label(this, 0, 0, text, 8, status ? STATUS_COLOR[status].text : STATUS_COLOR.incomplete.text).setDepth(500);
    txt.setWordWrapWidth(maxW - 8, true);
    const w = Math.min(maxW, txt.width + 8);
    const h = txt.height + 6;
    const x = Phaser.Math.Clamp(rect.centerX, w / 2 + 2, this.r.tooltip.maxX);
    const y = Phaser.Math.Clamp(rect.bottom + 6 + h / 2, h / 2 + 2, this.r.tooltip.maxY);
    const g = this.add.graphics().setDepth(499);
    g.fillStyle(SURFACE.overlay, 0.9);
    g.fillRoundedRect(x - w / 2, y - h / 2, w, h, 3);
    txt.setPosition(x, y);
    this.meldTooltip = [g, txt];
  }

  private hideMeldReasonTooltip(): void {
    for (const g of this.meldTooltip) g.destroy();
    this.meldTooltip = [];
  }

  private avatarKey(playerIndex: number): string {
    if (playerIndex === this.localSeat) {
      return cosmeticTextureKey(AVATARS, settings.cosmetics().avatar, DEFAULT_AVATAR, debugApi.missingAssets);
    }
    const p = this.personalities[playerIndex];
    return p ? `avatar-${p}` : 'avatar-player';
  }

  /** R8: the one call site for invalidMeldDetail — layoutMelds (landscape) and renderMexeEditor's
   * workspace (touch editor) both route through this instead of each calling the pure function
   * directly, so the two can never quietly drift apart on what "the conflicting card(s)"/"the
   * missing slot" means for the same (cards, reason) pair. */
  private meldDetailFor(cards: readonly Card[], rawReason: ReasonCode | null | undefined): InvalidDetail | undefined {
    return rawReason ? invalidMeldDetail(cards, rawReason) : undefined;
  }

  private layoutMelds(
    melds: readonly Meld[],
    invalidReasons: Map<string, string[]>,
    interactive: boolean,
    config: RulesConfig,
    rawInvalid: DraftAnalysis['invalidMelds'] = [],
  ): void {
    this.meldGlowRects = [];
    this.tableMaskGfx?.destroy();
    this.tableMaskGfx = null;
    this.tableContainer?.destroy();
    this.tableContainer = null;
    this.tablePanTargets = [];
    const handCardIds = new Set(this.editor?.getDraft().handCardsPlayed ?? []);
    // MEXE-19/RECOVERY-04: a run's missing-slot placeholder needs its own reserved column, not a
    // squeeze between two real cards — compute it before layout so computeMeldLayout accounts for
    // it in the meld's width and every card after the gap shifts right to make room.
    const detailByMeld = new Map<string, InvalidDetail>();
    for (const m of melds) {
      const raw = rawInvalid.find((r) => r.meldId === m.id)?.reason;
      const detail = this.meldDetailFor(sortMeldCards(m.cards), raw);
      if (detail) detailByMeld.set(m.id, detail);
    }
    const inputs: MeldLayoutInput[] = melds.map((m) => ({
      id: m.id,
      cardCount: m.cards.length + (detailByMeld.get(m.id)?.missingSlotIndex !== undefined ? 1 : 0),
    }));
    const floor = ZOOM_FLOORS[this.zoomLevel];
    const positions = computeMeldLayout(inputs, this.r.tableAreaW, this.r.tableAreaH, floor ? { minCardScale: floor } : undefined);
    const posByMeld = new Map(positions.map((p) => [p.meldId, p]));

    // Zoomed content can be taller than the table area — clamp the pan window to it (reuses the
    // editor's own clampScroll pattern) and clip the overflow so it never spills into the top bar,
    // hand, or action panel. At the default zoom (floor undefined) neither runs: content already
    // fits, so today's landscape rendering is untouched.
    this.tableContentH = positions.length > 0 ? Math.max(...positions.map((p) => p.y + p.height)) : 0;
    this.tablePan = floor ? clampScroll(this.tablePan, this.tableContentH, this.r.tableAreaH) : 0;
    // Reuses one Container as the mask target instead of setMask() per object (see tableContainer
    // doc comment) — `container` is only defined while zoomed, so applyMask degrades to a no-op
    // exactly like the old per-object setMask() did at the default zoom.
    let container: Phaser.GameObjects.Container | undefined;
    const applyMask = <T extends Phaser.GameObjects.GameObject & Phaser.GameObjects.Components.Transform>(o: T): T => {
      if (container) container.add(o);
      // Every masked object is exactly the set whose y is offset by tablePan (see layoutMelds'
      // `cy = ... - this.tablePan` below) — reuse that gate to track pan-follow targets too.
      if (floor) this.tablePanTargets.push(o);
      return o;
    };
    if (floor) {
      const maskGfx = this.make.graphics(undefined, false);
      maskGfx.fillStyle(MASK_FILL);
      maskGfx.fillRect(this.r.tableLeft, this.r.tableTop, this.r.tableAreaW, this.r.tableBottom - this.r.tableTop);
      this.tableMaskGfx = maskGfx;
      container = this.add.container(0, 0);
      // Phaser 4 ignores setMask() under WebGL ("use a Mask filter instead"), so the geometry mask
      // this used to build silently did nothing and a zoomed table's rows spilled over the top bar
      // and the hand. A Mask filter on the container is the supported form.
      container.enableFilters();
      container.filters?.internal.addMask(maskGfx, false, undefined, 'world');
      this.tableContainer = container;

      // Pan surface: the empty table background, added first (lowest depth) so a card sitting on
      // top of it always wins the pointer hit-test — dragging a card can never start a pan, and
      // panning can never move a card. See tests/pan-precedence in e2e for the guard.
      const panBg = this.add
        .rectangle(this.r.tableLeft + this.r.tableAreaW / 2, this.r.tableTop + (this.r.tableBottom - this.r.tableTop) / 2, this.r.tableAreaW, this.r.tableBottom - this.r.tableTop, SURFACE.scrim, 0)
        .setDepth(-5)
        .setInteractive({ useHandCursor: false });
      panBg.on('pointerdown', (p: Phaser.Input.Pointer) => {
        this.panDragStartY = p.worldY;
        this.panDragStartPan = this.tablePan;
      });
      panBg.on('pointermove', (p: Phaser.Input.Pointer) => {
        if (!p.isDown) return;
        const next = clampScroll(this.panDragStartPan - (p.worldY - this.panDragStartY), this.tableContentH, this.r.tableAreaH);
        if (next !== this.tablePan) {
          // Reposition only — never renderAll()/analyze() mid-gesture (finding 1, Phase 14 review).
          // The draft doesn't change while panning, so nothing needs re-analyzing per tick; a single
          // renderAll() on pointerup settles everything (clamping, meldZones, mask) authoritatively.
          const delta = next - this.tablePan;
          this.tablePan = next;
          for (const o of this.tablePanTargets) o.y -= delta;
          for (const z of this.meldZones) z.rect.y -= delta;
        }
      });
      panBg.on('pointerup', () => this.renderAll());
      panBg.on('pointerupoutside', () => this.renderAll());
      this.hud.push(panBg);
    }

    if (melds.length === 0 && interactive) this.drawEmptyTableGuide();

    melds.forEach((meld, meldIndex) => {
      const pos = posByMeld.get(meld.id);
      if (!pos) return; // computeMeldLayout always returns one per meld; defensive only
      const scale = pos.cardScale;
      const pad = MELD_PAD * scale;
      const cx = this.r.tableLeft + pos.x;
      const cy = this.r.tableTop + 6 + pos.y - this.tablePan;
      const cards = sortMeldCards(meld.cards);

      const zoneRect = new Phaser.Geom.Rectangle(cx, cy - pad, pos.width, pos.height);
      this.meldZones.push({ meldId: meld.id, rect: zoneRect });

      // Cull rows scrolled fully outside the visible band (CI perf: fill rate, not draw-call
      // count, is the dominant software-rasterizer cost at scale 1.0 — a crowded zoomed table's
      // content is often several rows taller than the table area, so most rows are off-screen and
      // skipping their sprite creation entirely is real pixels never drawn, not just hidden by the
      // mask). meldZones above is pushed unconditionally and untouched by this: a real pointer can
      // never land inside a rect that's outside the visible viewport anyway, so a culled row's zone
      // sitting in the array is inert, never mis-targetable. The margin (one row's own height,
      // constant across every row while zoomed — see computeMeldLayout's fixed `rowH`) keeps a
      // partially-visible row rendered and absorbs the pan drift between pointermove ticks; the
      // gesture's own pointerup already calls renderAll() once to resettle the rendered set for
      // wherever panning ends up.
      if (floor) {
        const margin = pos.height;
        if (zoneRect.bottom < this.r.tableTop - margin || zoneRect.y > this.r.tableBottom + margin) return;
      }

      // Mexe UX: alternating neutral shading (independent of validity color) keeps crowded adjacent melds visually distinct.
      if (meldIndex % 2 === 1) {
        const shade = applyMask(
          this.add.rectangle(zoneRect.centerX, zoneRect.centerY, zoneRect.width, zoneRect.height, SURFACE.scrim, 0.12).setDepth(-1),
        );
        this.hud.push(shade);
      }

      const isInvalid = invalidReasons.has(meld.id);
      // MEXE-19/RECOVERY-04: point at the exact problem instead of only naming it — the conflicting
      // card(s) pulse and, for a run with a single gap, a dashed "missing card" slot appears where it
      // belongs. Presentation only: invalidMeldDetail never re-judges legality, just reads the same
      // reason the validator already gave for this meld.
      const rawReason = rawInvalid.find((r) => r.meldId === meld.id)?.reason ?? null;
      const detail = detailByMeld.get(meld.id);
      // B2/R1: under-length / no contradiction (too few cards, or a run missing one step) reads as
      // 'incomplete', not 'illegal' — a lone card or a single-gap run mid-rearrange must not carry
      // the same red alarm as a genuine contradiction (duplicate suit, mismatched suit, joker
      // overflow/unassignable, ...). meldStatus() (src/table/snap.ts) is the single classifier for
      // this — drag-time (snap.ts targetFor) and the resting board both call it now, so they can
      // never disagree about a reason's severity again.
      const status: SnapStatus = !isInvalid ? 'legal' : meldStatus(rawReason);
      this.ui.renderedMeldStatus.set(meld.id, status);
      const color = STATUS_COLOR[status].fill;
      // Joker hint: never derive this ourselves — analyzeMeld is the single source of truth for
      // what a joker stands for. Skipped only on a genuine contradiction (task requirement: never
      // invent an assignment there) — an incomplete meld can still legitimately resolve one.
      const jokerLabels = jokerLabelsForMeld(meld, status !== 'illegal');
      // colorblind-safe shape channel: solid stroke for valid, dashed for incomplete/illegal — not hue alone.
      const glow = applyMask(
        this.add
          .rectangle(zoneRect.centerX, zoneRect.centerY, zoneRect.width, zoneRect.height, color, this.editor ? 0.18 : 0.1)
          .setDepth(2),
      );
      if (isInvalid) {
        const dashed = applyMask(this.add.graphics().setDepth(2));
        // incomplete gets the same lighter "still working on it" weight the drag-time painter
        // uses for 'incomplete' zones; a real contradiction keeps the stronger alarm weight.
        const weight = status === 'incomplete' ? (this.editor ? 0.55 : 0.3) : this.editor ? 0.9 : 0.4;
        this.drawDashedRect(dashed, zoneRect.x, zoneRect.y, zoneRect.width, zoneRect.height, color, weight);
        this.hud.push(dashed);
      } else {
        glow.setStrokeStyle(1, color, this.editor ? 0.9 : 0.4);
      }
      this.hud.push(glow);
      this.meldGlowRects.push({ meldId: meld.id, rect: glow });

      // B3/R3/R4: static (non-animated) pointer at whichever meld cycleProblem() last targeted —
      // the reduced-motion-safe half of "show problem", non-modal (see problemHighlightMeldId's
      // doc comment). A dashed light-blue ring: solid gold is already the 'incomplete' outline
      // colour, so a solid gold ring here would read as a second, contradictory status instead of
      // "look here" (R4) — dashed + a colour no status uses keeps the two unmistakably separate.
      if (this.ui.problemHighlightMeldId === meld.id) {
        const focusRing = applyMask(this.add.graphics().setDepth(6));
        this.drawDashedRect(focusRing, zoneRect.x - 3, zoneRect.y - 3, zoneRect.width + 6, zoneRect.height + 6, FOCUS.attention, 0.95, 2, 8, 4);
        this.hud.push(focusRing);
      }

      // colorblind-safe icon channel: ✓/✗ badge, only while the human is actively editing (committed melds are always valid).
      if (interactive) {
        // Bigger, easier to hit on touch/portrait — same dashed-outline shape channel either way,
        // colour is never the only cue.
        const strong = this.r.touch || this.r.portrait;
        const badgeSize = isInvalid && strong ? 10 : 7;
        const badgeColor = STATUS_COLOR[status].text;
        const badge = applyMask(
          label(this, zoneRect.x + 4, zoneRect.y + 2, isInvalid ? '✗' : '✓', badgeSize, badgeColor)
            .setOrigin(0, 0)
            .setAlpha(isInvalid ? 0.95 : 0.35)
            .setDepth(50),
        );
        this.hud.push(badge);
        // Full reason text only on hover, never rendered by default: at crowded tables rows sit
        // close together and any always-on label wide enough to read would spill onto a
        // neighboring meld. Hover is also the "nearest free space" — the tooltip is clamped
        // fully inside the table area so it can never render off the visible playfield.
        const reasons = invalidReasons.get(meld.id);
        if (reasons) {
          const reasonText = reasons.join('\n');
          // Enlarged hit rect: the glyph itself is a few px, far under a usable touch target.
          // Kept small on touch/portrait (2px) — a bigger pad here covers the card art
          // underneath and wins the hit test over tap/drag on the card (see IOS_UI_UX_AUDIT.md).
          const pad = strong ? 2 : 5;
          badge.setInteractive(
            new Phaser.Geom.Rectangle(-pad, -pad, badge.width + pad * 2, badge.height + pad * 2),
            Phaser.Geom.Rectangle.Contains,
          );
          // Tappable, not just hover-only: touch devices have no hover, and a tap there emits
          // pointerover -> pointerdown -> pointerup -> pointerout in one gesture. So the tap
          // latches (`tapped`) and pointerout only hides while unlatched — otherwise the release
          // half of the very tap that opened the tooltip would close it again the same instant.
          let tapped = false;
          badge.on('pointerover', () => this.showMeldReasonTooltip(zoneRect, reasonText, status));
          badge.on('pointerout', () => {
            if (!tapped) this.hideMeldReasonTooltip();
          });
          badge.on('pointerdown', () => {
            tapped = !tapped;
            if (tapped) this.showMeldReasonTooltip(zoneRect, reasonText, status);
            else this.hideMeldReasonTooltip();
          });
        }
      }

      // Meld focus view: magnifier per meld in both landscape and portrait (skipped only on tiny
      // <26-wide 1-card orphan draft fragments so crowded 60-meld stress tables stay clean & fast).
      if (!this.r.portrait || zoneRect.width >= 26) {
        const focusIcon = applyMask(
          label(this, zoneRect.x + zoneRect.width - 3, zoneRect.y + 2, '🔍', 7, TEXT.muted)
            .setOrigin(1, 0)
            .setAlpha(0.55)
            .setDepth(50),
        );
        // The glyph itself is ~7 units — under any usable tap target. Grow the hit rect past the
        // art (same fix the invalid badge already carries), so a finger, or a click a pixel off
        // the corner, opens the focus view instead of selecting the card underneath.
        const focusPad = this.r.touch || this.r.portrait ? 5 : 4;
        focusIcon
          .setInteractive(
            new Phaser.Geom.Rectangle(-focusPad, -focusPad, focusIcon.width + focusPad * 2, focusIcon.height + focusPad * 2),
            Phaser.Geom.Rectangle.Contains,
          );
        if (focusIcon.input) focusIcon.input.cursor = 'pointer';
        focusIcon.on('pointerup', () => {
          this.focusedMeldId = meld.id;
          this.renderAll();
        });
        focusIcon.on('pointerover', () => this.showMeldReasonTooltip(zoneRect, t('tooltip.meldFocus')));
        focusIcon.on('pointerout', () => this.hideMeldReasonTooltip());
        if (this.r.touch) {
          // No hover on touch: show on tap and auto-hide, same pattern as PixelButton's tooltip.
          focusIcon.on('pointerdown', () => {
            this.showMeldReasonTooltip(zoneRect, t('tooltip.meldFocus'));
            this.time.delayedCall(2500, () => this.hideMeldReasonTooltip());
          });
        }
        this.hud.push(focusIcon);
      }

      // MEXE-19/RECOVERY-04: cards at/after the reserved gap column shift one cardGap right so the
      // placeholder gets its own space instead of overlapping the next real card.
      const slotAt = detail?.missingSlotIndex;
      const visualIndex = (i: number): number => (slotAt !== undefined && i >= slotAt ? i + 1 : i);
      cards.forEach((card, i) => {
        const cw = CARD_W * scale;
        const ch = CARD_H * scale;
        const x = cx + pad + cw / 2 + visualIndex(i) * pos.cardGap;
        const y = cy + ch / 2;
        const sprite = this.makeCardSprite(x, y, card, interactive, 'table', handCardIds.has(card.id), scale);
        sprite.setDepth(3);
        applyMask(sprite);
        this.cardSprites.push(sprite);
        const jokerLabel = jokerLabels.get(card.id);
        if (jokerLabel) {
          // Read-only hover, works even when it isn't the local player's turn — separate from
          // the drag/tap interactivity above, which is gated on `interactive`.
          if (!sprite.input) sprite.setInteractive();
          const rect = new Phaser.Geom.Rectangle(x - cw / 2, y - ch / 2, cw, ch);
          sprite.on('pointerover', () => this.showMeldReasonTooltip(rect, t('joker.standsFor', { card: jokerLabel })));
          sprite.on('pointerout', () => this.hideMeldReasonTooltip());
          if (this.r.touch) {
            // No hover on touch: show on tap and auto-hide, same pattern as PixelButton's tooltip.
            sprite.on('pointerdown', () => {
              this.showMeldReasonTooltip(rect, t('joker.standsFor', { card: jokerLabel }));
              this.time.delayedCall(2500, () => this.hideMeldReasonTooltip());
            });
          }
        } else if (card.isJoker && detail?.conflictCardIds.includes(card.id)) {
          // RECOVERY-14: a joker with nowhere to go still gets a plain-language reason instead of
          // silence — "never invent an assignment" only meant never claiming it stands for a card.
          const failText = rawReason === 'reason.tooManyJokers' ? t('joker.tooMany') : rawReason === 'reason.jokerUnassignable' ? t('joker.noRole') : null;
          if (failText) {
            if (!sprite.input) sprite.setInteractive();
            const rect = new Phaser.Geom.Rectangle(x - cw / 2, y - ch / 2, cw, ch);
            sprite.on('pointerover', () => this.showMeldReasonTooltip(rect, failText, 'illegal'));
            sprite.on('pointerout', () => this.hideMeldReasonTooltip());
            if (this.r.touch) {
              sprite.on('pointerdown', () => {
                this.showMeldReasonTooltip(rect, failText, 'illegal');
                this.time.delayedCall(2500, () => this.hideMeldReasonTooltip());
              });
            }
          }
        } else if (card.isJoker && status === 'incomplete') {
          // R5: N6's "always show a role" was dead code — analyzeMeld returns no assignments for
          // an under-length/gapped meld, so jokerLabels is always empty here and this joker got no
          // hint at all. A concrete role is genuinely impossible before the meld is complete (e.g.
          // a 2-card meld), so the honest delivery is an explicit "not decided yet" hint rather
          // than reusing the illegal-joker failText (this isn't a contradiction) or inventing one.
          if (!sprite.input) sprite.setInteractive();
          const rect = new Phaser.Geom.Rectangle(x - cw / 2, y - ch / 2, cw, ch);
          const hint = t('joker.roleUnknown');
          sprite.on('pointerover', () => this.showMeldReasonTooltip(rect, hint, 'incomplete'));
          sprite.on('pointerout', () => this.hideMeldReasonTooltip());
          if (this.r.touch) {
            sprite.on('pointerdown', () => {
              this.showMeldReasonTooltip(rect, hint, 'incomplete');
              this.time.delayedCall(2500, () => this.hideMeldReasonTooltip());
            });
          }
        }
        if (this.ui.lastMoveIds.has(card.id)) {
          // Coherence-2: this used to be a 1px ring nested half a pixel inside the conflict ring's
          // 2px one (cw+3 vs cw+4) — a third near-identical ring in the exact hue band between
          // incomplete-gold and illegal-red, even though it means recency/ownership, not status.
          // A small corner dot carries "the opponent touched this" on a channel status doesn't
          // already own, so it can never be mistaken for (or visually collide with) a status ring.
          const mark = applyMask(
            this.add.circle(x + cw / 2 - 2, y - ch / 2 + 2, 2, RECENT_TOUCH_MARK, 1).setStrokeStyle(1, SURFACE.base, 0.9).setDepth(5),
          );
          this.hud.push(mark);
        }
        // MEXE-19/RECOVERY-04: the exact card(s) breaking this meld, not just the meld outline.
        // Shape (thicker ring) + a pulse carries it, never colour alone — the ring itself is still
        // there, static, under reduced motion.
        if (detail?.conflictCardIds.includes(card.id)) {
          const ring = applyMask(
            this.add.rectangle(x, y, cw + 4, ch + 4).setStrokeStyle(2, parseInt(STATUS_COLOR.illegal.text.slice(1), 16), 0.95).setDepth(4),
          );
          this.hud.push(ring);
          const dur = feelMs('normal');
          if (dur > 0) this.tweens.add({ targets: ring, scaleX: 1.1, scaleY: 1.1, duration: dur, yoyo: true, repeat: -1, ease: FEEL.normal.ease });
        }
      });
      // MEXE-19/RECOVERY-04: a run missing exactly one step gets a dashed placeholder in its own
      // reserved column (see `inputs` above), named when the missing rank/suit is unambiguous —
      // "here" beats "somewhere". No longer squeezed between two real cards: computeMeldLayout was
      // told about this extra column up front, so it sized/spaced the whole meld to fit it.
      if (slotAt !== undefined) {
        const cw = CARD_W * scale;
        const ch = CARD_H * scale;
        const slotX = cx + pad + cw / 2 + slotAt * pos.cardGap;
        const slotY = cy + ch / 2;
        const slotGfx = applyMask(this.add.graphics().setDepth(3));
        this.drawDashedRect(slotGfx, slotX - cw / 2, slotY - ch / 2, cw, ch, STATUS_COLOR.incomplete.fill, 0.85);
        this.hud.push(slotGfx);
        if (detail?.missingCard) {
          const missing = detail.missingCard;
          // N12: at font size 6 only the dashed box survives portrait's smaller card scale — bump
          // to the same "strong" size the invalid badge already uses there so "here" still reads
          // as "this exact card" instead of degrading to just "something goes here".
          const slotFontSize = this.r.touch || this.r.portrait ? 9 : 6;
          const slotLabel = applyMask(
            label(this, slotX, slotY, `${SUIT_CHAR[missing.suit]}${rankLabel(missing.rank)}`, slotFontSize, STATUS_COLOR.incomplete.text).setOrigin(0.5).setDepth(4),
          );
          this.hud.push(slotLabel);
        }
      }
    });
  }

  /**
   * Meld focus view (Task 2, landscape only): a big read-only look at one meld plus its invalid
   * reason(s), opened via the 🔍 icon layoutMelds() draws on every meld zone. Dismissible by the ✕
   * or a tap anywhere outside the panel. Reuses the ghost-preview panel's own look (dark rounded
   * rect, small status-colored text, card row) so the board never grows a second panel style.
   * Purely additive drawing over whatever renderAll() already built this pass — never touches the
   * editor/draft, so it can never disagree with (or mutate) the real board.
   */
  /** Splits a meld at visual `splitIndex` in its display-sorted order `sortedCards`, preserving
   * `DraftEditor.splitMeld` when the draft meld is already display-ordered and falling back to
   * card-by-card moves if the player built the draft meld out of order. */
  private splitDisplayedMeld(meld: Meld, sortedCards: readonly Card[], splitIndex: number): boolean {
    if (!this.editor || splitIndex <= 0 || splitIndex >= sortedCards.length) return false;
    const rightHalf = sortedCards.slice(splitIndex);
    for (const c of rightHalf) {
      if (!this.tutorialPermits({ type: 'moveTableCard', cardId: c.id })) {
        this.tutorialReject();
        return false;
      }
    }
    const before = this.cardPositions();
    const alreadySorted = meld.cards.length === sortedCards.length && meld.cards.every((c, i) => c.id === sortedCards[i]!.id);
    if (alreadySorted) {
      if (!this.editor.splitMeld(meld.id, splitIndex)) return false;
    } else {
      const first = rightHalf[0]!;
      if (!this.editor.moveTableCard(first.id, null)) return false;
      const newId = this.editor.getDraft().melds.find((m) => m.id !== meld.id && m.cards.some((c) => c.id === first.id))?.id ?? null;
      for (const rest of rightHalf.slice(1)) this.editor.moveTableCard(rest.id, newId);
    }
    playSfx(this, 'sfx-snap', 0.45);
    haptic('bump');
    playlog.record('split', { meldId: meld.id, index: splitIndex });
    this.focusedMeldId = null;
    this.refreshDraft(before);
    return true;
  }

  private renderMeldFocus(
    melds: readonly Meld[],
    invalidReasons: Map<string, string[]>,
    config: RulesConfig,
    rawInvalid: DraftAnalysis['invalidMelds'] = [],
    interactive = false,
  ): void {
    void config;
    if (this.focusedMeldId === null) return;
    const meld = melds.find((m) => m.id === this.focusedMeldId);
    if (!meld) {
      // undone/reset/turn ended out from under it — never point the panel at nothing
      this.focusedMeldId = null;
      return;
    }
    const cards = sortMeldCards(meld.cards);
    const isInvalid = invalidReasons.has(meld.id);
    // R1/R2: same single classifier every other renderer now uses — never a second illegal/
    // incomplete judgement of its own.
    const rawReason = rawInvalid.find((r) => r.meldId === meld.id)?.reason ?? null;
    const status: SnapStatus = isInvalid ? meldStatus(rawReason) : 'legal';
    const jokerLabels = jokerLabelsForMeld(meld, !isInvalid);
    const splits = interactive && this.editor && !this.config.tutorial ? meldSplitIndices(cards) : [];

    const scale = this.r.portrait ? 1.35 : 1.6;
    const cw = CARD_W * scale;
    const ch = CARD_H * scale;
    const maxSpread = this.r.w - (this.r.portrait ? 48 : 60);
    const gap = Math.min(cw + (splits.length > 0 ? 10 : 6), cards.length > 1 ? maxSpread / (cards.length - 1) : cw);
    const cardsW = cards.length > 0 ? (cards.length - 1) * gap + cw : cw;
    const reasons = invalidReasons.get(meld.id);
    const reasonText = reasons?.join('\n') ?? '';
    const statusText = isInvalid ? reasonText : t('snap.legal');
    const statusColor = STATUS_COLOR[status].text;

    const panelW = Math.min(this.r.w - 16, Math.max(140, cardsW + 24));
    const st = label(this, 0, 0, statusText, 8, statusColor);
    st.setWordWrapWidth(panelW - 16, true);
    const splitHeaderH = splits.length > 0 ? 14 : 0;
    const panelH = 14 + splitHeaderH + ch + 10 + st.height + 10;
    const cx = this.r.w / 2;
    const cy = this.r.h / 2;

    const close = () => {
      this.focusedMeldId = null;
      this.renderAll();
    };
    const objs: Phaser.GameObjects.GameObject[] = [];

    // Full-scene backdrop: dismiss on any tap outside the panel, and blocks input to whatever's
    // behind it (cards, zoom pan, badges) while the panel is open — a focus view is modal.
    const backdrop = this.add.rectangle(cx, cy, this.r.w, this.r.h, SURFACE.scrim, 0.45).setDepth(700).setInteractive({ useHandCursor: false });
    backdrop.on('pointerup', close);
    objs.push(backdrop);

    const g = this.add.graphics().setDepth(701);
    g.fillStyle(SURFACE.overlay, 0.96);
    g.fillRoundedRect(cx - panelW / 2, cy - panelH / 2, panelW, panelH, 4);
    g.lineStyle(1, CHROME_GOLD, 0.6);
    g.strokeRoundedRect(cx - panelW / 2, cy - panelH / 2, panelW, panelH, 4);
    objs.push(g);

    const rowY = cy - panelH / 2 + 14 + splitHeaderH + ch / 2;
    const startX = cx - cardsW / 2 + cw / 2;
    cards.forEach((card, i) => {
      const key = card.isJoker ? 'card-joker' : `card-${card.suit}-${card.rank}`;
      const x = startX + i * gap;
      const img = this.add.image(x, rowY, key).setDisplaySize(cw, ch).setDepth(702);
      objs.push(img);
      const hint = jokerLabels.get(card.id);
      if (hint) objs.push(label(this, x, rowY + ch / 2 + 7, hint, 7, TEXT.accent).setDepth(702));
      else if (card.isJoker && status === 'incomplete') {
        img.setInteractive({ useHandCursor: false });
        const rect = new Phaser.Geom.Rectangle(x - cw / 2, rowY - ch / 2, cw, ch);
        const roleHint = t('joker.roleUnknown');
        img.on('pointerover', () => this.showMeldReasonTooltip(rect, roleHint, 'incomplete'));
        img.on('pointerout', () => this.hideMeldReasonTooltip());
        if (this.r.touch) {
          img.on('pointerdown', () => {
            this.showMeldReasonTooltip(rect, roleHint, 'incomplete');
            this.time.delayedCall(2500, () => this.hideMeldReasonTooltip());
          });
        }
      }
    });

    // 1-tap split handles between cards of a 4+ card meld (green when both resulting halves are
    // immediately valid runs, neutral tan when splitting into a draft fragment).
    for (const sp of splits) {
      const cutX = startX + (sp.index - 0.5) * gap;
      const cutY = rowY - ch / 2 - 7;
      objs.push(
        new PixelButton(this, cutX, cutY, t('mobile.splitHere'), () => {
          this.splitDisplayedMeld(meld, cards, sp.index);
        }, {
          textureBase: 'btn-small',
          w: 16,
          h: 13,
          size: 8,
          color: sp.clean ? ACTION.primary : ACTION.secondary,
          tooltip: t('tooltip.splitMeld'),
        }).setDepth(703),
      );
    }

    st.setPosition(cx, cy + panelH / 2 - 10 - st.height / 2).setDepth(702);
    objs.push(st);

    objs.push(
      new PixelButton(this, cx + panelW / 2 - 10, cy - panelH / 2 + 10, '✕', close, {
        textureBase: 'btn-small', w: 14, h: 12, size: 8, color: ACTION.discard,
      }).setDepth(703),
    );

    this.hud.push(...objs);
  }

  /**
   * An empty table is the one board state with nothing to read, and it is the one a new player
   * meets first. Rather than explain in a sentence, show the two shapes the game accepts: three
   * in a row of one suit, or three of a kind. Ghosted, non-interactive, and gone the moment the
   * first meld exists — this is a starting point, not a permanent instruction panel.
   */
  private drawEmptyTableGuide(): void {
    const cx = this.r.tableLeft + this.r.tableAreaW / 2;
    const cy = this.r.tableTop + this.r.tableAreaH / 2;
    const examples: [string, string[]][] = [
      [t('game.empty.run'), ['card-hearts-5', 'card-hearts-6', 'card-hearts-7']],
      [t('game.empty.set'), ['card-clubs-9', 'card-hearts-9', 'card-spades-9']],
    ];
    const rowH = 30;
    const top = cy - ((examples.length - 1) * rowH) / 2 - 8;
    this.hud.push(this.add.text(cx, top - 20, t('game.empty.title'), fontStyle(8, TEXT.muted)).setOrigin(0.5));
    examples.forEach(([caption, keys], row) => {
      const y = top + row * rowH;
      keys.forEach((key, i) => {
        if (!this.textures.exists(key)) return;
        const ghost = this.add.image(cx - 34 + i * 15, y, key).setDisplaySize(13, 17).setAlpha(0.32);
        this.hud.push(ghost);
      });
      this.hud.push(this.add.text(cx + 12, y, caption, fontStyle(7, TEXT.muted)).setOrigin(0, 0.5));
    });
  }

  private sortedHandWithBreaks(hand: readonly Card[]): { cards: Card[]; groupBreaks: Set<number> } {
    if (this.sortMode === 'melds') return sortHandByMelds(hand);
    const cards = [...hand].sort((a, b) => {
      if (a.isJoker || b.isJoker) {
        if (a.isJoker && b.isJoker) return a.id.localeCompare(b.id);
        return a.isJoker ? 1 : -1;
      }
      return this.sortMode === 'suit'
        ? a.suit!.localeCompare(b.suit!) || a.rank! - b.rank!
        : a.rank! - b.rank! || a.suit!.localeCompare(b.suit!);
    });
    return { cards, groupBreaks: new Set() };
  }

  private sortedHand(hand: readonly Card[]): Card[] {
    return this.sortedHandWithBreaks(hand).cards;
  }

  /**
   * @param active whether this is the local player's own turn. The hand is lit and forward when it
   * is, and sits back — dimmer and a touch smaller — when it is not, so "can I act right now?" is
   * answered by the cards themselves and not only by the banner. Never the sole signal: the banner
   * text and the disabled buttons say the same thing without relying on brightness.
   */
  private layoutHand(hand: readonly Card[], interactive: boolean, active: boolean): void {
    const { cards: sorted, groupBreaks } = this.sortedHandWithBreaks(hand);
    const maxSpan = this.r.handSpan;
    const extraBreakW = groupBreaks.size * 6;
    const fitted = sorted.length > 1 ? Math.max(MIN_HAND_GAP, (maxSpan - extraBreakW) / (sorted.length - 1)) : CARD_W;
    const gap = Math.min(CARD_W + 2, Math.max(fitted, MIN_HAND_GAP));
    const offsets: number[] = [];
    let cursor = 0;
    for (let i = 0; i < sorted.length; i++) {
      offsets.push(cursor);
      cursor += gap + (groupBreaks.has(i) ? 6 : 0);
    }
    const total = sorted.length > 1 ? offsets[offsets.length - 1]! : 0;
    const overflow = Math.max(0, total - maxSpan);
    this.currentHandOverflow = overflow;
    if (overflow === 0) this.ui.handScroll = 0;
    this.ui.handScroll = Phaser.Math.Clamp(this.ui.handScroll, 0, overflow);
    const startX = this.r.handCenterX - Math.min(total, maxSpan) / 2 - this.ui.handScroll;
    if (overflow > 0 && interactive) {
      this.enableHandScroll(overflow);
      const maskGfx = this.make.graphics(undefined, false);
      maskGfx.fillStyle(MASK_FILL);
      maskGfx.fillRect(this.r.handZone.x, this.r.handZone.y - 4, this.r.handZone.w, this.r.handZone.h + 8);
      this.handMaskGfx = maskGfx;
      const hc = this.add.container(0, 0).setDepth(10);
      hc.enableFilters();
      hc.filters?.internal.addMask(maskGfx, false, undefined, 'world');
      this.handContainer = hc;
    }
    const overflowVPad = overflow > 0 ? Math.max(0, (this.r.handZone.h - CARD_H) / 2 - 2) : undefined;
    const xs: number[] = [];
    sorted.forEach((card, i) => {
      const cx = startX + offsets[i]!;
      xs.push(cx);
      const sprite = this.makeCardSprite(cx, this.r.handY, card, interactive, 'hand', false, 1, true, overflowVPad);
      sprite.setDepth(10 + i);
      if (!active) {
        sprite.setAlpha(0.72);
        sprite.setDisplaySize(Number(sprite.getData('baseW')) * 0.94, Number(sprite.getData('baseH')) * 0.94);
      } else if (sorted.length === 1) {
        sprite.setDisplaySize(Number(sprite.getData('baseW')) * 1.18, Number(sprite.getData('baseH')) * 1.18);
        sprite.setData({ ...(sprite.data?.getAll() ?? {}), lastCard: true });
      }
      if (this.handContainer) this.handContainer.add(sprite);
      this.clipToHandStrip(sprite, overflow > 0);
      this.cardSprites.push(sprite);
    });
    this.currentHandPositions = xs;

    // In 'melds' sort mode, underline each ready-to-play meld group in gold so the player spots
    // complete plays at a glance.
    if (this.sortMode === 'melds' && sorted.length >= 3) {
      let groupStart = 0;
      const ends = [...groupBreaks].sort((a, b) => a - b);
      // If there are no breaks, check whether the whole hand itself is one meld group.
      if (ends.length === 0 && bestHandMeldContaining(sorted, sorted[0]!.id)?.length === sorted.length) {
        ends.push(sorted.length - 1);
      }
      for (const endIdx of ends) {
        const x0 = xs[groupStart]! - CARD_W / 2 + 2;
        const x1 = xs[endIdx]! + CARD_W / 2 - 2;
        const bar = this.add.rectangle((x0 + x1) / 2, this.r.handY + CARD_H / 2 + 1, Math.max(8, x1 - x0), 2, CHROME_GOLD, 0.85).setDepth(25);
        if (this.handContainer) this.handContainer.add(bar);
        else this.hud.push(bar);
        groupStart = endIdx + 1;
      }
    }

    if (overflow > 0) this.renderHandOverflowBadges();
  }

  private scrollHandBy(targetScroll: number): void {
    const next = Phaser.Math.Clamp(targetScroll, 0, this.currentHandOverflow);
    if (next === this.ui.handScroll) return;
    const delta = next - this.ui.handScroll;
    this.ui.handScroll = next;
    const hasMask = this.handContainer !== null;
    for (const sprite of this.cardSprites) {
      if (sprite.getData('origin') !== 'hand') continue;
      sprite.x -= delta;
      sprite.setData('homeX', (sprite.getData('homeX') as number) - delta);
      this.clipToHandStrip(sprite, hasMask);
    }
    this.currentHandPositions = this.currentHandPositions.map((x) => x - delta);
  }

  private renderHandOverflowBadges(): void {
    const zone = this.r.handZone;
    const { left, right } = handOverflowCounts(this.currentHandPositions, CARD_W / 2, zone.x, zone.w);
    const pillY = this.r.handY - CARD_H / 2 - 5;
    // Non-interactive visual pills: never call setInteractive() here, or a drag starting near the
    // top corner of `handZone` (MOBILE-15/16 strip scroll) gets swallowed by the badge instead of
    // reaching `enableHandScroll`'s strip underneath.
    if (left > 0) {
      const bg = this.add.rectangle(zone.x + 12, pillY, 22, 10, SURFACE.overlay, 0.85).setStrokeStyle(1, CHROME_GOLD, 0.5).setDepth(60);
      const txt = label(this, zone.x + 12, pillY, `‹+${left}`, 6, TEXT.accent).setDepth(61);
      this.hud.push(bg, txt);
    }
    if (right > 0) {
      const bg = this.add.rectangle(zone.x + zone.w - 12, pillY, 22, 10, SURFACE.overlay, 0.85).setStrokeStyle(1, CHROME_GOLD, 0.5).setDepth(60);
      const txt = label(this, zone.x + zone.w - 12, pillY, `+${right}›`, 6, TEXT.accent).setDepth(61);
      this.hud.push(bg, txt);
    }
  }

  private clipToHandStrip(sprite: Phaser.GameObjects.Image, masked = false): void {
    const zone = this.r.handZone;
    const half = sprite.displayWidth / 2;
    if (masked) {
      // Mask clips the pixels cleanly for partial-card edge peek; disable input only when the
      // card's centre has scrolled past the strip so an off-strip card can never cover FEITO/COMPRAR.
      const reachable = sprite.x >= zone.x + 2 && sprite.x <= zone.x + zone.w - 2;
      const anyVisible = sprite.x + half >= zone.x && sprite.x - half <= zone.x + zone.w;
      sprite.setVisible(anyVisible);
      if (sprite.input) sprite.input.enabled = reachable;
      return;
    }
    const inside = sprite.x - half >= zone.x && sprite.x + half <= zone.x + zone.w;
    sprite.setVisible(inside);
    if (sprite.input) sprite.input.enabled = inside;
  }

  private enableHandScroll(overflow: number): void {
    void overflow;
    const zone = this.r.handZone;
    const strip = this.add
      .rectangle(zone.x + zone.w / 2, zone.y + zone.h / 2, zone.w, zone.h, SURFACE.scrim, 0.001)
      .setDepth(1);
    strip.setInteractive({ useHandCursor: false });
    let startX = 0;
    let scrollStart = 0;
    strip.on('pointerdown', (p: Phaser.Input.Pointer) => {
      startX = p.worldX;
      scrollStart = this.ui.handScroll;
    });
    strip.on('pointermove', (p: Phaser.Input.Pointer) => {
      if (!p.isDown) return;
      this.scrollHandBy(scrollStart - (p.worldX - startX));
    });
    strip.on('pointerup', () => this.renderAll());
    this.hud.push(strip);
  }

  /**
   * Focused Mexe editor (Phase 14 Wave C): three stacked zones replacing the normal table+hand
   * rendering — meld list (scrollable, tap a row to focus it), workspace (the focused meld, large),
   * hand strip (scrollable, tap to select). Every mutation still runs through
   * selectCard/placeSelected/onCardTapped, so tapping here can never disagree with the normal
   * board about what's legal — this method only ever decides *what to draw and what a tap means*.
   */
  private renderMexeEditor(
    melds: readonly Meld[],
    hand: readonly Card[],
    invalidReasons: Map<string, string[]>,
    interactive: boolean,
    config: RulesConfig,
    rawInvalid: DraftAnalysis['invalidMelds'] = [],
  ): void {
    this.mexeListPanTargets = [];
    this.mexeHandPanTargets = [];
    const zones = editorZones(this.r);
    const meldIds = melds.map((m) => m.id);
    // D8: mirrors renderMeldFocus's own guard for the landscape magnifier — an undo/redo/reset can
    // make the workspace's meld vanish out from under it. Without this, the workspace kept
    // pointing at the dead id and DraftEditor.insert (unknown meldId) silently created a brand new
    // meld the moment the player tried to place a card into what looked like the old one.
    if (this.ui.mexeEditorMeldId !== undefined && this.ui.mexeEditorMeldId !== null && !meldIds.includes(this.ui.mexeEditorMeldId)) {
      this.ui.mexeEditorMeldId = undefined;
    }
    const rows = meldListRows(meldIds);
    const contentH = meldListContentHeight(rows.length);
    this.ui.mexeEditorScroll = clampScroll(this.ui.mexeEditorScroll, contentH, zones.meldList.h);

    // ---- meld list ----
    const listBg = this.add
      .rectangle(zones.meldList.x + zones.meldList.w / 2, zones.meldList.y + zones.meldList.h / 2, zones.meldList.w, zones.meldList.h, SURFACE.scrim, 0.22)
      .setDepth(0);
    if (interactive) {
      listBg.setInteractive({ useHandCursor: false });
      let dragStartY = 0;
      let scrollStart = 0;
      // pointer.x/y are raw canvas-pixel coordinates (pre camera-zoom); pointer.worldX/worldY are
      // transformed through the (zoomed, centred) main camera into the same world-unit space every
      // other GameScene coordinate (meldZones, sprite.x/y, GameRegions) already lives in.
      listBg.on('pointerdown', (p: Phaser.Input.Pointer) => {
        dragStartY = p.worldY;
        scrollStart = this.ui.mexeEditorScroll;
      });
      listBg.on('pointermove', (p: Phaser.Input.Pointer) => {
        if (!p.isDown) return;
        const next = clampScroll(scrollStart - (p.worldY - dragStartY), contentH, zones.meldList.h);
        if (next !== this.ui.mexeEditorScroll) {
          // Reposition only — see the table-pan handler above for why (finding 1, Phase 14 review).
          const delta = next - this.ui.mexeEditorScroll;
          this.ui.mexeEditorScroll = next;
          for (const o of this.mexeListPanTargets) o.y -= delta;
        }
      });
      listBg.on('pointerup', (p: Phaser.Input.Pointer) => {
        // A tap (negligible vertical movement) selects the row under it; a drag only scrolled.
        if (Math.abs(p.worldY - dragStartY) > 4) {
          this.renderAll();
          return;
        }
        const row = hitTestMeldListRow(rows, zones.meldList, this.ui.mexeEditorScroll, p.worldX, p.worldY);
        if (row) this.onMeldListRowTapped(row);
      });
      listBg.on('pointerupoutside', () => this.renderAll());
    }
    this.hud.push(listBg);

    const cw = CARD_W * 0.45;
    const ch = CARD_H * 0.45;
    for (const row of rows) {
      const y = meldListRowY(row, zones.meldList, this.ui.mexeEditorScroll);
      if (y + MELD_LIST_ROW_H < zones.meldList.y || y > zones.meldList.y + zones.meldList.h) continue; // scrolled out of view
      const focused = row.meldId === this.ui.mexeEditorMeldId;
      const rowRect = this.add
        .rectangle(zones.meldList.x + zones.meldList.w / 2, y + MELD_LIST_ROW_H / 2, zones.meldList.w - 2, MELD_LIST_ROW_H - 2, focused ? SURFACE.accent : SURFACE.highlight, focused ? 0.14 : 0.04)
        .setDepth(1);
      this.hud.push(rowRect);
      this.mexeListPanTargets.push(rowRect);
      if (row.meldId === null) {
        const newMeldLabel = label(this, zones.meldList.x + 6, y + MELD_LIST_ROW_H / 2, t('mobile.editorNewMeld'), 7, TEXT.muted).setOrigin(0, 0.5).setDepth(2);
        this.hud.push(newMeldLabel);
        this.mexeListPanTargets.push(newMeldLabel);
        continue;
      }
      const meld = melds.find((m) => m.id === row.meldId);
      if (!meld) continue;
      const cards = sortMeldCards(meld.cards);
      cards.forEach((card, i) => {
        const key = card.isJoker ? 'card-joker' : `card-${card.suit}-${card.rank}`;
        const img = this.add.image(zones.meldList.x + 8 + cw / 2 + i * (cw * 0.7), y + MELD_LIST_ROW_H / 2, key).setDisplaySize(cw, ch).setDepth(2);
        this.hud.push(img);
        this.cardSprites.push(img);
        this.mexeListPanTargets.push(img);
      });
      const isInvalid = invalidReasons.has(meld.id);
      // R1/R2: the meld-list ✗/✓ verdict used to be plain red/green — now the same meldStatus()
      // classifier every other renderer uses, so it can never contradict the workspace it opens.
      const rowRawReason = rawInvalid.find((r) => r.meldId === meld.id)?.reason ?? null;
      const rowStatus: SnapStatus = isInvalid ? meldStatus(rowRawReason) : 'legal';
      this.ui.renderedMeldStatus.set(meld.id, rowStatus);
      const verdictLabel = label(this, zones.meldList.x + zones.meldList.w - 12, y + MELD_LIST_ROW_H / 2, isInvalid ? '✗' : '✓', 8, STATUS_COLOR[rowStatus].text)
        .setOrigin(0.5)
        .setDepth(2);
      this.hud.push(verdictLabel);
      this.mexeListPanTargets.push(verdictLabel);
    }

    // ---- workspace ----
    const wsRect = new Phaser.Geom.Rectangle(zones.workspace.x, zones.workspace.y, zones.workspace.w, zones.workspace.h);
    const wsBg = this.add
      .rectangle(wsRect.centerX, wsRect.centerY, wsRect.width, wsRect.height, SURFACE.scrim, 0.3)
      .setDepth(0)
      .setStrokeStyle(1, CHROME_GOLD, 0.5);
    this.hud.push(wsBg);
    this.meldZones = this.ui.mexeEditorMeldId !== undefined ? [{ meldId: this.ui.mexeEditorMeldId ?? '', rect: wsRect }] : [];

    if (this.ui.mexeEditorMeldId === undefined) {
      this.hud.push(label(this, wsRect.centerX, wsRect.centerY - 6, t('mobile.mexeModeHint'), 7, TEXT.muted));
      this.hud.push(label(this, wsRect.centerX, wsRect.centerY + 6, t('mobile.editorSelectMeld'), 8, TEXT.muted));
    } else {
      const wsMeld = melds.find((m) => m.id === this.ui.mexeEditorMeldId);
      const wsCards = wsMeld ? sortMeldCards(wsMeld.cards) : [];
      // B1: this workspace card row is the touch editor's only view of a meld — the conflict ring,
      // reserved gap column and missing-slot placeholder previously lived only in layoutMelds()
      // (the landscape/desktop path), so cycleProblem() could step here (mexeEditorMeldId) and show
      // nothing about why the meld is unresolved. Same detailByMeld computation as layoutMelds,
      // built fresh here since the workspace only ever renders one meld at a time.
      const wsRawReason = wsMeld ? (rawInvalid.find((r) => r.meldId === wsMeld.id)?.reason ?? null) : null;
      const wsDetail = wsMeld ? this.meldDetailFor(wsCards, wsRawReason) : undefined;
      const wsSlotAt = wsDetail?.missingSlotIndex;
      const wsVisualIndex = (i: number): number => (wsSlotAt !== undefined && i >= wsSlotAt ? i + 1 : i);
      const wcw = CARD_W * 1.3;
      const wch = CARD_H * 1.3;
      const slotCount = wsCards.length + (wsSlotAt !== undefined ? 1 : 0);
      const gap = Math.min(wcw + 6, slotCount > 1 ? (wsRect.width - wcw - 16) / (slotCount - 1) : wcw);
      const total = slotCount > 0 ? (slotCount - 1) * gap + wcw : 0;
      const startX = wsRect.centerX - total / 2 + wcw / 2;
      const cardY = wsRect.y + 16 + wch / 2;
      const handCardIds = new Set(this.editor?.getDraft().handCardsPlayed ?? []);
      wsCards.forEach((card, i) => {
        const x = startX + wsVisualIndex(i) * gap;
        const sprite = this.makeCardSprite(x, cardY, card, interactive, 'table', handCardIds.has(card.id), 1.3, false);
        sprite.setDepth(3);
        this.cardSprites.push(sprite);
        // B1: the exact conflicting card(s) pulse here too — same visual as layoutMelds, static
        // under reduced motion (the ring itself, not just the pulse, is the cue).
        if (wsDetail?.conflictCardIds.includes(card.id)) {
          const ring = this.add.rectangle(x, cardY, wcw + 4, wch + 4).setStrokeStyle(2, parseInt(STATUS_COLOR.illegal.text.slice(1), 16), 0.95).setDepth(4);
          this.hud.push(ring);
          const dur = feelMs('normal');
          if (dur > 0) this.tweens.add({ targets: ring, scaleX: 1.08, scaleY: 1.08, duration: dur, yoyo: true, repeat: -1, ease: FEEL.normal.ease });
          // RECOVERY-14: a joker with nowhere to go gets a plain-language reason, same as layoutMelds.
          // R10: hover only, deliberately no `this.r.touch` pointerdown tooltip here — unlike
          // layoutMelds' cards (drag-primary, tap-select secondary), every card in this workspace
          // is tap-to-select ONLY (draggable=false), so a pointerdown tooltip on the same sprite
          // fires on every tap-to-select gesture and turns one tap into two competing actions. The
          // original skip existed for exactly this reason; B1 re-added it here and widened the
          // collision instead of respecting the skip.
          if (card.isJoker) {
            const failText = wsRawReason === 'reason.tooManyJokers' ? t('joker.tooMany') : wsRawReason === 'reason.jokerUnassignable' ? t('joker.noRole') : null;
            if (failText) {
              if (!sprite.input) sprite.setInteractive();
              const rect = new Phaser.Geom.Rectangle(x - wcw / 2, cardY - wch / 2, wcw, wch);
              sprite.on('pointerover', () => this.showMeldReasonTooltip(rect, failText, 'illegal'));
              sprite.on('pointerout', () => this.hideMeldReasonTooltip());
            }
          }
        } else if (card.isJoker && meldStatus(wsRawReason) === 'incomplete') {
          // R5, ported from layoutMelds: a joker in an under-length/gapped meld gets an explicit
          // "not decided yet" hint instead of the silence N6's dead-code gate left here. R10: hover
          // only — see the comment above.
          if (!sprite.input) sprite.setInteractive();
          const rect = new Phaser.Geom.Rectangle(x - wcw / 2, cardY - wch / 2, wcw, wch);
          const hint = t('joker.roleUnknown');
          sprite.on('pointerover', () => this.showMeldReasonTooltip(rect, hint, 'incomplete'));
          sprite.on('pointerout', () => this.hideMeldReasonTooltip());
        }
      });
      // B1: the reserved-column missing-slot placeholder, ported from layoutMelds.
      if (wsSlotAt !== undefined) {
        const slotX = startX + wsSlotAt * gap;
        const slotGfx = this.add.graphics().setDepth(3);
        this.drawDashedRect(slotGfx, slotX - wcw / 2, cardY - wch / 2, wcw, wch, STATUS_COLOR.incomplete.fill, 0.85);
        this.hud.push(slotGfx);
        if (wsDetail?.missingCard) {
          const missing = wsDetail.missingCard;
          this.hud.push(
            label(this, slotX, cardY, `${SUIT_CHAR[missing.suit]}${rankLabel(missing.rank)}`, 9, STATUS_COLOR.incomplete.text).setOrigin(0.5).setDepth(4),
          );
        }
      }
      if (wsCards.length === 0) {
        this.hud.push(label(this, wsRect.centerX, cardY, t('mobile.editorEmpty'), 8, TEXT.muted));
      } else if (interactive && wsMeld && wsSlotAt === undefined && !this.config.tutorial) {
        for (const sp of meldSplitIndices(wsCards)) {
          const cutX = startX + (sp.index - 0.5) * gap;
          this.hud.push(
            new PixelButton(this, cutX, wsRect.y + 8, t('mobile.splitHere'), () => {
              this.splitDisplayedMeld(wsMeld, wsCards, sp.index);
            }, {
              textureBase: 'btn-small',
              w: 15,
              h: 12,
              size: 8,
              color: sp.clean ? ACTION.primary : ACTION.secondary,
              tooltip: t('tooltip.splitMeld'),
            }).setDepth(6),
          );
        }
      }
      const reasons = wsMeld && invalidReasons.get(wsMeld.id);
      if (reasons) {
        // R1/R2: same meldStatus() classifier as the meld-list verdict and layoutMelds — this used
        // to be hardcoded red for every reason, including the gold-outlined runGap case.
        this.hud.push(
          this.add
            .text(wsRect.centerX, wsRect.y + wsRect.height - 20, reasons.join('\n'), {
              ...fontStyle(7, STATUS_COLOR[meldStatus(wsRawReason)].text),
              align: 'center',
              wordWrap: { width: wsRect.width - 12 },
            })
            .setOrigin(0.5, 0),
        );
      }

      if (interactive && this.ui.selectedCardId !== null) {
        wsBg.setInteractive({ useHandCursor: true });
        wsBg.on('pointerup', () => this.placeSelected('meld', this.ui.mexeEditorMeldId ?? null));
        const flags = helperFlags(settings.helperMode());
        if (flags.legalDestinationsOnSelect || flags.ghostPreview !== 'off') {
          const targets = this.computeSnapTargetsFor(this.ui.selectedCardId);
          this.selectionTargets = targets;
          const snap = snapTargetFor(targets, this.ui.mexeEditorMeldId ?? null);
          if (snap) {
            if (flags.legalDestinationsOnSelect) {
              wsBg.setStrokeStyle(2, STATUS_COLOR[snap.status].fill, 0.9);
            }
            if (flags.ghostPreview !== 'off') this.showGhostPreview(snap, wsRect);
          }
        }
      }
    }

    // ---- hand strip ----
    const hsZone = zones.handStrip;
    const sortedHand = this.sortedHand(hand);
    const step = Math.min(CARD_W + 4, 40);
    const contentW = sortedHand.length > 0 ? (sortedHand.length - 1) * step + CARD_W : 0;
    const hsScroll = clampScroll(this.ui.mexeHandScroll, contentW, hsZone.w);
    this.ui.mexeHandScroll = hsScroll;
    const hsBg = this.add
      .rectangle(hsZone.x + hsZone.w / 2, hsZone.y + hsZone.h / 2, hsZone.w, hsZone.h, SURFACE.scrim, 0.18)
      .setDepth(0);
    if (interactive && sortedHand.length > 0) {
      hsBg.setInteractive({ useHandCursor: false });
      let dragStartX = 0;
      let scrollStartX = 0;
      hsBg.on('pointerdown', (p: Phaser.Input.Pointer) => {
        dragStartX = p.worldX;
        scrollStartX = this.ui.mexeHandScroll;
      });
      hsBg.on('pointermove', (p: Phaser.Input.Pointer) => {
        if (!p.isDown) return;
        const next = clampScroll(scrollStartX - (p.worldX - dragStartX), contentW, hsZone.w);
        if (next !== this.ui.mexeHandScroll) {
          // Reposition only — see the table-pan handler above for why (finding 1, Phase 14 review).
          const delta = next - this.ui.mexeHandScroll;
          this.ui.mexeHandScroll = next;
          for (const o of this.mexeHandPanTargets) o.x -= delta;
        }
      });
      hsBg.on('pointerup', () => this.renderAll());
      hsBg.on('pointerupoutside', () => this.renderAll());
    }
    this.hud.push(hsBg);
    const startHX = hsZone.x + CARD_W / 2 + 4 - hsScroll;
    sortedHand.forEach((card, i) => {
      const x = startHX + i * step;
      if (x < hsZone.x - CARD_W || x > hsZone.x + hsZone.w + CARD_W) return; // scrolled out of view
      const sprite = this.makeCardSprite(x, hsZone.y + hsZone.h / 2, card, interactive, 'hand', false, 1, false);
      sprite.setDepth(10 + i);
      this.cardSprites.push(sprite);
      this.mexeHandPanTargets.push(sprite);
    });

    // Selected-card ring — the normal board draws this in renderSelectionLayer, which the editor
    // skips in favour of driving its own tap targets above.
    if (this.ui.selectedCardId !== null) {
      const heldSprite = this.cardSprites.find((s) => s.getData('cardId') === this.ui.selectedCardId);
      if (heldSprite) {
        this.hud.push(this.selectionRing(heldSprite));
      }
    }

    // ✕ closes the editor without discarding the draft — the draft lives in DraftEditor either way.
    this.hud.push(
      new PixelButton(this, zones.meldList.x + zones.meldList.w - 10, zones.meldList.y + 8, t('mobile.editorClose'), () => this.toggleMexeEditor(), {
        textureBase: 'btn-small', w: 16, h: 14, size: 8, color: ACTION.discard,
      }).setDepth(5),
    );
  }

  /** Meld-list row tap: with a card held, commit it there (same path a normal-board meld-zone tap
   * uses); otherwise the row just becomes the workspace's subject. */
  private onMeldListRowTapped(row: MeldListRow): void {
    if (this.ui.selectedCardId !== null) {
      this.placeSelected('meld', row.meldId);
      return;
    }
    this.ui.mexeEditorMeldId = row.meldId;
    this.renderAll();
  }

  private makeCardSprite(
    x: number,
    y: number,
    card: Card,
    interactive: boolean,
    origin: 'hand' | 'table',
    handAdded: boolean,
    scale = 1,
    draggable = true,
    vPad?: number,
  ): Phaser.GameObjects.Image {
    const key = card.isJoker ? 'card-joker' : `card-${card.suit}-${card.rank}`;
    const w = CARD_W * scale;
    const h = CARD_H * scale;
    const sprite = this.add.image(x, y, key).setDisplaySize(w, h);
    sprite.setData({ cardId: card.id, origin, homeX: x, homeY: y, baseW: w, baseH: h });
    if (interactive) {
      // Hit area padded past the art, mostly vertically: on a phone-sized viewport a hand card
      // renders around 20x26 CSS px, far under a comfortable touch target. The pad is in frame
      // coordinates so it scales with the card and costs nothing on desktop. Overlapping hand
      // cards still resolve by depth, so the fanned order behaves as before.
      const fw = sprite.frame.width;
      const fh = sprite.frame.height;
      const padX = fw * 0.12;
      const padY = vPad ?? fh * 0.3;
      sprite.setInteractive(
        new Phaser.Geom.Rectangle(-padX, -padY, fw + padX * 2, fh + padY * 2),
        Phaser.Geom.Rectangle.Contains,
      );
      if (sprite.input) sprite.input.cursor = 'pointer';
      // Focused editor (Phase 14 Wave C): tap-to-select-then-place only, never draggable — the
      // workspace/hand-strip cards there still call this with draggable=false.
      if (draggable) {
        this.input.setDraggable(sprite);
        this.wireDrag(sprite);
      }
      sprite.on('pointerup', () => {
        if (sprite.getData('dragged')) return; // that was a drag, dragend already handled it
        this.onCardTapped(card.id);
      });
    }
    if (handAdded) {
      // marks a card played from hand this turn — still returnable to hand
      const dot = this.add.circle(x + w / 2 - 2, y - h / 2 + 2, 1.6, CHROME_GOLD, 1).setDepth(250);
      this.hud.push(dot);
    }
    return sprite;
  }

  /** Restores whichever card sprite is mid-drag and clears its drag state — see the pointercancel
   * listener in create(). Safe to call when nothing is dragging (no-op). */
  private cancelActiveDrag(): void {
    const sprite = this.cardSprites.find((s) => s.getData('dragging'));
    if (!sprite || !sprite.active) return;
    playlog.recordDrop('cancelled', (sprite.getData('origin') as 'hand' | 'table') ?? 'hand', pointerKind());
    sprite.setData('dragging', false);
    sprite.setAngle(0);
    this.dragShadow?.destroy();
    this.dragShadow = null;
    this.clearDropZoneHighlights();
    this.snapTargets = [];
    this.tweenSpriteHome(sprite);
    if (this.tableContainer && sprite.active) this.tableContainer.add(sprite);
  }

  /** Gold ring around the selected card, drawn wherever the card currently is. */
  private selectionRing(sprite: Phaser.GameObjects.Image): Phaser.GameObjects.Rectangle {
    return this.add
      .rectangle(sprite.x, sprite.y, sprite.displayWidth + 4, sprite.displayHeight + 4)
      .setStrokeStyle(2, CHROME_GOLD, 1)
      .setDepth(260);
  }

  /** Springs a card back to the position the last layout gave it — a refused or cancelled drag. */
  private tweenSpriteHome(sprite: Phaser.GameObjects.Image): void {
    this.tweens.add({
      targets: sprite,
      x: sprite.getData('homeX') as number,
      y: sprite.getData('homeY') as number,
      displayWidth: CARD_W, displayHeight: CARD_H, ease: 'Back.out', duration: 140,
    });
  }

  private wireDrag(sprite: Phaser.GameObjects.Image): void {
    const baseW = sprite.getData('baseW') as number;
    const baseH = sprite.getData('baseH') as number;
    const isHandCard = sprite.getData('origin') === 'hand';
    const FINGER_LIFT = view().touch ? FINGER_LIFT_TOUCH : 0;
    let pressWorldX = 0;
    let pressWorldY = 0;
    let pressScrollStart = 0;
    let handGesture: 'undecided' | 'scroll' | 'drag' = 'undecided';
    sprite.on('pointerover', () => {
      if (sprite.getData('dragging')) return;
      sprite.setDisplaySize(baseW + 4, baseH + 5);
      sprite.setDepth(200);
    });
    sprite.on('pointerout', () => {
      if (sprite.getData('dragging')) return;
      sprite.setDisplaySize(baseW, baseH);
      sprite.setDepth(10);
    });
    sprite.on('pointerdown', (p: Phaser.Input.Pointer) => {
      sprite.setData('dragged', false);
      pressWorldX = p.worldX;
      pressWorldY = p.worldY;
      pressScrollStart = this.ui.handScroll;
      handGesture = isHandCard && this.currentHandOverflow > 0 ? 'undecided' : 'drag';
    });
    sprite.on('dragstart', () => {
      if (this.input.pointer1.isDown && this.input.pointer2.isDown) return;
      sprite.setData('dragging', true);
      if (handGesture === 'undecided') return; // wait for first 6-unit travel to separate horizontal scroll from card lift
      this.activateSpriteDragLift(sprite, baseW, baseH);
    });
    sprite.on('drag', (p: Phaser.Input.Pointer, dragX: number, dragY: number) => {
      if (this.input.pointer1.isDown && this.input.pointer2.isDown) return;
      if (handGesture === 'undecided') {
        const decision = classifyHandGesture(p.worldX - pressWorldX, p.worldY - pressWorldY, this.currentHandOverflow > 0);
        if (decision === 'undecided') return;
        handGesture = decision;
        if (handGesture === 'drag') {
          this.activateSpriteDragLift(sprite, baseW, baseH);
        }
      }
      sprite.setData('dragged', true);
      if (handGesture === 'scroll') {
        this.scrollHandBy(pressScrollStart - (p.worldX - pressWorldX));
        return;
      }
      const lean = Phaser.Math.Clamp((dragX - sprite.x) * DRAG_TILT_PER_UNIT, -DRAG_TILT_MAX, DRAG_TILT_MAX);
      sprite.setAngle(settings.motionScale() > 0 ? lean : 0);
      const y = dragY - FINGER_LIFT;
      sprite.setPosition(dragX, y);
      this.dragShadow?.setPosition(dragX + 2, y + 7);
      this.edgePanWhileDragging(y);
      this.updateDropZoneHover(dragX, dragY);
    });
    sprite.on('dragend', () => {
      const wasScroll = handGesture === 'scroll';
      const wasUndecided = handGesture === 'undecided';
      handGesture = 'drag';
      sprite.setData('dragging', false);
      sprite.setAngle(0);
      this.dragShadow?.destroy();
      this.dragShadow = null;
      this.clearDropZoneHighlights();
      this.snapTargets = [];
      if (wasScroll) {
        this.renderAll();
        return;
      }
      if (wasUndecided) {
        sprite.setPosition(sprite.getData('homeX') as number, sprite.getData('homeY') as number);
        sprite.setDisplaySize(baseW, baseH);
        return;
      }
      this.onCardDropped(sprite);
      if (this.tableContainer && sprite.active && sprite.getData('origin') === 'table') this.tableContainer.add(sprite);
    });
  }

  private activateSpriteDragLift(sprite: Phaser.GameObjects.Image, baseW: number, baseH: number): void {
    sprite.setDepth(300);
    sprite.setAlpha(0.95);
    sprite.setDisplaySize(baseW * 1.15, baseH * 1.15);
    if (sprite.parentContainer) {
      sprite.parentContainer.remove(sprite);
      this.sys.displayList.add(sprite);
    }
    this.dragShadow = this.add
      .ellipse(sprite.x + 2, sprite.y + 5, baseW * 1.05, baseH * 0.5, SURFACE.scrim, 0.35)
      .setDepth(299);
    playSfx(this, 'sfx-pickup', sprite.getData('lastCard') ? 0.75 : 0.4);
    haptic('tick');
    this.hideMeldReasonTooltip();
    this.snapTargets = this.computeSnapTargetsFor(sprite.getData('cardId') as string);
    this.showDropZoneHighlights();
  }

  /** True inside the table drop area, matching `onCardDropped`'s own bounds check exactly — hover
   * preview and drop resolution must never disagree on where "the empty table" is. */
  /**
   * Scrolls a zoomed table when a dragged card is held near its top or bottom edge, so a meld that
   * is off-screen can still be reached in one gesture. Below the dead zone nothing happens at all,
   * and the speed ramps with how far past it the card is — a constant-speed pan is impossible to
   * stop on the row you want.
   */
  private edgePanWhileDragging(y: number): void {
    if (this.tableContentH <= this.r.tableAreaH) return; // nothing to scroll
    const top = this.r.tableTop + EDGE_PAN_ZONE;
    const bottom = this.r.tableTop + this.r.tableAreaH - EDGE_PAN_ZONE;
    const past = y < top ? y - top : y > bottom ? y - bottom : 0;
    if (past === 0) return;
    const speed = Phaser.Math.Clamp(past / EDGE_PAN_ZONE, -1, 1) * EDGE_PAN_MAX_STEP;
    const next = clampScroll(this.tablePan + speed, this.tableContentH, this.r.tableAreaH);
    if (next === this.tablePan) return;
    const delta = next - this.tablePan;
    this.tablePan = next;
    // Reposition only, exactly like the pan gesture — re-rendering mid-drag would destroy the
    // sprite currently under the finger.
    for (const o of this.tablePanTargets) o.y -= delta;
  }

  private inTableArea(x: number, y: number): boolean {
    return y > this.r.tableTop - 6 && y < this.r.tableBottom + 10 && x < this.r.tableRightBound;
  }

  /**
   * Colours each meld zone by its snap status (Phase 12) — solid green for legal, today's soft
   * gold for incomplete, dashed red for illegal (shape channel, not just hue). Targets were
   * computed once on dragstart; this only draws them.
   */
  private showDropZoneHighlights(): void {
    this.clearDropZoneHighlights();
    this.ui.hoverKey = undefined;
    this.redrawZoneHighlights();
    const outline = this.add.graphics().setDepth(140);
    this.drawDashedRect(outline, this.r.tableLeft, this.r.tableTop, this.r.tableAreaW, this.r.tableBottom - this.r.tableTop, CHROME_GOLD, 0.3, 1, 2, 2);
    this.dragTableOutline = outline;
  }

  private redrawZoneHighlights(): void {
    for (const h of this.dragZoneHighlights) {
      h.solid?.destroy();
      h.dashed?.destroy();
    }
    this.dragZoneHighlights = [];
    for (const z of this.meldZones) {
      const target = snapTargetFor(this.snapTargets, z.meldId);
      const status: SnapStatus = target?.status ?? 'incomplete';
      const hovered = this.ui.hoverKey === z.meldId;
      let solid: Phaser.GameObjects.Rectangle | null = null;
      let dashed: Phaser.GameObjects.Graphics | null = null;
      if (status !== 'legal') {
        // C2: layoutMelds' resting state draws dashed for BOTH incomplete and illegal (the shape
        // channel a colourblind player relies on) — this drag-time painter used to draw incomplete
        // as solid, so the same zone visibly changed shape channel on drop. Dashed for both here
        // too, keeping illegal's stronger weight so the two still read as different severities.
        dashed = this.add.graphics().setDepth(150);
        const weight = status === 'illegal' ? (hovered ? 1 : 0.85) : hovered ? 0.6 : 0.45;
        const lineWidth = status === 'illegal' ? (hovered ? 2 : 1) : 1;
        this.drawDashedRect(dashed, z.rect.x, z.rect.y, z.rect.width, z.rect.height, STATUS_COLOR[status].fill, weight, lineWidth);
      } else {
        const color = STATUS_COLOR.legal.fill;
        solid = this.add
          .rectangle(z.rect.centerX, z.rect.centerY, z.rect.width, z.rect.height)
          .setStrokeStyle(hovered ? 3 : 2, color, hovered ? 1 : 0.9)
          .setDepth(150);
      }
      this.dragZoneHighlights.push({ meldId: z.meldId, status, solid, dashed });
    }
  }

  /** Emphasises the hovered zone within its own status colour (never overwrites it with gold) and
   * redraws the ghost preview — only when the hovered zone actually changed, never per pointer-move. */
  private updateDropZoneHover(x: number, y: number): void {
    const zone = this.meldZones.find((z) => z.rect.contains(x, y));
    const inTable = !zone && this.inTableArea(x, y);
    const key = zone ? zone.meldId : inTable ? '' : undefined;
    if (key === this.ui.hoverKey) return;
    this.ui.hoverKey = key;
    this.redrawZoneHighlights();
    if (key === undefined) {
      this.clearGhostPreview();
      return;
    }
    const target = snapTargetFor(this.snapTargets, zone ? zone.meldId : null);
    if (zone && target?.status === 'legal') haptic('tick');
    if (!target || helperFlags(settings.helperMode()).ghostPreview === 'off') {
      this.clearGhostPreview();
      return;
    }
    const rect = zone ? zone.rect : new Phaser.Geom.Rectangle(this.r.tableLeft, this.r.tableTop, this.r.tableAreaW, this.r.tableBottom - this.r.tableTop);
    this.showGhostPreview(target, rect);
  }

  private clearDropZoneHighlights(): void {
    for (const h of this.dragZoneHighlights) {
      h.solid?.destroy();
      h.dashed?.destroy();
    }
    this.dragZoneHighlights = [];
    this.dragTableOutline?.destroy();
    this.dragTableOutline = null;
    this.ui.hoverKey = undefined;
    this.clearGhostPreview();
  }

  /**
   * Non-mutating ghost preview (Phase 12): builds purely from `target` — never touches
   * `cardSprites`/`meldZones`, never calls a DraftEditor mutator. Dark rounded panel clamped
   * inside the playfield, small card images in resulting order, a joker hint taken only from
   * `target.jokerAssignments` (never derived here), and one status line.
   */
  private showGhostPreview(target: SnapTarget, rect: Phaser.Geom.Rectangle): void {
    this.clearGhostPreview();
    const cw = CARD_W * 0.6;
    const ch = CARD_H * 0.6;
    const cards = target.preview;
    const maxSpread = 120;
    const cardGap = Math.min(cw + 3, cards.length > 1 ? maxSpread / (cards.length - 1) : cw);
    const cardsW = cards.length > 0 ? (cards.length - 1) * cardGap + cw : cw;

    const jokerLabels = target.status === 'legal' ? jokerLabelsOf(target.jokerAssignments) : new Map<string, string>();
    const hasJokerHint = cards.some((c) => jokerLabels.has(c.id));
    const cardRowH = ch + (hasJokerHint ? 8 : 0);

    const statusText =
      target.status === 'legal' ? t('snap.legal') : target.status === 'incomplete' ? t('snap.incomplete') : t(target.reason ?? '');
    const statusColor = STATUS_COLOR[target.status].text;
    const panelW = Math.min(150, Math.max(70, cardsW + 16));
    const st = label(this, 0, 0, statusText, 6, statusColor);
    st.setWordWrapWidth(panelW - 8, true);

    const panelH = 6 + cardRowH + 4 + st.height + 6;
    const cx = Phaser.Math.Clamp(rect.centerX, panelW / 2 + 2, this.r.w - 96 - 2);
    const cy = Phaser.Math.Clamp(rect.bottom + 8 + panelH / 2, panelH / 2 + 2, this.r.h - 30);

    const g = this.add.graphics().setDepth(500);
    g.fillStyle(SURFACE.overlay, 0.9);
    g.fillRoundedRect(cx - panelW / 2, cy - panelH / 2, panelW, panelH, 3);

    const rowY = cy - panelH / 2 + 6 + ch / 2;
    const startX = cx - cardsW / 2;
    const objs: Phaser.GameObjects.GameObject[] = [g];
    cards.forEach((card, i) => {
      const key = card.isJoker ? 'card-joker' : `card-${card.suit}-${card.rank}`;
      const x = startX + i * cardGap + cw / 2;
      objs.push(this.add.image(x, rowY, key).setDisplaySize(cw, ch).setAlpha(0.75).setDepth(501));
      const hint = jokerLabels.get(card.id);
      if (hint) objs.push(label(this, x, rowY + ch / 2 + 5, hint, 5, STATUS_COLOR.incomplete.text).setDepth(501));
    });

    st.setPosition(cx, cy + panelH / 2 - 6 - st.height / 2).setDepth(501);
    objs.push(st);

    // MEXE-05 (in-place destination preview) is DEFERRED-PRODUCT: an attempt at drawing a ghost
    // card inside the meld itself (under the dragged sprite, gold-tinted on an already-light card
    // face, overlapping both neighbours by half a card) was found illegible in round-2 review and
    // reverted rather than shipped as invisible code. The detached panel above remains the one
    // preview surface.
    this.ghostPreview = objs;
  }

  private clearGhostPreview(): void {
    for (const o of this.ghostPreview) o.destroy();
    this.ghostPreview = [];
  }

  // ponytail: hand-rolled dashed border — Phaser has no native dashed stroke and this is only a few lines.
  /**
   * Coherence-3: "dashed rectangle" used to be one visual grammar carrying four unrelated
   * meanings (invalid status, missing-card slot, "look here", drag-time table boundary),
   * separated only by hue — the one channel the tri-state work was built to avoid depending on.
   * `dash`/`gap` give each MEANING (not each colour) its own rhythm: the default (4/3) is the
   * status truth STATUS_COLOR/meldStatus() owns (the meld outline, the missing-card slot inside
   * it — same meaning, just a more precise location, so they intentionally keep the same rhythm);
   * a "look here" pointer (the blue cycle ring, the white focus ring) uses a longer, sparser
   * rhythm so it reads as a highlight, never a status; the whole-table drag boundary uses a
   * tighter one so it reads as a frame, never a per-meld outline.
   */
  private drawDashedRect(
    g: Phaser.GameObjects.Graphics,
    x: number,
    y: number,
    w: number,
    h: number,
    color: number,
    alpha: number,
    width = 1,
    dash = 4,
    gap = 3,
  ): void {
    g.lineStyle(width, color, alpha);
    for (let sx = x; sx < x + w; sx += dash + gap) {
      const ex = Math.min(sx + dash, x + w);
      g.lineBetween(sx, y, ex, y);
      g.lineBetween(sx, y + h, ex, y + h);
    }
    for (let sy = y; sy < y + h; sy += dash + gap) {
      const ey = Math.min(sy + dash, y + h);
      g.lineBetween(x, sy, x, ey);
      g.lineBetween(x + w, sy, x + w, ey);
    }
  }

  private onCardDropped(sprite: Phaser.GameObjects.Image): void {
    if (!this.editor) {
      sprite.destroy();
      return;
    }
    const cardId = sprite.getData('cardId') as string;
    const origin = sprite.getData('origin') as 'hand' | 'table';
    const x = sprite.x;
    const y = sprite.y;

    const zone = this.meldZones.find((z) => z.rect.contains(x, y));
    const inTableArea = this.inTableArea(x, y);
    const inHandArea = y >= this.r.handY - 30;

    const action: TutorialAction = origin === 'hand'
      ? { type: 'playHandCard', cardId }
      : inHandArea && !zone
        ? { type: 'returnToHand' }
        : { type: 'moveTableCard', cardId };
    if (!this.tutorialPermits(action)) {
      playlog.recordDrop('blocked', origin, pointerKind());
      // No tweenSpriteHome here: tutorialReject() re-renders, and that rebuilds every card sprite
      // at its state position — the card goes home by being redrawn, not by tweening a sprite the
      // same call is about to destroy (see D4 in renderAll).
      this.tutorialReject();
      return;
    }

    // Which meld target (existing/new) this drop lands on, for the snap-status sfx below.
    // Stays undefined for a return-to-hand — that path has no snap target.
    let landedMeldId: string | null | undefined;
    let acted = false;
    // MEXE-17: a table card going back to hand reads as "picked back up", not as a drop — it gets
    // its own sfx and motion below rather than sharing sfx-drop/sfx-snap with every other landing.
    const returning = origin === 'table' && inHandArea && !zone;
    if (origin === 'hand') {
      if (zone) { acted = this.editor.playHandCard(cardId, zone.meldId); landedMeldId = zone.meldId; }
      else if (inTableArea) { acted = this.editor.playHandCard(cardId, null); landedMeldId = null; }
    } else {
      const currentMeld = this.editor.getDraft().melds.find((m) => m.cards.some((c) => c.id === cardId));
      if (zone && zone.meldId !== currentMeld?.id) {
        acted = this.editor.moveTableCard(cardId, zone.meldId);
        landedMeldId = zone.meldId;
      } else if (inHandArea) {
        acted = this.editor.returnHandCard(cardId); // only works for cards played this turn
        if (!acted) playSfx(this, 'sfx-invalid', 0.5);
      } else if (inTableArea && !zone) {
        acted = this.editor.moveTableCard(cardId, null);
        landedMeldId = null;
      }
    }

    // Re-render from wherever everything has visibly settled, so a meld closing around a removed
    // card and another opening to receive it both read as movement rather than a new screen.
    const rerenderWithMotion = (): void => {
      const before = this.cardPositions();
      this.renderAll();
      this.animateBoardFrom(before, 'normal');
    };
    const settle = { displayWidth: CARD_W, displayHeight: CARD_H, ease: 'Back.out', duration: Math.max(1, this.motion(140)) };
    if (acted) {
      this.clearLastMove();
      playlog.recordDrop(origin === 'hand' ? 'played' : inHandArea && !zone ? 'returned' : 'moved', origin, pointerKind());
      if (returning) {
        playSfx(this, 'sfx-pickup', 0.5); // picked back up, not dropped
        haptic('tick');
        this.tweens.add({ targets: sprite, ...settle, angle: { from: -10, to: 0 }, onComplete: rerenderWithMotion });
      } else {
        const landedTarget = landedMeldId !== undefined ? snapTargetFor(this.snapTargets, landedMeldId) : null;
        playSfx(this, landedTarget?.status === 'legal' ? 'sfx-snap' : 'sfx-drop', 0.5);
        haptic(landedTarget?.status === 'legal' ? 'bump' : 'tick');
        this.tweens.add({ targets: sprite, ...settle, onComplete: rerenderWithMotion });
      }
    } else {
      // snap back
      playlog.recordDrop('rejected', origin, pointerKind());
      haptic('tick'); // the drop registered, it just could not be taken
      this.tweens.add({
        targets: sprite,
        x: sprite.getData('homeX') as number,
        y: sprite.getData('homeY') as number,
        ...settle,
        onComplete: rerenderWithMotion,
      });
    }
  }

  private spriteRect(s: Phaser.GameObjects.Image): Phaser.Geom.Rectangle {
    return new Phaser.Geom.Rectangle(s.x - s.displayWidth / 2, s.y - s.displayHeight / 2, s.displayWidth, s.displayHeight);
  }

  /**
   * Rebuilds the select-then-place ring for the current board and draws it. With no card held the
   * ring is every playable card; with one held it is every destination, and each destination also
   * becomes a tappable zone under the cards (depth 1, cards sit at 3+) so touch players can drop
   * without dragging. The dashed white outline only appears once the keyboard has been used.
   */
  private renderSelectionLayer(interactive: boolean, hasInvalidMeld: boolean): void {
    this.focusTargets = [];
    if (!interactive || !this.editor) {
      this.ui.selectedCardId = null;
      this.selectionTargets = [];
      this.snapTargets = [];
      this.clearDropZoneHighlights();
      return;
    }
    const heldSprite = this.cardSprites.find((s) => s.getData('cardId') === this.ui.selectedCardId);
    if (this.ui.selectedCardId !== null && !heldSprite) this.ui.selectedCardId = null; // undo/reset ate it

    const flags = helperFlags(settings.helperMode());
    if (this.ui.selectedCardId === null) {
      this.selectionTargets = [];
      this.snapTargets = [];
      this.clearDropZoneHighlights();
      for (const s of this.cardSprites) {
        this.focusTargets.push({ kind: 'card', id: s.getData('cardId') as string, rect: this.spriteRect(s) });
      }
    } else {
      // widest destination first: equal-depth zones resolve by display order, so the melds and the
      // hand strip added afterwards stay tappable on top of the whole-table "new meld" zone.
      this.focusTargets.push({
        kind: 'new',
        rect: new Phaser.Geom.Rectangle(this.r.tableLeft, this.r.tableTop, this.r.tableAreaW, this.r.tableBottom - this.r.tableTop),
      });
      for (const z of this.meldZones) this.focusTargets.push({ kind: 'meld', id: z.meldId, rect: z.rect });
      this.focusTargets.push({
        kind: 'hand',
        rect: new Phaser.Geom.Rectangle(this.r.handZone.x, this.r.handZone.y, this.r.handZone.w, this.r.handZone.h),
      });

      // Selected-card legal destinations (beginner): the same pure snap model + zone painter the
      // drag path uses — computed once here, not per frame. meldZones was just rebuilt by
      // layoutMelds() above, so this must run after that (never before, or the rects are stale).
      if (flags.legalDestinationsOnSelect) {
        this.selectionTargets = this.computeSnapTargetsFor(this.ui.selectedCardId);
        this.snapTargets = this.selectionTargets;
        this.showDropZoneHighlights();
      } else {
        this.selectionTargets = [];
        this.snapTargets = [];
        this.clearDropZoneHighlights();
      }

      for (const target of this.focusTargets) {
        const zone = this.add
          .rectangle(target.rect.centerX, target.rect.centerY, target.rect.width, target.rect.height, CHROME_GOLD, 0.07)
          .setDepth(1)
          .setInteractive({ useHandCursor: true });
        zone.on('pointerup', () => this.placeSelected(target.kind, target.id ?? null));
        // Ghost preview (beginner): non-mutating, cleared on pointerout/deselect/place — same
        // panel the drag path shows, never a second implementation.
        if (flags.ghostPreview === 'selectAndHover' && (target.kind === 'meld' || target.kind === 'new')) {
          const meldId = target.kind === 'meld' ? (target.id ?? null) : null;
          zone.on('pointerover', () => {
            const snap = snapTargetFor(this.selectionTargets, meldId);
            if (snap) this.showGhostPreview(snap, target.rect);
          });
          zone.on('pointerout', () => this.clearGhostPreview());
        }
        this.hud.push(zone);
      }
      if (heldSprite) {
        this.hud.push(this.selectionRing(heldSprite));
        this.renderQuickPlayPills(heldSprite);
      }
    }

    if (this.ui.focusIndex >= this.focusTargets.length) this.ui.focusIndex = 0;
    const focused = this.focusTargets[this.ui.focusIndex];
    const focusRingVisible = this.ui.focusVisible && !!focused;
    if (focusRingVisible) {
      const gfx = this.add.graphics().setDepth(280);
      this.drawDashedRect(gfx, focused.rect.x - 2, focused.rect.y - 2, focused.rect.width + 4, focused.rect.height + 4, FOCUS.keyboard, 0.95);
      this.hud.push(gfx, label(this, this.r.selectHint.x, this.r.selectHint.y, t('game.selectHint'), 7, TEXT.muted));
      // Keyboard-focused destination gets the same ghost preview a pointer hover would.
      if (flags.ghostPreview === 'selectAndHover' && this.ui.selectedCardId !== null && (focused.kind === 'meld' || focused.kind === 'new')) {
        const meldId = focused.kind === 'meld' ? (focused.id ?? null) : null;
        const snap = snapTargetFor(this.selectionTargets, meldId);
        if (snap) this.showGhostPreview(snap, focused.rect);
      }
    } else if (this.r.portrait && this.ui.selectedCardId === null) {
      // Skip the secondary hint whenever `reasonBg` has grown tall enough (multi-line invalid
      // explanation or checklist) to reach into `selectHint`'s y-band — avoids ghosted overlapping text.
      const reasonTop = this.reasonBg.visible ? this.reasonBg.y - this.reasonBg.height : Infinity;
      if (reasonTop > this.r.selectHint.y + 6) {
        const capText = hasInvalidMeld ? t('mobile.warnHint') : t('mobile.tapHint');
        this.hud.push(label(this, this.r.selectHint.x, this.r.selectHint.y, capText, 7, TEXT.muted));
      }
    }
  }

  /**
   * Thumb-zone 1-tap helpers shown above a selected hand card (outside tutorial mode):
   * 1. `+ Baixar jogo (N)` when the selected card completes a full legal 3+ card meld in hand —
   *    highlights the partner cards and drops the whole meld in one tap instead of 3+ drags.
   * 2. `↗ Encaixar` when the selected card legally extends **exactly one** existing table meld.
   */
  private renderQuickPlayPills(heldSprite: Phaser.GameObjects.Image): void {
    if (!this.editor || this.config.tutorial || heldSprite.getData('origin') !== 'hand') return;
    const cardId = this.ui.selectedCardId;
    if (!cardId) return;
    const remaining = this.editor.getRemainingHand();
    const handMeld = bestHandMeldContaining(remaining, cardId);
    const quickMeldId = unambiguousTableTarget(this.computeSnapTargetsFor(cardId));
    if (!handMeld && !quickMeldId) return;

    if (handMeld) {
      for (const partner of handMeld) {
        if (partner.id === cardId) continue;
        const ps = this.cardSprites.find((s) => s.getData('cardId') === partner.id && s.visible);
        if (!ps) continue;
        const ring = this.add.graphics().setDepth(258);
        this.drawDashedRect(ring, ps.x - ps.displayWidth / 2 - 1, ps.y - ps.displayHeight / 2 - 1, ps.displayWidth + 2, ps.displayHeight + 2, CHROME_GOLD, 0.85, 1, 3, 2);
        this.hud.push(ring);
      }
    }

    const pillY = this.r.handY - CARD_H / 2 - 10;
    const both = handMeld !== null && quickMeldId !== null;
    const centerX = this.r.handCenterX;
    // Tray guard absorbs any slight mis-tap in the 4-unit seam between the two pills so a thumb
    // never accidentally drops a 1-card orphan onto the whole-table `new` zone behind it.
    const trayW = both ? 144 : 78;
    const tray = this.add.rectangle(centerX, pillY, trayW, 20, SURFACE.overlay, 0.55).setDepth(274).setInteractive({ useHandCursor: false });
    this.hud.push(tray);
    if (handMeld) {
      const x = both ? centerX - 35 : centerX;
      const btn = new PixelButton(this, x, pillY, t('mobile.playMeld', { n: handMeld.length }), () => {
        this.playHandMeldBundle(handMeld);
      }, { textureBase: 'btn-small', w: 72, h: 16, size: 8, color: ACTION.primary }).setDepth(275);
      this.hud.push(btn);
    }
    if (quickMeldId) {
      const x = both ? centerX + 37 : centerX;
      const btn = new PixelButton(this, x, pillY, t('mobile.quickFit'), () => {
        this.placeSelected('meld', quickMeldId);
      }, { textureBase: 'btn-small', w: 64, h: 16, size: 8, color: ACTION.secondary }).setDepth(275);
      this.hud.push(btn);
    }
  }

  private playHandMeldBundle(cards: readonly Card[]): void {
    if (!this.editor || cards.length < 3) return;
    for (const c of cards) {
      if (!this.tutorialPermits({ type: 'playHandCard', cardId: c.id })) {
        this.tutorialReject();
        return;
      }
    }
    const before = this.cardPositions();
    const first = cards[0]!;
    if (!this.editor.playHandCard(first.id, null)) return;
    const createdId = this.editor.getDraft().melds.find((m) => m.cards.some((c) => c.id === first.id))?.id ?? null;
    for (const rest of cards.slice(1)) this.editor.playHandCard(rest.id, createdId);
    this.ui.selectedCardId = null;
    this.clearLastMove();
    playSfx(this, 'sfx-snap', 0.55);
    haptic('bump');
    playlog.record('quickMeld', { count: cards.length });
    this.refreshDraft(before);
  }

  /**
   * AI-16: an opponent occasionally notices an unusually strong PLAYER Mexe (the same `huge`
   * weight that earns the human their own MEXEU BONITO flash). Not every huge Mexe gets a
   * reaction — "occasionally" — and it rides the same per-seat cooldown as every other reaction,
   * so it can never double up with one already showing.
   */
  private reactToPlayerMexe(state: GameState): void {
    // Drawn from a presentation stream keyed on (seed, turn), not from `Math.random` and not from
    // the gameplay stream (ARCH-017): a replayed seed now paints the same screen, while the deal
    // for that seed is untouched because this never advances the state's own RNG.
    const rng = createRng(state.seed + state.turn * 7919);
    if (rng.next() >= 0.5) return;
    const seats = state.players.map((_, i) => i).filter((i) => i !== this.localSeat && state.players[i]!.isAi);
    if (seats.length === 0) return;
    const seat = seats[rng.int(seats.length)]!;
    const personality = this.personalities[seat];
    if (!personality) return;
    this.showEmote(seat, PERSONALITY_STYLE[personality].emoteBig, 'playerMexe', personality);
  }

  /** `lineMoment` + `personality` together pick a short characterful line (`ai.line.<personality>.<moment>`,
   * see i18n) shown alongside the emote for the handful of moments that call for one — big play,
   * forced draw, near-win. Omit either to show the emote alone (e.g. the error fallback). */
  /** @param skipCooldown AI-02's pre-move "thinking" tell: a wordless bubble shown before the AI
   * has even decided its move, which must never consume the reaction cooldown slot the real
   * post-move reaction (with its character line) relies on a few hundred ms later. */
  private showEmote(
    playerIndex: number,
    emote: EmoteKey,
    lineMoment?: 'bigPlay' | 'nearWin' | 'forcedDraw' | 'playerMexe' | null,
    personality?: Personality,
    skipCooldown = false,
  ): void {
    if (playerIndex === 0) return;
    const now = Date.now();
    const previous = this.ui.lastEmoteBySeat.get(playerIndex);
    // PACE-06: the table's calm/active/hot tier (state-derived, never the clock) tightens or
    // loosens how often a seat is allowed to react — a hot table talks more.
    const level = matchIntensity(this.state()).level;
    const cooldown = level === 'hot' ? EMOTE_COOLDOWN_MS * 0.6 : level === 'calm' ? EMOTE_COOLDOWN_MS * 1.3 : EMOTE_COOLDOWN_MS;
    if (!skipCooldown && previous && now - previous.at < cooldown) return; // they just spoke — let it breathe
    // Show the face but drop the words when the line would repeat the one before it.
    const lineText = lineMoment && personality ? t(`ai.line.${personality}.${lineMoment}`) : null;
    const sayLine = lineText !== null && lineText !== previous?.line;
    if (!skipCooldown) this.ui.lastEmoteBySeat.set(playerIndex, { line: sayLine ? lineText : (previous?.line ?? null), at: now });

    // D16: the pre-move "thinking" tell (skipCooldown=true) and the post-move emote share this
    // same call with independent 900ms self-destroy timers and no handle kept — at `aiSpeed:
    // instant` or reduced motion the AI can decide before the tell has cleared, stacking a second
    // bubble on the same seat. Clear whatever is still showing there first.
    const existing = this.activeEmotes.get(playerIndex);
    if (existing) {
      existing.timer.remove();
      for (const o of existing.objs) o.destroy();
      this.activeEmotes.delete(playerIndex);
    }

    const x = this.r.opponentX0 + (playerIndex - 1) * this.r.opponentStep;
    const bubble = this.add.image(x + 16, -2, 'emote-bubble').setDisplaySize(18, 16).setDepth(400);
    const icon = this.add.image(x + 16, -3, `emote-${emote}`).setDisplaySize(12, 12).setDepth(401);
    const targets: Phaser.GameObjects.GameObject[] = [bubble, icon];
    let line: Phaser.GameObjects.Text | null = null;
    if (sayLine) {
      line = this.add
        .text(x + 16, 12, lineText, { ...fontStyle(7, CHROME_GOLD_TEXT), align: 'center', wordWrap: { width: 90 } })
        .setOrigin(0.5, 0)
        .setDepth(402);
      targets.push(line);
    }
    this.tweens.add({ targets, y: '+=28', duration: Math.max(1, this.motion(180)), ease: 'Back.out' });
    const timer = this.time.delayedCall(900, () => {
      bubble.destroy();
      icon.destroy();
      line?.destroy();
      this.activeEmotes.delete(playerIndex);
    });
    this.activeEmotes.set(playerIndex, { objs: targets, timer });
  }

}

export { rankLabel };
