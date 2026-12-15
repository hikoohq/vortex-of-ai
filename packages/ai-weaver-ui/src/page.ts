const ROMAN_NUMERALS: ReadonlyArray<[number, string]> = [
  [10, "X"],
  [9, "IX"],
  [5, "V"],
  [4, "IV"],
  [1, "I"],
];

export function roman(value: number): string {
  let rest = Math.max(0, Math.floor(Number(value) || 0));
  let text = "";
  for (const [amount, letters] of ROMAN_NUMERALS) {
    while (rest >= amount) {
      text += letters;
      rest -= amount;
    }
  }
  return text;
}
