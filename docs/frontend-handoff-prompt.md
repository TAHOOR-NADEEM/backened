# Cipher: connect the frontend to the real backend

You are working in the **Cipher frontend** repo: the React Native 0.88 Android app (and later the Admin/NGO web portal, React + Vite). The app was built against `api-spec.pdf` (Cipher Backend API Specification v1) and currently runs on the in-memory mock (`src/api/mockServer.ts`). **The backend is now complete.** Your job is to switch the app to the real backend and adjust the few places where the backend's behaviour is now more specific than the spec.

Rules for this task:
- The spec's paths, field names, status codes and `error.code` values are implemented exactly. Do **not** invent endpoints or fields.
- Where this document says something differs from the spec, this document wins (those are product decisions taken after the spec was written).
- If a response from the real backend does not match what the app expects, report it with the request and the response body. Do not quietly patch around it.
- Keep the mock server working (it stays useful for offline UI work), but update its behaviour where this document changes the rules (payments: card only; subscriptions: no free renewals).

---

## 1. Point the app at the backend

The backend runs on the backend developer's PC (`npm run dev` in the backend repo) and listens on port 5000 on all interfaces.

| Where the app runs | `API_BASE_URL` |
|---|---|
| Android emulator | `http://10.0.2.2:5000/api/v1` (already the default in `src/config.ts`) |
| Real phone on the same Wi-Fi | `http://<backend PC's IPv4 address>:5000/api/v1` (Windows Firewall must allow Node.js) |
| Web portal (Vite dev server) | `http://localhost:5000/api/v1`, served from `http://localhost:5173` (the only origin CORS allows) |

Then in `src/config.ts` set `USE_MOCK_API = false`.

Quick check: `GET {API_BASE_URL}/health` returns `{"success":true,"data":{"status":"ok","dbTime":"..."}}`.

Android: plain `http://` needs cleartext traffic allowed for debug builds (`android:usesCleartextTraffic="true"` or a network security config for `10.0.2.2` and the LAN IP). Release builds will use HTTPS.

### Test data (seeded)
| Account | Login | What it has |
|---|---|---|
| App user | `ayesha@cipher.pk` / `Cipher@123` | Verified, wallet Rs. 500, 2 emergency contacts, all permissions on, 3 past SOS alerts, 5 wallet transactions, subscription `none` |
| Admin (web) | email + password: ask the backend developer | Role `admin` |

Ask the backend developer for the **admin invite code** if you need to test admin sign-up (W3).

---

## 2. Request headers

Every request the app sends:
```
Accept: application/json
Content-Type: application/json        (multipart/form-data for file uploads, set by fetch/FormData)
X-Client: cipher-android               (web portal: cipher-web)
Authorization: Bearer <accessToken>    (every protected route)
```
JSON bodies are limited to 100 KB.

---

## 3. Response envelope

Exactly as spec section 2. Every response, including 404s, rate limits and server errors:
```json
{ "success": true,  "data": { ... } | null, "message": "optional" }
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "Shown to the user", "fields": { "email": "..." } } }
```
- Endpoints with nothing to return send `"data": null` (A8, C10, W5).
- `error.message` is written for end users: show it as-is in the banner.
- `error.fields` is only present when there are field errors. Keys are the request field names. **Nested fields use dot paths**:
  - register: `emergencyContacts.0.phone`, `emergencyContacts.1.relationship`, `permissions.camera`
  - C3: `contacts.0.phone`, `contacts.1.name`
  - payments: the header error key is `Idempotency-Key`
  Map these to the right input (index = position in the array you sent).
- Data formats: IDs are UUID strings, dates are ISO 8601 UTC with `Z`, money is a number, and optional values are always present as `null` (never missing).
- List endpoints (`GET /alerts`, `GET /evidence`) return `nextCursor` (`null` when there is no next page) next to the list, and accept optional `?limit=1..100&cursor=<id>`.

