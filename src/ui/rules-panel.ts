import Phaser from 'phaser';
import { CARD_H, CARD_W } from '../assets/manifest';
import { t } from '../localization/i18n';
import { clampScroll } from '../table/editor-layout';
import { cx as centreX, panelW } from './menu-layout';
import { buildOverlay, closeOnShutdown, onEscape } from './overlay';
import {
  RULES_TAB_DX,
  RULES_TOPIC_DX,
  RULES_TOPIC_W,
  RULES_TOPICS,
  rulesBox,
  rulesBtnH,
  type RulesTopic,
} from './settings-layout';
import { fontStyle, label, PixelButton } from './widgets';
import { debugApi } from '../internal/verification/debug-api';
import { ACTION, LAYER, SURFACE, TEXT } from './tokens';

/**
 * BASICS is a one-screen visual quick reference (what is legal, shown in cards), CONTROLS is how
 * to perform it (sectioned by input/assist/online), and FULL splits the complete rules into four
 * scannable topic sections (MELDS / MEXE / TURN / SPEED).
 */
type RulesView = 'basics' | 'controls' | 'full';

/** Quick-reference rows: the rule is shown as a real meld, the caption only names it. */
const EXAMPLES: { captionKey: string; cards: string[] }[] = [
  { captionKey: 'rules.ex.run', cards: ['card-diamonds-4', 'card-diamonds-5', 'card-diamonds-6'] },
  { captionKey: 'rules.ex.set', cards: ['card-hearts-9', 'card-spades-9', 'card-clubs-9'] },
  { captionKey: 'rules.ex.ace', cards: ['card-spades-1', 'card-spades-2', 'card-spades-3'] },
  { captionKey: 'rules.ex.joker', cards: ['card-clubs-7', 'card-joker', 'card-clubs-9'] },
];

/** Example cards render at 3/4 of a real board card — big enough to read a rank and suit. */
const EX_W = Math.round(CARD_W * 0.75);
const EX_H = Math.round(CARD_H * 0.75);
const EX_GAP = 2;

/** A mask's fill is coverage, not colour: fully opaque white means "this area shows". Never rendered. */
const MASK_FILL = 0xffffff;

/**
 * What the board is waiting on right now, supplied by the scene that opens the panel.
 */
interface RulesContext {
  /** One line naming the current blocker, e.g. "FEITO is off: the trinca has two jokers." */
  hint: string;
}

