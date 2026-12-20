import test from "node:test";
import assert from "node:assert/strict";
import { formatNumber, formatPercent, percentOf } from "../src/format.js";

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

test("percentOf returns the percentage as a number", () => {
  assert.equal(percentOf(1, 3), 33.3);
  assert.equal(percentOf(1, 2), 50);
  assert.equal(percentOf(1, 0), 0);
});
