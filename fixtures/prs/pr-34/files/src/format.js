export function formatNumber(value, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new RangeError("value must be a finite number");
  }
  return number.toFixed(digits);
}

export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";
}
