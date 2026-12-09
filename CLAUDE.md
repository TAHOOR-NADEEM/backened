# Cipher backend — project rules

Backend for **Cipher**, a women's safety Android app (React Native) disguised as a calculator, plus an Admin/NGO web portal.

## Git branches (GitHub: TAHOOR-NADEEM/Cipher_backend, private)
- **`development`**: all ongoing work. Commit here (after `npm test` passes).
- **`production`**: always the final, working code (default branch). **Never commit to it directly.** Update it only when the user says the work is final: run `npm test` on `development`, then fast-forward `production` to it (`git checkout production && git merge --ff-only development && git push`), then switch back to `development`.
- Never commit `.env`, `node_modules/` or `uploads/` (all in `.gitignore`). Check that no secret from `.env` is in a staged file before every push.
- Commit or push only when the user asks.

## The contract
- **The API spec is `docs/api-spec.pdf`. It is the source of truth.** `docs/email-otp-handoff.pdf` (Dec 2026) extends it: email OTP before sign-up (2 new endpoints, A3 change, new error codes, migration 004); the app is built against it too. The frontend is already built against it, so every path, field name, status code and `error.code` must match it exactly.
- **Never change the API contract** (paths, request/response fields, status codes, error codes) without asking the user first. If the spec looks wrong or ambiguous, ask; don't "fix" it silently.
- The PDF can be read as text with `pdftotext -layout docs/api-spec.pdf -`. Tables come out scrambled in layout mode, so read them with plain `pdftotext` to keep the cell order.

## Stack (do not swap)
- Node.js 26, JavaScript **CommonJS** (`require`, `'use strict'`), Express 5 (async errors reach the error handler without a wrapper).
- PostgreSQL 18 via `pg`, **raw SQL, no ORM**. DB `cipher_db` (dev) and `cipher_db_test` (tests) on localhost:5432, user `postgres`.
- zod (v4) for validation, dotenv, helmet, cors, cookie-parser, express-rate-limit, morgan, bcryptjs (cost 12).
- The user is on **Windows**: no packages that need native compilation (bcryptjs, not bcrypt).
- Dev: nodemon; tests: jest + supertest.

## Layout
```
src/app.js            express app (exported for tests, no listen)
src/server.js         listen on 0.0.0.0:PORT (emulator uses 10.0.2.2)
src/config/           env loading + zod validation (fails fast)
src/db/               pg Pool, query(), withTransaction(fn)
src/routes/           routers, all mounted under /api/v1 (routes/index.js)
src/controllers/      HTTP layer: read req, call service, send envelope
src/services/         business logic + SQL
src/middleware/       errorHandler (+ notFoundHandler), validate, auth, rate limits
src/validators/       zod schemas mirroring spec section 2 rules
src/utils/            AppError, errorCodes, response helpers, mapper
scripts/create-db.js  npm run db:create / db:create-test (uses pg, no psql)
tests/                jest + supertest
```

## Response envelope (spec section 2) — mandatory
- Success: `{ "success": true, "data": ..., "message"?: "..." }` via `sendSuccess(res, data, { status, message })`.
- Endpoints that return nothing send `"data": null`.
- Failure: `{ "success": false, "error": { "code", "message", "fields"? } }`.
- Never write `res.json` by hand. Throw `new AppError(status, code, message, fields?)` and let the **single central error handler** (`src/middleware/errorHandler.js`) format it.
- zod errors become 400 `VALIDATION_ERROR` with `fields` keyed by the **request field names**. Unknown errors become 500 `INTERNAL_ERROR`, "Something went wrong. Please try again." The real error is logged and never sent to the client.
- `error.message` is shown to end users as-is, so write it for them.

