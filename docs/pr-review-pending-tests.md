# PR #1 review: manual test results

## Before pushing the current commits

- [x] Confirmed that `teste-dev` was originally paired by QR code. Phone-side device removal and the restart checks below passed for the fix in `ad5753f9`.
- [x] Reconnected `teste-dev`, confirmed it was `open` with saved credentials, restarted only the API, and verified that the saved session reconnected without a new QR code. This checks the active-session path separately from the logged-out-session test.
- [x] With the API stopped, changed only `teste-dev`'s saved connection status from `open` to `close` while retaining its credentials; started the API and verified that the monitor reconnected it without a new QR code.
- [x] Logged out `teste-dev` through the API endpoint, paired it again by QR without restarting the API, and verified that Baileys' required 515 reconnect completed with `isDeleting = false`.

On 2026-12-16, the linked device was removed from WhatsApp on the phone. After refreshing the Manager, `teste-dev` showed `disconnected`. Its database status was `close`, the historical `ownerJid` remained, and the saved session had been removed. The API was rebuilt from the current branch and restarted with the same database, Redis, instance volume, and license key. After 41 minutes, the API still returned `close` for `teste-dev`; logs showed zero auto-connect attempts, terminal QR codes, `QRCODE_UPDATED` events, and QR limit errors. A blank credential row was initialized during boot, but `creds.me.id` was absent.

The user confirmed that `teste-dev` had originally been paired by QR code and was not paired again after removal. The reviewer scenario is validated locally; the PR review thread can be answered after the commits are pushed.

The user then reconnected `teste-dev`. Before restart, the database showed `open` with saved credentials. After restarting only the API, the database still showed `open` with saved credentials, the API returned HTTP 200 with in-memory state `open`, and logs showed one auto-connect attempt with no QR update event or QR generation. The saved-session restart scenario passed.

To exercise `shouldReconnectAfterRestart()` directly, the API was stopped and only `teste-dev`'s database connection status was changed to `close`; its saved credentials remained present. After starting the API, logs showed one auto-connect attempt from status `close` and no QR event or QR generation. The API returned HTTP 200 with in-memory state `open`, and the database returned to `open` with credentials still present. The test instance was left connected.

For the explicit API logout path, `DELETE /instance/logout/teste-dev` returned HTTP 200, the in-memory and database states became `close`, and saved credentials were removed. An initial fix that cleared `isDeleting` only after `open` failed during QR pairing: Baileys closed with status 515 before `open`, and the still-set flag blocked reconnection. The fix was moved to new socket creation, with stale socket events ignored. After installing that fix and restoring a valid session, the API logout endpoint was called again. In the same API container, the next QR pairing produced status 515 with `isDeleting = false`, scheduled reconnection, and reached `open` without an API restart. The container ID remained the same before and after the second logout and pairing; the database returned to `open` with credentials saved.

## Review workflow

Before creating a commit, tell the user about any relevant functional scenario that remains untested and run it together first. Before pushing this branch to the PR, review this test record with the user.
