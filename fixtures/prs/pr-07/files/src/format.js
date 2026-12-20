export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";
}

export function formatBytes(bytes) {
  if (bytes < 1024) {
    return bytes + " B";
  }
  return formatNumber(bytes / 1024, 1) + " KB";
}
