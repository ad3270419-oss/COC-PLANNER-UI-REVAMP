import React, { useState, useEffect, useRef } from 'react';
import html2canvas from 'html2canvas';
import {
  TownHallAssetImage,
  getTownHallIconSources,
  resolveUpgradeIconSources,
} from '../cocAssets';

export type HistoryCategoryKey =
  | 'heroes'
  | 'pethouse'
  | 'laboratory'
  | 'buildings'
  | 'walls';

export interface StandardUpgradeHistoryItem {
  id: string;
  rawId?: string | number;
  name: string;
  fromLevel: number;
  toLevel: number;
  count?: number; // Number of instances upgraded to this level (e.g., 2 Wizard Towers)
  completedDate: string; // e.g. "Nov 12"
}

/**
 * Represents only the positive calculated wall diff for a target level:
 * Wall: Lvl {fromLevel} ➔ {lvl} (x{upgradedCount} upgraded)
 */
export interface WallUpgradeHistoryItem {
  id: string;
  data: 1000010;
  fromLevel: number;
  lvl: number; // Target level
  upgradedCount: number; // Positive difference (newCount - oldCount)
}

export interface PotionHistoryBreakdownItem {
  key: 'builder' | 'research' | 'pet' | 'builderBite' | 'studySoup';
  name: string;
  iconSrc: string;
  usedCount: number;
  timeSavedText: string;
  accentTextClass: string;
  badgeColorClass: string;
}

export interface MonthUpgradeHistoryData {
  monthKey: string; // e.g. "2026_11"
  monthLabel: string; // e.g. "Nov 2026"
  hasData: boolean; // True if localStorage has saved data for this account & month
  totalUpgrades: number;
  timeSavedText: string; // Combined saved time across all potions/snacks
  potionsBreakdown: PotionHistoryBreakdownItem[];
  heroes: StandardUpgradeHistoryItem[];
  pethouse: StandardUpgradeHistoryItem[];
  laboratory: StandardUpgradeHistoryItem[];
  buildings: StandardUpgradeHistoryItem[];
  walls: WallUpgradeHistoryItem[];
}

export interface FiveMonthUpgradeHistoryProps {
  accountKey: string; // Strictly scoped per village (playerTag or accountId)
  accountName: string;
  playerTag?: string;
  townHallLevel?: number;
  nowTick?: number;
  loadAccountMonthData: (
    accountKey: string,
    yearMonthKey: string,
    monthLabel: string
  ) => MonthUpgradeHistoryData;
  onBackToSummary?: () => void;
}

export interface GeneratedWrappedImagePayload {
  dataUrl: string;
  blob: Blob;
  file: File;
  fileName: string;
  savedViaNativeBridge: boolean;
}

declare global {
  interface Window {
    html2canvas?: (
      element: HTMLElement,
      options?: Record<string, unknown>
    ) => Promise<HTMLCanvasElement>;
    ClashWidgetBridge?: {
      syncVillages: (villagesJson: string, activeIndex: number) => void;
      hasStoragePermission?: () => boolean;
      requestStoragePermission?: () => void;
      saveImageToGallery?: (base64Png: string, fileName: string) => boolean;
    };
  }
}

const ACCORDION_CATEGORIES: Array<{
  key: HistoryCategoryKey;
  icon: string;
  title: string;
  badgeColorClass: string;
  categoryType: 'builders' | 'laboratory' | 'pethouse';
}> = [
  {
    key: 'heroes',
    icon: '👑',
    title: 'Heroes',
    badgeColorClass: 'bg-amber-500/15 text-[#F3CA65] border-amber-400/35',
    categoryType: 'builders',
  },
  {
    key: 'pethouse',
    icon: '🐾',
    title: 'Pet House',
    badgeColorClass: 'bg-emerald-500/15 text-[#4ADE80] border-emerald-400/35',
    categoryType: 'pethouse',
  },
  {
    key: 'laboratory',
    icon: '🧪',
    title: 'Laboratory',
    badgeColorClass: 'bg-indigo-500/15 text-[#A5B4FC] border-indigo-400/35',
    categoryType: 'laboratory',
  },
  {
    key: 'buildings',
    icon: '🛡️',
    title: 'Defenses & Buildings',
    badgeColorClass: 'bg-sky-500/15 text-[#93C5FD] border-sky-400/35',
    categoryType: 'builders',
  },
  {
    key: 'walls',
    icon: '🧱',
    title: 'Walls',
    badgeColorClass: 'bg-amber-500/15 text-[#F3CA65] border-amber-400/35',
    categoryType: 'builders',
  },
];

function buildLastFiveMonthsList(nowMs: number): Array<{ monthKey: string; monthLabel: string }> {
  const baseDate = new Date(nowMs);
  const baseYear = baseDate.getFullYear();
  const baseMonthIdx = baseDate.getMonth(); // 0..11

  const list: Array<{ monthKey: string; monthLabel: string }> = [];
  for (let offset = 0; offset < 5; offset++) {
    const d = new Date(baseYear, baseMonthIdx - offset, 1);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const shortMonth = d.toLocaleString('en-US', { month: 'short' });
    list.push({
      monthKey: `${yyyy}_${mm}`,
      monthLabel: `${shortMonth} ${yyyy}`,
    });
  }
  return list;
}

/**
 * Converts any CSS color string (including oklch/oklab/color-mix) into standard rgba(...)
 * using a 1x1 2D canvas context so html2canvas never crashes on Tailwind v4 color functions.
 */
