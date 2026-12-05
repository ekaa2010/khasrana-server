# v28 candidate (not deployed)

- Serialize queue delivery per match/user key; respect retry timing, validate the RPC acknowledgement body, and bound network waits.
- Tests use mocked Supabase; no production records created by the regression tests.
- `migrations/v28-records-friendships-hardening.sql` restricts all three ranked RPCs to the service role and limits friendship writes to the actual sender/recipient. It is intentionally unapplied. Review and run against staging first. Verify service-role access and effective ACLs; the migration has transactional assertions. The historical migrations and policies snapshot describe their respective earlier states: apply this migration LAST if rebuilding.
- Verify real sign-in, friend request/accept/remove, online match recording, and health endpoint before approving deployment.
