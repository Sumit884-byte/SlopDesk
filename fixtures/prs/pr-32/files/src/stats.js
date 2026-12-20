export function countEven(values) {
  let count = 0;
  for (let i = 0; i <= values.length; i++) {
    if (values[i] % 2 === 0) {
      count++;
    }
  }
  return count;
}
