/**
 * Failures the Cloudflare runtime reports for a reason that passes (RT-1210), told apart from real errors.
 *
 * - `export_busy`: D1 refuses every statement while an export of the database runs ("A running export will block other
 *   database requests", D1 known limitations). The statement never ran, so any statement may be sent again.
 * - `connection_lost`: the errors Cloudflare lists as retryable (d1/best-practices/retry-queries), also what a Durable
 *   Object stream ends with when the object restarts. The work may or may not have run: only a read may be sent again.
 */
export type RuntimeFailure = 'export_busy' | 'connection_lost';

const EXPORT_BUSY = /long-running export/i;
const CONNECTION_LOST = /Network connection lost|storage caused object to be reset|reset because its code was updated/i;

function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // D1 puts the bare reason in `cause` and prefixes the message with "D1_ERROR: ".
  return error.cause instanceof Error ? `${error.message} ${error.cause.message}` : error.message;
}

export function runtimeFailure(error: unknown): RuntimeFailure | null {
  const message = messageOf(error);
  if (EXPORT_BUSY.test(message)) return 'export_busy';
  if (CONNECTION_LOST.test(message)) return 'connection_lost';
  return null;
}
