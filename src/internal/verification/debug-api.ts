import type { DraftState, GameState } from '../../rules/types';
import { isOffline, onConnectivityChange } from '../platform/pwa';
import { settings } from '../platform/settings';
import type { BlitzDifficulty } from '../../game-state/timing';
import { playlog, type PlaylogEntry, type PlaylogSummary } from '../platform/playlog';
import type { Replay } from '../../game-state/replay';
import type { ConnStatus } from '../../net/client';
import type {
  PartyState, QueueTarget, ReactionId, RoomListing, RoomPlayerSummary, RoomSettings, RoomVisibility,
  SubmitTurnMeld,
} from '../../net/protocol';
import type { HelperMode } from '../../ui/helper-mode';
import { view, type ViewProfile } from '../../ui/viewport';

/** One seat row exactly as the lobby PAINTED it on the last rebuild. Recorded at render time by
 * `OnlineScene.renderSeatRow`, so it proves what is on screen rather than what the client was
 * told — the two can disagree, which is the whole class of bug it exists to catch. */
export interface RenderedSeatRow {
  seat: number;
  /** '' for an empty chair. */
  name: string;
  you: boolean;
  host: boolean;
  status: 'empty' | 'waiting' | 'ready' | 'offline';
  wins: number;
}

/**
 * One painted block of the lobby's vertical stack, in world units, recorded by
 * `OnlineScene.renderLobby` as it lays out. The lobby is a flow, not a set of fixed
 * y-coordinates, so "nothing overlaps and nothing leaves the screen" is a property a test can
 * only check against what was actually painted — at the text scale and in the locale it ran in.
 */
export interface LobbyBox {
  /** Stable name of the block: 'code', 'actions', 'summary', 'seat0'…, 'notice', 'reactions',
   * 'ready', 'start', 'startReason'. */
  id: string;
  /** Top edge and height in world units; the stack is vertical, so x/width are not tracked. */
  top: number;
  h: number;
}

/**
 * Online-alpha e2e surface — present from OnlineScene entry through the online match, null
 * otherwise. Built in `src/verification/online-debug.ts` from the lobby machine or the online
 * session; product code hands over the owner rather than registering closures into it (ARCH-011).
 */