let colorHelperCtx: CanvasRenderingContext2D | null = null;
function normalizeCssColorToRgba(value: string): string {
  if (!value || (!value.includes('okl') && !value.includes('color(') && !value.includes('color-mix'))) {
    return value;
  }
  try {
    if (!colorHelperCtx && typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      colorHelperCtx = c.getContext('2d', { willReadFrequently: true });
    }
    if (!colorHelperCtx) return '#ffffff';
    colorHelperCtx.clearRect(0, 0, 1, 1);
    colorHelperCtx.fillStyle = value;
    colorHelperCtx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = colorHelperCtx.getImageData(0, 0, 1, 1).data;
    const alpha = +(a / 255).toFixed(3);
    return alpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`;
  } catch {
    return '#ffffff';
  }
}

/**
 * Sanitizes cloned document stylesheets & element computed styles inside html2canvas's `onclone`
 * so Tailwind v4's `oklch(...)`, `oklab(...)`, and `in oklab` gradients never cause html2canvas to crash.
 */
function sanitizeClonedDocumentForHtml2Canvas(clonedDoc: Document, clonedCard: HTMLElement): void {
  try {
    // 1. Strip `in oklab` / `in oklch` interpolation tokens from cloned <style> tags
    const styleTags = Array.from(clonedDoc.querySelectorAll('style'));
    for (const styleTag of styleTags) {
      if (styleTag.textContent) {
        styleTag.textContent = styleTag.textContent
          .replace(/\s+in\s+oklab/gi, '')
          .replace(/\s+in\s+oklch/gi, '');
      }
    }

    // 2. Keep clonedCard at its exact DOM coordinates (do NOT reparent or move it,
    //    otherwise html2canvas's pre-computed bounding box & text range rects desync).
    //    Instead, sanitize any oklch/oklab computed colors in-place on ancestors & descendants.
    const ancestors: HTMLElement[] = [];
    let cur: HTMLElement | null = clonedCard.parentElement;
    while (cur) {
      ancestors.push(cur);
      cur = cur.parentElement;
    }

    const win = clonedDoc.defaultView || window;
    const nodes = [
      clonedDoc.documentElement,
      clonedDoc.body,
      ...ancestors,
      clonedCard,
      ...Array.from(clonedCard.querySelectorAll<HTMLElement>('*')),
    ];
    const colorProps: Array<keyof CSSStyleDeclaration> = [
      'color',
      'backgroundColor',
      'borderTopColor',
      'borderRightColor',
      'borderBottomColor',
      'borderLeftColor',
      'outlineColor',
      'textDecorationColor',
    ];

    for (const node of nodes) {
      const cs = win.getComputedStyle(node);
      for (const prop of colorProps) {
        const val = cs[prop];
        if (typeof val === 'string' && (val.includes('okl') || val.includes('color('))) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (node.style as any)[prop] = normalizeCssColorToRgba(val);
        }
      }
      if (cs.boxShadow && (cs.boxShadow.includes('okl') || cs.boxShadow.includes('color('))) {
        node.style.boxShadow = 'none';
      }
      if (
        cs.backgroundImage &&
        (cs.backgroundImage.includes('okl') || cs.backgroundImage.includes('color('))
      ) {
        node.style.backgroundImage = 'none';
      }
    }
  } catch {
    // Ignore sanitization errors
  }
}

/**
 * Returns bundled html2canvas (or window.html2canvas fallback) so offline APK & PWA builds
 * never require a network connection to generate the PNG.
 */
export async function ensureHtml2CanvasLoaded(): Promise<
  ((element: HTMLElement, options?: Record<string, unknown>) => Promise<HTMLCanvasElement>) | null
> {
  if (typeof html2canvas === 'function') {
    return html2canvas as unknown as (
      element: HTMLElement,
      options?: Record<string, unknown>
    ) => Promise<HTMLCanvasElement>;
  }
  if (typeof window !== 'undefined' && typeof window.html2canvas === 'function') {
    return window.html2canvas;
  }
  return null;
}

/**
 * Converts all <img> elements inside `container` to inline base64 `data:` URLs prior to
 * running html2canvas so Android WebViews and installed PWAs never taint the canvas.
 */
async function inlineAllImagesInContainer(container: HTMLElement): Promise<void> {
  const imgNodes = Array.from(container.querySelectorAll('img'));
  await Promise.all(
    imgNodes.map(async (img) => {
      const currentSrc = img.getAttribute('src') || img.src;
      if (!currentSrc || currentSrc.startsWith('data:')) return;
      try {
        const res = await fetch(img.src);
        if (!res.ok) return;
        const blob = await res.blob();
        const dataUrl = await new Promise<string | null>((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () =>
            resolve(typeof reader.result === 'string' ? reader.result : null);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        });
        if (dataUrl) {
          img.src = dataUrl;
          if (typeof img.decode === 'function') {
            await img.decode().catch(() => {});
          }
        }
      } catch {
        // Ignore individual icon fetch errors
      }
    })
  );
}

function dataUrlToBlob(dataUrl: string): Blob {
  const parts = dataUrl.split(',');
  const mimeMatch = parts[0]?.match(/:(.*?);/);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  const binaryStr = atob(parts[1] || '');
  const len = binaryStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/**
 * Loads the first valid HTMLImageElement from a list of candidate URLs.
 */
async function loadFirstAvailableImage(urls: string[]): Promise<HTMLImageElement | null> {
  for (const url of urls) {
    if (!url) continue;
    const loaded = await new Promise<HTMLImageElement | null>((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });
    if (loaded) return loaded;
  }
  return null;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Draws an HTMLImageElement centered inside `(boxX, boxY, boxW, boxH)` while preserving
 * its natural aspect ratio (`object-fit: contain`), preventing any stretching or squishing.
 */
function drawImageContain(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number
): void {
  const natW = img.naturalWidth || img.width || boxW;
  const natH = img.naturalHeight || img.height || boxH;
  if (natW <= 0 || natH <= 0) return;
  const scale = Math.min(boxW / natW, boxH / natH);
  const drawW = natW * scale;
  const drawH = natH * scale;
  const drawX = boxX + (boxW - drawW) / 2;
  const drawY = boxY + (boxH - drawH) / 2;
  ctx.drawImage(img, drawX, drawY, drawW, drawH);
}

/**
 * Draws a crisp geometric right arrow (`→`) centered vertically at `centerY`
 * between `startX` and `startX + width`.
 */
function drawVectorRightArrow(
  ctx: CanvasRenderingContext2D,
  startX: number,
  centerY: number,
  width: number,
  color = '#F3CA65'
): void {
  const endX = startX + width;
  const headSize = 3.2;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(startX, centerY);
  ctx.lineTo(endX, centerY);
  ctx.moveTo(endX - headSize, centerY - headSize);
  ctx.lineTo(endX, centerY);
  ctx.lineTo(endX - headSize, centerY + headSize);
  ctx.stroke();
  ctx.restore();
}

/**
 * High-Resolution Symmetrical 2D Canvas Renderer (3x Retina Scale = 1380px width).
 * - Symmetrical 3-column equal-width pill grid across every category.
 * - Real Clash of Clans `.webp` icons for Town Hall, Category Headers, and Upgrade Items
 *   with aspect-ratio-preserving `drawImageContain` inside framed icon wells.
 * - Mathematical vertical centering (`ctx.textBaseline = 'middle'`) so player name,
 *   player tag, badges, and level numbers are never clipped or shifted downward.
 * - Strictly renders ONLY UPGRADES (zero mentions of Potions, Magic Snacks, or Time Saved).
 */
async function renderVisualWrappedCanvasWithIcons(params: {
  accountName: string;
  playerTag?: string;
  townHallLevel?: number;
  monthData: MonthUpgradeHistoryData;
}): Promise<HTMLCanvasElement> {
  const { accountName, playerTag, townHallLevel, monthData } = params;
  const SCALE = 3;
  const CARD_W = 460;
  const PAD = 20;
  const INNER_W = CARD_W - PAD * 2; // 420

  // 1. Resolve and preload Town Hall icon
  const thUpgradeInMonth = monthData.buildings.find(
    (b) => String(b.rawId) === '1000001' || b.name.toLowerCase() === 'town hall'
  );
  const effectiveThLevel =
    typeof townHallLevel === 'number' && townHallLevel >= 1
      ? townHallLevel
      : thUpgradeInMonth?.toLevel;
  const thCandidates = effectiveThLevel
    ? [...getTownHallIconSources(effectiveThLevel), './icons/art_1000001.webp']
    : ['/icons/art_1000001.webp', './icons/art_1000001.webp'];
  const thImgPromise = loadFirstAvailableImage(thCandidates);

  // 2. Build category blocks with official Clash of Clans .webp category icons
  const rawCategories: Array<{
    key: string;
    headerIconCandidates: string[];
    title: string;
    countLabel: string;
    pills: Array<{
      id: string;
      fromStr: string;
      toStr: string;
      extraGreenLabel?: string;
      iconCandidates: string[];
    }>;
  }> = [
    {
      key: 'heroes',
      headerIconCandidates: ['/icons/art_28000000.webp', './icons/art_28000000.webp'],
      title: 'HEROES',
      countLabel: String(monthData.heroes.reduce((s, i) => s + (i.count ?? 1), 0)),
      pills: monthData.heroes.map((item) => ({
        id: item.id,
        fromStr: String(item.fromLevel),
        toStr: String(item.toLevel),
        extraGreenLabel: (item.count ?? 1) > 1 ? `x${item.count}` : undefined,
        iconCandidates: resolveUpgradeIconSources({
          rawId: item.rawId,
          upgradeTitle: item.name,
          upgradeLevel: item.fromLevel,
          targetLevel: item.toLevel,
          category: 'builders',
        }),
      })),
    },
    {
      key: 'pethouse',
      headerIconCandidates: ['/icons/art_1000068.webp', './icons/art_1000068.webp'],
      title: 'PET HOUSE',
      countLabel: String(monthData.pethouse.reduce((s, i) => s + (i.count ?? 1), 0)),
      pills: monthData.pethouse.map((item) => ({
        id: item.id,
        fromStr: String(item.fromLevel),
        toStr: String(item.toLevel),
        extraGreenLabel: (item.count ?? 1) > 1 ? `x${item.count}` : undefined,
        iconCandidates: resolveUpgradeIconSources({
          rawId: item.rawId,
          upgradeTitle: item.name,
          upgradeLevel: item.fromLevel,
          targetLevel: item.toLevel,
          category: 'pethouse',
        }),
      })),
    },
    {
      key: 'laboratory',
      headerIconCandidates: ['/icons/art_1000007.webp', './icons/art_1000007.webp'],
      title: 'LABORATORY',
      countLabel: String(monthData.laboratory.reduce((s, i) => s + (i.count ?? 1), 0)),
      pills: monthData.laboratory.map((item) => ({
        id: item.id,
        fromStr: String(item.fromLevel),
        toStr: String(item.toLevel),
        extraGreenLabel: (item.count ?? 1) > 1 ? `x${item.count}` : undefined,
        iconCandidates: resolveUpgradeIconSources({
          rawId: item.rawId,
          upgradeTitle: item.name,
          upgradeLevel: item.fromLevel,
          targetLevel: item.toLevel,
          category: 'laboratory',
        }),
      })),
    },
    {
      key: 'buildings',
      headerIconCandidates: ['/icons/art_1000021.webp', './icons/art_1000021.webp'],
      title: 'DEFENSES & BUILDINGS',
      countLabel: String(monthData.buildings.reduce((s, i) => s + (i.count ?? 1), 0)),
      pills: monthData.buildings.map((item) => ({
        id: item.id,
        fromStr: String(item.fromLevel),
        toStr: String(item.toLevel),
        extraGreenLabel: (item.count ?? 1) > 1 ? `x${item.count}` : undefined,
        iconCandidates: resolveUpgradeIconSources({
          rawId: item.rawId,
          upgradeTitle: item.name,
          upgradeLevel: item.fromLevel,
          targetLevel: item.toLevel,
          category: 'builders',
        }),
      })),
    },
    {
      key: 'walls',
      headerIconCandidates: ['/icons/art_1000010.webp', './icons/art_1000010.webp'],
      title: 'WALLS',
      countLabel: `x${monthData.walls.reduce((s, w) => s + w.upgradedCount, 0)}`,
      pills: monthData.walls.map((w) => ({
        id: w.id,
        fromStr: String(w.fromLevel),
        toStr: String(w.lvl),
        extraGreenLabel: `x${w.upgradedCount}`,
        iconCandidates: [
          ...resolveUpgradeIconSources({
            rawId: '1000010',
            upgradeTitle: 'Wall',
            upgradeLevel: w.fromLevel,
            targetLevel: w.lvl,
            category: 'builders',
          }),
          './icons/art_1000010.webp',
        ],
      })),
    },
  ].filter((c) => c.pills.length > 0);

  const iconMap = new Map<string, HTMLImageElement | null>();
  const catHeaderIconMap = new Map<string, HTMLImageElement | null>();

  await Promise.all([
    ...rawCategories.map(async (cat) => {
      const hImg = await loadFirstAvailableImage(cat.headerIconCandidates);
      catHeaderIconMap.set(cat.key, hImg);
    }),
    ...rawCategories.flatMap((cat) =>
      cat.pills.map(async (pill) => {
        const img = await loadFirstAvailableImage(pill.iconCandidates);
        iconMap.set(pill.id, img);
      })
    ),
  ]);
  const thImg = await thImgPromise;

  // 3. Compute Symmetrical 3-Column Grid Geometry for Every Category
  const CAT_PAD = 12;
  const CAT_HEADER_H = 26;
  const CAT_HEADER_MB = 10;
  const CAT_INNER_W = INNER_W - CAT_PAD * 2; // 396
  const COLS = 3;
  const COL_GAP = 8;
  const ROW_GAP = 8;
  const PILL_W = (CAT_INNER_W - COL_GAP * (COLS - 1)) / COLS; // 126.67px exact equal width
  const PILL_H = 38;

  interface PositionedGridPill {
    id: string;
    x: number;
    y: number;
    w: number;
    fromStr: string;
    toStr: string;
    extraGreenLabel?: string;
  }

  interface MeasuredCategory {
    key: string;
    title: string;
    countLabel: string;
    boxHeight: number;
    pills: PositionedGridPill[];
  }

  const measuredCategories: MeasuredCategory[] = rawCategories.map((cat) => {
    const totalRows = Math.max(1, Math.ceil(cat.pills.length / COLS));
    const positionedPills: PositionedGridPill[] = cat.pills.map((pill, index) => {
      const colIdx = index % COLS;
      const rowIdx = Math.floor(index / COLS);
      return {
        id: pill.id,
        x: colIdx * (PILL_W + COL_GAP),
        y: CAT_PAD + CAT_HEADER_H + CAT_HEADER_MB + rowIdx * (PILL_H + ROW_GAP),
        w: PILL_W,
        fromStr: pill.fromStr,
        toStr: pill.toStr,
        extraGreenLabel: pill.extraGreenLabel,
      };
    });

    const pillsGridH = totalRows * PILL_H + (totalRows - 1) * ROW_GAP;
    const totalBoxH = CAT_PAD + CAT_HEADER_H + CAT_HEADER_MB + pillsGridH + CAT_PAD;

    return {
      key: cat.key,
      title: cat.title,
      countLabel: cat.countLabel,
      boxHeight: totalBoxH,
      pills: positionedPills,
    };
  });

  // Calculate exact auto-height of the card
  const HEADER_H = 68;
  const HERO_BANNER_H = 58;
  const CAT_GAP = 10;
  const categoriesTotalH =
    measuredCategories.length > 0
      ? measuredCategories.reduce((sum, c) => sum + c.boxHeight, 0) +
        (measuredCategories.length - 1) * CAT_GAP
      : 54;
  const FOOTER_H = 28;
  const CARD_H =
    PAD + HEADER_H + 14 + HERO_BANNER_H + 12 + categoriesTotalH + 14 + FOOTER_H + PAD;

  const canvas = document.createElement('canvas');
  canvas.width = CARD_W * SCALE;
  canvas.height = CARD_H * SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  ctx.scale(SCALE, SCALE);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const FONT_SANS = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  const FONT_MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

  // Outer Card Background & Framed Border
  const bgGrad = ctx.createLinearGradient(0, 0, 0, CARD_H);
  bgGrad.addColorStop(0, '#0F1523');
  bgGrad.addColorStop(0.5, '#0B0F19');
  bgGrad.addColorStop(1, '#080B12');
  drawRoundedRectPath(ctx, 1, 1, CARD_W - 2, CARD_H - 2, 24);
  ctx.fillStyle = bgGrad;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(243, 202, 101, 0.42)';
  ctx.stroke();

  // Inner subtle highlight frame for symmetry
  drawRoundedRectPath(ctx, 5, 5, CARD_W - 10, CARD_H - 10, 20);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.04)';
  ctx.stroke();

  // ============================================================================
  // 1. HEADER: Framed Town Hall Emblem + Unclipped Account Name/Tag + Month Pill
  // ============================================================================
  const headerY = PAD;
  const thBoxSize = 56;
  drawRoundedRectPath(ctx, PAD, headerY, thBoxSize, thBoxSize, 14);
  const thBoxGrad = ctx.createLinearGradient(PAD, headerY, PAD, headerY + thBoxSize);
  thBoxGrad.addColorStop(0, '#1B2438');
  thBoxGrad.addColorStop(1, '#111726');
  ctx.fillStyle = thBoxGrad;
  ctx.fill();
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = 'rgba(243, 202, 101, 0.52)';
  ctx.stroke();

  if (thImg) {
    drawImageContain(ctx, thImg, PAD + 5, headerY + 5, thBoxSize - 10, thBoxSize - 10);
  }

  // Month Badge on the right (measured first so we know max available width for accountName)
  ctx.font = `800 10.5px ${FONT_SANS}`;
  const monthText = monthData.monthLabel.toUpperCase();
  const monthW = Math.max(82, Math.ceil(ctx.measureText(monthText).width) + 24);
  const monthH = 30;
  const monthX = CARD_W - PAD - monthW;
  const monthY = headerY + Math.round((thBoxSize - monthH) / 2);

  drawRoundedRectPath(ctx, monthX, monthY, monthW, monthH, 10);
  ctx.fillStyle = '#161E31';
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = 'rgba(243, 202, 101, 0.48)';
  ctx.stroke();

  ctx.save();
  ctx.fillStyle = '#F3CA65';
  ctx.font = `800 10.5px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(monthText, monthX + monthW / 2, monthY + monthH / 2 + 0.5);
  ctx.restore();

  // Middle Header Text Stack (with generous vertical spacing so nothing is ever clipped)
  const textStartX = PAD + thBoxSize + 12;
  const maxTitleW = Math.max(120, monthX - textStartX - 10);

  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  // Eyebrow label
  ctx.fillStyle = '#F3CA65';
  ctx.font = `800 9.5px ${FONT_SANS}`;
  ctx.fillText('CLASH PLANNER · WRAPPED', textStartX, headerY + 9);

  // Player Name (auto-fit font size if long, zero clipping)
  let nameFontSize = 18;
  ctx.font = `900 ${nameFontSize}px ${FONT_SANS}`;
  while (nameFontSize > 13 && ctx.measureText(accountName).width > maxTitleW) {
    nameFontSize -= 1;
    ctx.font = `900 ${nameFontSize}px ${FONT_SANS}`;
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(accountName, textStartX, headerY + 27);

  // Player Tag inside a clean emerald badge pill (never clipped at the bottom)
  if (playerTag) {
    ctx.font = `700 10px ${FONT_MONO}`;
    const tagPadX = 7;
    const tagPillW = Math.ceil(ctx.measureText(playerTag).width) + tagPadX * 2;
    const tagPillH = 17;
    const tagPillY = headerY + 39;

    drawRoundedRectPath(ctx, textStartX, tagPillY, tagPillW, tagPillH, 5);
    ctx.fillStyle = 'rgba(74, 222, 128, 0.12)';
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(74, 222, 128, 0.35)';
    ctx.stroke();

    ctx.fillStyle = '#4ADE80';
    ctx.fillText(playerTag, textStartX + tagPadX, tagPillY + tagPillH / 2 + 0.5);
  }
  ctx.restore();

  // Header bottom divider
  const dividerY = headerY + HEADER_H;
  ctx.beginPath();
  ctx.moveTo(PAD, dividerY);
  ctx.lineTo(CARD_W - PAD, dividerY);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // ============================================================================
  // 2. TOTAL UPGRADES COMPLETED HERO BANNER
  // ============================================================================
  const bannerY = dividerY + 14;
  const bannerGrad = ctx.createLinearGradient(PAD, bannerY, PAD + INNER_W, bannerY);
  bannerGrad.addColorStop(0, '#161F33');
  bannerGrad.addColorStop(1, '#121828');
  drawRoundedRectPath(ctx, PAD, bannerY, INNER_W, HERO_BANNER_H, 16);
  ctx.fillStyle = bannerGrad;
  ctx.fill();
  ctx.strokeStyle = 'rgba(243, 202, 101, 0.42)';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  // Gold vertical accent bar on left of banner
  drawRoundedRectPath(ctx, PAD + 12, bannerY + 13, 3.5, HERO_BANNER_H - 26, 2);
  ctx.fillStyle = '#F3CA65';
  ctx.fill();

  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#94A3B8';
  ctx.font = `800 9.5px ${FONT_SANS}`;
  ctx.fillText('TOTAL UPGRADES COMPLETED', PAD + 24, bannerY + 21);

  ctx.fillStyle = '#F8FAFC';
  ctx.font = `700 12.5px ${FONT_SANS}`;
  ctx.fillText('Monthly Village Progress', PAD + 24, bannerY + 38);
  ctx.restore();

  // Framed Total Count Pill on the right of the banner
  const totalStr = String(monthData.totalUpgrades);
  ctx.font = `900 20px ${FONT_SANS}`;
  const totalBoxW = Math.max(52, Math.ceil(ctx.measureText(totalStr).width) + 24);
  const totalBoxH = 36;
  const totalBoxX = CARD_W - PAD - 12 - totalBoxW;
  const totalBoxY = bannerY + Math.round((HERO_BANNER_H - totalBoxH) / 2);

  drawRoundedRectPath(ctx, totalBoxX, totalBoxY, totalBoxW, totalBoxH, 10);
  ctx.fillStyle = 'rgba(243, 202, 101, 0.14)';
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = 'rgba(243, 202, 101, 0.48)';
  ctx.stroke();

  ctx.save();
  ctx.fillStyle = '#F3CA65';
  ctx.font = `900 20px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(totalStr, totalBoxX + totalBoxW / 2, totalBoxY + totalBoxH / 2 + 0.5);
  ctx.restore();

  // ============================================================================
  // 3. SYMMETRICAL 3-COLUMN CATEGORY CARDS
  // ============================================================================
  let curCatY = bannerY + HERO_BANNER_H + 12;

  if (measuredCategories.length === 0) {
    drawRoundedRectPath(ctx, PAD, curCatY, INNER_W, 54, 16);
    ctx.fillStyle = '#111623';
    ctx.fill();
    ctx.strokeStyle = '#232D42';
    ctx.stroke();

    ctx.save();
    ctx.fillStyle = '#94A3B8';
    ctx.font = `700 12px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `No completed upgrades logged for ${monthData.monthLabel} yet.`,
      CARD_W / 2,
      curCatY + 27
    );
    ctx.restore();
    curCatY += 54;
  } else {
    for (const cat of measuredCategories) {
      drawRoundedRectPath(ctx, PAD, curCatY, INNER_W, cat.boxHeight, 16);
      ctx.fillStyle = '#111623';
      ctx.fill();
      ctx.strokeStyle = '#232D42';
      ctx.lineWidth = 1.1;
      ctx.stroke();

      // Category Header Row (Real CoC .webp icon inside a 22x22 badge + Title + Right Count Pill)
      const catHeaderY = curCatY + CAT_PAD;
      const catHeaderMidY = catHeaderY + CAT_HEADER_H / 2;

      drawRoundedRectPath(ctx, PAD + CAT_PAD, catHeaderY + 2, 22, 22, 6);
      ctx.fillStyle = '#192236';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(243, 202, 101, 0.35)';
      ctx.stroke();

      const catHeaderImg = catHeaderIconMap.get(cat.key);
      if (catHeaderImg) {
        drawImageContain(ctx, catHeaderImg, PAD + CAT_PAD + 3, catHeaderY + 5, 16, 16);
      }

      ctx.save();
      ctx.fillStyle = '#F3CA65';
      ctx.font = `800 10.5px ${FONT_SANS}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(cat.title, PAD + CAT_PAD + 29, catHeaderMidY + 0.5);
      ctx.restore();

      // Category Count Pill on the right
      ctx.font = `800 10.5px ${FONT_SANS}`;
      const cntBadgeW = Math.max(26, Math.ceil(ctx.measureText(cat.countLabel).width) + 14);
      const cntBadgeH = 20;
      const cntBadgeX = CARD_W - PAD - CAT_PAD - cntBadgeW;
      const cntBadgeY = catHeaderY + Math.round((CAT_HEADER_H - cntBadgeH) / 2);

      drawRoundedRectPath(ctx, cntBadgeX, cntBadgeY, cntBadgeW, cntBadgeH, 6);
      ctx.fillStyle = 'rgba(74, 222, 128, 0.14)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(74, 222, 128, 0.36)';
      ctx.stroke();

      ctx.save();
      ctx.fillStyle = '#4ADE80';
      ctx.font = `800 10.5px ${FONT_SANS}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(cat.countLabel, cntBadgeX + cntBadgeW / 2, cntBadgeY + cntBadgeH / 2 + 0.5);
      ctx.restore();

      // Symmetrical 3-Column Pills
      for (const pill of cat.pills) {
        const px = PAD + CAT_PAD + pill.x;
        const py = curCatY + pill.y;
        const pillMidY = py + PILL_H / 2;

        // Pill background & border
        drawRoundedRectPath(ctx, px, py, pill.w, PILL_H, 10);
        ctx.fillStyle = '#171F30';
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
        ctx.lineWidth = 1;
        ctx.stroke();

        // Uniform 28x28 rounded icon well on the left of the pill
        const wellX = px + 5;
        const wellY = py + 5;
        const wellSize = 28;
        drawRoundedRectPath(ctx, wellX, wellY, wellSize, wellSize, 7);
        ctx.fillStyle = '#0E1320';
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
        ctx.lineWidth = 1;
        ctx.stroke();

        const iconImg = iconMap.get(pill.id);
        if (iconImg) {
          drawImageContain(ctx, iconImg, wellX + 2, wellY + 2, wellSize - 4, wellSize - 4);
        }

        // Level transition + optional (xN) centered inside the right area of the pill
        const textAreaX = wellX + wellSize + 4;
        const textAreaW = px + pill.w - 4 - textAreaX;

        const hasMultiCount = Boolean(pill.extraGreenLabel);
        const lvlFontSize = hasMultiCount ? 11.5 : 12.5;
        const arrowW = hasMultiCount ? 9 : 11;
        const arrowGap = hasMultiCount ? 3.5 : 4.5;

        ctx.save();
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';

        ctx.font = `800 ${lvlFontSize}px ${FONT_SANS}`;
        const fromW = ctx.measureText(pill.fromStr).width;
        const toW = ctx.measureText(pill.toStr).width;

        let extraW = 0;
        const extraGap = 4;
        if (pill.extraGreenLabel) {
          ctx.font = `800 10.5px ${FONT_SANS}`;
          extraW = extraGap + ctx.measureText(pill.extraGreenLabel).width;
        }

        const totalGroupW = fromW + arrowGap + arrowW + arrowGap + toW + extraW;
        const startDrawX = textAreaX + Math.max(1, (textAreaW - totalGroupW) / 2);

        // Draw `fromLevel`
        ctx.font = `800 ${lvlFontSize}px ${FONT_SANS}`;
        ctx.fillStyle = '#E2E8F0';
        ctx.fillText(pill.fromStr, startDrawX, pillMidY + 0.5);

        // Draw crisp vector arrow `→`
        const arrowStartX = startDrawX + fromW + arrowGap;
        drawVectorRightArrow(ctx, arrowStartX, pillMidY, arrowW, '#F3CA65');

        // Draw `toLevel`
        const toStartX = arrowStartX + arrowW + arrowGap;
        ctx.font = `900 ${lvlFontSize}px ${FONT_SANS}`;
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(pill.toStr, toStartX, pillMidY + 0.5);

        // Draw `xN` multiplier if > 1
        if (pill.extraGreenLabel) {
          ctx.font = `800 10.5px ${FONT_SANS}`;
          ctx.fillStyle = '#4ADE80';
          ctx.fillText(pill.extraGreenLabel, toStartX + toW + extraGap, pillMidY + 0.5);
        }

        ctx.restore();
      }

      curCatY += cat.boxHeight + CAT_GAP;
    }
    curCatY -= CAT_GAP;
  }

  // ============================================================================
  // 4. SYMMETRICAL FOOTER
  // ============================================================================
  const footerLineY = curCatY + 14;
  ctx.beginPath();
  ctx.moveTo(PAD, footerLineY);
  ctx.lineTo(CARD_W - PAD, footerLineY);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1;
  ctx.stroke();

  const footerTextMidY = footerLineY + 16;
  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.font = `800 9.5px ${FONT_SANS}`;

  ctx.textAlign = 'left';
  ctx.fillStyle = '#8E9AA8';
  ctx.fillText('CLASH PLANNER', PAD, footerTextMidY);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#F3CA65';
  ctx.fillText('VILLAGE UPGRADE ARCHIVE', CARD_W - PAD, footerTextMidY);
  ctx.restore();

  return canvas;
}

