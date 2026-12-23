import Phaser from 'phaser';
import { SUITS } from '../rules/types';
import { rankLabel } from './fallbacks';

/**
 * Composes the 52 card faces from PixelLab-generated parts: blank card face +
 * suit pips + pixel font ranks. Guarantees readable, consistent ranks —
 * AI-generating 52 full faces would scramble glyphs.
 * Canvas is 72x96 (3x logical 24x32, matching RENDER_SCALE) for crisp
 * downscale-free display. Drawing coordinates below stay in the original 48x64
 * space and are scaled up by TEX_SCALE, so only this constant tracks the change.
 */
const TEX_SCALE = 1.5;

/**
 * CVD-safe four-colour suit inks: Hearts red, Diamonds warm amber, Clubs deep teal-blue, Spades
 * dark charcoal. Clubs and Spades used to share `#2b2b33`, which made overlapped black cards in a
 * 12+ card mobile hand indistinguishable once the neighbour covered the centre pip.
 */
export const SUIT_INK: Record<(typeof SUITS)[number], string> = {
  hearts: '#c22a2a',
  diamonds: '#d8701e',
  clubs: '#146b8c',
  spades: '#2b2b33',
};

/**
 * Tints `suit-clubs.png` from charcoal to deep teal while preserving its 1px dark outline and
 * upper-left specular highlight, so it sits in the exact same pixel-art family as `suit-hearts`.
 */
function tintClubsPip(src: HTMLImageElement): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = src.width;
  c.height = src.height;
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(src, 0, 0);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if ((d[i + 3] ?? 0) === 0) continue;
    const peak = Math.max(d[i] ?? 0, d[i + 1] ?? 0, d[i + 2] ?? 0);
    if (peak < 28) continue; // keep 1px dark outline intact
    if (peak > 88) {
      d[i] = 90; d[i + 1] = 180; d[i + 2] = 207; // specular highlight
    } else {
      d[i] = 20; d[i + 1] = 107; d[i + 2] = 140; // #146b8c body
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export function composeCardFaces(scene: Phaser.Scene, fontFamily: string): void {
  if (!scene.textures.exists('card-blank')) return;
  const blank = scene.textures.get('card-blank').getSourceImage() as HTMLImageElement;

  for (const suit of SUITS) {
    const pipKey = `suit-${suit}`;
    if (!scene.textures.exists(pipKey)) return;
    const rawPip = scene.textures.get(pipKey).getSourceImage() as HTMLImageElement;
    const pip: CanvasImageSource = suit === 'clubs' ? tintClubsPip(rawPip) : rawPip;
    const dark = suit === 'spades';
    const color = SUIT_INK[suit];

    for (let rank = 1; rank <= 13; rank++) {
      const key = `card-${suit}-${rank}`;
      if (scene.textures.exists(key)) scene.textures.remove(key);
      const tex = scene.textures.createCanvas(key, 48 * TEX_SCALE, 64 * TEX_SCALE)!;
      const ctx = tex.getContext();
      ctx.imageSmoothingEnabled = false;
      ctx.scale(TEX_SCALE, TEX_SCALE);
      // opaque cream body first — the PixelLab blank may have transparent fill
      ctx.fillStyle = '#f7f2e7';
      ctx.beginPath();
      ctx.roundRect(1, 1, 46, 62, 4);
      ctx.fill();
      ctx.drawImage(blank, 0, 0, blank.width, blank.height, 0, 0, 48, 64);
      ctx.strokeStyle = '#8a7a5e';
      ctx.beginPath();
      ctx.roundRect(1.5, 1.5, 45, 61, 4);
      ctx.stroke();
      // Top-left jumbo index: rank stacked directly over a mini suit pip inside the left 9 world
      // units (18px in 48x64 space), so every overlapped card at MIN_HAND_GAP exposes both rank
      // and suit instead of hiding its suit behind the next card.
      ctx.fillStyle = color;
      ctx.font = `24px "${fontFamily}", monospace`;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      const lbl = rankLabel(rank);
      ctx.fillText(lbl, 4, 3, rank === 10 ? 22 : 18);
      ctx.drawImage(pip, 0, 0, rawPip.width, rawPip.height, 4, 25, 11, 11);
      // small pip top-right
      ctx.drawImage(pip, 0, 0, rawPip.width, rawPip.height, 32, 5, 12, 12);
      // big pip bottom-right-of-centre (clears the stacked left index column)
      ctx.drawImage(pip, 0, 0, rawPip.width, rawPip.height, 16, 36, 21, 21);
      // court cards get a subtle crown/frame band to distinguish at a glance
      if (rank > 10) {
        ctx.strokeStyle = dark ? '#2b2b3355' : `${color}55`;
        ctx.strokeRect(3.5, 3.5, 41, 57);
      }
      tex.refresh();
    }
  }
  composeJokerFace(scene, fontFamily);
}

/** Single shared joker face — deliberately NOT the cream rank-card look: a solid purple body
 * plus a gold star reads as "wildcard" at a glance, at hand scale, without needing the text.
 * One texture covers every joker regardless of deck. */
function composeJokerFace(scene: Phaser.Scene, fontFamily: string): void {
  const key = 'card-joker';
  if (scene.textures.exists(key)) scene.textures.remove(key);
  const tex = scene.textures.createCanvas(key, 48 * TEX_SCALE, 64 * TEX_SCALE)!;
  const ctx = tex.getContext();
  ctx.imageSmoothingEnabled = false;
  ctx.scale(TEX_SCALE, TEX_SCALE);
  ctx.fillStyle = '#3a1a5c';
  ctx.beginPath();
  ctx.roundRect(1, 1, 46, 62, 4);
  ctx.fill();
  ctx.strokeStyle = '#f7d23e';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(1.5, 1.5, 45, 61, 4);
  ctx.stroke();
  drawStar(ctx, 24, 26, 12);
  ctx.fillStyle = '#f7d23e';
  ctx.font = `bold 8px "${fontFamily}", monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('JOKER', 24, 50);
  tex.refresh();
}

/** Filled 5-point star, used as the joker's glanceable "wildcard" glyph. */
function drawStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  ctx.fillStyle = '#f7d23e';
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const radius = i % 2 === 0 ? r : r * 0.42;
    const angle = (Math.PI / 5) * i - Math.PI / 2;
    const px = cx + radius * Math.cos(angle);
    const py = cy + radius * Math.sin(angle);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

/** Loads the PixelLab TTF if present; resolves with the family name to use. */
export async function loadPixelFont(): Promise<string> {
  const FALLBACK = 'monospace';
  try {
    const res = await fetch('assets/ui/font.ttf');
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || type.includes('html')) return FALLBACK;
    const face = new FontFace('MexePixel', 'url(assets/ui/font.ttf)');
    await face.load();
    document.fonts.add(face);
    return 'MexePixel';
  } catch {
    return FALLBACK;
  }
}

export let PIXEL_FONT = 'monospace';
export function setPixelFont(f: string): void {
  PIXEL_FONT = f;
}
