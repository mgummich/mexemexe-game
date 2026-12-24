import Phaser from 'phaser';
import { startMusic } from './audio/music';
import { bus } from './core/events';
import { recoverToMenu } from './core/error-recovery';
import { playlog } from './core/playlog';
import { initPwa } from './core/pwa';
import { settings } from './core/settings';
import { setLocale, t } from './localization/i18n';
import { BootScene } from './scenes/BootScene';
import { GameScene } from './scenes/GameScene';
import { MenuScene } from './scenes/MenuScene';
import { OnlineScene } from './scenes/OnlineScene';
import { SetupScene } from './scenes/SetupScene';
import { TutorialScene } from './scenes/TutorialScene';
import { WinScene } from './scenes/WinScene';
import { DOM_LAYER, plateCss, SURFACE, toHex } from './ui/tokens';
import { refreshProfile, view } from './ui/viewport';
import { debugApi, installDebugApi } from './verification/debug-api';

installDebugApi();
// Apply the saved locale before anything outside a scene reads copy — MenuScene also does this,
// but it runs after this module, so DOM overlays here would otherwise render in the default locale.
setLocale(settings.get().locale);
playlog.attachAppEvents(bus);
startMusic();
initPwa({
  offlineText: () => t('offline.banner'),
  updateText: () => `${t('update.available')} [${t('update.now')}]`,
  bannerCss: ({ top, pointerEvents }) =>
    plateCss({
      anchor: `top:calc(${top}px + env(safe-area-inset-top))`,
      z: DOM_LAYER.banner,
      display: 'none',
      pointerEvents,
    }),
});

// The world is authored in view().w x view().h units (480x270 landscape, 270x480 portrait — see
// src/ui/viewport.ts), but the canvas renders at RENDER_SCALE times that so sprites hit their
// native texture resolution instead of being crushed (cards are 48x64 files drawn at 24x32
// units). Every camera is zoomed by the same factor and re-centred on the world, so scene code
// keeps using plain world-unit coordinates.
const RENDER_SCALE = 3;

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: 'game',
  width: view().w * RENDER_SCALE,
  height: view().h * RENDER_SCALE,
  pixelArt: true,
  roundPixels: true,
  render: {
    // Phaser 4.3+ draws stroked/rounded rectangles and circles via SDF fragment shaders by
    // default, which adds anti-aliased smoothing to pixel-art UI and regresses headless
    // SwiftShader WebGL FPS by ~25–30% on crowded tables. Keep triangle shapes.
    sdfShapes: false,
  },
  backgroundColor: toHex(SURFACE.base),
  scale: {
    mode: Phaser.Scale.FIT,
    // No autoCenter: #game already centres the canvas with flexbox, and Phaser's margin-based
    // centring stacks on top of that — off-centre by half the leftover space on phone viewports.
  },
  scene: [BootScene, MenuScene, SetupScene, GameScene, WinScene, TutorialScene, OnlineScene],
});

game.events.once(Phaser.Core.Events.READY, () => {
  for (const scene of game.scene.scenes) {
    scene.events.on(Phaser.Scenes.Events.CREATE, () => {
      scene.cameras.main.setZoom(RENDER_SCALE).centerOn(view().w / 2, view().h / 2);
    });
  }
});

// ---------- viewport resize / orientation flip ----------
// Debounced: window resize fires repeatedly mid-drag (and on iOS, mid-toolbar-animation), so
// only re-detect once it settles.
let resizeTimer: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!refreshProfile()) return;
    const w = view().w * RENDER_SCALE;
    const h = view().h * RENDER_SCALE;
    // Phaser's FIT display size keeps the aspect ratio it was built with (Size.setSize never
    // recomputes it in FIT mode), so a portrait<->landscape flip would keep fitting the canvas
    // into the old aspect. Re-state it, then refresh so the fit uses the rotated parent bounds.
    game.scale.displaySize.setAspectRatio(w / h);
    game.scale.resize(w, h);
    game.scale.refresh();
    for (const scene of game.scene.scenes) {
      if (!scene.scene.isActive()) continue;
      scene.cameras.main.setZoom(RENDER_SCALE).centerOn(view().w / 2, view().h / 2);
    }
    bus.emit('viewport:changed', { portrait: view().portrait });
  }, 150);
});

// Scene-agnostic fps sample for the debug API — every scene, not just GameScene.
game.events.on('step', () => {
  debugApi.fps = Math.round(game.loop.actualFps);
});