export interface MexeOnlineDebugApi {
  status: () => ConnStatus;
  code: () => string | null;
  seat: () => number | null;
  /** Verification-only: this client's dense player index inside the running match. Equal to
   * `seat()` unless the room has a seat gap (see GameView.seats). Absent in the lobby. */
  localSeat?: () => number;
  rev: () => number | null;
  /** Verification-only: lobby player list (name/ready/connected) — empty mid-match. */
  players: () => RoomPlayerSummary[];
  /** Verification-only: current in-match connection notice text (opponent disconnected/reconnected,
   * "reconnecting...", etc) — empty string outside a match or when no notice is showing. */
  notice: () => string;
  /** Verification-only: the lobby's current player-facing error text (the localized copy for a
   * server refusal), or empty string when no error is showing. Canvas text, unreadable to
   * Playwright otherwise. */
  errorText: () => string;
  lastRejections: () => string[];
  trace: () => { dir: 'out' | 'in'; type: string }[];
  /** Verification-only: every connection status this client has passed through, newest last.
   * `status()` samples the present; this proves a transient state (notably 'reconnecting')
   * actually happened even if the sample arrives after it ended. See NetClient.statusTrace. */
  statusTrace: () => ConnStatus[];
  createRoom: (name?: string) => void;
  joinRoom: (code: string, name?: string) => void;
  setReady: (ready: boolean) => void;
  startGame: () => void;
  /** Verification-only: host lobby proposal for the room's settings. Goes through the same
   * `set_room_settings` message the UI sends — the server still normalizes and can refuse it. */
  setRoomSettings: (settings: RoomSettings) => void;
  /** Verification-only: the room settings as the server last reported them. */
  roomSettings: () => RoomSettings | null;
  /** Verification-only: open the lobby's custom-timing screen, the way the host's CUSTOM link
   * does. No-op off the lobby, for a non-host, or once the match has locked the settings. */
  openCustomSettings: () => void;
  /** Verification-only: ms left on the active seat's turn as of the last state_sync, or null in
   * a room with no timer. Rendered, never authoritative. */
  turnMsLeft: () => number | null;
  /** Verification-only: the Speed resources this seat can see — personal clocks, panic budget,
   * freezes and debt, exactly as the last server frame reported them. */
  speed: () => { clocksMs: number[]; panicLeft: number[]; freezeLeft: number[]; debtMs: number[] };
  /** Verification-only: presses the Panic Button. The server still decides whether it lands. */
  usePanic: () => void;
  /** Verification-only: where the keyboard focus ring is and how many buttons this screen has.
   * `index` is -1 until the keyboard has been used. Canvas-only UI has no DOM focus to query. */
  focus: () => { index: number; count: number; label: string };
  /** Verification-only: which screen of the online flow is showing (idle/join/lobby/browse/...).
   * Canvas text is unreadable to Playwright, so a screen transition has no other observable. */
  phase: () => string;
  /** Verification-only: the room's visibility as the server last reported it. */
  visibility: () => RoomVisibility;
  /** Verification-only: host-only proposal for the room's visibility. Goes through the same
   * `set_room_visibility` message the badge sends — the server still refuses a non-host. */
  setVisibility: (visibility: RoomVisibility) => void;
  /** Verification-only: enter the casual queue with a player-count preference, the way QUICK
   * MATCH does. The server still owns the entry — this only sends the same `join_queue`. */
  joinQueue: (target: QueueTarget) => void;
  /** Verification-only: leave the queue the way CANCELAR does. */
  cancelQueue: () => void;
  /** Verification-only: what this client believes its queue state is. Rendered from the server's
   * `queue_state` pushes only — the client never infers one. */
  queue: () => { status: string; target: QueueTarget };
  /** Verification-only: open the room browser and ask for a fresh listing. */
  openBrowse: () => void;
  /** Verification-only: the last `room_list` answer, exactly as it came off the wire. */
  listings: () => RoomListing[];
  /** Verification-only: the line the room browser is showing about a card that could not be
   * joined, or null when the list is not answering for anything. */
  browseNotice: () => string | null;
  /** Verification-only: leave the current room the way VOLTAR does, without the scene change —
   * the only way a test can retire a room on demand instead of waiting out the sweep. */
  leaveRoom?: () => void;
  /** Verification-only: this device's local recent-room display history. */
  recentRooms: () => { code: string; host: string }[];
  /** Verification-only: the seat rows the lobby actually rendered, in row order. Empty off the
   * lobby screen. Asserting on this (not on `players()`) is what makes a vanished occupied seat
   * visible to a test. */
  lobbySeats?: () => RenderedSeatRow[];
  /** Verification-only: the lobby's painted vertical blocks, top to bottom. Empty off the lobby
   * screen. See `LobbyBox`. */
  lobbyBoxes?: () => LobbyBox[];
  /** Verification-only: the lobby's in-place refusal line (not ready / not host / already
   * started), or null when nothing is being explained. */
  lobbyNotice?: () => string | null;
  /** In-match draw-and-end-turn; a thin alias over the same action COMPRAR triggers. */
  comprar: () => void;
  /** Verification-only: submit a proposal straight to the server, bypassing the editor's
   * client-side gate — used by verify:multiplayer to exercise server-side rejection. */
  submitRaw: (rev: number, melds: SubmitTurnMeld[]) => void;
  /** Verification-only: force-close the socket as if the network died, to exercise the
   * disconnect/reconnect path (see NetClient.forceDrop). */
  forceDrop: () => void;
  /** Verification-only: number of server/client state-hash mismatches seen this match. Always 0
   * in a healthy run; non-zero means a desync was detected and a resync was requested. */
  desyncs: () => number;
  /** Verification-only: ask the server for a fresh authoritative snapshot. */
  requestResync: () => void;
  /** Verification-only: the display name this device joins rooms under (lobby only). */
  displayName?: () => string;
  /** Verification-only: send one preset reaction to the room. The server still owns the
   * cooldown, so a call inside it is dropped there, not here. */
  react?: (reaction: ReactionId) => void;
  /** Verification-only: the room's party state (match history + public activity feed) as the
   * server last reported it. Session wins live on `players()`, one per seat. */
  party: () => PartyState;
  /** Verification-only: the match id of the view this client is rendering, or null in a lobby.
   * A rematch mints a new one, which is what proves the room started a *different* match. */
  matchId: () => string | null;
  /** Verification-only: open the lobby's room-history screen, the way its link does. */
  openParty: () => void;
}

