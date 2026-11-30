import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Icon } from './Icon';
import { Bi } from '../i18n/Bi';

type Props = { children: ReactNode };
type State = { error: Error | null; reportId: string | null };

/** Sends the crash to the hub log; a report that cannot be sent must never break the fallback itself. */
function report(error: Error, info: ErrorInfo, id: string): void {
  const body = JSON.stringify({
    id, page: window.location.pathname, message: `${error.name}: ${error.message}`,
    stack: error.stack ?? '', component: info.componentStack ?? '',
  });
  void fetch('/api/client-errors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true })
    .catch((sendError: unknown) => console.warn('client error report not sent', sendError));
}

/**
 * Wraps one page: a rendering crash replaces only that page with a short notice and a retry button, the navigation
 * stays usable, and the error is logged on the hub with a reference the person can quote. App keys it on the route,
 * so moving to another page starts clean. (React 19 still needs a class for this.)
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, reportId: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const reportId = crypto.randomUUID().slice(0, 8);
    this.setState({ reportId });
    report(error, info, reportId);
  }

  render(): ReactNode {
    const { error, reportId } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="page narrow-page">
        <div className="banner danger" role="alert">
          <h3><Icon name="info" size={16} /> <Bi k="error.page" /></h3>
          <p><Bi k="error.logged" /></p>
          {reportId && <p className="hint"><Bi k="error.code" /> <code>{reportId}</code></p>}
          <div className="row mt-3">
            <button type="button" className="btn sm" onClick={() => this.setState({ error: null, reportId: null })}><Bi k="btn.retry" /></button>
            <a className="btn ghost sm" href="/"><Bi k="btn.backToList" /></a>
          </div>
        </div>
      </div>
    );
  }
}
