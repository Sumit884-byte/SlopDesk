export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function formatPercent(part, whole) {
  const ratio = whole === 0 ? 0 : part / whole;
  return formatNumber(ratio * 100, 1) + "%";
}
