import test from "node:test";
import assert from "node:assert/strict";
import { add, average, divide, isEven, median, multiply, subtract } from "../src/calc.js";

test("add adds two numbers", () => {
  assert.equal(add(2, 3), 5);
});

test("subtract subtracts b from a", () => {
  assert.equal(subtract(5, 3), 2);
});

test("multiply multiplies two numbers", () => {
  assert.equal(multiply(4, 3), 12);
});

test("divide divides a by b", () => {
  assert.equal(divide(10, 2), 5);
});

test("divide throws on zero", () => {
  assert.throws(() => divide(1, 0), /divide by zero/i);
});

test("isEven returns true for even numbers", () => {
  assert.equal(isEven(4), true);
  assert.equal(isEven(-3), false);
});

test("average returns the mean", () => {
  assert.equal(average([1, 2, 3]), 2);
});

test("average returns 0 for an empty list", () => {
  assert.equal(average([]), 0);
});

test("median returns the middle value", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), 0);
});
