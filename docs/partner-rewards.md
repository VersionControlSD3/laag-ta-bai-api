# Partner rewards

Ticket #56. Travelers spend XP on discounts at partner stores. This is not in SRS v1.00.

## Flow

1. The store displays a printed QR code that encodes `https://<frontend>/partner/<qrToken>`.
2. The traveler scans it with the app's QR mode (or the phone camera, which opens the app).
3. The app calls `GET /v1/partners/by-qr/<qrToken>` and shows the offers and the traveler's spendable XP.
4. On confirm, the app calls `POST /v1/redemptions`. The API spends the XP and returns a voucher: a 6-character code valid for 15 minutes.
5. The cashier reads the voucher screen and applies the discount.

Endpoints and error codes are in [openapi.yaml](../openapi.yaml) under the `rewards` tag.

## Rules

- **Rank is never lowered.** `profiles.xp` stays the lifetime total. Spending adds to `profiles.xp_spent`, and the spendable balance is `xp - xp_spent`.
- **At the store.** A traveler must be within `max_redeem_distance_meters` (200 m for the demo partners). Set it to `null` to allow redeeming anywhere, for example for a classroom demo.
- **One redemption per offer per traveler per day** (Philippine time).
- **No double spending.** `public.redeem_offer` checks the balance, spends it and records the voucher in one transaction. Each confirm tap sends an `idempotencyKey`, so the client's automatic retries return the first voucher instead of spending again.

## Known limitation

The cashier only looks at the voucher screen, so a screenshot could be shown again until it expires. The 15-minute expiry limits this. Fully preventing it would need a staff-side screen that marks vouchers as used.

## Adding a partner

There's no admin UI yet. For each new partner:

1. Generate a random token: `node -e "console.log(require('crypto').randomBytes(12).toString('base64url'))"`.
2. Add the partner and its offers to `PARTNERS` and `PARTNER_OFFERS` in `src/data/seed.ts` (used by the in-memory store).
3. Insert the same rows in a new migration, as `20261205000000_partner_rewards.sql` does for the demo partners.
4. Print a QR code of `https://<frontend>/partner/<token>`.

Keep tokens out of public places: anyone with a token can redeem as if they had scanned the code (the distance check still applies).

## Demo partners

Both are fictional and marked "(Demo Partner)":

| Partner | QR token | Offers |
|---|---|---|
| Sugbo Kapehan, near Magellan's Cross | `Jh6K3TSQebJOJy5W` | 300 XP: 10% off a drink; 500 XP: ₱50 off a meal |
| Parian Pasalubong, Parian | `SJgWyOxmwbyH641c` | 600 XP: 15% off pasalubong |