/** Results-screen summary (see WinScene) — e2e can assert on it since the win/loss row text and
 * winning-move readback are canvas text, unreadable to Playwright otherwise. Null outside WinScene. */
interface MexeResultsSummary {
  winnerName: string;
  stalemate: boolean;
  /** Localized readback of the final confirmed play (e.g. "X played 2 card(s)"); empty on a stalemate. */
  winningMoveText: string;
  /** i18n key of the single match-story label (see core/results-summary.matchStoryKey), or null
   * when the match had no story worth labelling. */
  storyKey: string | null;
  /** The rendered character reaction line, or '' when no seat has a personality. */
  reactionText: string;
  results: {
    name: string;
    cardsLeft: number;
    isWinner: boolean;
    turnsPlayed: number;
    cardsPlayed: number;
    draws: number;
  }[];
}

/** What a repeated-match measurement counts. Every field has one owner in the product. */
export interface LifecycleCounts {
  /** Scene keys Phaser currently has running. Exactly one gameplay scene should ever be active. */
  activeScenes: string[];
  /** Game objects held by the active scenes — a scene that does not clean up grows this. */
  sceneChildren: number;
  /** Tweens still owned by the active scenes. */
  tweens: number;
  /** Sound instances the Phaser sound manager holds. */
  sounds: number;
  /** Live `bus` subscriptions (`src/core/events.ts`) — the ARCH-007 leak, if it comes back. */
  busSubscribers: number;
  /** Entries in the in-memory play log ring (bounded by design). */
  playlogEntries: number;
  /** Top-level DOM children of `<body>`: the canvas plus any overlay plate still attached. */
  domChildren: number;
}

