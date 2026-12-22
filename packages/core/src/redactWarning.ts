/** Next warning to show, or none when the invalid set has not changed. */
export function redactWarningTransition(
  previousKey: string,
  invalid: readonly string[],
): { key: string; message?: string } {
  const key = invalid.join('\n');
  if (key === previousKey || invalid.length === 0) {
    return { key };
  }
  return {
    key,
    message: `Code Context Builder ignored invalid redactPatterns: ${invalid.join(', ')}`,
  };
}
