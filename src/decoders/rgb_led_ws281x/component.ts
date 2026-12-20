import type { Annotation, AnnotationStyle, AnnotationStyleContext, DecoderDefinition } from '../definition.js';
import { descriptor } from './descriptor.js';
import { messages } from './i18n.js';
import { standardUi } from '../standard-component.js';

function hexByte(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
}

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function parseHexByte(text: string, offset: number): number {
  const hi = hexDigit(text.charCodeAt(offset));
  const lo = hexDigit(text.charCodeAt(offset + 1));
  return hi < 0 || lo < 0 ? -1 : (hi << 4) | lo;
}

function parseLedColor(annotation: Annotation): { r: number; g: number; b: number; w: number | null } | null {
  if (typeof annotation.value === 'number' && Number.isSafeInteger(annotation.value) && annotation.value >= 0) {
    const raw = annotation.value;
    const hasWhite = raw >= 0x1_0000_0000;
    const rgb = raw % 0x100_0000;
    const r = (rgb >>> 16) & 0xff;
    const g = (rgb >>> 8) & 0xff;
    const b = rgb & 0xff;
    const w = hasWhite ? Math.floor((raw - 0x1_0000_0000) / 0x100_0000) & 0xff : null;
    return { r, g, b, w };
  }
  const text = annotation.texts[0]?.trim() ?? '';
  if (!text.startsWith('#') || (text.length !== 7 && text.length !== 9)) return null;
  const r = parseHexByte(text, 1);
  const g = parseHexByte(text, 3);
  const b = parseHexByte(text, 5);
  const w = text.length === 9 ? parseHexByte(text, 7) : null;
  if (r < 0 || g < 0 || b < 0 || (w !== null && w < 0)) return null;
  return { r, g, b, w };
}

function pixelStyle(annotation: Annotation, { darkTheme }: AnnotationStyleContext): AnnotationStyle | undefined {
  if (annotation.classIndex === 2) {
    const color = parseLedColor(annotation);
    if (!color) return undefined;
    const w = color.w ?? 0;
    const r = Math.min(255, color.r + w);
    const g = Math.min(255, color.g + w);
    const b = Math.min(255, color.b + w);
    const fill = `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const text = luminance >= 145 ? '#0f172a' : '#f8fafc';
    const border = darkTheme
      ? luminance < 40
        ? 'rgba(248, 250, 252, 0.34)'
        : 'rgba(255, 255, 255, 0.24)'
      : luminance > 215
        ? 'rgba(15, 23, 42, 0.32)'
        : 'rgba(15, 23, 42, 0.22)';
    const accentStripe =
      color.w !== null && w > 0 ? `rgba(255, 255, 255, ${(0.35 + (w / 255) * 0.65).toFixed(2)})` : undefined;
    return { fill, border, text, swatch: fill, ...(accentStripe ? { accentStripe } : {}) };
  }
  if (annotation.classIndex === 3) {
    return darkTheme
      ? { fill: '#7f1d1d', border: '#ef4444', text: '#fef2f2' }
      : { fill: '#fecaca', border: '#dc2626', text: '#7f1d1d' };
  }
  if (annotation.classIndex === 4) {
    return darkTheme
      ? { fill: '#14532d', border: '#22c55e', text: '#f0fdf4' }
      : { fill: '#bbf7d0', border: '#16a34a', text: '#14532d' };
  }
  if (annotation.classIndex === 5) {
    return darkTheme
      ? { fill: '#1e3a8a', border: '#3b82f6', text: '#eff6ff' }
      : { fill: '#bfdbfe', border: '#2563eb', text: '#1e3a8a' };
  }
  if (annotation.classIndex === 6) {
    return darkTheme
      ? { fill: '#475569', border: '#cbd5e1', text: '#f8fafc' }
      : { fill: '#e2e8f0', border: '#64748b', text: '#0f172a' };
  }
  return undefined;
}

export const component = {
  descriptor,
  messages,
  ui: {
    ...standardUi(descriptor),
    annotationStyle: pixelStyle,
  },
} satisfies DecoderDefinition;
