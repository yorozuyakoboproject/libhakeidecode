import type { Annotation, AnnotationStyle, AnnotationStyleContext, DecoderDefinition } from '../definition.js';
import { descriptor } from './descriptor.js';
import { messages } from './i18n.js';
import { standardUi } from '../standard-component.js';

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

function spiPixelStyle(annotation: Annotation, { darkTheme }: AnnotationStyleContext): AnnotationStyle | undefined {
  if (annotation.classIndex !== 0) return undefined;
  let r: number, g: number, b: number;
  if (typeof annotation.value === 'number' && Number.isSafeInteger(annotation.value) && annotation.value >= 0) {
    r = (annotation.value >>> 16) & 0xff;
    g = (annotation.value >>> 8) & 0xff;
    b = annotation.value & 0xff;
  } else {
    const text = annotation.texts[0]?.trim() ?? '';
    if (!text.startsWith('#') || text.length !== 7) return undefined;
    r = parseHexByte(text, 1);
    g = parseHexByte(text, 3);
    b = parseHexByte(text, 5);
    if (r < 0 || g < 0 || b < 0) return undefined;
  }
  const fill = `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const text = luminance >= 145 ? '#0f172a' : '#f8fafc';
  const border = darkTheme
    ? luminance < 40
      ? 'rgba(248, 250, 252, 0.34)'
      : 'rgba(255, 255, 255, 0.24)'
    : luminance > 215
      ? 'rgba(15, 23, 42, 0.32)'
      : 'rgba(15, 23, 42, 0.22)';
  return { fill, border, text, swatch: fill };
}

export const component = {
  descriptor,
  messages,
  ui: {
    ...standardUi(descriptor),
    annotationStyle: spiPixelStyle,
  },
} satisfies DecoderDefinition;
