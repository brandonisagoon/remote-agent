/** Keeps both ends, because a branch name often ends with its issue's ID. */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = Math.floor((max - 1) / 2);
  return `${text.slice(0, max - 1 - end)}…${text.slice(-end)}`;
}