/**
 * Triggers direct on-device save:
 * 1) If running inside the installed Android APK (`window.ClashWidgetBridge.saveImageToGallery`),
 *    requests Android storage permission if needed and writes directly to `Pictures/ClashPlanner`.
 * 2) Triggers browser / PWA file download via `<a download>`.
 */
export function saveGeneratedImageToDevice(payload: GeneratedWrappedImagePayload): boolean {
  const { dataUrl, blob, fileName } = payload;

  // 1. Native Android APK Bridge (MediaStore + runtime storage permission)
  if (
    typeof window !== 'undefined' &&
    window.ClashWidgetBridge &&
    typeof window.ClashWidgetBridge.saveImageToGallery === 'function'
  ) {
    try {
      const ok = window.ClashWidgetBridge.saveImageToGallery(dataUrl, fileName);
      if (ok) return true;
    } catch {
      // Fall through to standard download
    }
  }

  // 2. Standard Browser & PWA Download
  let objectUrl: string | null = null;
  try {
    objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    return true;
  } catch {
    try {
      const fallbackLink = document.createElement('a');
      fallbackLink.href = dataUrl;
      fallbackLink.download = fileName;
      document.body.appendChild(fallbackLink);
      fallbackLink.click();
      document.body.removeChild(fallbackLink);
      return true;
    } catch {
      return false;
    }
  } finally {
    if (objectUrl) {
      const urlToRevoke = objectUrl;
      setTimeout(() => URL.revokeObjectURL(urlToRevoke), 6000);
    }
  }
}