/** Opens the rules overlay (quick reference / controls / sectioned full rules). Returns a close() fn. */
export function openRulesPanel(scene: Phaser.Scene, onClosed: () => void, context?: RulesContext): () => void {
  debugApi.rulesOpen = true;
  let objs: Phaser.GameObjects.GameObject[] = [];
  let teardown: (() => void)[] = [];
  let current: RulesView = 'basics';
  let topic: RulesTopic = 'melds';
  const w = panelW(260);
  const cx = centreX();

  const clear = (): void => {
    for (const fn of teardown) fn();
    teardown = [];
    for (const o of objs) o.destroy();
    objs = [];
  };
  const offEsc = onEscape(scene, () => (current === 'basics' ? close() : show('basics')));
  const offShutdown = closeOnShutdown(scene, () => close());
  const close = (): void => {
    clear();
    offEsc();
    offShutdown();
    debugApi.rulesOpen = false;
    onClosed();
  };

  /** Lays the quick reference into `c` (local coords, origin = content top centre). Returns its height. */
  const buildBasics = (c: Phaser.GameObjects.Container): number => {
    const left = -w / 2 + 10;
    let y = 0;
    if (context && context.hint) {
      const hint = scene.add
        .text(left, 0, context.hint, { ...fontStyle(7, TEXT.accent), wordWrap: { width: w - 20 } })
        .setOrigin(0, 0);
      c.add(hint);
      y = hint.height + 6;
    }
    const goal = scene.add
      .text(left, y, t('rules.goal'), { ...fontStyle(7, TEXT.primary), wordWrap: { width: w - 20 } })
      .setOrigin(0, 0);
    c.add(goal);
    y += goal.height + 5;
    for (const ex of EXAMPLES) {
      const capX = left + ex.cards.length * (EX_W + EX_GAP) + 6;
      const caption = scene.add
        .text(capX, 0, t(ex.captionKey), { ...fontStyle(7, TEXT.primary), wordWrap: { width: w / 2 - 10 - capX } })
        .setOrigin(0, 0.5);
      const rowH = Math.max(EX_H, caption.height);
      caption.setY(y + rowH / 2);
      c.add(caption);
      let x = left;
      for (const key of ex.cards) {
        if (scene.textures.exists(key)) {
          c.add(scene.add.image(x + EX_W / 2, y + rowH / 2, key).setDisplaySize(EX_W, EX_H));
        }
        x += EX_W + EX_GAP;
      }
      y += rowH + 5;
    }
    return y;
  };

  /** Lays plain text blocks into `c`. Returns their total height. */
  const buildText = (c: Phaser.GameObjects.Container, blocks: string[]): number => {
    const left = -w / 2 + 10;
    let y = 0;
    for (const text of blocks) {
      const block = scene.add
        .text(left, y, text, { ...fontStyle(7, TEXT.primary), align: 'left', wordWrap: { width: w - 20 } })
        .setOrigin(0, 0);
      c.add(block);
      y += block.height + 6;
    }
    return y;
  };

  const show = (next: RulesView, nextTopic: RulesTopic = topic): void => {
    current = next;
    topic = nextTopic;
    clear();

    const content = scene.add.container(0, 0).setDepth(LAYER.panelContent);
    const contentH =
      next === 'basics'
        ? buildBasics(content)
        : next === 'controls'
          ? buildText(content, [
              t('rules.shortcuts'),
              t('rules.ctrl.assist'),
              t('rules.ctrl.mobile'),
              t('rules.ctrl.online'),
            ])
          : buildText(content, [t(`rules.topic.${topic}`)]);

    const secondaryKey = next === 'basics' ? 'rules.full' : next === 'full' ? 'settings.back' : null;
    const btnH = rulesBtnH();
    const box = rulesBox(secondaryKey !== null);
    const areaTop = next === 'full' ? box.topicContentTop : box.contentTop;
    const areaH = next === 'full' ? box.topicAreaH : box.contentAreaH;
    const canScroll = contentH > areaH + 4;

    const base = buildOverlay(scene, w, box.h, close);
    objs.push(...base.objs);

    objs.push(label(scene, cx, box.top + 11, t('rules.title'), 9, TEXT.accent).setDepth(LAYER.panelContent));

    const tab = (dx: number, key: string, target: RulesView): void => {
      const active = target === 'basics' ? next !== 'controls' : next === 'controls';
      const btn = new PixelButton(scene, cx + dx, box.tabY, t(key), () => show(target), {
        textureBase: 'btn-comprar',
        w: Math.min(86, w / 2 - 8),
        h: btnH,
        size: 7,
        color: active ? ACTION.native : ACTION.tertiary,
      }).setDepth(LAYER.panelContent);
      btn.setSelected(active);
      objs.push(btn);
    };
    tab(-RULES_TAB_DX, 'rules.tab.basics', 'basics');
    tab(RULES_TAB_DX, 'rules.tab.controls', 'controls');

    if (next === 'full') {
      RULES_TOPICS.forEach((sec, idx) => {
        const active = topic === sec;
        const btn = new PixelButton(
          scene,
          cx + RULES_TOPIC_DX[idx]!,
          box.topicY,
          t(`rules.sec.${sec}`),
          () => show('full', sec),
          {
            textureBase: 'btn-comprar',
            w: RULES_TOPIC_W,
            h: btnH,
            size: 7,
            color: active ? ACTION.native : ACTION.tertiary,
          },
        ).setDepth(LAYER.panelContent);
        btn.setSelected(active);
        objs.push(btn);
      });
    }

    let scroll = 0;
    content.setPosition(cx, areaTop);
    objs.push(content);

    if (canScroll) {
      const gfx = scene.make.graphics(undefined, false);
      gfx.fillStyle(MASK_FILL);
      gfx.fillRect(cx - w / 2, areaTop, w, areaH);
      content.enableFilters();
      content.filters?.internal.addMask(gfx, false, undefined, 'world');
      teardown.push(() => gfx.destroy());

      const more = scene.add
        .text(cx + w / 2 - 7, areaTop + areaH, '▼', fontStyle(7, TEXT.accent))
        .setOrigin(0.5, 1)
        .setDepth(511);
      objs.push(more);

      const applyScroll = (nextScroll: number): void => {
        const clamped = clampScroll(nextScroll, contentH, areaH);
        if (clamped !== scroll) {
          scroll = clamped;
          content.setY(areaTop - scroll);
          more.setVisible(scroll < contentH - areaH - 0.5);
        }
      };

      const dragSurface = scene.add
        .rectangle(cx, areaTop + areaH / 2, w, areaH, SURFACE.scrim, 0)
        .setDepth(509)
        .setInteractive({ useHandCursor: false });
      objs.push(dragSurface);
      let dragStartY = 0;
      let dragStartScroll = 0;
      let dragging = false;
      dragSurface.on('pointerdown', (p: Phaser.Input.Pointer) => {
        dragging = true;
        dragStartY = p.worldY;
        dragStartScroll = scroll;
      });
      const move = (p: Phaser.Input.Pointer): void => {
        if (!dragging || !p.isDown) return;
        applyScroll(dragStartScroll - (p.worldY - dragStartY));
      };
      const onWheel = (
        _p: Phaser.Input.Pointer,
        _over: Phaser.GameObjects.GameObject[],
        _dx: number,
        dy: number,
      ): void => {
        applyScroll(scroll + dy * 0.35);
      };
      const endDrag = (): void => {
        dragging = false;
      };
      scene.input.on('pointermove', move);
      scene.input.on('wheel', onWheel);
      scene.input.on('pointerup', endDrag);
      scene.input.on('pointerupoutside', endDrag);
      scene.game.canvas.addEventListener('pointercancel', endDrag);
      teardown.push(() => {
        scene.input.off('pointermove', move);
        scene.input.off('wheel', onWheel);
        scene.input.off('pointerup', endDrag);
        scene.input.off('pointerupoutside', endDrag);
        scene.game.canvas.removeEventListener('pointercancel', endDrag);
      });
    }

    if (secondaryKey !== null) {
      objs.push(
        new PixelButton(
          scene,
          cx,
          box.secondaryY,
          t(secondaryKey),
          () => show(next === 'basics' ? 'full' : 'basics'),
          {
            textureBase: 'btn-comprar',
            w: Math.min(170, w - 20),
            h: btnH,
            size: 7,
            color: ACTION.secondary,
          },
        ).setDepth(LAYER.panelContent),
      );
    }
    objs.push(
      new PixelButton(scene, cx, box.closeY, t('settings.close'), close, {
        textureBase: 'btn-comprar',
        w: 90,
        h: btnH,
        size: 7,
        color: ACTION.tertiary,
      }).setDepth(LAYER.panelContent),
    );
  };

  show('basics');
  return close;
}
