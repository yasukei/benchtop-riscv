export function formatHex(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

export function formatAttemptSeconds(attempt: bigint, rate: bigint): string {
  const whole = attempt / rate;
  const fraction = ((attempt % rate) * 100_000_000n) / rate;
  return `${whole}.${fraction.toString().padStart(8, "0")} s`;
}
