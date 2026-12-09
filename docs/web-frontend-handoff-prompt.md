# Cipher web portal: backend API reference + what we need back from you

You are working in the **Cipher Admin/NGO web portal** repo (React + Vite). The backend is complete. This prompt has two parts:

- **Part A**: the exact web APIs the backend provides (paths, request fields, response fields, errors, cookie and header rules), the current scope (A.7) and the **screen-by-screen user flow** (A.8).
- **Part B**: the integration report template. The first report has already been received and answered.

**Your task now:** update the portal so it works with the real backend exactly as Part A describes: the envelope and error format, the paths, the headers, the Vite proxy, the sign-up fields, and the screens and flow in A.7/A.8. Keep the portal's existing visual design. Remove or hide the out-of-scope screens. Keep the MSW mock working, but update it so it behaves like Part A. When you finish, list what you changed and anything in Part A you could not follow. If a backend response does not match Part A, report it with the request and the response body; do not work around it silently.

---

## Part A: what the backend provides

### A.1 Connecting (setup)

The backend runs on the **backend developer's PC** (`npm run dev`, port 5000). The portal runs on your laptop with Vite and reaches the backend **through the Vite dev proxy**, so the browser only ever talks to `http://localhost:5173`.

Why the proxy is required: the refresh token travels in a cookie with `SameSite=Strict`. `http://localhost:5173` and `http://10.x.x.x:5000` are different *sites*, so a browser **will not send that cookie** between them, and W4 (session restore) would always fail. Through the proxy everything is `localhost:5173`: the cookie works, and CORS is not involved.

**1. Portal env file** (`.env.local`, not committed):
```
VITE_USE_MOCK=false
VITE_API_BASE_URL=/api/v1
VITE_BACKEND_URL=http://<backend PC IP>:5000
```
The backend PC's IP **changes when its Wi-Fi reconnects**. Ask the backend developer for the current one, and change only `VITE_BACKEND_URL`, then restart Vite.

**2. Proxy** (`vite.config.ts`):
```ts
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        '/api': { target: env.VITE_BACKEND_URL || 'http://localhost:5000', changeOrigin: true },
      },
    },
  };
});
```
Do not add a `cookieDomainRewrite`: the backend's cookie has no Domain, so it is stored for `localhost:5173` automatically.

**3. Check, in this order:**
1. Your laptop is on the **same Wi-Fi** as the backend PC.
2. Open `http://<backend PC IP>:5000/api/v1/health` in your browser → `{"success":true,"data":{"status":"ok",...}}`. If it times out, the network blocks it: tell the backend developer.
3. Start Vite and open `http://localhost:5173/api/v1/health` → the same JSON (now through the proxy).
4. Start the portal and log in. The backend terminal shows each of your requests, e.g. `POST /api/v1/web/auth/login 200 … from <your IP> cipher-web`.

