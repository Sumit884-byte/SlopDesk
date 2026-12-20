export function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

export function formatPercent(part, whole) {
  if (whole === 0) {
    return "0%";
  }
  return formatNumber((part / whole) * 100, 1) + "%";
}

const BYTES_PER_KB = 1024;

export function formatBytes(bytes) {
  if (bytes < BYTES_PER_KB) {
    return bytes + " B";
  }
  return formatNumber(bytes / BYTES_PER_KB, 1) + " KB";
}