### Error codes the app must handle (spec section 9)
| HTTP | code | Where | App behaviour |
|---|---|---|---|
| 400 | `VALIDATION_ERROR` | any body | show `fields` under inputs, else banner |
| 400 | `RESET_TOKEN_INVALID` / `RESET_TOKEN_EXPIRED` | A5, A6 | "Link expired, request a new one" |
| 401 | `INVALID_CREDENTIALS` | A1, W1 | banner |
| 401 | `TOKEN_EXPIRED` | any Bearer route | **refresh once, then retry** |
| 401 | `INVALID_TOKEN` | any Bearer route | log out → Login |
| 401 | `REFRESH_TOKEN_INVALID` / `_EXPIRED` / `_REUSED` | A7, W4 | log out → Login |
| 401 | `ACCOUNT_DISABLED` | A7, W4 | log out → Login |
| 403 | `ACCOUNT_DISABLED` | A1, W1 | banner, stay on Login |
| 403 | `ACCOUNT_PENDING` | W1 | "Your NGO account is under review" |
| 403 | `FORBIDDEN` | wrong role | banner with `error.message` |
| 403 | `INVALID_INVITE_CODE` | W3 | error under invite code |
| 404 | `NOT_FOUND` | C8, C9, C10, C12, unknown routes | "Not found" state |
| 409 | `EMAIL_TAKEN` | A3, C2, W2, W3 | error under email (`fields.email`) |
| 409 | `REGISTRATION_NUMBER_TAKEN` | W2 | error under registration number |
| 409 | `NOT_ACTIVE` | C16, C17 | banner |
| 409 | `SUBSCRIPTION_EXPIRED` | C17 | go to the Payment screen |
| 409 | `AMOUNT_MISMATCH` | C18 | banner (refresh plan price) |
| 413 | `FILE_TOO_LARGE` | C7, C8, oversized bodies | banner |
| 415 | `UNSUPPORTED_TYPE` | C7, C8 | banner |
| 422 | `CONTACTS_COUNT` | A3, C3 | "Exactly two emergency contacts are required" |
| 422 | `NO_EMERGENCY_CONTACTS` | B1 | ignored (silent SOS) |
| 429 | `TOO_MANY_REQUESTS` | A1, A4, W1 | banner with message |
| 500 | `INTERNAL_ERROR` | any | "Something went wrong. Please try again." |
| 502 | `GATEWAY_ERROR` | C18 | payment failed screen + Retry |

No other codes are ever returned. No response = `NETWORK_ERROR` on the app side, as today.

---

## 4. Authentication (mobile)

- Access token: JWT, 15 minutes (`accessTokenExpiresIn: 900`). Keep it in memory.
- Refresh token: 128 hex characters, 30 days. Keep it in the Android Keystore (react-native-keychain).
- `POST /auth/refresh` **rotates**: every successful refresh returns a **new** refresh token and the old one stops working. **Always save the new pair.** Sending an old refresh token again counts as theft: the server revokes the whole session family and returns `REFRESH_TOKEN_REUSED`.
- Refresh **only** on `401 TOKEN_EXPIRED`, with **one shared refresh** for all waiting requests (as `src/api/client.ts` already does). Two parallel refreshes with the same token mean one succeeds and the other kills the session.
- Any other 401, or a failed refresh: clear tokens and go to Login.
- `POST /auth/logout` with `{ refreshToken }` always returns `data: null`. Clear local data even if it fails.
- NGO/admin accounts cannot log in to the app: A1 answers `INVALID_CREDENTIALS` for them.
- **Rate limit:** 5 **failed** login attempts per 15 minutes per IP + email, then `429 TOO_MANY_REQUESTS` (even with the right password) until the 15 minutes have passed. Successful logins never count, so logging in after every app restart is fine. Forgot-password counts every request (5 per 15 minutes).

### Password reset (A4-A6)
- Forgot Password and Settings → Change password both call `POST /auth/forgot-password` with `{ "email": "...", "client": "mobile" }`. It always answers 200 with the same message.
- The emailed link opens a **temporary reset page served by the backend** (`http://<backend>:5000/reset-password?token=...`) until the web portal has its own page. In development the link uses `localhost`, so it opens on the backend PC, not on a phone.
- After a reset, all sessions of that account are logged out. The app's next refresh fails, so it goes to Login.

---

## 5. Endpoint notes (where real behaviour is more specific than the spec)

### Registration and profile (A2, A3, C1-C5)
- `cnic` is **optional**: send `null` (or `""`) when the user leaves it empty. If filled, the format is `12345-1234567-1`. A CNIC already used by another account returns `400 VALIDATION_ERROR` with `fields.cnic` = "This CNIC is already registered".
- A3/C3 contact rules: exactly 2 contacts, slots 1 and 2, different phones (`^\+923\d{9}$`), else `422 CONTACTS_COUNT`. Field format errors come first, as `400` with `fields`.
- C2 is a partial update: fields you do not send stay unchanged. Read-only keys (`id`, `isVerified`, `faceEnrolled`, `createdAt`) are ignored. Changing the email sets `isVerified` to `false`.
- C3: send `id` for a contact you keep (it keeps its id); omit `id` for a replaced contact (it gets a new id). The response has both contacts with ids, sorted by slot.
- A token whose account no longer exists returns `401 INVALID_TOKEN`, so log out.

