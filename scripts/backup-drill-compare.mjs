// Snapshot comparison shared by the SQL Server and Postgres adapters of the weekly restore drill (RT-1169).
// A snapshot is {tables: {name: exact row count}, digest: hash of the schema shape}. The restore is taken from a backup
// made between the two live snapshots, so each restored count must lie between the counts taken before and after it.

/**
 * @param {{tables: Record<string, number>, digest: string}} before live snapshot taken before the backup
 * @param {{tables: Record<string, number>, digest: string}} after live snapshot taken after the restore
 * @param {{tables: Record<string, number>, digest: string}} restored snapshot of the restored copy
 * @returns {string[]} problems, empty when the restore matches
 */
export function compareSnapshots(before, after, restored) {
  const problems = [];
  const names = Object.keys(before.tables).sort();
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(restored.tables).sort())) problems.push('table list differs');
  if (before.digest !== restored.digest && after.digest !== restored.digest) problems.push('schema digest differs');
  for (const t of names) {
    const lo = Math.min(before.tables[t], after.tables[t] ?? before.tables[t]);
    const hi = Math.max(before.tables[t], after.tables[t] ?? before.tables[t]);
    const r = restored.tables[t];
    if (r === undefined || r < lo || r > hi) problems.push('rows of ' + t + ': restored ' + r + ' not in [' + lo + ', ' + hi + ']');
  }
  return problems;
}
