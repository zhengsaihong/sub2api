# Account quota alerts on official v0.2.23

Base: Wei-Shaw/sub2api v0.2.23, source 5af9afb588c4b014b3df9db7d4073af1f8ae01b6.
Alert module source: Ranxi 2.21.0, b5990096ae10a0b2481182f2ac45812effacda22.

The administrator's Account operations page is `/admin/account-ops`, beside Accounts in the official navigation. It restores encrypted notification channels, per-account quota rules, independent account rules, alert/recovery history, durable episode deduplication and per-channel delivery retries. The account scheduling toggle is unchanged; no account timer UI is added.

The port reads the existing `account_ops_notifications_v1` setting and `account_ops_*` tables. The four original SQL migrations are included unchanged, so existing deployments retain their migration checksums and histories. Preserve the fixed `TOTP_ENCRYPTION_KEY` when deploying or restoring.

The service scans existing observations every 15 seconds. It does not call models or refresh provider billing endpoints. OAuth samples must be at most 15 minutes old and have an unexpired reset time. Unknown, failed or stale samples cannot confirm recovery; recovery requires two valid observations at least 15 seconds apart. For official Grok billing, weekly and monthly windows use their separate observation timestamps and failure states, so a successful refresh of one window does not refresh the other. Existing provider usage collection must remain active for timely warnings.

The standalone upstream balance probe and New API authorization subsystem from the fork are outside this customization. The balance snapshot data contract is retained for the alert module; no new balance collector is added. All 11 reused production rules are OAuth quota rules. Automatic concurrency tuning, degradation, API-key fallback automation, and token-guard pages are not included.

Validation:

- Frontend type checking, production build, and 59 related Vitest cases.
- Account operations service and handler tests; service race detector.
- PostgreSQL integration cases for concurrent claims, restart deduplication, recovery, retry receipts, atomic settings updates and migration history.
- Server dependency generation and cleanup tests.
- Isolated deployment using a production database snapshot on a Docker internal network. Large unrelated usage/log data is omitted from the test copy. Real notification destinations are not tested by sending messages.

For future upstream updates, rebase the customization, regenerate Wire, rerun these checks, and verify sample field semantics. Build with the repository Dockerfile and keep the official version number plus a distinct build commit and image tag. A rollback to the official image stops this custom alert worker but leaves configuration/history in the database.

## Native image quota isolation (2026-11-20)

Native OpenAI image endpoints can return a generic 429 (`The usage limit has been reached`) and Codex quota headers even when text quota remains available. Mark the actual native upstream request and handle its 429 as `openai:image_generation`, preserving the upstream reset time. This avoids persisting image headers as text quota samples or writing account-wide runtime/database blocks. Responses calls using the image tool retain their existing error classification. The cooldown stores the actual native upstream model separately from its shared scheduling scope. The account status UI displays that model (for example, gpt-image-2 限流) and its reset time.

Regression coverage exercises OAuth and API-key native generation/edit routes, generic errors with exhausted quota headers, preserved cooldown times, no text quota writes or global blocks, and existing image selection/text selection behavior. The live state repair is restricted to accounts 661/723 with timestamp-correlated native image 429 evidence and fresh non-exhausted text quota; it preserves image cooldowns and emits scheduler outbox updates.

## Individual account operations (2026-11-20)

The rules page lists every API Key/OAuth account directly and opens the existing single-account editor. Each row has its own threshold and enable switch. Bulk editing applies only to explicitly selected accounts; it does not create membership groups. The group management routes and UI entry are removed. Account listing and the worker no longer reconcile groups or copy rules to new accounts. Threshold scans and delivery checks use the account's own sample, credentials identity and rule. Storage retains its existing `group_id` column, with `account:<id>` as the per-account monitor key.

For the live cutover, back up the configuration and operations tables with the app stopped. The current configured groups each contain one account. Move those monitor keys to `account:<id>`, preserving criteria, episode IDs, adverse state and delivery history; clear the former group identity so the next observation binds the actual account identity. Remove the obsolete group membership settings. Verify unchanged encrypted channels and all account rules before restarting. This is a one-time data conversion, not runtime group compatibility. Do not reset episodes or emit test notifications.

Validation includes independent thresholds/enable states for former group members, unconfigured accounts remaining visible without inheriting rules, per-account scanning, notification retry and durable recovery integration checks, single-account dialog saves, selection filtering and frontend type checks.
