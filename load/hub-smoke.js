// Light load test of the live hub (RT-0318, M2). Run: pnpm load:smoke (k6 in Docker, nothing installed on the iMac).
// It only reads public paths: the SPA shell from static assets, the health check, and an unauthenticated API call
// that goes through the Worker's session lookup and answers 401. No account, no writes, no D1 rows created.
// Optional: RT_COOKIE='rt_session=...' adds the signed-in request list (use a capture/test session, never a person's).
import http from 'k6/http';
import { check } from 'k6';

// RT_HUB is the hub origin, e.g. RT_HUB=https://rt.example.com pnpm load:smoke (docs/DEPLOY-CONFIG.md).
const HUB = (__ENV.RT_HUB || '').replace(/\/+$/, '');
if (!HUB) throw new Error('RT_HUB is not set: the hub origin, e.g. RT_HUB=https://rt.example.com');
const COOKIE = __ENV.RT_COOKIE || '';

export const options = {
  scenarios: {
    steady: { executor: 'constant-arrival-rate', rate: 20, timeUnit: '1s', duration: '60s', preAllocatedVUs: 20, maxVUs: 60 },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{kind:static}': ['p(95)<400'],
    'http_req_duration{kind:worker}': ['p(95)<600'],
    'http_req_duration{kind:api}': ['p(95)<800'],
  },
};

export default function () {
  const shell = http.get(`${HUB}/`, { tags: { kind: 'static' } });
  check(shell, { 'shell 200': (r) => r.status === 200 });
  const health = http.get(`${HUB}/healthz`, { tags: { kind: 'worker' } });
  check(health, { 'healthz 200': (r) => r.status === 200 });
  const me = http.get(`${HUB}/api/me`, { tags: { kind: 'worker' }, responseCallback: http.expectedStatuses(200, 401) });
  check(me, { 'me answers': (r) => r.status === 401 || r.status === 200 });
  if (COOKIE) {
    const list = http.get(`${HUB}/api/requests`, { tags: { kind: 'api' }, headers: { Cookie: COOKIE } });
    check(list, { 'list 200': (r) => r.status === 200 });
  }
}
