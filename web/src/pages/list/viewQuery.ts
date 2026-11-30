/** The request list's filter set as a query string, the form a saved view is stored in (RT-0366 L3). */
export interface ListView { kpi: string; org: string; project: string; type: string; tenant: string; q: string; group: boolean }

export function viewToQuery(view: ListView): string {
  const params = new URLSearchParams();
  for (const key of ['kpi', 'org', 'project', 'type', 'tenant', 'q'] as const) if (view[key]) params.set(key, view[key]);
  params.set('group', view.group ? '1' : '0');
  return params.toString();
}

export function queryToView(query: string): ListView {
  const params = new URLSearchParams(query);
  const text = (key: string): string => params.get(key) ?? '';
  return {
    kpi: text('kpi') || 'open', org: text('org'), project: text('project'), type: text('type'), tenant: text('tenant'),
    q: text('q'), group: params.get('group') !== '0',
  };
}
