# Household Money

A phone page for Mitch and Tonya. It tracks money in, money out, and what's left this week (Monday through today) and this month. There is no app store and no account.

Entries are saved on the phone first. When a phone is connected and online, entries, categories, and bill reminders also go to the shared Google Sheet through an Apps Script web app, and both phones read them back from there. When you save spending with a receipt photo, a smaller copy is sent to the Receipts folder in Google Drive. The full photo stays on the phone that took it.

## Keep the sync address and key private

This repo and the GitHub Pages site can be read by anyone, so the Apps Script address and the sync key are **not** in the code. Each phone enters them once in **Settings → Sync**, and they stay on that phone.

To change the key (do this now if an old key was ever committed, because git history keeps it):

1. Open the Apps Script project for the sheet and set a new long random key (20+ characters) where the script checks the token.
2. **Deploy → New deployment** (Web app). Copy the new `/exec` link.
3. **Deploy → Manage deployments**, and **Archive** the old deployment so the old link stops working.
4. On each phone: Settings → Sync, paste the new link and key, tap **Save and connect**.

Entries saved while a phone is not connected wait on the phone and are sent after it connects.

## How sync stays safe

- An entry counts as synced only after a pull from the sheet shows it. If the sheet never got it, the phone sends it again (at most every 10 minutes per entry). The script should update a row with the same id rather than add a second one.
- If a pull is suddenly missing many entries (an empty answer, a script error, cleared rows), the phone keeps them and shows a note under Settings → Sync, instead of deleting them.
- Changes waiting to be sent stay queued until each one is sent. The queue never holds the sync key, and receipt copies wait in the phone's photo storage, not in the small settings storage.

## Put it on GitHub Pages and install it on your phone

1. Create a repo and commit the contents of this folder. `tests/` is optional.
2. Go to Settings → Pages and choose Deploy from branch → `main` / root.
3. Open `https://<user>.github.io/<repo>/` on the phone.
4. Android, in Chrome: tap ⋮ → **Install app** (or **Add to Home screen**). It opens full-screen as "Money".
5. iPhone, in Safari: tap the Share button → **Add to Home Screen** → **Add**. It opens as "Money".

After the first online open, the page works offline. Income, spending, categories, and receipt photos are saved on that phone.

**Shipping an update:** edit `index.html`, then bump `VERSION` in `sw.js` and `APP_VERSION` in `index.html` to the same value. The next time the phone opens the app, it picks up the new version.

## Import bank screenshots

Home → **Import bank screenshots**. Pick whose account it is, then choose screenshots of the transaction list from a bank or card app. Overlapping screenshots are fine. The phone reads them itself, with the same reader the receipt scan uses, and nothing is uploaded.

- Every transaction found is listed with a date, type and category guess, so you can check it before tapping **Add**.
- Rows already in the app (same amount, a close date and a matching word) are left unchecked, so running the same screenshots twice adds nothing.
- Daily balance rows, transfers between your own accounts, and payments received by a card are skipped.
- "Save As You Go" round-ups are added together as one savings entry. Transfers to savings accounts on the same day become one savings entry.
- Card payments go under **Cards**. Checks and anything the app can't place ask you for a category.
- Works with the Wells Fargo layout (date or "Pending" with the amount, and the description below) and the common card-app layout (description and amount on one line under date headings). Other layouts may need a tweak. Send a screenshot of any row it misreads.

## Bank and card alerts (optional)

`apps-script/bank-alerts.gs` reads your banks' alert emails (read-only, inside your own Google account) and logs purchases and deposits into the app automatically. Setup steps: [apps-script/BANK-ALERTS.md](apps-script/BANK-ALERTS.md).


**How you know something came in:** entries from bank emails show a blue **🏦 New from bank email** tag, and Home shows a **"N new from bank emails"** banner with the amount spent and received and how many need a category. Tap it to open **From bank emails**, where you can **Edit** (fix the category; saving counts as reviewed), **Delete** (wrong, or you already entered it), or tap **Looks right**. **Mark all as reviewed** does every new one at once. Reviewing is kept on each phone, so Mitch and Tonya each see their own banner. The script's **Bank alerts log** sheet also shows **sent** for each one it added.

## Edits reach both phones

Editing an entry on one phone shows up on the other phone the next time it syncs. The edited entry is saved with a new id, and the old row is removed from the sheet, so it works with the sheet script as it is.

## Phone notifications (optional)

Settings → **Notifications** turns on notifications for new transactions from bank emails, even when Money is closed. They come from the bank alerts script, so set that up first. Steps: [apps-script/BANK-ALERTS.md, step 7](apps-script/BANK-ALERTS.md#7-notifications-from-the-money-app-itself-optional-free). iPhone needs iOS 16.4 or later, with Money opened from the Home Screen icon.

## What it does

- This week and this month: Money in, Money out, and Left (in minus out).
- Add income for Mitch or Tonya. Add spending in a category. Add your own categories.
- Take a receipt photo or pick one from the gallery. It is stored on the phone, and a smaller copy goes to the Receipts folder in Google Drive. Tap it to view it, then **Save photo** to put a copy in your files.
- A receipt photo fills in the amount, store, and date. The category guess uses this phone's per-store memory first, then a small learner trained on all synced entries (both phones), the words read from past receipts on this phone, and corrections, then common store names. It only picks categories in your list and asks when unsure.
- Report: pick dates (or this week, this month, last month, or a trip) to see spending totals, a category list from high to low, and a pie chart. Save / Print PDF opens the phone's print screen, where you can choose Save as PDF.
- Trips: name a trip with start and end dates, and keep that spending in its own total and category list. It still counts in the week and month totals.
- Delete one entry at a time. Deleting a category does not delete old entries.
- Settings → **Export backup** / **Import backup**. Import matches entries by id and does not duplicate them.

## Tests

```bash
python3 -m http.server 8788 --bind 127.0.0.1
# from this folder, in another terminal:
python3 tests/test_app.py
python3 tests/test_scan.py          # receipt date + category + scan flow
python3 tests/test_sync_safety.py   # no secrets in code, queue and pull safety
node tests/test_bank_alerts.js      # bank alert email reader
node tests/test_loader.js           # bank alert script loader (runs the GitHub copy)
python3 tests/test_bank_import.py   # bank screenshot import (made-up data)
python3 tests/test_bank_email_review.py   # New from bank emails banner and review (made-up data)
node tests/test_trips.js && node tests/test_report.js && node tests/test_month_rollover.js
node tests/test_push.js && node tests/test_sw_push.js   # notification signing, phone list, service worker
python3 tests/test_push_ui.py       # Settings -> Notifications (push service faked)
```

The test uses a temporary browser profile. It does not put sample entries in the app.