/** Exposed on window.__MEXE__ for Playwright verification. */
interface MexeDebugApi {
  ready: boolean;
  /** Verification-only: true while the rules panel is open. A screenshot that is *named* for a
   * panel has to be able to prove that panel is the one on screen — the capture used to click a
   * hardcoded row that had drifted onto Settings, and photographed Settings for a year. */
  rulesOpen: boolean;
  seed: number;
  scene: string;
  fps: number;
  errors: string[];
  missingAssets: string[];
  validation: { ok: boolean; reasons: string[] } | null;
  /** Verification-only: the live reason line rendered next to FEITO, checklist lines included. */
  reasonLine: string;
  state: (() => GameState | null) | null;
  showcase: string | null;
  /** Verification-only (Phase 16): ?crowd=N — minTableCards passed to buildShowcaseState for the
   * 80+ card crowded-table stress test. Null when the param is absent (default path, unchanged). */
  crowd: number | null;
  /** True while the opening deal is still flying cards to their places. Card sprites are not yet
   * where they will settle, so anything reading a live coordinate (e2e taps, drags) must wait for
   * this to clear. */
  dealing: boolean;
  /** Current interactive-tutorial step index (0-based), or null outside tutorial mode. */
  tutorialStep: number | null;
  /** Explanation text of the most recent AI decision, written by GameScene.runAiTurn. Null before any AI turn. */
  lastAiThought: string | null;
  /** Accessibility state for e2e: count of meld zones currently showing the invalid (✗) badge,
   * and whether the tutorial panel is currently *writing out* a refused interaction rather than
   * only playing the rejection sound (A11Y-007). */
  a11y: { invalidBadges: number; tutorialRefusalShown: boolean };
  /** Verification-only (Phase 15 PWA): current offline state. Observed here, from the same
   * browser events the offline banner reacts to — the banner used to write it, which made the
   * product module import this one (ARCH-011) and closed a type-only import cycle (ARCH-012). */
  offline: boolean;
  /** Verification-only (Phase 14 perf fix): running count of DraftEditor.analyze() calls this
   * session — used to prove a table pan / editor scroll never re-triggers a legality analysis
   * mid-gesture (it should only grow on an actual content change or renderAll at gesture end). */
  analyzeCount: number;
  /** Verification-only: every reason string currently displayed for each invalid meld (Phase 14
   * Wave B — a meld can carry more than one, e.g. an analysis reason plus reason.duplicateCard). */
  invalidMeldReasons: () => { meldId: string; reasons: string[] }[];
  /** R1 verification: the three-way status (`legal` / `incomplete` / `illegal`) the board actually
   * PAINTED for each meld on the last render, as classified by `meldStatus()` in src/table/snap.ts.
   * Drag-time status comes from `mexe.snapTargets()`; this is its resting-board counterpart, so a
   * test can assert the two agree for the same meld. Reason STRINGS cannot prove this — a run with
   * a gap reports `reason.runGap` whether it is classified incomplete or illegal; only the status
   * distinguishes gold from red.
   *
   * NOT test-only any more (MOBILE-13): `src/main.ts`'s portrait rotate-hint reads `.length` off
   * this as its "is the table dense" gate — do not remove or restrict this field without updating
   * that call site too. */
  renderedMeldStatus: () => { meldId: string; status: 'legal' | 'incomplete' | 'illegal' }[];
  /** Active layout world + input mode (see src/ui/viewport.ts). Lets e2e map world coordinates
   * onto the canvas without assuming an orientation or a scale factor. */
  viewport: () => ViewProfile;
  /** Verification-only (Phase 77): the counts a long session can grow. Provided by `main.ts`,
   * which owns the Phaser game; null until it is. Reading it is how the memory-drift measurement
   * attributes growth to an owner instead of guessing. */
  lifecycle: (() => LifecycleCounts) | null;
  /** Background-music state for e2e: current track file, whether it is actually playing, and its volume. */
  music: () => { track: string; playing: boolean; volume: number; context: string };
  /** Live Mexe Mode hooks for e2e (bound to the active DraftEditor on human turns). */
  mexe: {
    playHandCard: (cardId: string, meldId: string | null) => boolean;
    moveTableCard: (cardId: string, meldId: string | null) => boolean;
    undo: () => boolean;
    feito: () => boolean;
    comprar: () => void;
    /** Current Mexe Mode draft (melds may be temporarily invalid), for e2e. */
    getDraft: () => DraftState | null;
    /** Verification-only: logical canvas position of a rendered card sprite, or null if not on screen. */
    cardPos: (cardId: string) => { x: number; y: number } | null;
    /** Verification-only: logical canvas centre of a meld's drop zone, or null. */
    meldPos: (meldId: string) => { x: number; y: number } | null;
    /** Verification-only: the card the tap/keyboard "select then place" path currently holds, or null. */
    selection: () => string | null;
    /** Verification-only: snap-target readback for the given card — the same model the drag highlights use. */
    snapTargets: (cardId: string) => { meldId: string | null; status: string; reason: string | null }[];
    /** Verification-only (Wave B): current helper mode. */
    helperMode: () => HelperMode;
    /** Verification-only (Wave B): the snap targets currently painted for the selected card —
     * empty when nothing is selected or the mode doesn't highlight (legalDestinationsOnSelect off). */
    selectionTargets: () => { meldId: string | null; status: string; reason: string | null }[];
    /** Verification-only (Phase 14 Wave C): whether the focused Mexe editor (portrait) is open. */
    editorOpen: () => boolean;
    /** Verification-only: open/close the focused editor — a no-op outside a human's own turn. */
    openEditor: () => void;
    closeEditor: () => void;
    /** Verification-only: the meld list row currently focused in the editor's workspace — an
     * existing meld id, null for the "new meld" row, or null when nothing has been focused yet. */
    editorMeldId: () => string | null;
    /** Verification-only: the editor's meld-list vertical scroll offset. */
    editorScroll: () => number;
    /** Verification-only (MOBILE-15/16): the hand strip's horizontal scroll offset — 0 unless the
     * hand overflows its span (see enableHandScroll in GameScene.ts). */
    handScroll: () => number;
    /** Verification-only (Phase 14 Wave D): current table zoom level — index into ZOOM_FLOORS,
     * 0 is "auto" (today's shrink-to-fit, no zoom applied). */
    zoomLevel: () => number;
    /** Verification-only (Phase 14 Wave D): current vertical pan offset into the zoomed table
     * layout, already clamped to [0, content height - table area height]. */
    panOffset: () => number;
    /** Verification-only (Phase 14 Wave D): the meld id shown in the landscape meld-focus
     * overlay, or null when it's closed. */
    focusedMeldId: () => string | null;
    /** Verification-only (R3/R4 remediation): the meld id cycleProblem() last pointed the
     * non-modal "show problem" ring at, or null. Deliberately separate from focusedMeldId — see
     * GameScene's problemHighlightMeldId doc comment. */
    problemHighlightMeldId: () => string | null;
    /** Verification-only (Phase 14 Wave E): whether a table card sprite currently carries the
     * zoomed-table geometry mask, or null if the card isn't on screen. */
    cardMasked: (cardId: string) => boolean | null;
    /** Verification-only (D4): count of drag-time visual objects still alive (drop-zone shadow,
     * zone highlights, table-boundary outline) — 0 whenever nothing is being actively dragged. A
     * stray non-zero reading with no drag in progress is the orphaned-drag-layer bug (an
     * orientation flip mid-drag used to leave these behind since renderAll's normal sprite
     * teardown never owned them). */
    dragArtifactCount: () => number;
    /** Verification-only (D13): whether the given card's sprite currently accepts pointer input
     * (drag/click) at all — null if it isn't on screen. False during the opening deal (and any
     * other `presentingUntil` hold) while the card is still flying to its place. */
    cardInteractive: (cardId: string) => boolean | null;
  } | null;
  online: MexeOnlineDebugApi | null;
  /** Results-screen summary — see MexeResultsSummary. Null outside WinScene. */
  results: MexeResultsSummary | null;
  /** Verification-only: logical y of WinScene's first action button (layout shifts with the
   * results-summary content above it) — null outside WinScene. Lets e2e click the real button
   * position instead of a coordinate that drifts whenever the summary content changes. */
  winButtonY: number | null;
  /**
   * The deterministic reproduction artifact for the match on screen — seed, start and the ordered
   * actions that were dispatched (`src/game-state/replay.ts`). Attach its JSON to a bug report and
   * run it with `npm run replay run <file>`.
   *
   * Null online, and not because of size: online the local store is a redacted projection whose
   * actions never ran against the authoritative state, so a "replay" of it would be a fiction —
   * and offering one would mean deciding what to do with placeholder opponent cards. The server
   * owns online reproduction, from its own seed.
   */
  replay: () => Replay | null;
  /** Dev-only playtest instrumentation: session-scoped, in-memory, never a network sink. */
  playlog: {
    entries: () => PlaylogEntry[];
    summary: () => PlaylogSummary;
    exportJson: () => string;
    clear: () => void;
    setEnabled: (on: boolean) => void;
  };
}

