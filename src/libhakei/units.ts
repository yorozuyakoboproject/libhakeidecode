function scaledLabel(value: number, unit: string): string {
  if (!Number.isFinite(value)) return '—';
  const prefixes = ['', 'k', 'M', 'G', 'T', 'P', 'E'];
  let index = 0;
  while (index < prefixes.length - 1 && Number((Math.abs(value) / 1000 ** index).toFixed(3)) >= 1000) index++;
  return `${(value / 1000 ** index).toLocaleString(undefined, { maximumFractionDigits: 3, useGrouping: false })} ${prefixes[index]}${unit}`.trimEnd();
}
export function formatRate(value: number, unit: 'S/s' | 'Hz' = 'S/s'): string {
  return scaledLabel(value, unit);
}
export function formatSampleCount(value: number | bigint): string {
  return scaledLabel(Number(value), '');
}
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—';
  const sign = seconds < 0 ? '-' : '';
  const abs = Math.abs(seconds);
  if (abs === 0) return '0 s';
  if (abs >= 59.9995) {
    const totalMs = Math.round(abs * 1000);
    const totalSec = Math.floor(totalMs / 1000);
    const remMs = totalMs % 1000;
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const secs = (totalSec % 60) + remMs / 1000;
    const parts: string[] = [];
    if (days) parts.push(`${days}d`);
    if (hours || (days && (minutes || secs))) parts.push(`${hours}h`);
    if (minutes || ((days || hours) && secs)) parts.push(`${minutes}m`);
    if (secs || !parts.length) {
      const secText = secs.toLocaleString(undefined, { maximumFractionDigits: 3, useGrouping: false });
      parts.push(`${secText}s`);
    }
    return sign + parts.join(' ');
  }
  const units = [
    [1, 's'],
    [1e-3, 'ms'],
    [1e-6, 'µs'],
    [1e-9, 'ns'],
  ] as const;
  const [scale, unit] = units.find(([factor]) => abs >= factor) ?? units[3];
  return `${sign}${(abs / scale).toLocaleString(undefined, { maximumFractionDigits: 3, useGrouping: false })} ${unit}`;
}
