export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  const percent = Math.min((part / whole) * 100, 100);
  return formatNumber(percent, 1) + "%";
}