### SOS (B1)
- **Always send `clientAlertId`** (a new UUID per trigger, generated on the phone). If the same id arrives again (retry after a timeout), the server returns the **first** alert: no second SMS, no second charge. This is also what the planned offline queue needs.
- `triggerType` is the only required field. Optional fields that are malformed are **ignored instead of rejected**, so an SOS is never lost: a bad `location` becomes `null`, a bad `triggeredAt` becomes server time, and a bad `clientAlertId` means no idempotency.
- `location`: `{ lat, lng, accuracyM?, address? }` or `null`. `accuracyM` is accepted but not stored. `address` is stored and returned as `location.address` (otherwise `null`).
- Cost: Rs. 2 per contact. With balance ≥ cost: channel `sms_and_internet` and the wallet is charged. Otherwise channel `internet`, cost 0, still `201`. **SMS is mocked in development**: nothing is really sent, recipients show `delivered`.
- Internet-only alerts keep recipients `pending` (the internet channel is still an open question).
- Alert `status`: `delivered` if at least one contact got the SMS, `pending` while any is pending, otherwise `undelivered`.
- The message always reads "SOS from <fullName>. I need help. My live location is attached." plus a Google Maps link when a location exists.
- Response: `201 { alert, wallet, evidence }`. `evidence` is the SOS audio row with `uploadStatus: "awaiting_upload"`; upload the recording to it with C8.

### Evidence (C6-C10)
- **Today's JSON form still works:** `POST /evidence` with `{ "type": "photo"|"audio", "source": "manual"|"power_button" }` creates a metadata-only row (`sizeBytes: 0`, no file). This will be removed later; switch to multipart when capture is real.
- Multipart C7 (`multipart/form-data`): `file` (required, the **encrypted** bytes), `type`, `source` (`manual` | `power_button`; `sos` is not allowed here), `title?` (default "Photo evidence" / "Audio recording"), `durationSec?` (audio only, ignored for photos), `capturedAt?` (ISO), `location?`, `iv` (**required**, base64, max 64 chars).
- Send the file part as `application/octet-stream` (always accepted). `image/*` is accepted for photos and `audio/*` for audio; anything else returns `415`.
- Limits: photo 25 MB, audio 50 MB → `413 FILE_TOO_LARGE`. An empty file returns `400` (`fields.file`). Exactly one file, in the field named `file`.
- C8 `POST /evidence/:id/file` (multipart: `file`, `durationSec?`, `iv`) only works **once**, for a row in `awaiting_upload`. A second upload returns `400` and never overwrites the stored recording.
- C9 returns the raw bytes (`application/octet-stream`) with header `X-Evidence-IV`. Rows without a file (the JSON-form rows and the seeded demo recordings) return `404`.
- C9 and C10 on someone else's evidence, an unknown id or a malformed id: `404`, never `403`.
- `encrypted` is always `true`. The server never decrypts.

### Alerts (C11, C12)
- `GET /alerts` → `{ alerts, nextCursor }`, newest first. `GET /alerts/:id` → `{ alert, evidence | null }`. Another user's id returns `404`.

### Wallet, subscription, payments (C13-C18): changed from the spec
- **Card payments only.** JazzCash and Easypaisa are switched off for now: `method: "jazzcash"` or `"easypaisa"` returns `400 VALIDATION_ERROR` with `fields.method` = "JazzCash and Easypaisa are not available right now. Please pay by card." **Hide those options on the Payment screen** (and in the mock).
- Card request: `{ "amount", "purpose", "method": "card", "cardLast4": "4242", "gatewayToken": null, "accountNumber": null }`. `cardLast4` is required (exactly 4 digits). **Never send a full card number or CVV**: keys like `cardNumber`/`cvv`/`expiry` are rejected with `400`. `gatewayToken` will come from the real card gateway's SDK later; it is optional with the mock.
- **Idempotency-Key header:** send a fresh UUID **for every payment attempt**. Reuse the same key only to resend the **same** request after a timeout or lost response; the server then returns the first result and never charges twice. **The Retry button after a declined payment must send a NEW key**, otherwise it gets the old declined result back.
- Top-up: whole number 50-10,000 (`400 fields.amount` otherwise). Subscription: amount must equal the plan price (299) → else `409 AMOUNT_MISMATCH`. Get the price from `GET /subscription/plans` rather than hard-coding it.
- Declined payments still return **200** with `payment.status: "failed"` and `failureReason`, and appear as a failed transaction on the wallet screen. A gateway outage returns `502 GATEWAY_ERROR`.
- `paymentId` is a plain UUID (not `pay_...` as in the spec example).
- `payment.status: "pending"` exists only for future async gateways (3-D Secure). The mock never returns it. Tell the backend developer before relying on it.
- A subscription payment adds a **−299 "Cipher Premium subscription via Card"** row to the wallet history but **does not reduce the wallet balance** (it was paid by card).
- **Mock card numbers** (the last 4 digits decide the outcome): `0000` → declined; `9999` → gateway outage (502); anything else → success.

