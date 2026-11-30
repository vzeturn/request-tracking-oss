import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '../../api';
import { classifyTenantAnswer, nextRetryDelay } from '../../formRetry';

export interface TenantState {
  available: boolean; loading: boolean; tenants: Array<{ tenant_id: string; name: string }>;
  /** Retries made while the project machine sleeps; `waiting` is true while another try is scheduled. */
  attempt: number; waiting: boolean; gaveUp: boolean;
  /** The list will never come (tool off, no access): no retry, a calm message instead. */
  permanent: boolean; retryNow: () => void;
}

/**
 * The customer list comes from the project's machine; when it cannot be reached the server says `unreachable`.
 * Ask again with backoff until it answers, a permanent reason or hard error comes back, or the form closes.
 */
export function useTenantRetry(projectId: string, enabled: boolean): TenantState {
  const query = useQuery({
    queryKey: ['project-tenants', projectId], queryFn: ({ signal }) => api.projectTenants(projectId, signal), enabled,
    staleTime: 5 * 60_000, retry: false,
  });
  const [attempt, setAttempt] = useState(0);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => { setAttempt(0); setWaiting(false); }, [projectId]);

  const { data, error, isFetching, refetch } = query;
  const outcome = isFetching ? null : classifyTenantAnswer(data, error instanceof ApiError ? error : error ? { status: 0 } : null);
  const delay = enabled && (outcome === 'unavailable') ? nextRetryDelay(attempt, outcome) : null;
  useEffect(() => {
    if (delay === null) { setWaiting(false); return; }
    setWaiting(true);
    const timer = setTimeout(() => { setAttempt((n) => n + 1); void refetch(); }, delay);
    return () => clearTimeout(timer);
  }, [delay, attempt, refetch]);

  const retryNow = useCallback(() => { setAttempt(0); void refetch(); }, [refetch]);
  return {
    available: data?.available ?? false, loading: isFetching, tenants: data?.tenants ?? [],
    attempt, waiting, gaveUp: enabled && outcome === 'unavailable' && delay === null,
    permanent: enabled && (outcome === 'permanent' || outcome === 'fatal'), retryNow,
  };
}
