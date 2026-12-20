export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function formatPercent(part, whole) {
  if (whole === 0) {
    throw new Error("whole must not be zero");
  }
  return formatNumber((part / whole) * 100, 1) + "%";
}