**4. Test accounts and data:**
- **Admin:** the seeded admin email and password come from the backend developer (sent privately). Admin sign-up (W3) needs the **invite code**, also sent privately.
- **NGO:** sign up through the portal; the NGO is `pending_approval`. To see the approved landing page, ask the backend developer to approve it (`npm run ngo:status -- <email> approve` on the backend PC). Reload: the status becomes `active`.
- **Password reset emails are real** (sent from the Cipher Gmail account), so use an inbox you can open. For NGO and admin accounts the link opens **your** page: `http://localhost:5173/reset-password?token=…` (app users get the backend's own page instead).

**Alternative (only if you have the backend repo):** run the backend on your own laptop (README: Node 26, PostgreSQL 18, `.env`, `npm run migrate`, `npm run seed`, `npm run dev`) and set `VITE_BACKEND_URL=http://localhost:5000`. Same steps otherwise.

**Every request:**
```
Accept: application/json
Content-Type: application/json
X-Client: cipher-web                    (REQUIRED on W4; send it on every request)
Authorization: Bearer <accessToken>     (W6 and any other protected call)
fetch(..., { credentials: 'include' })  (always: the refresh cookie must travel)
```

Health check: `GET /api/v1/health` → `{"success":true,"data":{"status":"ok","dbTime":"..."}}`.

### A.2 Response envelope (every response, including errors)
```json
{ "success": true,  "data": { ... } | null, "message": "optional" }
{ "success": false, "error": { "code": "EMAIL_TAKEN", "message": "Shown to the user as-is", "fields": { "email": "..." } } }
```
- `error.fields` is present only for field errors. Keys are the request field names.
- IDs are UUID strings, dates are ISO 8601 UTC with `Z`, and optional values are always present as `null` (never missing).

### A.3 Shared object: `WebAccount`
```json
{
  "id": "9b1d6c3e-...",
  "role": "ngo",
  "name": "Fatima Malik",
  "email": "contact@safehaven.org.pk",
  "status": "active",
  "organization": {
    "name": "Safe Haven Foundation",
    "registrationNumber": "NGO-LHR-2019-0456",
    "phone": "+924235761234",
    "city": "Lahore",
    "province": "Punjab",
    "address": "21-A, Model Town",
    "website": "https://safehaven.org.pk"
  },
  "createdAt": "2026-11-17T10:00:00.000Z",
  "lastLoginAt": "2026-11-17T10:05:00.000Z"
}
```
| Field | Type | Notes |
|---|---|---|
| `id` | string (UUID) | |
| `role` | `"ngo"` \| `"admin"` | |
| `name` | string | NGO: contact person name; admin: admin name |
| `email` | string | lower-case |
| `status` | `"active"` \| `"pending_approval"` \| `"disabled"` | A new NGO is `pending_approval` until it is approved; it **can log in** meanwhile, so show "Registration under review" on its landing page. `active` = approved, `disabled` = suspended (cannot log in) |
| `organization` | object \| `null` | `null` for admins; for NGOs it is the **full NGO profile** (no separate `/ngo/me` call needed) |
| `organization.website` | string \| `null` | |
| `organization.organizationType` | `"NGO"` \| `"SHELTER"` \| `"LEGAL_AID"` \| `"CRISIS_HELPLINE"` \| `"OTHER"` \| `null` | `null` only for NGOs created before these fields existed |
| `organization.yearEstablished` | number \| `null` | |
| `organization.contactPersonDesignation` | string \| `null` | |
| `organization.helplineNumber` | string \| `null` | digits only, e.g. `"1099"`, `"080012345"` |
| `organization.is24x7` | boolean | |
| `organization.operatingHours` | string \| `null` | `null` when 24/7 |
| `organization.languages` | string[] | `URDU`, `ENGLISH`, `PUNJABI`, `SINDHI`, `PASHTO`, `BALOCHI`, `SARAIKI` |
| `organization.services` | string[] | `LEGAL_AID`, `SHELTER`, `COUNSELLING`, `MEDICAL_SUPPORT`, `POLICE_LIAISON`, `FINANCIAL_AID` |
| `organization.postalCode` | string \| `null` | 5 digits |
| `organization.coverageAreas` | string \| `null` | |
| `organization.hasCertificate` | boolean | a registration certificate was uploaded |
| `organization.approvedAt` | ISO string \| `null` | set when the NGO is approved |
| `createdAt` | ISO string | |
| `lastLoginAt` | ISO string \| `null` | current login |

**Tokens object (web):** `{ "accessToken": "eyJ...", "accessTokenExpiresIn": 900 }`. There is **no** `refreshToken` in any web response: it is only in the cookie.

### A.4 Token and session rules
- Access token: JWT, 15 minutes. Keep it **in memory only** (not localStorage).
- Refresh token: cookie `cipher_rt`, HttpOnly (JS cannot read it), `SameSite=Strict`, `Path=/api/v1/web/auth`, 7 days. `Secure` only in production (HTTPS), so it works on `http://localhost` in development.
- **On page load** call W4 to restore the session. A 401 means show Login.
- On `401 TOKEN_EXPIRED` from any call: run W4 **once** (shared by all waiting requests), then retry the original request. Any other 401, or a failed W4, means go to Login.
- Every W4 rotates the cookie. Replaying an old cookie value logs the session out everywhere (`REFRESH_TOKEN_REUSED`).
- App-user accounts (role `user`) cannot use the portal: `403 FORBIDDEN`, message "Please use the Cipher mobile app".

### A.5 Endpoints

#### W1 `POST /api/v1/web/auth/login` (public)
Request: `{ "email": string, "password": string }`
`200` + `Set-Cookie: cipher_rt=...`
```json
{ "account": WebAccount, "tokens": { "accessToken": "...", "accessTokenExpiresIn": 900 } }
```
| Status | code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | `fields.email` / `fields.password` |
| 401 | `INVALID_CREDENTIALS` | wrong email or password ("Incorrect email or password. Please try again.") |
| 403 | `FORBIDDEN` | the email belongs to an app user: "Please use the Cipher mobile app" |
| 403 | `ACCOUNT_DISABLED` | blocked / suspended account |
| 429 | `TOO_MANY_REQUESTS` | 5 **failed** attempts in 15 min (per IP + email); successful logins never count. The `Retry-After` header gives the seconds to wait |

A **pending** NGO is **not** rejected: W1 returns `200` with `account.status: "pending_approval"`. (`ACCOUNT_PENDING` is not returned any more.)

#### W2a / W2b: NGO sign-up email code (public)
Shaped exactly like the portal's `API_CONTRACT.md`. W2 needs proof that the NGO owns the email.

**W2a `POST /api/v1/web/auth/ngo/signup/send-otp`** — body `{ "email": "fatima@safehaven.org.pk" }` (other keys are ignored).
`200`: `{ "email": "fatima@safehaven.org.pk", "expiresIn": 600, "resendIn": 60 }` (seconds). The email holds a random 6-digit code, valid **10 minutes**; only its hash is stored; a new code replaces the old one.
Errors: `400 VALIDATION_ERROR` (`fields.email`), `409 EMAIL_TAKEN` (`fields.email`), `429 TOO_MANY_REQUESTS` with a **`Retry-After`** header (seconds): within 60 s of the last code, more than 5 codes per email in 15 minutes (shared with the app's sign-up codes), or more than 20 requests per IP per hour. `502 EMAIL_SEND_FAILED` (try again).

**W2b `POST /api/v1/web/auth/ngo/signup/verify-otp`** — body `{ "email": "...", "otp": "048213" }` (a **string**, so leading zeros stay).
`200`: `{ "verificationToken": "<opaque>", "expiresIn": 1800 }`. The code is used up; the token is valid 30 minutes, bound to that email, single use.
Errors (all `400`): `VALIDATION_ERROR` (`fields.otp`: "Enter the 6-digit code"), `OTP_INVALID` ("Incorrect code. 4 attempts left.", same text in `fields.otp`), `OTP_EXPIRED` (expired, never requested, or already used: "Resend code"), `OTP_ATTEMPTS_EXCEEDED` (5th wrong code; the code is deleted, request a new one).

#### W2 `POST /api/v1/web/auth/ngo/signup` (public)
Request:
| Field | Required | Rule |
|---|---|---|
| `emailVerificationToken` | yes | the `verificationToken` from W2b, for the **same email** (`verificationToken` is accepted as an alias). In multipart: a normal text field |
| `contactPersonName` | yes | 3-100 chars |
| `email` | yes | valid email, unique across all accounts |
| `password` | yes | min 8, at least 1 upper, 1 lower, 1 digit, 1 symbol |
| `organizationName` | yes | 3-150 chars |
| `registrationNumber` | yes | 3-50 chars, unique (case-insensitive) |
| `phone` | yes | international format `+` and 8-15 digits, e.g. `+924235761234` |
| `city` | yes | 2-60 chars |
| `province` | yes | one of `Punjab`, `Sindh`, `Khyber Pakhtunkhwa`, `Balochistan`, `Islamabad Capital Territory`, `Gilgit-Baltistan`, `Azad Jammu & Kashmir` |
| `address` | yes | 5-255 chars |
| `website` | no | valid `http(s)://` URL (max 255) or `null` / omitted |
| `organizationType` | yes | `NGO` \| `SHELTER` \| `LEGAL_AID` \| `CRISIS_HELPLINE` \| `OTHER` |
| `yearEstablished` | no | integer 1900-current year |
| `contactPersonDesignation` | yes | 2-100 chars |
| `helplineNumber` | yes | 3-15 digits, optional leading `+`; spaces/dashes allowed (`1099`, `0800-12345`, `042-35761234`) |
| `is24x7` | yes | boolean (`"true"`/`"false"` in multipart) |
| `operatingHours` | if not 24/7 | max 100 chars |
| `languages` | no | array of `URDU` `ENGLISH` `PUNJABI` `SINDHI` `PASHTO` `BALOCHI` `SARAIKI` (multipart: repeat the field) |
| `services` | yes, ≥1 | array of `LEGAL_AID` `SHELTER` `COUNSELLING` `MEDICAL_SUPPORT` `POLICE_LIAISON` `FINANCIAL_AID` (multipart: repeat the field) |
| `postalCode` | no | 5 digits |
| `coverageAreas` | no | max 500 chars |
| `acceptTerms`, `confirmAccuracy`, `consentConfidentiality` | yes | must be `true` |
| `registrationCertificate` | no | **multipart only**: one file, PDF / JPG / PNG (checked by content), max 5 MB |

Send JSON (no certificate) or `multipart/form-data` (with or without the certificate).
`201` + cookie: `{ "account": WebAccount (status "pending_approval"), "tokens": {...} }`: the NGO is **logged in straight away** and goes to its landing page, which shows that the request was sent and is pending.
The token is checked after field validation and before the email / registration number checks: missing, unknown, expired (over 30 minutes), already used or for another email → `403 EMAIL_NOT_VERIFIED` (send the user back to the code step). It is **used up only when the NGO is created**: after a `400`/`409`/`413`/`415`, fix the field and resubmit with the **same** token, no new code needed. The account is stored as email-verified.
Errors: `403 EMAIL_NOT_VERIFIED`, `400 VALIDATION_ERROR` (`fields.<name>` for each bad field; array items as `languages.1`), `409 EMAIL_TAKEN` (`fields.email`), `409 REGISTRATION_NUMBER_TAKEN` (`fields.registrationNumber`), `413 FILE_TOO_LARGE` / `415 UNSUPPORTED_TYPE` (`fields.registrationCertificate`).

#### W3 `POST /api/v1/web/auth/admin/signup` (public, invite only)
Request: `{ "name": string (3-100), "email": string, "password": string (same rule), "inviteCode": string }`
`201` + cookie: `{ "account": WebAccount (role "admin", organization null), "tokens": {...} }`
Errors: `400 VALIDATION_ERROR`, `403 INVALID_INVITE_CODE` (`fields.inviteCode`), `409 EMAIL_TAKEN` (`fields.email`). The invite code comes from the backend developer.

#### W4 `POST /api/v1/web/auth/refresh` (cookie)
No body. **Header `X-Client: cipher-web` is required**: without it you get `403 FORBIDDEN` (and the cookie is kept).
`200` + new cookie: `{ "tokens": { "accessToken": "...", "accessTokenExpiresIn": 900 }, "account": WebAccount }`
Errors (all 401; the server also clears the cookie): `REFRESH_TOKEN_INVALID` (no or unknown cookie), `REFRESH_TOKEN_EXPIRED`, `REFRESH_TOKEN_REUSED`, `ACCOUNT_DISABLED`.

#### W5 `POST /api/v1/web/auth/logout` (cookie)
No body. `200 { "success": true, "data": null }`. Clears the cookie. Always succeeds.

#### W6 `GET /api/v1/web/me` (Bearer, ngo or admin)
`200`:
```json
{
  "account": WebAccount,
  "welcome": {
    "title": "Welcome, Fatima",
    "subtitle": "Safe Haven Foundation · NGO partner",
    "lastLoginAt": "2026-11-16T18:40:00.000Z"
  }
}
```
- `welcome.lastLoginAt` = the **previous** login (`null` on the very first session). `account.lastLoginAt` = the current one.
- NGO subtitle: `"<organisation> · NGO partner"`, or `"<organisation> · Registration pending approval"` while pending. Admin subtitle: `"Cipher · Administrator"`.
- Errors: `401 TOKEN_EXPIRED` (refresh + retry), `401 INVALID_TOKEN` (go to Login), `403 FORBIDDEN` (an app-user token).

#### Forgot / reset password (shared with the app)
| Call | Request | 200 response | Errors |
|---|---|---|---|
| `POST /api/v1/web/auth/forgot-password` (or `POST /api/v1/auth/forgot-password` with `"client": "web"`) | `{ "email": string }` | `{ "message": "If an account exists for this email, a reset link has been sent." }`, the same for unknown emails | `400` (bad email), `429` (5 requests / 15 min) |
| `GET /api/v1/auth/reset-password/validate?token=<token>` | query `token` | `{ "valid": true, "email": "c***@safehaven.org.pk", "accountType": "ngo" \| "admin" \| "user" }` | `400 RESET_TOKEN_INVALID`, `400 RESET_TOKEN_EXPIRED` ("Link expired, request a new one") |
| `POST /api/v1/auth/reset-password` | `{ "token": string, "newPassword": string }` | `{ "message": "Password updated. Please log in again.", "accountType": "ngo" \| "admin" \| "user" }` | `400 VALIDATION_ERROR` (`fields.newPassword`), `400 RESET_TOKEN_INVALID`, `400 RESET_TOKEN_EXPIRED` |

- The reset link is valid for 30 minutes and works once. After a reset, every session of that account is logged out.
- After success, show "Go to login" for `ngo`/`admin`, and "Log in again in the Cipher app" for `user`.
- For **NGO and admin** accounts the emailed link opens the portal's page `http://localhost:5173/reset-password?token=…` (backend setting `WEB_RESET_URL`). The link is chosen by the account's role, so an NGO gets it even if the request came from elsewhere. App users get the backend's own page, which opens on the phone.

### A.6 All error codes the portal can receive
`VALIDATION_ERROR` (400), `RESET_TOKEN_INVALID` / `RESET_TOKEN_EXPIRED` (400), `INVALID_CREDENTIALS` (401), `TOKEN_EXPIRED` (401), `INVALID_TOKEN` (401), `REFRESH_TOKEN_INVALID` / `REFRESH_TOKEN_EXPIRED` / `REFRESH_TOKEN_REUSED` (401), `ACCOUNT_DISABLED` (401 on W4, 403 on W1), `FORBIDDEN` (403), `FILE_TOO_LARGE` (413), `UNSUPPORTED_TYPE` (415), `INVALID_INVITE_CODE` (403), `NOT_FOUND` (404), `EMAIL_TAKEN` (409), `REGISTRATION_NUMBER_TAKEN` (409), `EMAIL_NOT_VERIFIED` (403), `OTP_INVALID` / `OTP_EXPIRED` / `OTP_ATTEMPTS_EXCEEDED` (400), `EMAIL_SEND_FAILED` (502), `TOO_MANY_REQUESTS` (429), `INTERNAL_ERROR` (500: "Something went wrong. Please try again."). No other codes exist. Show `error.message` to the user for codes you do not handle specially.

### A.7 Scope of the portal right now
The portal is **only sign-up, login and one landing page** for now:
- **NGO landing page:** show that the registration request was sent and is **pending** (`account.status === "pending_approval"`, `welcome.subtitle`). Show "approved" content only when the status is `active`.
- **Admin landing page:** a welcome / "Hello admin" page (`welcome.title`, `welcome.subtitle`). Nothing else.
- **Not in scope:** admin dashboards, viewing or approving NGO requests, the NGO directory, NGO alerts, stats. There are no APIs for these, so hide those routes and screens. NGOs are approved outside the portal by the backend team for now.

### A.8 User flow, screen by screen
Visual design (layout, colours, components) is yours: keep the portal's existing design system. This section fixes **what each screen does, which API it calls, where it goes next and what it says**. The texts are suggestions: you may reword them, but keep the meaning.

#### Overview
```
Open portal ──► W4 refresh ──┬─ 200 role=ngo   ──► /ngo   (NGO landing: pending or approved)
                             ├─ 200 role=admin ──► /admin (Admin landing)
                             └─ 401            ──► /login

/login ──W1──► /ngo or /admin          /signup/ngo ──W2──► /ngo (already logged in, shows "pending")
  │                                    /signup/admin ──W3──► /admin
  ├─► /forgot-password ──► (email) ──► /reset-password?token=… ──► /login
  └─► /signup/ngo
Logout (any landing) ──W5──► /login
```

#### Routes and guards
| Route | Who | Guard |
|---|---|---|
| `/login`, `/signup/ngo`, `/signup/admin`, `/forgot-password`, `/reset-password` | public | If already logged in, go to the user's landing page (except `/reset-password`, which always works) |
| `/ngo` | role `ngo` | **Any NGO status** (`pending_approval` or `active`). Replace the old "approved NGOs only" guard |
| `/admin` | role `admin` | Wrong role: go to the user's own landing. Not logged in: `/login` |
| everything else (admin requests, directory, NGO alerts, profile edit…) | nobody | Remove or hide for now |

#### 1. Opening the portal (session restore)
- Show a short full-page loading state.
- Call **W4** (`POST /api/v1/web/auth/refresh`, header `X-Client: cipher-web`, no body).
  - `200` → keep `tokens.accessToken` in memory, use `account` (no second call), go to `/ngo` or `/admin` by `account.role`.
  - `401` (any code) → `/login`, no error banner (the user simply isn't logged in).

#### 2. Login (`/login`)
- Fields: email, password. Links: "Forgot password?", "Register your organisation" (→ `/signup/ngo`). Admin sign-up is reached directly at `/signup/admin` (no public link needed).
- Submit → **W1**. `200` → landing by role (a pending NGO also goes to `/ngo`).
- Errors:
  | code | Show |
  |---|---|
  | `INVALID_CREDENTIALS` | "Incorrect email or password. Please try again." |
  | `FORBIDDEN` | `error.message` ("Please use the Cipher mobile app": this is an app user's email) |
  | `ACCOUNT_DISABLED` | "Your account has been deactivated. Please contact the Cipher team." |
  | `TOO_MANY_REQUESTS` | "Too many attempts. Try again in N minutes." (N from the `Retry-After` header, in seconds) |
  | `VALIDATION_ERROR` | the `fields` under the inputs |
  | anything else | `error.message` |

#### 3. NGO sign-up (`/signup/ngo`)
- One form (or steps) with all W2 fields; the certificate upload is optional.
- Submit → **W2a** with the email → code screen (resend enabled after `resendIn` seconds, countdown from `expiresIn`, "Change email" goes back to the form with everything kept).
- 6 digits entered → **W2b** → keep `verificationToken` → **W2** with it as `emailVerificationToken` (JSON, or multipart when a certificate is attached).
- If W2 then fails on a field, show it on the form and resubmit with the same token (no new code) while it is under 30 minutes old; `403 EMAIL_NOT_VERIFIED` → back to the code step.
- `201` → the NGO is **already logged in**: store the access token and go **straight to `/ngo`**. No separate success page and no reference number.
- Errors: `fields` under the matching inputs (`email`, `registrationNumber`, `registrationCertificate`, `languages.1`, …). `409 EMAIL_TAKEN` → under email, with a "Log in instead" link. `409 REGISTRATION_NUMBER_TAKEN` → under registration number. `413`/`415` → under the certificate.

#### 4. NGO landing page (`/ngo`)
Built only from `account` (and `welcome` from W6). On every open, and with a "Check status" button, call **W6** `GET /api/v1/web/me` so the page updates when the NGO gets approved.

**Status `pending_approval`** (right after sign-up, and on every login until approved):
- Badge: **Pending review**
- Title: "Registration received"
- Text: "Thank you, {account.name}. The registration for **{organization.name}** was submitted on {account.createdAt, as a date} and is being reviewed by the Cipher team. You will get full access once it is approved."
- A read-only summary of what was submitted: organisation name and type, registration number, city and province, helpline number, 24/7 or operating hours, services, languages, whether a certificate was uploaded (`hasCertificate`).
- Buttons: "Check status" (W6), "Log out".

**Status `active`** (approved):
- Badge: **Approved** (with `organization.approvedAt` as a date, when present)
- Title: `welcome.title` ("Welcome, Fatima"); subtitle: `welcome.subtitle` ("Safe Haven Foundation · NGO partner")
- Text: "Your organisation is approved as a Cipher partner. More features will be available here soon."
- If `welcome.lastLoginAt` is set: "Last login: {date and time}".
- Button: "Log out".

**Status `disabled`** (suspended): a new login or page load is refused (W1 `403` / W4 `401 ACCOUNT_DISABLED`). If the NGO was already on the page, W6 keeps answering until the access token expires, so when W6 returns `account.status === "disabled"`: log out (W5) and go to `/login` with the deactivated message.

#### 5. Admin sign-up (`/signup/admin`)
- Fields: name, email, password, invite code. Submit → **W3**.
- `201` → already logged in → `/admin`.
- Errors: `INVALID_INVITE_CODE` → under the invite code ("This invite code is not valid."); `EMAIL_TAKEN` → under email; `fields` under the inputs.

#### 6. Admin landing page (`/admin`)
- Title: "Hello, {first name}" (or `welcome.title`); subtitle: `welcome.subtitle` ("Cipher · Administrator").
- "Last login: {welcome.lastLoginAt}", or "This is your first login" when it is `null`.
- Short text: "The admin tools will be added here soon."
- Button: "Log out". Nothing else on this page.

#### 7. Forgot password (`/forgot-password`)
- Field: email. Submit → `POST /api/v1/web/auth/forgot-password` `{ email }`.
- Always show: "If an account exists for this email, a reset link has been sent." Keep the 60-second "Resend" cooldown.
- `429` → "Too many requests. Try again in N minutes." (`Retry-After`).

#### 8. Reset password (`/reset-password?token=…`)
- On load → **A5** `GET /api/v1/auth/reset-password/validate?token=…`
  - `200` → show "Reset the password for {email}" (masked) and the new-password form.
  - `RESET_TOKEN_EXPIRED` → "This link has expired. Please request a new one." + link to `/forgot-password`.
  - `RESET_TOKEN_INVALID` (or no token) → "This link is not valid. Please request a new one." + link.
- Submit → **A6** `{ token, newPassword }`.
  - `200` with `accountType` `ngo` / `admin` → "Password updated. Please log in again." + "Go to login" button.
  - `200` with `accountType` `user` → "Password updated. Please log in again in the Cipher app." (**no** portal login link: this is a mobile app user).
  - `fields.newPassword` → under the password input; `RESET_TOKEN_*` → the expired/invalid message above.
- Every session of the account is logged out after a reset.

#### 9. Logout (any landing page)
- **W5** `POST /api/v1/web/auth/logout` (no body). Whatever the result: clear the in-memory token and go to `/login` with "You have been signed out."

#### 10. Session ending while the page is open
- Any call returns `401 TOKEN_EXPIRED` → W4 once (shared), then retry the call. The user notices nothing.
- W4 fails, or any other 401 → clear the token, go to `/login` with "Your session has ended. Please log in again."

---

## Part B: integration report template (fill in again only if the backend developer asks)

Search this repo (API client, services, hooks, stores, TypeScript types, mocks, forms) and fill in the template below. Base every answer on the actual code, and quote file paths. Where the portal does something Part A does not describe, or describes differently, write it under **Mismatch**. Do not leave a section out: write "not implemented yet" where that is the case.

````markdown
# Cipher web portal → backend: integration report

## 1. Setup
- Framework / versions:
- Dev URL + port of the portal:
- API base URL used (file: …):
- Vite proxy configured? (yes/no, config):
- Headers sent on every request (file: …):
- credentials: 'include' used? (yes/no, where):
- Where the access token is stored:
- How the session is restored on page load:
- Refresh logic (when it runs, single shared refresh?, retry?) (file: …):

## 2. Types the portal uses
Paste the TypeScript types/interfaces for: WebAccount, Organization, Tokens, Welcome,
the response envelope, and the error object (with file paths).

## 3. Per endpoint (repeat for W1, W2, W3, W4, W5, W6, forgot-password, reset validate, reset password)
### <ID> <METHOD> <path as called in the code>
- Called from (file: function):
- Request body fields sent (name: type, required?):
- Response fields read (full path: type, nullable?):
- Error codes handled → UI behaviour:
- Field-error keys mapped to inputs:
- Mismatch with Part A (path, method, field name, type, nullability, missing/extra fields, error codes):

## 4. Pages / routes
- Login, NGO sign-up, Admin sign-up, Dashboard, Forgot password routes:
- Reset-password page route (full URL pattern, e.g. http://localhost:5173/reset-password?token=…):
- Which fields each page shows from `account` / `welcome`:

## 5. Things the portal needs that the backend does not provide
(fields, endpoints, filters, error codes: with the screen that needs them)

## 6. Open questions for the backend developer
````

When the report is complete, output it as one Markdown block so it can be sent back as-is.