declare global {
  interface Window {
    __MEXE__: MexeDebugApi;
  }
}

export const debugApi: MexeDebugApi = {
  ready: false,
  seed: 0,
  rulesOpen: false,
  scene: 'boot',
  fps: 0,
  errors: [],
  missingAssets: [],
  validation: null,
  reasonLine: '',
  state: null,
  showcase: null,
  crowd: null,
  dealing: false,
  tutorialStep: null,
  lastAiThought: null,
  a11y: { invalidBadges: 0, tutorialRefusalShown: false },
  offline: false,
  analyzeCount: 0,
  invalidMeldReasons: () => [],
  renderedMeldStatus: () => [],
  viewport: () => view(),
  lifecycle: null,
  music: () => ({ track: '', playing: false, volume: 0, context: 'menu' }),
  mexe: null,
  online: null,
  results: null,
  winButtonY: null,
  replay: () => null,
  playlog: {
    entries: () => playlog.entries(),
    summary: () => playlog.summary(),
    exportJson: () => playlog.exportJson(),
    clear: () => playlog.clear(),
    setEnabled: (on) => playlog.setEnabled(on),
  },
};

/**
 * One failure usually fires many times — a render throw repeats every frame, and a rejected
 * promise in a retry loop repeats per attempt. Both would otherwise grow this array for as long
 * as the tab is open, which an installed PWA measures in days. A repeat of the message already
 * on top is dropped, and the buffer is capped: what a reader needs is the first distinct
 * failures, not the thousandth copy of one.
 */
