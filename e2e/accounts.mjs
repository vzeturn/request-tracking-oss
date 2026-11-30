// Test accounts of the Playwright journeys (RT-0318, M3). Tokens are fixed test values for a throw-away local database;
// they open nothing anywhere else.
export const PORT = 8799;
export const BASE_URL = `http://127.0.0.1:${PORT}`;
export const MCP_TOKEN = 'e2e-mcp-token';
export const ACCOUNTS = {
  owner: { email: 'owner@e2e.test', name: 'Chủ dự án', org: 'sr', role: 'owner', token: 'e2e0'.repeat(16) },
  partner: { email: 'an@e2e.test', name: 'An (Acme)', org: 'acme', role: 'partner', token: 'e2e1'.repeat(16) },
};