#### Subscription rules (until a real gateway can charge renewals)
- `none` → `GET /subscription` returns all fields `null` and `autoRenew: false`. Cancel or renew → `409 NOT_ACTIVE`.
- Pay 299 → `active`, 30 days, `autoRenew: true`.
- Cancel (C16) → `cancelled`, `autoRenew: false`; Premium still works until `expiresAt`. Renew (C17) before `expiresAt` → `active` again, **no payment**.
- Paying again while active/cancelled adds 30 days on top of the current `expiresAt`.
- **There are no automatic renewals yet.** At `expiresAt` every subscription becomes `expired` (with `autoRenew: false`), even if auto-renew was on. Renew then returns `409 SUBSCRIPTION_EXPIRED` → send the user to Payment to pay 299 again (a new 30 days from now). The status already reads `expired` the moment `expiresAt` passes.
- The plan's benefits list currently says "Playlist creation, Offline video downloads, Ad-free playback" (from the spec; still to be confirmed by product).

---

## 6. Web portal (W1-W6), when you build it

- Origin must be `http://localhost:5173` in development (CORS allows only this origin, with credentials).
- Send every request with **`credentials: 'include'`** and `X-Client: cipher-web`.
- The refresh token is **never** in JSON: it lives only in the `cipher_rt` cookie (HttpOnly, SameSite=Strict, Path=/api/v1/web/auth, 7 days; Secure in production only, so it works on http://localhost). The JS never reads it.
- W1/W2/W3 return `{ account, tokens: { accessToken, accessTokenExpiresIn } }` and set the cookie. Keep the access token in memory only.
- On page load, call **W4 `POST /web/auth/refresh`** (no body, `X-Client: cipher-web` is **required**, otherwise `403 FORBIDDEN`) to restore the session. It returns `{ tokens, account }`. Any 401 → show Login (the server also clears the cookie).
- Same `TOKEN_EXPIRED` → refresh → retry rule and same reuse detection as the app.
- W5 logout: no body, clears the cookie, `data: null`.
- W6 `GET /web/me` → `{ account, welcome }`. `welcome.lastLoginAt` is the **previous** login (`null` on the first session); `account.lastLoginAt` is the current one. Subtitles: NGO "<organisation> · NGO partner", admin "Cipher · Administrator".
- An app user logging in on the web gets `403 FORBIDDEN` "Please use the Cipher mobile app". NGO/admin tokens on app routes get `403` "Please use the Cipher web portal".
- NGO sign-up (W2): `phone` in international format (`+924235761234`), `website` optional (valid http(s) URL or `null`), registration number unique (case-insensitive). NGOs are active immediately (no approval step in v1).
- Admin sign-up (W3) needs the invite code from the backend developer.
- Forgot password on the web: `POST /auth/forgot-password` with `client: "web"`, or the alias `POST /web/auth/forgot-password` (client defaults to `web`).

---

## 7. Tools

- **Postman collection:** `postman/Cipher.postman_collection.json` in the backend repo. Run "Auth → A1 Login (demo user)" first; every other request then uses the saved token. All 33 endpoints are included.
- The backend terminal shows the mock SMS (`[sms:mock] To +92...`) and, in console email mode, the reset emails.

---

## 8. Your checklist

1. Set `USE_MOCK_API = false` and the right `API_BASE_URL`; allow cleartext HTTP in debug builds.
2. Log in as `ayesha@cipher.pk` and confirm the 5 dashboard calls (`/users/me`, `/alerts`, `/evidence`, `/wallet`, `/subscription`) render: 3 alerts, Rs. 500, subscription none.
3. Make sure `client.ts` saves the **new** refresh token after every refresh and refreshes only on `TOKEN_EXPIRED`.
4. Map `error.fields` dot paths (`emergencyContacts.0.phone`, `contacts.1.name`, `permissions.camera`) to the right inputs.
5. B1: generate and send a `clientAlertId` per trigger.
6. Payment screen: card only, `cardLast4` + (later) `gatewayToken`, a new `Idempotency-Key` per attempt (and per Retry), plan price from `/subscription/plans`, handle the declined (200 + `failed`) and `502` cases.
7. Subscription screen: `409 SUBSCRIPTION_EXPIRED` on renew → Payment; `NOT_ACTIVE` → banner; no auto-renew charging yet.
8. Treat `cnic` as optional (`null`).
9. Update the mock server so it follows the same rules (card only, no free renewals, `nextCursor` on lists).
10. Report any response that does not match `src/types.ts`, with the request and response body.
