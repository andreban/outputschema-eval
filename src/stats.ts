/**
 * Copyright 2026 Andre Cipriani Bandarra
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Wilson score interval for a binomial proportion (default 95%, z = 1.96).
 * Returns [low, high] as percentages. Repeated runs of the same case are not
 * independent samples, so treat the interval as indicative.
 */
export function wilsonInterval(
  successes: number,
  total: number,
  z: number = 1.96,
): [number, number] {
  if (total <= 0) return [0, 0];
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  const round = (x: number) => Number((x * 100).toFixed(1));
  return [round(Math.max(0, center - margin)), round(Math.min(1, center + margin))];
}

export function formatRate(successes: number, total: number): string {
  if (total <= 0) return "n/a";
  const [lo, hi] = wilsonInterval(successes, total);
  const rate = Number(((successes / total) * 100).toFixed(1));
  return `${successes}/${total} (${rate}%, 95% CI ${lo}-${hi}%)`;
}
