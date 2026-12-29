export function truncateText(s: string, max = 200): string {
  const points = Array.from(s.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ""));
  if (points.length <= max) return points.join("");
  return max > 0 ? points.slice(0, max - 1).join("") + "…" : "";
}

export function toIsoUtc(value: number | string | Date): string {
  return new Date(value).toISOString();
}
