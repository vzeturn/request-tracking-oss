// Wire shape of the completion forecast (RT-0518); web/src/api.ts mirrors it field for field (web/ may import src/ only
// through @shared). Kept out of src/shared.ts on purpose: that module is guarded by the golden-set gate (RT-0521), and a
// pure-statistics type must not force an AI eval run.
/**
 * Completion forecast of an open request (RT-0518): P10–P90 (linear interpolation) of the remaining cycle time of similar finished requests,
 * from GET /api/requests/:id/forecast. Dates are Vietnam calendar days (YYYY-MM-DD). Pure statistics, no model call.
 */
export interface ForecastDto {
  low_date: string; p50_date: string; high_date: string;
  /**
   * Similar finished cycles still longer than the time already spent (the ones the range is drawn from); null for anyone
   * but the owner when the pool spans every project (that count is hub-wide).
   */
  sample_size: number | null;
  /** 'project': same project and type; 'all': every project, of the same type when by_type. */
  basis: 'project' | 'all'; by_type: boolean;
  window_days: number; elapsed_days: number;
  /** The middle of the range lands after the date told to the partner (or their wished date when none was told). */
  late: boolean; late_reason: string;
  target_date: string | null; target_kind: 'told' | 'desired' | null;
}