export async function triggerClashWrappedImageExport(params: {
  cardElement: HTMLElement | null;
  getCardElement?: () => HTMLElement | null;
  accountName: string;
  playerTag?: string;
  townHallLevel?: number;
  monthData: MonthUpgradeHistoryData;
}): Promise<GeneratedWrappedImagePayload | null> {
  const { cardElement, getCardElement, accountName, playerTag, townHallLevel, monthData } = params;
  let canvas: HTMLCanvasElement | null = null;
  let fallbackCanvas: HTMLCanvasElement | null = null;

  try {
    // Primary Renderer: Direct 3x Retina 2D Canvas Engine (guarantees symmetrical 3-column grid,
    // aspect-ratio-preserved CoC icons, and zero html2canvas text baseline clipping on mobile)
    try {
      canvas = await renderVisualWrappedCanvasWithIcons({
        accountName,
        playerTag,
        townHallLevel,
        monthData,
      });
    } catch {
      canvas = null;
    }

    // Fallback to html2canvas only if direct canvas rendering ever fails
    const resolvedCardElement = getCardElement ? getCardElement() : cardElement;
    if (!canvas && resolvedCardElement) {
      const html2canvasFn = await ensureHtml2CanvasLoaded();
      if (html2canvasFn) {
        try {
          await inlineAllImagesInContainer(resolvedCardElement);
          canvas = await html2canvasFn(resolvedCardElement, {
            backgroundColor: '#0B0E14',
            scale: 3,
            useCORS: true,
            allowTaint: false,
            logging: false,
            onclone: (clonedDoc: Document, clonedEl: HTMLElement) => {
              sanitizeClonedDocumentForHtml2Canvas(clonedDoc, clonedEl);
            },
          });
        } catch {
          canvas = null;
        }
      }
    }

    if (!canvas) {
      return null;
    }

    const safeAccount = (accountName || 'Village').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeMonth = monthData.monthLabel.replace(/\s+/g, '_');
    const fileName = `Clash_Wrapped_${safeAccount}_${safeMonth}.png`;

    let dataUrl = '';
    try {
      dataUrl = canvas.toDataURL('image/png');
    } catch {
      fallbackCanvas = await renderVisualWrappedCanvasWithIcons({
        accountName,
        playerTag,
        townHallLevel,
        monthData,
      });
      dataUrl = fallbackCanvas.toDataURL('image/png');
    }

    const blob = dataUrlToBlob(dataUrl);
    const file = new File([blob], fileName, { type: 'image/png' });

    let savedViaNativeBridge = false;
    if (
      typeof window !== 'undefined' &&
      window.ClashWidgetBridge &&
      typeof window.ClashWidgetBridge.saveImageToGallery === 'function'
    ) {
      try {
        savedViaNativeBridge = Boolean(
          window.ClashWidgetBridge.saveImageToGallery(dataUrl, fileName)
        );
      } catch {
        savedViaNativeBridge = false;
      }
    } else {
      saveGeneratedImageToDevice({
        dataUrl,
        blob,
        file,
        fileName,
        savedViaNativeBridge: false,
      });
    }

    return {
      dataUrl,
      blob,
      file,
      fileName,
      savedViaNativeBridge,
    };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (fallbackCanvas) {
      fallbackCanvas.width = 0;
      fallbackCanvas.height = 0;
    }
  }
}

