// BYYEARDAY and BYSETPOS both use signed, one-based positions.
export function positionRanks(values: number[], size: number): number[] {
  return [...new Set(values.map(pos => pos > 0 ? pos - 1 : size + pos))]
    .filter(rank => rank >= 0 && rank < size).sort((a, b) => a - b);
}