// Phase 77: the counts a long session can grow, read from their owners. Lives here because this
// is the module that owns the Phaser game; nothing in the product reacts to it.
debugApi.lifecycle = () => {
  const active = game.scene.getScenes(true);
  return {
    activeScenes: active.map((s) => s.scene.key),
    sceneChildren: active.reduce((n, s) => n + s.children.list.length, 0),
    tweens: active.reduce((n, s) => n + s.tweens.getTweens().length, 0),
    sounds: (game.sound as unknown as { sounds: unknown[] }).sounds.length,
    busSubscribers: bus.subscriberCount(),
    playlogEntries: playlog.entries().length,
    domChildren: document.body.childElementCount,
  };
};

// ---------- portrait hint ----------
// Portrait is now a real playable layout (src/ui/viewport.ts + regions.ts), so this hint must
// not sit on top of the board forever: show it briefly on load / on entering portrait, then
// auto-hide so it doesn't block the re-stacked board it used to warn people away from.
// MOBILE-13: gated to "very dense" boards only, below.
const DENSE_TABLE_MELDS = 5;
const portraitHint = document.createElement('div');
portraitHint.id = 'portrait-hint'; // e2e selector — MOBILE-13's density gate is asserted against this
// These plates are the only screen-reader-legible part of a canvas game's status: without a live
// region the text appears silently, and nothing about the canvas announces it instead.
portraitHint.setAttribute('role', 'status');
portraitHint.style.cssText = plateCss({
  // top offset adds the safe-area inset: installed as a PWA the status bar is translucent
  // (apple-mobile-web-app-status-bar-style in index.html), so a bare 12px lands under the notch.
  anchor: 'top:calc(12px + env(safe-area-inset-top))',
  z: DOM_LAYER.hint,
  display: 'none',
});
document.body.appendChild(portraitHint);

const portrait = window.matchMedia('(orientation: portrait) and (max-width: 820px)');
let hintTimer: ReturnType<typeof setTimeout> | undefined;
function updatePortraitHint(): void {
  clearTimeout(hintTimer);
  if (!portrait.matches) {
    portraitHint.style.display = 'none';
    return;
  }
  // Only during a match. On the menu/tutorial there is nothing crowded to escape, and a banner
  // that greets every phone player at boot reads as "this game does not want to be in portrait"
  // — which is wrong: portrait has a hand-authored layout (see src/ui/regions.ts).
  if (debugApi.scene !== 'game') {
    portraitHint.style.display = 'none';
    return;
  }
  // MOBILE-13: "only on very dense portrait boards" — a hint on every portrait match, empty table
  // included, is exactly the unhelpful default this item asks not to ship. Melds on the table is
  // the cheapest scene-agnostic density proxy debugApi already exposes (renderedMeldStatus() is
  // last-render-accurate, same field the e2e suite reads for meld counts).
  if (debugApi.renderedMeldStatus().length < DENSE_TABLE_MELDS) {
    portraitHint.style.display = 'none';
    return;
  }
  // Read the copy on every show, never once at module load: MenuScene applies the saved locale
  // after this module runs, so a captured string would keep showing pt-BR to an en-US player.
  portraitHint.textContent = t('a11y.rotateHint');
  portraitHint.style.display = 'block';
  hintTimer = setTimeout(() => {
    portraitHint.style.display = 'none';
  }, 6000);
}
portrait.addEventListener('change', updatePortraitHint);
updatePortraitHint();

// ---------- soft error recovery ----------
// Uncaught errors are already captured into debugApi.errors (installDebugApi) for
// verification. This just adds a player-facing toast and, throttled to at most once
// per 5s to avoid a start->throw->start loop, falls back to the menu scene.
function showErrorToast(): void {
  const el = document.createElement('div');
  el.setAttribute('role', 'alert'); // a recovered crash is an interruption, not a background notice
  el.textContent = t('errors.recoverable');
  el.style.cssText = plateCss({
    anchor: 'bottom:calc(24px + env(safe-area-inset-bottom))',
    z: DOM_LAYER.error,
    display: 'block',
    padding: '8px 14px',
  });
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

let lastRecovery = 0;
function recoverFromError(): void {
  showErrorToast();
  const now = Date.now();
  if (now - lastRecovery < 5000) return;
  lastRecovery = now;
  recoverToMenu({
    getActiveScenes: () => game.scene.getScenes(true),
    stop: (key) => game.scene.stop(key),
    start: (key) => game.scene.start(key),
  });
}

window.addEventListener('error', recoverFromError);
window.addEventListener('unhandledrejection', recoverFromError);
