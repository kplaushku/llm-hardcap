/** Money is a whole number of micro-dollars. A bigint, so the compiler refuses to mix it with a token count. */
export type Micros = bigint;

export function parseUsd(text: string): Micros {
  const match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match)
    throw new Error(
      `"${text}" is not an amount in dollars: write it like 25 or 0.125, with at most six decimals`,
    );
  return BigInt(match[1] + (match[2] ?? '').padEnd(6, '0'));
}

export function formatUsd(micros: Micros): string {
  const digits = micros.toString().padStart(7, '0');
  return `${digits.slice(0, -6)}.${digits.slice(-6)}`;
}
