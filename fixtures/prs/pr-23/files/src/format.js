// Formats a number with a fixed number of digits.
export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

// Formats part / whole as a percentage string.
export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";
}