export const MAX_RECORDED_ERRORS = 50;

export function recordError(message: string): void {
  if (debugApi.errors[debugApi.errors.length - 1] === message) return;
  debugApi.errors.push(message);
  if (debugApi.errors.length > MAX_RECORDED_ERRORS) debugApi.errors.shift();
}

export function installDebugApi(): void {
  window.__MEXE__ = debugApi;
  debugApi.offline = isOffline();
  onConnectivityChange((offline) => {
    debugApi.offline = offline;
  });
  window.addEventListener('error', (e) => {
    recordError(String(e.message));
  });
  window.addEventListener('unhandledrejection', (e) => {
    recordError(`unhandledrejection: ${String(e.reason)}`);
  });
  const params = new URLSearchParams(location.search);
  // URL input is owned here, not by the modules that react to it — `?playlog=0` opts a session
  // out of the in-memory play log.
  playlog.setEnabled(params.get('playlog') !== '0');
  debugApi.showcase = params.get('showcase');
  const crowd = params.get('crowd');
  debugApi.crowd = crowd ? Number(crowd) : null;
  const lang = params.get('lang');
  if (lang === 'en' || lang === 'pt') settings.update({ locale: lang });
  // e2e hook — ?helper=beginner|standard|expert forces the helper mode before the scene loads,
  // rather than clicking through the settings panel for every capture.
  const helper = params.get('helper');
  if (helper === 'beginner' || helper === 'standard' || helper === 'expert') settings.update({ helperMode: helper });
  // e2e hook mirroring ?lang= — ?textscale=125 flips the large-text setting on for a11y screenshot capture.
  if (params.get('textscale') === '125') settings.update({ largeText: true });
  // e2e hook — ?motion=0 flips reduced motion on for a11y screenshot capture.
  if (params.get('motion') === '0') settings.update({ reducedMotion: true });
  // e2e hook — ?blitz=1|0 picks the local Blitz clock without clicking through the setup screen.
  // ?blitz=off|easy|medium|hard|expert|custom, with 1/0 kept as aliases for the common cases.
  const blitz = params.get('blitz');
  if (blitz === '1') settings.update({ speedMode: 'hard' });
  else if (blitz === '0') settings.update({ speedMode: 'off' });
  else if (blitz !== null && BLITZ_MODE_FLAGS.includes(blitz as never)) {
    settings.update({ speedMode: blitz as BlitzDifficulty | 'off' | 'tempo' });
  }
  // Each Blitz assist is disableable on its own, and each combination has to be reachable from a
  // test without clicking through a settings screen.
  const panic = params.get('panic');
  if (panic === '1' || panic === '0') settings.update({ blitzPanic: panic === '1' });
  const breath = params.get('breath');
  if (breath === '1' || breath === '0') settings.update({ blitzLastBreath: breath === '1' });
}

const BLITZ_MODE_FLAGS = ['off', 'easy', 'medium', 'hard', 'expert', 'custom', 'tempo'] as const;

export function urlSeed(): number {
  const raw = new URLSearchParams(location.search).get('seed');
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : Date.now() % 2147483647;
}
