export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";
}

export function round(value, digits = 2) {
  const factor = 10 ** digits;
  const scaled = Number(value) * factor;
  return Math.round(scaled) / factor;
}
