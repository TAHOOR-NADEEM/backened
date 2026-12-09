# Cipher backend

REST API for **Cipher**, a women's safety Android app disguised as a calculator, and its Admin/NGO web portal.

- Contract: [`docs/api-spec.pdf`](docs/api-spec.pdf) (33 endpoints) plus the 2 app email OTP endpoints and the 2 NGO sign-up email OTP endpoints (`/web/auth/ngo/signup/send-otp`, `/verify-otp`; W2 requires their token). **Out of scope:** B1 `POST /alerts/sos` (triggering an SOS) and C8 `POST /evidence/:id/file` (uploading that SOS's recording). The app only shows alert history (C11/C12), which comes from seeded data.
- Stack: Node.js 26, Express 5 (CommonJS), PostgreSQL 18 via `pg` (raw SQL), zod, jest + supertest.
- Base URL: `http://localhost:5000/api/v1` (Android emulator: `http://10.0.2.2:5000/api/v1`).

---

## Branches

| Branch | Contains |
|---|---|
| `production` (default) | Final, tested code only. Never commit to it directly. |
| `development` | Ongoing work. All changes go here first. |

**Release:** when `development` is final and `npm test` passes, run:
```powershell
git checkout production
git merge --ff-only development
git push
git checkout development
```

---

## 1. Setup on Windows

### Install once
1. **Node.js 26 LTS**: download the Windows installer from <https://nodejs.org>, then check in a new terminal: `node -v`.
2. **PostgreSQL 18**: install with the EDB installer from <https://www.postgresql.org/download/windows/>.
   Keep port **5432** and remember the password you choose for the `postgres` user.
   (`psql` does not need to be on your PATH; the scripts use Node.)

### Project
Open PowerShell in the `backend` folder (where `package.json` is):

```powershell
npm install
Copy-Item .env.example .env
```

Edit `.env`:

| Variable | What to put |
|---|---|
| `DATABASE_URL` / `TEST_DATABASE_URL` | Replace `YOUR_POSTGRES_PASSWORD` with your postgres password (URL-encode `@ : / # ? %`, e.g. `@` → `%40`). |
| `JWT_ACCESS_SECRET` | A long random string: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
| `ADMIN_INVITE_CODE` | Any secret; needed to create admins via the web portal (W3). |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` | The first admin created by `npm run seed` (password: 8+ chars, upper, lower, digit, symbol). |
| `PAYMENT_WEBHOOK_SECRET` | A long random string (only used by the placeholder payments webhook). |

Everything else has working defaults for development (mock payments, emails printed in the terminal).

### Database
```powershell
npm run db:create       # creates cipher_db if missing
npm run migrate         # runs migrations/*.sql in order (each in a transaction)
npm run seed            # demo user + first admin + sample alerts/transactions (safe to run again)
```

### Run
```powershell
npm run dev             # nodemon, restarts on changes
# or: npm start
```

Check <http://localhost:5000/api/v1/health>, which should return `{"success":true,"data":{"status":"ok","dbTime":"..."}}`.

**Phone / emulator:** the server listens on `0.0.0.0:5000`.
- Emulator: `http://10.0.2.2:5000/api/v1`
- Real phone on the same Wi-Fi: `http://<your PC's IPv4 from ipconfig>:5000/api/v1`. Allow Node.js through Windows Firewall when asked.

### Demo accounts
| Who | Login |
|---|---|
| App user | `ayesha@cipher.pk` / `Cipher@123` (verified, Rs. 500 wallet, 2 contacts, 3 sample alerts) |
| Admin (web) | `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` from `.env` |

### Useful scripts
| Command | Does |
|---|---|
| `npm run dev` / `npm start` | Start the API |
| `npm test` | Run all tests (see below) |
| `npm run migrate` / `npm run migrate:test` | Apply pending migrations to `cipher_db` / `cipher_db_test` |
| `npm run seed` | Seed demo data (idempotent) |
| `npm run db:reset` | **Dev only**: wipe `cipher_db`, migrate, seed. Refuses with `NODE_ENV=production` or a non-local DB. `-- --test` resets the test DB. |
| `npm run db:create` / `npm run db:create-test` | Create the databases if missing |
| `npm run email:test -- you@example.com` | Send a sample reset email (checks SMTP settings) |

---

## 2. Tests

```powershell
npm test
```

- Runs jest + supertest against **`cipher_db_test`** (never your dev data). The test database is created and migrated automatically; every test file starts with empty tables.
- Tests never send real email: email is forced to console mode, payments use the mock gateway.
- Uploaded test files go to a temp folder that is deleted after the run.
- `tests/contract.test.js` walks all 35 in-scope endpoints (B1 and C8 are out of scope) and checks every response against the spec shapes (camelCase, nulls present, money as numbers, ISO dates with `Z`, no secrets).

---

## 3. Mock providers and how to switch to real ones

| Area | Now (dev) | Switch with | To go live |
|---|---|---|---|
| **Email** (password reset) | `EMAIL_MODE=console`: printed in the server terminal | `EMAIL_MODE=smtp` + `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` | Already works with SMTP (e.g. Gmail App Password). For production use a domain + service (Brevo/SendGrid) for a real `no-reply@` address. |
| **Payments** (C18) | **Card only for now** (JazzCash/Easypaisa return `400` with `fields.method`; turn them back on in `ENABLED_METHODS`, `src/validators/payments.validators.js`). `PAYMENT_GATEWAY=mock`: card last-4 `0000` → declined; `9999` → gateway outage (502); else success | `PAYMENT_GATEWAY=<name>` | Add `src/services/payments/gateways/<name>.js` (`charge(...) → { status, gatewayRef, failureReason }`), register it in `src/services/payments/index.js`, replace the placeholder `POST /webhooks/payments/:gateway` (`PAYMENT_WEBHOOK_SECRET`) with the gateway's signed callback, implement auto-renew charging (TODO in `src/jobs/subscriptionExpiry.js`) and set `supportsRenewals = true` in the gateway file. |
| **File storage** (evidence) | `STORAGE_DRIVER=local`, files in `UPLOAD_DIR` (default `uploads/`) | `STORAGE_DRIVER=<name>` | Add `src/services/storage/drivers/<name>.js` (S3-compatible: `save`, `open`, `remove`) and register it. |
| **Reset password links** | By account role. **App users:** the HTML page served by this backend at `/reset-password` (`APP_RESET_URL=auto`, the default: links follow this PC's current Wi-Fi IP so they open on the phone). **NGO / admin:** the web portal's page (`WEB_RESET_URL`, default `<WEB_ORIGIN>/reset-password` = `http://localhost:5173/reset-password`). The server prints both at startup. | `APP_RESET_URL`, `WEB_RESET_URL` | Set both to the real https URLs (`auto` is refused in production). The backend page stays for app users unless the app gets its own reset screen. |

Other temporary code, marked `TODO(remove)`: C7 still accepts JSON `{ type, source }` (the app's simulated capture). Remove it when the app uploads multipart.

---

## 4. Postman

Import [`postman/Cipher.postman_collection.json`](postman/Cipher.postman_collection.json).

1. Start the server (`npm run dev`).
2. Run **Auth → A1 Login (demo user)**. It saves `accessToken` and `refreshToken` into collection variables.
3. Every other request now works. C11 saves the newest seeded `alertId` for C12; C7 saves `evidenceId` for C9/C10.
4. Web folder: set `adminPassword` (and `adminInviteCode` for W3) from your `.env`. Postman keeps the `cipher_rt` cookie for W4/W5 automatically.

`baseUrl` = `http://localhost:5000/api/v1` (change to `http://10.0.2.2:5000/api/v1` for the emulator).

---

## 5. Project layout

```
src/app.js, src/server.js   Express app (exported for tests) / listener + daily job
src/config/                 env loading + validation (fails fast)
src/db/                     pg Pool, query(), withTransaction()
src/routes, controllers, services, validators, middleware, utils
src/services/payments|storage   provider abstractions (mock / local drivers)
src/jobs/                   daily subscription expiry (node-cron, not run in tests)
migrations/                 001 = spec section 8 schema, 002 = performance indexes
scripts/                    create-db, migrate, seed, reset-db, send-test-email
tests/                      jest + supertest
CLAUDE.md                   rules and conventions for this project
```

---

## 6. Open questions from the spec (section 9), still pending

| Question | What the backend does until it is decided |
|---|---|
| **Email verification**: should `isVerified` require clicking an email link (`POST /auth/verify-email`)? | `isVerified = false` on register and when the email changes; `true` only for the seeded demo user. No verify endpoint. |
| **NGO approval**: must admins approve NGOs first? | **Decided:** yes, but pending NGOs can log in and see their pending status on a landing page. Approving in the portal (admin screens and APIs) is out of scope for now; the backend team approves with `npm run ngo:status`. |
| **Payment gateways** (JazzCash, Easypaisa, card) need sandbox accounts. | Mock gateway (section 3 above). |
| **Premium benefits** ("Playlist creation, Offline video downloads, Ad-free playback") look copied from another project. | Seeded exactly as in the spec (`subscription_plans`); change with a new migration once confirmed. |
| **Data retention** after account deletion. | No delete-account endpoint in v1; rows cascade on account delete; evidence files would need a cleanup job. |

### Confirmed decisions
- **SOS trigger is out of scope.** B1 `POST /alerts/sos`, C8 `POST /evidence/:id/file`, the SMS provider layer and `POST /webhooks/sms-status` were removed. Alert history (C11/C12) and the Evidence Vault (C6, C7, C9, C10) still work. The schema is unchanged (`sos_alerts`, `alert_recipients`, `evidence`, `sms_deduction`, `awaiting_upload` stay), and `npm run seed` inserts the demo alert history directly.
- **CNIC is optional.** Missing, `null` or `""` is stored as `null`. A real CNIC belongs to one person, so the same CNIC on a second account is rejected with `400 VALIDATION_ERROR` and `fields.cnic` ("This CNIC is already registered"); the spec has no dedicated code. The database `UNIQUE` constraint backs this up.
- **Card payments only for now.** C18 rejects `jazzcash` / `easypaisa` with `400 VALIDATION_ERROR`, `fields.method`. This is a change from the spec, which lists three methods.
- **No free renewals.** Until a real gateway can charge renewals, every subscription expires at `expiresAt`, even with `autoRenew` on. The user then pays 299 again (C17 renew returns `409 SUBSCRIPTION_EXPIRED`). The gateway flag `supportsRenewals` (mock: `false`) controls this.
- **Login rate limit counts failed attempts only** (5 per 15 min per IP + email, for app and web login), so frequent successful logins never lock a user out. Forgot-password counts every request.
- **NGO approval:** a new NGO signs up as `pending_approval`, is logged in straight away and sees "pending" on its landing page. The portal has no admin approval screens for now (admins only get a welcome page); approve with `npm run ngo:status -- <email> approve`. The portal's extra NGO sign-up fields and the optional registration certificate (PDF/JPG/PNG, max 5 MB) are stored (migration 003).

### Backend decisions waiting for confirmation
- Alert recipients are ordered by time-ordered `uuidv7()` ids because `alert_recipients` has no slot column (seeded history and test fixtures insert them in slot order).
- `paymentId` is a plain UUID (the spec example shows `pay_...`).
- **Frontend:** the Payment screen's *Retry* must send a **new** `Idempotency-Key`; the same key returns the first (declined) result.

### Before production
- Run behind HTTPS (the `cipher_rt` cookie is `Secure` only when `NODE_ENV=production`).
- If behind a reverse proxy, set Express `trust proxy` so rate limits use the real client IP.
- Replace the mock providers and the placeholder payments webhook (section 3).