## Error codes (spec section 9) — use exactly these strings
| HTTP | code |
|---|---|
| 400 | `VALIDATION_ERROR`, `RESET_TOKEN_INVALID`, `RESET_TOKEN_EXPIRED`, `INVALID_OTP`, `OTP_NOT_FOUND`, `OTP_INVALID` / `OTP_ATTEMPTS_EXCEEDED` / `OTP_EXPIRED` (NGO sign-up OTP only, portal contract, user-approved) |
| 401 | `INVALID_CREDENTIALS`, `TOKEN_EXPIRED`, `INVALID_TOKEN`, `REFRESH_TOKEN_INVALID`, `REFRESH_TOKEN_EXPIRED`, `REFRESH_TOKEN_REUSED` (and `ACCOUNT_DISABLED` on refresh, section 3) |
| 403 | `ACCOUNT_DISABLED`, `ACCOUNT_PENDING`, `FORBIDDEN`, `INVALID_INVITE_CODE`, `EMAIL_NOT_VERIFIED`, `VERIFICATION_EXPIRED` |
| 404 | `NOT_FOUND` |
| 409 | `EMAIL_TAKEN`, `REGISTRATION_NUMBER_TAKEN`, `NOT_ACTIVE`, `SUBSCRIPTION_EXPIRED`, `AMOUNT_MISMATCH` |
| 410 | `OTP_EXPIRED` |
| 413 | `FILE_TOO_LARGE` |
| 415 | `UNSUPPORTED_TYPE` |
| 422 | `CONTACTS_COUNT`, `NO_EMERGENCY_CONTACTS` |
| 429 | `TOO_MANY_REQUESTS`, `OTP_LOCKED` |
| 500 | `INTERNAL_ERROR` |
| 502 | `GATEWAY_ERROR`, `EMAIL_SEND_FAILED` |

Constants live in `src/utils/errorCodes.js`. Do not invent new codes.
- The auth middleware must return `TOKEN_EXPIRED` (not `INVALID_TOKEN`) when the JWT signature is valid but `exp` has passed. Only `TOKEN_EXPIRED` makes the app refresh.

