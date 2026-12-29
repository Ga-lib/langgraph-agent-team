/** Checks that need no model. */

/** Numbers of two or more digits in a finding that its source text does not contain. */
export function unknownNumbers(finding: string, source: string): string[] {
  const numbers = (value: string) => (value.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/\d+(?:\.\d+)?/g) ?? []);
  const known = new Set(numbers(source));
  return [...new Set(numbers(finding))].filter((n) => n.length > 1 && !known.has(n));
}