/**
 * On-Device Image Save & Share Sheet Modal:
 * Gives installed APK & PWA users a synchronous one-tap "Save to Device" button
 * (with Android storage permission handling) and a synchronous "Share / Save to Gallery" button
 * (preserving browser user-gesture activation), plus long-press image saving.
 */
export const WrappedImageSaveModal: React.FC<{
  payload: GeneratedWrappedImagePayload | null;
  onClose: () => void;
}> = ({ payload, onClose }) => {
  const [statusText, setStatusText] = useState<string>('');

  useEffect(() => {
    if (!payload) {
      setStatusText('');
      return;
    }
    if (payload.savedViaNativeBridge) {
      setStatusText('Saved to Gallery: Pictures/ClashPlanner/' + payload.fileName);
    } else {
      setStatusText('Image generated! Tap "Save to Device" or "Share" below.');
    }
  }, [payload]);

  if (!payload) return null;

  const handleDirectSaveTap = () => {
    // Request Android storage permission if running in APK and not yet granted
    if (
      typeof window !== 'undefined' &&
      window.ClashWidgetBridge &&
      typeof window.ClashWidgetBridge.hasStoragePermission === 'function' &&
      !window.ClashWidgetBridge.hasStoragePermission()
    ) {
      window.ClashWidgetBridge.requestStoragePermission?.();
    }

    const ok = saveGeneratedImageToDevice(payload);
    if (ok) {
      setStatusText(
        window.ClashWidgetBridge?.saveImageToGallery
          ? `Saved to Gallery: Pictures/ClashPlanner/${payload.fileName}`
          : `Saved ${payload.fileName} to your device downloads!`
      );
    }
  };

  const handleDirectShareTap = async () => {
    const nav = navigator as Navigator & {
      canShare?: (data?: ShareData) => boolean;
    };
    if (
      typeof nav.share === 'function' &&
      typeof nav.canShare === 'function' &&
      nav.canShare({ files: [payload.file] })
    ) {
      try {
        await nav.share({
          files: [payload.file],
          title: payload.fileName,
        });
        setStatusText('Shared / saved successfully!');
        return;
      } catch {
        // User cancelled share sheet
      }
    } else {
      handleDirectSaveTap();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/85 backdrop-blur-md p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-3xl p-4 bg-[#0D121F] border border-[#F3CA65]/45 shadow-[0_0_50px_rgba(0,0,0,0.95)] space-y-3"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <span className="text-[10px] font-black uppercase tracking-[0.16em] text-[#F3CA65] block">
              ON-DEVICE IMAGE SAVE
            </span>
            <h4 className="text-sm font-extrabold text-white truncate">
              {payload.fileName}
            </h4>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="tactile text-[#8E9AA8] hover:text-white text-xs font-bold px-2.5 py-1 rounded-xl bg-[#161B26] border border-[#2A303C] cursor-pointer"
          >
            ✕
          </button>
        </div>

        {/* Rendered PNG Preview (Also supports Long-Press -> Save Image on mobile) */}
        <div className="rounded-2xl bg-[#080B12] border border-white/10 p-2 max-h-[52dvh] overflow-y-auto flex justify-center">
          <img
            src={payload.dataUrl}
            alt="Clash Wrapped Preview"
            loading="lazy"
            decoding="async"
            className="w-full h-auto rounded-xl object-contain"
          />
        </div>

        {statusText && (
          <p className="text-[11px] font-bold text-[#4ADE80] text-center px-1">
            ✅ {statusText}
          </p>
        )}

        {/* Synchronous User-Gesture Action Buttons for Installed APK & PWA */}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={handleDirectSaveTap}
            className="tactile w-full py-2.5 px-3 rounded-xl text-xs font-extrabold text-[#0B0E14] bg-[#F3CA65] hover:bg-[#f7d67e] cursor-pointer flex items-center justify-center gap-1.5"
          >
            <span>💾 Save to Device</span>
          </button>
          <button
            type="button"
            onClick={() => void handleDirectShareTap()}
            className="tactile w-full py-2.5 px-3 rounded-xl text-xs font-extrabold text-[#F3CA65] bg-[#F3CA65]/15 hover:bg-[#F3CA65]/25 border border-[#F3CA65]/45 cursor-pointer flex items-center justify-center gap-1.5"
          >
            <span>📤 Share / Gallery</span>
          </button>
        </div>
      </div>
    </div>
  );
};

const InlineResolvedIcon: React.FC<{
  rawId?: string | number;
  name: string;
  fromLevel?: number;
  toLevel?: number;
  category: 'builders' | 'laboratory' | 'pethouse';
  className?: string;
}> = ({ rawId, name, fromLevel, toLevel, category, className }) => {
  const sources = resolveUpgradeIconSources({
    rawId,
    upgradeTitle: name,
    upgradeLevel: fromLevel,
    targetLevel: toLevel,
    category,
  });
  const [idx, setIdx] = useState(0);
  const [failed, setFailed] = useState(false);

  const sourcesKey = sources.join('|');
  useEffect(() => {
    setIdx(0);
    setFailed(false);
  }, [sourcesKey]);

  if (failed || !sources[idx]) return null;

  return (
    <img
      src={sources[idx]}
      alt={name}
      loading="lazy"
      decoding="async"
      className={className || 'w-5 h-5 inline object-contain shrink-0'}
      onError={() => {
        if (idx + 1 < sources.length) {
          setIdx((prev) => prev + 1);
        } else {
          setFailed(true);
        }
      }}
    />
  );
};

/**
 * Hidden Compact Infographic Card ("CLASH WRAPPED") — 100% html2canvas-safe layout:
 * - Wrapper hidden with `absolute top-[-9999px] left-[-9999px]` (never `hidden` / `display: none`)
 * - Fixed width `w-[450px] h-auto`
 * - ZERO `grid` or `gap` utilities anywhere inside the card
 * - Uses `flex`, `flex-wrap`, and explicit margins (`mr-2 mb-2`) on all pills so html2canvas never misaligns or overlaps text
 * - CRITICAL RULE: Shows ONLY UPGRADES. Zero mentions of Potions, Magic Snacks, or Time Saved.
 */
export const ClashWrappedInfographicCard = React.forwardRef<
  HTMLDivElement,
  {
    accountName: string;
    playerTag?: string;
    townHallLevel?: number;
    monthData: MonthUpgradeHistoryData;
  }
>(({ accountName, playerTag, townHallLevel, monthData }, ref) => {
  const totalWallUpgrades = monthData.walls.reduce((sum, w) => sum + w.upgradedCount, 0);

  // Infer Town Hall level if not explicitly passed or if upgraded this month
  const thUpgradeInMonth = monthData.buildings.find(
    (b) => String(b.rawId) === '1000001' || b.name.toLowerCase() === 'town hall'
  );
  const effectiveThLevel =
    typeof townHallLevel === 'number' && townHallLevel >= 1
      ? townHallLevel
      : thUpgradeInMonth?.toLevel;

  const categoryBlocks: Array<{
    key: HistoryCategoryKey;
    icon: string;
    title: string;
    categoryType: 'builders' | 'laboratory' | 'pethouse';
    items: StandardUpgradeHistoryItem[];
  }> = [
    {
      key: 'heroes',
      icon: '👑',
      title: 'Heroes',
      categoryType: 'builders',
      items: monthData.heroes,
    },
    {
      key: 'pethouse',
      icon: '🐾',
      title: 'Pet House',
      categoryType: 'pethouse',
      items: monthData.pethouse,
    },
    {
      key: 'laboratory',
      icon: '🧪',
      title: 'Laboratory',
      categoryType: 'laboratory',
      items: monthData.laboratory,
    },
    {
      key: 'buildings',
      icon: '🛡️',
      title: 'Defenses & Buildings',
      categoryType: 'builders',
      items: monthData.buildings,
    },
  ];

  return (
    <div
      aria-hidden="true"
      className="absolute top-[-9999px] left-[-9999px] pointer-events-none select-none"
    >
      {/* Fixed-width w-[450px] h-auto container with ZERO grid/gap for html2canvas alignment */}
      <div
        ref={ref}
        className="w-[450px] h-auto rounded-3xl p-4 bg-[#0B0E14] border border-[rgba(243,202,101,0.38)] text-[#FFFFFF] font-sans relative overflow-hidden"
      >
        {/* 1. Compact Header with Village Town Hall Icon (margin-spaced, no gap) */}
        <div className="flex items-center justify-between border-b border-[rgba(255,255,255,0.1)] pb-3 mb-3">
          <div className="flex items-center min-w-0 mr-3">
            <div className="w-11 h-11 rounded-xl bg-[#161D2E] border border-[rgba(243,202,101,0.42)] p-1 flex items-center justify-center shrink-0 mr-2.5">
              <TownHallAssetImage
                thLevel={effectiveThLevel}
                alt="Town Hall"
                className="w-9 h-9 object-contain"
              />
            </div>
            <div className="min-w-0">
              <p className="text-[9px] font-black tracking-[0.18em] text-[#F3CA65] uppercase leading-tight mb-0.5">
                CLASH PLANNER · WRAPPED
              </p>
              <h2 className="text-base font-black text-[#FFFFFF] tracking-tight truncate leading-snug">
                {accountName}
              </h2>
              {playerTag ? (
                <p className="text-[10px] font-bold font-mono text-[#4ADE80] truncate leading-tight mt-0.5">
                  {playerTag}
                </p>
              ) : null}
            </div>
          </div>

          <div className="px-2.5 py-1 rounded-xl bg-[#181F30] border border-[rgba(243,202,101,0.42)] text-right shrink-0">
            <span className="text-[10px] font-black uppercase tracking-wider text-[#F3CA65] block">
              {monthData.monthLabel}
            </span>
          </div>
        </div>

        {/* 2. Highlighted Total Upgrades Completed Banner (margin-spaced, no gap) */}
        <div className="rounded-2xl px-3.5 py-2.5 bg-[#141A29] border border-[rgba(243,202,101,0.4)] flex items-center justify-between mb-3">
          <div className="mr-3">
            <p className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-[#8E9AA8]">
              Total Upgrades Completed
            </p>
            <p className="text-[11px] font-bold text-[#CBD5E1] mt-0.5">
              Monthly Village Progress
            </p>
          </div>
          <span className="text-2xl font-black text-[#F3CA65] tabular-nums leading-none">
            {monthData.totalUpgrades}
          </span>
        </div>

        {/* 3. Categorized Upgrades — html2canvas-safe Flex-Wrap Pills using mr-2 mb-2 margins */}
        <div>
          {categoryBlocks.map((block) => {
            if (block.items.length === 0) return null;
            return (
              <div
                key={block.key}
                className="rounded-2xl bg-[#121724] border border-[#242D42] p-3 mb-2.5"
              >
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-[#F3CA65] flex items-center">
                    <span className="mr-1.5">{block.icon}</span>
                    <span>{block.title}</span>
                  </span>
                  <span className="text-[10px] font-black text-[#4ADE80] tabular-nums">
                    {block.items.reduce((sum, i) => sum + (i.count ?? 1), 0)}
                  </span>
                </div>

                {/* Flex-Wrap Pill Container using mr-2 mb-2 (NO gap or grid) */}
                <div className="flex flex-wrap -mb-2">
                  {block.items.map((item) => (
                    <div
                      key={item.id}
                      className="inline-flex items-center bg-[rgba(255,255,255,0.10)] border border-[rgba(255,255,255,0.14)] rounded px-2 py-1 mr-2 mb-2"
                    >
                      <InlineResolvedIcon
                        rawId={item.rawId}
                        name={item.name}
                        fromLevel={item.fromLevel}
                        toLevel={item.toLevel}
                        category={block.categoryType}
                        className="w-4 h-4 mr-1.5 object-contain shrink-0"
                      />
                      <span className="text-xs font-bold text-[#FFFFFF] tabular-nums whitespace-nowrap">
                        {item.fromLevel} ➔ {item.toLevel}
                        {(item.count ?? 1) > 1 ? (
                          <span className="text-[#4ADE80] font-extrabold ml-1">
                            (x{item.count})
                          </span>
                        ) : null}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}

          {/* Walls Visual Block — Flex-Wrap Pills using mr-2 mb-2 (NO gap or grid) */}
          {monthData.walls.length > 0 && (
            <div className="rounded-2xl bg-[#121724] border border-[#242D42] p-3 mb-2.5">
              <div className="flex items-center justify-between mb-2">
                <span className="text-[10px] font-extrabold uppercase tracking-wider text-[#F3CA65] flex items-center">
                  <span className="mr-1.5">🧱</span>
                  <span>Walls</span>
                </span>
                <span className="text-[10px] font-black text-[#4ADE80] tabular-nums">
                  x{totalWallUpgrades}
                </span>
              </div>

              <div className="flex flex-wrap -mb-2">
                {monthData.walls.map((wall) => (
                  <div
                    key={wall.id}
                    className="inline-flex items-center bg-[rgba(255,255,255,0.10)] border border-[rgba(255,255,255,0.14)] rounded px-2 py-1 mr-2 mb-2"
                  >
                    <InlineResolvedIcon
                      rawId="1000010"
                      name="Wall"
                      fromLevel={wall.fromLevel}
                      toLevel={wall.lvl}
                      category="builders"
                      className="w-4 h-4 mr-1.5 object-contain shrink-0"
                    />
                    <span className="text-xs font-bold text-[#FFFFFF] tabular-nums whitespace-nowrap">
                      {wall.fromLevel} ➔ {wall.lvl}
                      <span className="text-[#4ADE80] font-extrabold ml-1">
                        (x{wall.upgradedCount})
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {monthData.totalUpgrades === 0 && (
            <div className="rounded-2xl bg-[#121724] border border-[#242D42] p-3.5 mb-2.5 text-center">
              <p className="text-xs font-bold text-[#8E9AA8]">
                No completed upgrades logged for {monthData.monthLabel} yet.
              </p>
            </div>
          )}
        </div>

        {/* Compact Footer */}
        <div className="pt-2 mt-1 border-t border-[rgba(255,255,255,0.1)] flex items-center justify-between text-[9px] font-extrabold uppercase tracking-widest text-[#8E9AA8]">
          <span>CLASH PLANNER</span>
          <span className="text-[#F3CA65]">VILLAGE UPGRADE ARCHIVE</span>
        </div>
      </div>
    </div>
  );
});
ClashWrappedInfographicCard.displayName = 'ClashWrappedInfographicCard';

export const FiveMonthUpgradeHistory: React.FC<FiveMonthUpgradeHistoryProps> = ({
  accountKey,
  accountName,
  playerTag,
  townHallLevel,
  nowTick = Date.now(),
  loadAccountMonthData,
  onBackToSummary,
}) => {
  const monthsList = buildLastFiveMonthsList(nowTick);
  const [selectedMonthKey, setSelectedMonthKey] = useState<string>(monthsList[0].monthKey);

  // Clickable "Time Saved / Used Potions" tab state
  const [isPotionsTabOpen, setIsPotionsTabOpen] = useState<boolean>(false);
  const [isExportingImage, setIsExportingImage] = useState<boolean>(false);
  const [generatedWrappedPayload, setGeneratedWrappedPayload] =
    useState<GeneratedWrappedImagePayload | null>(null);
  const wrappedCardRef = useRef<HTMLDivElement | null>(null);

  // Collapsible Accordion State per category
  const [openAccordions, setOpenAccordions] = useState<Record<HistoryCategoryKey, boolean>>({
    heroes: true,
    pethouse: false,
    laboratory: false,
    buildings: false,
    walls: true,
  });

  const toggleAccordion = (key: HistoryCategoryKey) => {
    setOpenAccordions((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const selectedMonthMeta =
    monthsList.find((m) => m.monthKey === selectedMonthKey) || monthsList[0];

  // Unified Viewer: Reads existing localStorage monthly history for the selected month & account
  const activeMonthData = loadAccountMonthData(
    accountKey,
    selectedMonthMeta.monthKey,
    selectedMonthMeta.monthLabel
  );

  const totalPotionsUsedCount = activeMonthData.potionsBreakdown.reduce(
    (sum, p) => sum + p.usedCount,
    0
  );

  const getCategoryCountLabel = (key: HistoryCategoryKey): string => {
    if (key === 'walls') {
      const upgradedSum = activeMonthData.walls.reduce((sum, w) => sum + w.upgradedCount, 0);
      return upgradedSum > 0 ? `x${upgradedSum}` : '0';
    }
    const categoryTotal = activeMonthData[key].reduce((sum, item) => sum + (item.count ?? 1), 0);
    return String(categoryTotal);
  };

  const handleSaveWrappedImage = async () => {
    if (isExportingImage) return;
    setIsExportingImage(true);
    try {
      const payload = await triggerClashWrappedImageExport({
        cardElement: wrappedCardRef.current,
        getCardElement: () => wrappedCardRef.current,
        accountName,
        playerTag,
        townHallLevel,
        monthData: activeMonthData,
      });
      if (payload) {
        setGeneratedWrappedPayload(payload);
      }
    } finally {
      setIsExportingImage(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Offscreen Infographic Card mounted ONLY during export to free DOM/bitmap RAM when idle */}
      {isExportingImage && (
        <ClashWrappedInfographicCard
          ref={wrappedCardRef}
          accountName={accountName}
          playerTag={playerTag}
          townHallLevel={townHallLevel}
          monthData={activeMonthData}
        />
      )}

      {/* On-Device Save & Share Modal for Installed APK / PWA */}
      {generatedWrappedPayload && (
        <WrappedImageSaveModal
          payload={generatedWrappedPayload}
          onClose={() => setGeneratedWrappedPayload(null)}
        />
      )}

      {/* Top Bar: Back to Monthly Progress Option + Save as Image / Share Button */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {onBackToSummary ? (
          <button
            type="button"
            onClick={onBackToSummary}
            className="tactile inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#161B26] hover:bg-[#1E2534] border border-[#2A303C] text-xs font-extrabold text-[#F3CA65] cursor-pointer"
          >
            <span>←</span>
            <span>Back to Monthly Progress</span>
          </button>
        ) : (
          <div>
            <span className="text-[10px] font-extrabold tracking-[0.16em] text-[#F3CA65] uppercase block">
              5-MONTH ARCHIVE
            </span>
            <h3 className="text-base sm:text-lg font-black text-white tracking-tight leading-snug">
              Upgrade History &amp; Stats
            </h3>
          </div>
        )}

        <div className="flex items-center gap-1.5">
          {activeMonthData.hasData && (
            <button
              type="button"
              onClick={() => void handleSaveWrappedImage()}
              disabled={isExportingImage}
              className="tactile inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#F3CA65]/15 hover:bg-[#F3CA65]/25 border border-[#F3CA65]/45 text-xs font-extrabold text-[#F3CA65] cursor-pointer disabled:opacity-60"
            >
              <span>📸</span>
              <span>{isExportingImage ? 'Saving...' : 'Save as Image'}</span>
            </button>
          )}
          <span className="px-2.5 py-1 rounded-xl bg-[#161B26] border border-[#2A303C] text-[11px] font-extrabold text-[#CBD5E1] truncate max-w-[130px]">
            {accountName}
          </span>
        </div>
      </div>

      {/* 1. Month Selector (Row of 5 Month Chips) */}
      <div className="account-bar-scroll flex items-center gap-1.5 overflow-x-auto pb-1">
        {monthsList.map((month) => {
          const isSelected = month.monthKey === selectedMonthMeta.monthKey;
          return (
            <button
              key={month.monthKey}
              type="button"
              onClick={() => setSelectedMonthKey(month.monthKey)}
              className={`tactile shrink-0 px-3.5 py-2 rounded-xl text-xs font-extrabold transition-all cursor-pointer border ${
                isSelected
                  ? 'bg-[#252D3D] text-[#F3CA65] border-[#F3CA65]/50 shadow-[0_0_12px_rgba(243,202,101,0.15)]'
                  : 'bg-[#121622] text-[#8E9AA8] border-[#232A38] hover:text-white hover:border-[#2E3646]'
              }`}
            >
              {month.monthLabel}
            </button>
          );
        })}
      </div>

      {!activeMonthData.hasData ? (
        <div className="rounded-2xl p-6 bg-[#121622] border border-[#242C3D] text-center space-y-1.5">
          <p className="text-sm font-extrabold text-white">No data for this month</p>
          <p className="text-xs font-medium text-[#8E9AA8]">
            No saved monthly progress found in storage for {accountName} in{' '}
            {activeMonthData.monthLabel}.
          </p>
        </div>
      ) : (
        <>
          {/* 2. Monthly Summary Quick Stats Row + Clickable "Time Saved / Used Potions" Tab */}
          <div className="rounded-2xl bg-[#121622] border border-[#262F42] overflow-hidden transition-all">
            <button
              type="button"
              onClick={() => setIsPotionsTabOpen((prev) => !prev)}
              aria-expanded={isPotionsTabOpen}
              className="tactile w-full px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-[#181E2E] transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-[#8E9AA8]">Total Upgrades:</span>
                <span className="text-sm font-black text-[#F3CA65] tabular-nums">
                  {activeMonthData.totalUpgrades}
                </span>
              </div>
              <span className="text-[#2A3346] font-black select-none">|</span>
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-[#8E9AA8]">Time Saved:</span>
                <span className="text-sm font-black text-[#4ADE80] tabular-nums">
                  {activeMonthData.timeSavedText}
                </span>
                <span className="px-1.5 py-0.5 rounded-md bg-[#4ADE80]/15 border border-[#4ADE80]/35 text-[10px] font-extrabold text-[#4ADE80] flex items-center gap-1">
                  <span>{totalPotionsUsedCount}x</span>
                  <span>{isPotionsTabOpen ? '▴' : '▾'}</span>
                </span>
              </div>
            </button>

            {/* Expanded Potions & Saved Time Breakdown */}
            {isPotionsTabOpen && (
              <div className="px-3.5 pb-3.5 pt-2 border-t border-white/5 space-y-2 bg-[#0D111A]/80">
                <div className="flex items-center justify-between px-1">
                  <span className="text-[10px] font-extrabold tracking-[0.14em] text-[#F3CA65] uppercase">
                    USED POTIONS &amp; TIME SAVED
                  </span>
                  <span className="text-[11px] font-bold text-[#8E9AA8] tabular-nums">
                    Total Used: {totalPotionsUsedCount}
                  </span>
                </div>

                {activeMonthData.potionsBreakdown.map((potion) => (
                  <div
                    key={potion.key}
                    className="rounded-xl bg-[#181E2C] border border-[#263044] px-3 py-2.5 flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-9 h-9 rounded-xl bg-[#1E2534] border border-[#2D364A] p-1 flex items-center justify-center shrink-0">
                        <img
                          src={potion.iconSrc}
                          alt={potion.name}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-contain"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).style.display = 'none';
                          }}
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs sm:text-[13px] font-bold text-white truncate">
                            {potion.name}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded-md text-[10px] font-extrabold border tabular-nums ${potion.badgeColorClass}`}
                          >
                            x{potion.usedCount}
                          </span>
                        </div>
                        <p className="text-[11px] font-semibold text-[#8E9AA8] mt-0.5">
                          Time Saved:{' '}
                          <span className={`font-bold tabular-nums ${potion.accentTextClass}`}>
                            {potion.timeSavedText}
                          </span>
                        </p>
                      </div>
                    </div>

                    <span
                      className={`px-2 py-1 rounded-lg text-xs font-extrabold border tabular-nums shrink-0 ${potion.badgeColorClass}`}
                    >
                      {potion.usedCount} used
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 3. Collapsible Accordion Categories */}
          <div className="space-y-2.5">
            {ACCORDION_CATEGORIES.map((cat) => {
              const isOpen = openAccordions[cat.key];
              const countLabel = getCategoryCountLabel(cat.key);

              return (
                <div
                  key={cat.key}
                  className="rounded-2xl bg-[#121622]/90 border border-[#242C3D] overflow-hidden transition-all"
                >
                  {/* Accordion Folder Header */}
                  <button
                    type="button"
                    onClick={() => toggleAccordion(cat.key)}
                    aria-expanded={isOpen}
                    className="tactile w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#181E2E] transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="text-base shrink-0" aria-hidden="true">
                        {cat.icon}
                      </span>
                      <span className="text-sm font-extrabold text-white truncate">
                        {cat.title}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`px-2 py-0.5 rounded-lg text-[11px] font-extrabold border tabular-nums ${cat.badgeColorClass}`}
                      >
                        {countLabel}
                      </span>
                      <span className="text-xs font-bold text-[#8E9AA8] w-4 text-center">
                        {isOpen ? '▴' : '▾'}
                      </span>
                    </div>
                  </button>

                  {/* Accordion Body: Standard Line Items or Wall Diff Line Items */}
                  {isOpen && (
                    <div className="px-3.5 pb-3.5 pt-1 border-t border-white/5 space-y-2">
                      {cat.key === 'walls' ? (
                        activeMonthData.walls.length > 0 ? (
                          activeMonthData.walls.map((wall) => (
                            <div
                              key={wall.id}
                              className="rounded-xl bg-[#181E2C] border border-[#263044] px-3 py-2.5 flex items-center justify-between gap-2 text-xs sm:text-[13px]"
                            >
                              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                <InlineResolvedIcon
                                  rawId="1000010"
                                  name="Wall"
                                  fromLevel={wall.fromLevel}
                                  toLevel={wall.lvl}
                                  category="builders"
                                  className="w-4 h-4 inline object-contain shrink-0"
                                />
                                <span className="font-bold text-white">Wall:</span>
                                <span className="font-extrabold text-[#F3CA65]">
                                  Lvl {wall.fromLevel} ➔ {wall.lvl}
                                </span>
                                <span className="font-bold text-[#4ADE80]">
                                  (x{wall.upgradedCount} upgraded)
                                </span>
                              </div>
                            </div>
                          ))
                        ) : (
                          <p className="text-xs font-medium text-[#8E9AA8] py-1.5 px-1">
                            No wall upgrades logged this month.
                          </p>
                        )
                      ) : activeMonthData[cat.key].length > 0 ? (
                        activeMonthData[cat.key].map((item) => (
                          <div
                            key={item.id}
                            className="rounded-xl bg-[#181E2C] border border-[#263044] px-3 py-2.5 flex items-center justify-between gap-2 text-xs sm:text-[13px]"
                          >
                            <div className="flex items-center gap-2 min-w-0 flex-wrap">
                              <InlineResolvedIcon
                                rawId={item.rawId}
                                name={item.name}
                                fromLevel={item.fromLevel}
                                toLevel={item.toLevel}
                                category={cat.categoryType}
                              />
                              <span className="font-bold text-white truncate">
                                {item.name}:
                              </span>
                              <span className="font-extrabold text-[#F3CA65]">
                                Lvl {item.fromLevel} ➔ {item.toLevel}
                              </span>
                              {(item.count ?? 1) > 1 && (
                                <span className="font-bold text-[#4ADE80]">
                                  (x{item.count})
                                </span>
                              )}
                            </div>
                            <span className="text-[11px] font-bold text-[#8E9AA8] shrink-0">
                              ({item.completedDate})
                            </span>
                          </div>
                        ))
                      ) : (
                        <p className="text-xs font-medium text-[#8E9AA8] py-1.5 px-1">
                          No {cat.title.toLowerCase()} upgrades logged this month.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};

export default FiveMonthUpgradeHistory;
