/** The owner's setting as stored in prod on 2026-11-29 (RT-1598). */
export const OWNER_THRESHOLDS = JSON.stringify({
  acceptance_device_lines: 'self_accept_with_7d_watch_auto_reopen',
  test_transactions: 'demo_customer_only',
  prod_customer_reads: 'masked_read_only_logged_no_export',
  irreversible_customer_data: 'verified_backup_and_restore_test_max_1000_rows',
  external_messages: 'acme_partner_only',
  vendor_terms: 'click_through_within_spend_cap',
  account_sessions: 'vault_service_and_test_accounts_not_personal_not_sea',
  scope_change: 'accept_if_le_20pct_hours_else_requote_owner',
  spend_cap_vnd_month: 5000000,
  set_by: 'owner',
  set_at: '2026-11-29T07:19:17.864Z',
  until: '2026-12-31T16:59:59Z',
});