## Auth building blocks (already implemented, reuse them)
- `src/services/token.service.js`: `signAccessToken`, `verifyAccessToken`, `createRefreshToken`, `issueTokens(db, account, { client: 'mobile'|'web', userAgent, ip })`, `requestMeta(req)`, `sha256Hex`. The JWT library is `jsonwebtoken` (HS256, 900 s). Refresh tokens are 64 random bytes as hex, and only the SHA-256 hash is stored.
- `src/middleware/requireAuth.js`: `requireAuth([ROLES.USER])` for app routes, `requireAuth([ROLES.NGO, ROLES.ADMIN])` for web routes. It sets `req.auth = { accountId, role, jti }`.
- `src/middleware/rateLimit.js`: `createIpEmailLimiter()` (5 per 15 min per IP + email) for login, forgot-password and web login. Login limiters use `countSuccessful: false`, so only failed attempts count (user decision); forgot-password counts every request because it always answers 200. It is off in tests unless a test calls `setRateLimitInTests(true)`.
- `src/services/session.service.js`: `rotateRefreshToken({ refreshToken, client, userAgent, ip })` (A7/W4), `revokeByToken` (A8/W5), `revokeAllForAccount` (A6 password reset). For web, pass `client: 'web'` and the cipher_rt cookie value. Revocations made on a failed refresh are committed: the transaction returns an outcome and the error is thrown after COMMIT.
- `src/services/passwordReset.service.js`: A4–A6, shared by app/NGO/admin. Web W-endpoints reuse `requestReset({ email, client: 'web' })`. A repeat A4 within 60 s of a still-usable link creates no token and sends no email (same 200), so double taps do not kill the emailed link (user report Dec 2026); off in tests unless `setResendGapForTests(60)`.
- `src/services/email.service.js`: `sendEmail({ to, subject, text, html? })`. `EMAIL_MODE=console` (prints in the terminal) or `smtp` (nodemailer, `SMTP_*`, `EMAIL_FROM`). **Tests are always forced to console mode** (outbox via `getOutbox()`), so they never send real mail. `verifyEmailTransport()` runs on server start and only logs a warning on failure. Templates live in `src/services/emailTemplates.js` and return `{ subject, text, html }`, with the text as the plain fallback; escape all values. Reset emails are sent without `await`, so response time doesn't reveal which accounts exist. `npm run email:test -- you@example.com` sends a sample.
- `GET /reset-password` (src/routes/resetPage.routes.js + src/public/reset-password/) serves a minimal reset page, now used for APP USERS only. Reset links are chosen by account ROLE (not by client), user decision Dec 2026: `resetPageUrl({ audience })` + `audienceForRole(role)` (`src/utils/resetPageUrl.js`). App users -> `APP_RESET_URL` (default `auto`); NGO / admin -> `WEB_RESET_URL` (default `<WEB_ORIGIN>/reset-password`, the portal's page, per its API_CONTRACT.md). `auto` (dev only, refused in production for either) = `http://<current LAN IPv4>:<PORT>/reset-password`, re-read for every email (Wi-Fi first, VMware/WSL/VPN adapters skipped). Never build the link from the Host header. The JS is a separate file because helmet's CSP blocks inline scripts. morgan redacts `token=` in logged URLs.
- `src/services/user.service.js`: `buildUser(accountId, executor?)` returns the section 4 User. Pass the transaction client when calling it inside `withTransaction`.
- `src/validators/common.js`: section 2 field schemas (trimmed; emails lower-cased; cnic `''` -> `null`). For partial updates use `cnicPatch`: the register `cnic` schema turns a missing value into `null`, which would wipe the field.
- `src/services/emergencyContacts.service.js`: `assertTwoContacts` (422 CONTACTS_COUNT), `listContacts`, `replaceContacts(tx, userId, contacts)`. Replace = lock, delete, re-insert, keeping ids that belong to the user, so swaps never hit the UNIQUE constraints.
- Routes whose token account no longer exists answer 401 `INVALID_TOKEN` (the app logs out).
- Shared builders, reuse them in later endpoints: `buildWallet(userId, executor?)` (wallet.service; balance + 50 newest transactions), `buildEvidenceForAlert` / `toEvidence` (evidence.service; EvidenceItem, `createdAt` = `captured_at`, `encrypted` always true), `buildAlert` / `hydrateAlerts` / `toAlert` (alerts.service; SosAlert, recipients + evidence id loaded in 2 queries).
- **Out of scope (user decision, Dec 2026): B1 `POST /alerts/sos` and C8 `POST /evidence/:id/file` are removed**, together with `src/services/sms/`, `POST /webhooks/sms-status` and `SMS_PROVIDER` / `SMS_WEBHOOK_SECRET` / `SMS_COST_PER_CONTACT`. The app only SHOWS alert history (C11/C12) from seeded data. The schema is unchanged (`sos_alerts`, `alert_recipients`, `evidence`, `sms_deduction`, `awaiting_upload` all stay; never drop them). `alert_recipients` ids are `uuidv7()` (PG18), so `ORDER BY id` = slot order; insert recipients one by one in slot order. Tests create alerts with the `insertAlert(userId, opts)` fixture (`tests/helpers/fixtures.js`, direct SQL), never through an endpoint. `scripts/seed.js` inserts the demo history directly.
- Evidence files: `src/services/storage` (`save(key, tempFilePath)`, `open(key)` -> `{ stream, size }|null`, `remove(key)`). Driver selected by `STORAGE_DRIVER` (`local` -> `UPLOAD_DIR`, default `uploads/<user_id>/<evidence_id>.bin`). Tests use an OS temp dir that `tests/globalTeardown.js` deletes. Bytes are stored as-is and never decrypted.
- Uploads: `src/middleware/upload.js`. multer writes to `<UPLOAD_DIR>/tmp` with the 50 MB cap; `checkEvidenceFile(file, type)` then enforces photo 25 MB (413), a matching content type (415; `application/octet-stream` is always OK) and a non-empty file. Leftover temp files are deleted when the response ends. Multer/busboy errors become AppErrors (envelope).
- C7 still accepts JSON `{ type, source }` (metadata-only row, size 0, no file). TODO: remove it once the app uploads multipart (marked `TODO(remove)` in the validators, service, controller and route).
- Subscription: `subscription.service.js` `buildSubscription(userId, executor?)`. An ended period already *reads* as `expired` before the daily job runs. While the gateway cannot bill renewals (`supportsRenewals` false, as for the mock), auto-renew does NOT keep a subscription alive: it expires at `expiresAt` (`autoRenew` shown false) and the user pays 299 again (user decision). With `supportsRenewals` true, only no-auto-renew periods expire and renewals are TODO. `activatePaidPeriod` adds the days on top of a running period.
- Payments (C18): `payment.service.js`. Gateway selected by `src/services/payments` with `PAYMENT_GATEWAY` (mock: cardLast4 0000 = declined, 9999 = outage -> 502). `finalizePayment(paymentId, result)` is the only place that applies a result (one transaction, only while `pending`); C18 and the payment webhook both use it. Same Idempotency-Key + user = first result (an advisory lock serialises double taps). Subscription payments add a negative `subscription` wallet transaction but do NOT change the balance (paid via the gateway), so the wallet ledger total is not equal to the balance once subscriptions exist. Full card data keys (cardNumber, cvv, ...) are rejected with 400.
- Web portal (W1-W6): `web.routes.js` at `/api/v1/web`, `webAuth.service.js`, `webAccount.service.js` (`buildWebAccount`, `buildWelcome`). The refresh token lives ONLY in the `cipher_rt` cookie (`src/utils/refreshCookie.js`: HttpOnly, SameSite=Strict, Path=/api/v1/web/auth, Max-Age 604800, Secure only in production so http://localhost works). Never put it in a web JSON body. W4 requires `X-Client: cipher-web` (403 otherwise) and clears the cookie on any 401. W1 checks the password before revealing the role or status (user -> 403 "Please use the Cipher mobile app"). W3 compares the invite code in constant time before revealing whether the email is taken. `welcome.lastLoginAt` = start of the previous web refresh-token family (the schema keeps only the latest login). `/web/auth/forgot-password` is an A4 alias with client defaulting to web.
- NGO sign-up (user decisions, deviating from the spec): W2 creates the NGO as `pending_approval` AND logs it in (201 + cookie). W1/W4 do NOT block pending NGOs (`ACCOUNT_PENDING` is no longer returned); the portal shows "pending" from `account.status`. `disabled` = suspended (blocked). Migration 003 stores the portal's extra NGO fields and the optional `registrationCertificate` (multipart, PDF/JPG/PNG checked by magic bytes, max 5 MB, kept in services/storage). `account.organization` carries all of them plus `hasCertificate` and `approvedAt`. The portal is only sign-up, login and a landing page for now (NGO: pending/approved status; admin: welcome). Admin approval screens and APIs are OUT OF SCOPE (user decision); `npm run ngo:status -- <email> approve|pending|suspend` changes an NGO's status.
- `requireAuth` 403 messages: user token on a web route -> "Please use the Cipher mobile app"; ngo/admin on an app route -> "Please use the Cipher web portal".
- Jobs: `src/jobs` (node-cron, Asia/Karachi: subscription expiry 00:15, otp-cleanup 00:30, both also once at startup), started only from server.js, never in tests. `runSubscriptionExpiry(executor)` and `runOtpCleanup(executor)` are exported for tests.
- Jest `testTimeout` is 20 s because many tests hash passwords with bcrypt cost 12.
- Login failures (unknown email, wrong password, non-user role) all return the same `INVALID_CREDENTIALS` message, and a bcrypt compare runs even for unknown emails. `ACCOUNT_DISABLED` is only revealed after the password is correct.
- CNIC is optional (missing/`null`/`""` -> `null`). A duplicate CNIC returns 400 `VALIDATION_ERROR` with `fields.cnic`, because the spec has no code for it (confirmed by the user).
- Email OTP (docs/email-otp-handoff.pdf): `POST /auth/email-otp/send` + `/verify` (`emailOtp.service.js`), and A3 now requires `emailVerificationToken` (`emailVerificationToken.service.js`: `sign`, `check`, `assertUnused`, `consume` in the A3 transaction) and creates accounts with `is_verified = TRUE`. Only the HMAC of the code (`OTP_SECRET`) is stored; the token is a JWT signed with `EMAIL_VERIFY_SECRET` (config refuses equal secrets). Send: 60 s resend gap and 5 per email per 15 minutes from the DB (advisory lock per email), 20 per IP per hour via `emailOtpSendLimiter`; failed send -> row deleted, 502. Verify: outcome returned from the transaction so attempts/deletes are committed; 5 wrong -> `OTP_LOCKED`. A missing/malformed token is never a 400 (zod `.catch`), always 403. Order in A3: contacts 422 -> token 403 -> EMAIL_TAKEN 409. The daily `otp-cleanup` job (00:30) removes stale rows. In tests, `registerBody()` adds a valid token for its email; the contract test calls the two endpoints E1/E2.
- NGO sign-up email OTP (user decision, Dec 2026: these endpoints follow the web portal's own API_CONTRACT.md exactly; the app's E1/E2 keep the handoff's shapes and codes): W2a `POST /web/auth/ngo/signup/send-otp` `{ email }` -> `{ email, expiresIn, resendIn }`; W2b `/verify-otp` `{ email, otp }` -> `{ verificationToken, expiresIn: 1800 }`; errors all 400: `OTP_INVALID` (attempts left, also `fields.otp`), `OTP_EXPIRED` (expired OR no code), `OTP_ATTEMPTS_EXCEEDED` (5th wrong). They reuse `emailOtp.service` with purpose `ngo_signup` (`VERIFY_ERRORS` holds the per-flow errors; no migration). Send limits for both flows: 60 s gap and 5 per email per 15 min (shared), 429 with `Retry-After` (`AppError` option `retryAfter`). Tokens carry a per-flow purpose claim (`sign(email, flow)` / `check(token, email, flow)`), so app and NGO tokens are not interchangeable. W2 requires `emailVerificationToken` (alias `verificationToken`; zod `.catch`, never 400) -> 403 EMAIL_NOT_VERIFIED for missing/unknown/used/other email AND expired (no VERIFICATION_EXPIRED on W2), checked after field validation and before EMAIL_TAKEN / REGISTRATION_NUMBER_TAKEN; consumed inside the W2 transaction, so a failed sign-up keeps it usable; NGOs are created with `is_verified = TRUE`. Tests: `ngoBody()` / `ngoVerificationTokenFor(email)` add a valid token; endpoint tests in `tests/ngoSignupOtp.test.js`. The contract test covers 35 endpoints (WE1/WE2 = W2a/W2b).
- C18 is CARD ONLY for now (user decision, a deliberate deviation from the spec): `ENABLED_METHODS = ['card']` in `payments.validators.js`; jazzcash/easypaisa -> 400 `fields.method`. The rest of the code still supports them, so re-enabling is a one-line change.

## Data conventions
- **camelCase in JSON, snake_case in SQL.** Map at the API layer with `src/utils/mapper.js` (`mapRow`, `mapRows`):
  - NUMERIC money comes back from pg as a string. List it in `money: [...]` so it becomes a Number.
  - Timestamps become ISO 8601 UTC with `Z`. JS Dates convert automatically; timestamp *strings* inside `json_agg` go in `dates: [...]`.
  - Use `omit` for secrets. Never return password or token hashes.
- **Optional values are sent as `null`, never omitted.**
- IDs are UUID strings. Emails are lower-cased and trimmed before saving and comparing.
- Lists: newest first, optional `?limit=50&cursor=<id>`, always include `nextCursor` (id or `null`).
- Always use parameterised queries (`$1, $2`). Never interpolate user input into SQL.

## Transactions
Use `withTransaction(async (client) => { ... })` from `src/db` wherever the spec requires atomicity: at least **A3 register**, **C18 payments**, plus refresh-token rotation and any other multi-table write the spec describes as one step. Every query inside must use `client`, not the pool.

## Database migrations
- Schema lives in `migrations/NNN_description.sql`, applied in order by `scripts/migrate.js`. Each file runs in one transaction and is recorded in `schema_migrations` with a checksum.
- `001_initial_schema.sql` is the spec section 8 SQL, copied verbatim. `004_email_otp.sql` adds the 3 email OTP tables from the handoff. `002_performance_indexes.sql` only adds indexes (alert_recipients/evidence by alert_id, provider_msg_id, refresh/reset tokens by account) after EXPLAIN showed table scans.
- The central error handler also maps framework 4xx errors (body-parser charset/encoding -> 415, undecodable URL params -> 404, other -> 400). A body that is not a JSON object -> 400 "The request body must be a JSON object." with no fake `_` field. `tests/contract.test.js` checks all 35 in-scope endpoints (B1 and C8 are out of scope; WE1/WE2 = NGO sign-up OTP) against the spec shapes; extend it when adding endpoints.
- `postman/Cipher.postman_collection.json` is generated: keep it in sync when endpoints change. **Never edit an applied migration.** Schema changes go in a new numbered file, and only after the user approves them (the schema is part of the contract).
- `npm run migrate` / `migrate:test`, `npm run seed` (idempotent: demo user `ayesha@cipher.pk` / `Cipher@123` + admin from `SEED_ADMIN_*`, plus demo activity: 3 sample alerts and 5 wallet transactions that add up to the 500 balance; skipped if the demo user already has alerts or transactions. The seeded evidence rows say `uploaded` but have no file (`storage_key` null), so C9 must return 404 for a missing file), `npm run db:reset` (dev only, local only; `-- --test` for the test DB).
- Tests: `tests/globalSetup.js` creates and migrates `cipher_db_test`. `tests/setup.js` truncates all data tables before each test file (it keeps `subscription_plans` and `schema_migrations`) and closes the pool after.

## Tests
- Write **jest + supertest tests for every endpoint**: happy path, validation errors (fields), auth errors and each spec'd error code.
- Tests import `src/app.js` (no listen) and run against `cipher_db_test` (jest sets `NODE_ENV=test`, so config picks `TEST_DATABASE_URL`). `tests/globalSetup.js` creates the DB if missing.
- Don't call `pool.end()` in test files; `tests/setup.js` does it.
- `npm test` runs jest in band. Run it before saying a task is done.

## Run
- `npm run dev` (nodemon), `npm start`, `npm test`, `npm run db:create`, `npm run db:create-test`.
- Health check: `GET /api/v1/health`.
