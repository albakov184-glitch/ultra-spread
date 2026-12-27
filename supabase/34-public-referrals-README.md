# Public referrals (P2Pro)

Apply `34-public-referrals.sql` before deploying the Telegram bot change. Migration is additive,
idempotent and initializes the program as **disabled**; it does not grant PRO to existing accounts.
Owner: /admin → Реферальная программа or /refadmin. Defaults: 3 days for each new CAPTCHA-verified,
registered Telegram account; 10% of actual paid subscription base price (RUB/Stars tracked separately,
Stars round down). Confirmation required for activation and recording payouts. New invitations
snapshot both reward terms; existing attributed invitations keep their terms. Disabling blocks new
invites only. No automatic money transfer, manual payouts are recorded after completion.

User: /ref or «Пригласить друзей» in the /start menu while enabled. Existing account required for
a link. Click-through is the first bot start only; self, registered accounts and existing partner
attributions are excluded. Link tokens random; private image CAPTCHA has expiring per-account
challenge, cooldown, hourly limits and hashed answer; not a guarantee against account farms.
Existing partner links remain independent. CAPTCHA and actual account registration are required
before PRO is credited. Existing 10-minute cron reconciles registrations and real payment tables,
idempotently, with a unique payment ledger, 7-day hold and refund/chargeback reconciliation.
Manual payout can never exceed reconciled available balance; no external payment calls.

RLS on all referral tables; only service_role has direct access/RPC execute. Referral users see
only aggregate numbers for their own Telegram account; invitee identities/payment IDs never sent.
Test with `tools/test-referral-db.mjs`, `tools/test-referral-bot.mjs`, and existing regression tests.
