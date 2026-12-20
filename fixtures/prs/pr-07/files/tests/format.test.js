import test from "node:test";
import assert from "node:assert/strict";
import { formatBytes, formatNumber, formatPercent } from "../src/format.js";

test("formatNumber keeps two digits by default", () => {
  assert.equal(formatNumber(3.14159), "3.14");
});

test("formatNumber accepts a custom digit count", () => {
  assert.equal(formatNumber(3.14159, 3), "3.142");
});

test("formatPercent returns a percent string", () => {
  assert.equal(formatPercent(1, 3), "33.3%");
});

test("formatPercent returns 0% when whole is zero", () => {
  assert.equal(formatPercent(0, 0), "0%");
});

test("formatBytes formats bytes and kilobytes", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
});
