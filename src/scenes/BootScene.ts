import Phaser from 'phaser';
import { AUDIO_ASSETS, buildManifest } from '../assets/manifest';
import { makeFallback } from '../assets/fallbacks';
import { composeCardFaces, loadPixelFont, setPixelFont } from '../assets/compose-cards';
import { debugApi } from '../internal/verification/debug-api';

/**
 * Probes every asset with a GET request (vite serves index.html for missing
 * files, which would spam console errors), loads what exists, and generates
 * procedural fallback textures for the rest. Missing assets never crash.
 * GET (not HEAD) so the service worker caches the probe response and serves
 * the real load — and later offline boots — from cache with no special-casing.
 */
export class BootScene extends Phaser.Scene {
  constructor() {
    super('boot');
  }

  create(): void {
    // A long press on a card is a normal way to pick it up, and on touch it otherwise raises the
    // browser's own context menu and selection handles over the board mid-gesture. Set once here,
    // for the whole game, rather than per scene.
    this.input.mouse?.disableContextMenu();
    void this.loadAll();
  }

  private async probe(path: string): Promise<boolean> {
    try {
      const res = await fetch(path);
      const type = res.headers.get('content-type') ?? '';
      const found = res.ok && !type.includes('html');
      // Drain a hit so the transfer completes and the HTTP/service-worker cache keeps it —
      // the Phaser load right after is then a cache hit rather than a second download.
      // A miss is the SPA fallback page we never want cached under an asset URL: drop it.
      if (found) await res.arrayBuffer();
      else void res.body?.cancel();
      return found;
    } catch {
      return false;
    }
  }

  private async loadAll(): Promise<void> {
    const manifest = buildManifest();
    // Composed textures (the 52 card faces + the joker) have no file on disk by design — see
    // compose-cards.ts. Probing them cost 53 guaranteed misses on every cold boot, each one a
    // full round-trip returning the SPA index.html fallback. They are still swept by the
    // makeFallback loop in finish(), so a failed composition is still covered.
    const loadable = manifest.filter((a) => !a.composed);
    const checks = await Promise.all([
      ...loadable.map(async (a) => ({ asset: a, kind: 'image' as const, ok: await this.probe(a.path) })),
      ...AUDIO_ASSETS.map(async (a) => ({ asset: a, kind: 'audio' as const, ok: await this.probe(a.path) })),
    ]);

    let queued = 0;
    for (const c of checks) {
      if (!c.ok) {
        debugApi.missingAssets.push(c.asset.key);
        continue;
      }
      if (c.kind === 'image') this.load.image(c.asset.key, c.asset.path);
      else this.load.audio(c.asset.key, c.asset.path);
      queued++;
    }

    const finish = async (): Promise<void> => {
      // Composed card faces are optional polish — every asset has a makeFallback, so a failure
      // here (e.g. font load throws) must never block reaching the menu.
      try {
        const font = await loadPixelFont();
        setPixelFont(font);
        composeCardFaces(this, font);
      } catch (err) {
        debugApi.errors.push(`BootScene.finish: ${String(err)}`);
      }
      for (const a of manifest) {
        if (!this.textures.exists(a.key)) makeFallback(this, a.key, a.w, a.h);
      }
      debugApi.scene = 'menu';
      document.getElementById('boot-loading')?.remove();
      this.scene.start('menu');
    };

    if (queued > 0) {
      this.load.once('complete', () => void finish());
      this.load.start();
    } else {
      void finish();
    }
  }
}
