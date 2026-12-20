export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function formatPercent(part, whole) {
  return formatNumber((part / whole) * 100, 1) + "%";
}
