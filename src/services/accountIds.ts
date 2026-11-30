/**
 * The ids and names of the owner's Claude accounts. A leaf module (it imports nothing): modules that sit on an import
 * cycle with accountLanes read these at load time, and must get them whatever module loads first.
 */

/** Every account the hub knows, in configuration order; its env names carry no suffix for '1' and `_<id>` otherwise. */
export const ACCOUNT_IDS = ['1', '2', '3', '4'] as const;
export type AccountId = (typeof ACCOUNT_IDS)[number];
export type AccountName = `account-${AccountId}`;
export const accountName = (id: AccountId): AccountName => `account-${id}`;
export const accountIdOf = (name: AccountName): AccountId => name.slice('account-'.length) as AccountId;
export const isAccountId = (value: unknown): value is AccountId =>
  typeof value === 'string' && (ACCOUNT_IDS as readonly string[]).includes(value);
