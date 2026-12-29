# Bank and card alerts → Money app

Purchases and deposits show up in the Money app by themselves, a few minutes after your bank emails you about them.

**How it stays private:** a small script runs inside your own Google account. It can only *read* Gmail. It cannot send, delete or change email, and it has no bank passwords, so it cannot see your accounts or move money. It only looks at alert emails from your six banks and card companies, and only from the last 3 days. Each email has to pass Gmail's DKIM check for that bank's real domain (for example chase.com), so a fake email can't add entries. No other company is involved unless you turn on phone alerts (step 6).

## 1. Turn on email alerts at each bank and card

Bank app notifications can't be read by the script. Email can. Most banks let you get both, so keep your app notifications on and add email. Set the purchase amount to the lowest the bank allows ($0.01 or $1).

| Where | What to turn on |
|---|---|
| **Chase** (app or chase.com → Profile → Alerts) | Card transactions over $0.01 — Email |
| **Citi** (citi.com → Services → Account Alerts) | Transaction amount over $0.01 (or "any purchase") — Email |
| **Capital One** (app → Profile → Alerts) | Transaction alerts, all purchases — Email |
| **Wells Fargo** (Manage Alerts) | Debit card purchase over $0.01; Direct deposit / Deposit posted — Email |
| **SECU NC** (Member Access → Alert settings) | Debit card alert and Credit card alert, minimum $0.01; Deposit alert — Email |
| **SC State Credit Union** (online banking → Alerts / eAlerts) | Every debit card transaction; Deposit — Email |

Payments to a card, transfers between your own accounts, statements, declined cards, and sign-in alerts are ignored, so nothing gets counted twice.

## 2. Make the script

1. Go to script.google.com while signed in to the Gmail account that gets the alerts. Click **New project** and name it *Money bank alerts*.
2. Replace the contents of `Code.gs` with `apps-script/bank-alerts.gs` from this repo.
3. **Project Settings** (gear) → tick **Show "appsscript.json" manifest file**. Open `appsscript.json` and replace it with `apps-script/appsscript.json`. This turns on the Gmail service and limits the script to read-only Gmail.

## 3. Add the settings (nothing secret goes in the code)

**Project Settings → Script Properties → Add script property:**

| Property | Value |
|---|---|
| `SYNC_URL` | Your Household Money web app link ending in `/exec` (the **new** one, after you change the key) |
| `SYNC_KEY` | The sync key |
| `MODE` | `preview` |
| `DEFAULT_WHO` | `Mitch` or `Tonya`: who deposits belong to |
| `WHO_BY_ACCOUNT` | Optional. Tells deposits apart by account, e.g. `{"1122":"Mitch","9012":"Tonya"}` (last 4 digits) |

## 4. Try it in preview first

1. In the editor, pick `installTrigger` and click **Run**. Google asks for permission. You'll see "read your email", "connect to an external service" (your own sheet's web app), and "Google Sheets" (for the log). Allow.
2. It runs every 5 minutes from now on. It makes a spreadsheet called **Bank alerts log** in your Drive. Each alert email it checked gets a row saying what it would log.
3. Make a test purchase or wait for a few real ones. In the log, check that amounts, stores and Spending/Deposit look right. A row marked **check** means the script couldn't read that email. Send me the subject and text of one (you can blank out the card digits) and I'll teach it that format.

## 5. Go live

Change `MODE` to `live`. Alerts from the last 3 days that showed as preview get sent once. New ones show up in the app on both phones the next time each phone syncs.

- **Spending** uses a category guess when the store name is clear (groceries, phones, utilities, medical, online). Otherwise the category is **Needs review**. Open it in the app and pick the right one. The note ends in "(auto)", for example `FOOD LION #2626 · Chase 4321 (auto)`.
- **Deposits** are logged as Income for the person in `WHO_BY_ACCOUNT` or `DEFAULT_WHO`.
- **Refunds** are not logged automatically. They show as **check** in the log.
- If you also scan the paper receipt for something already auto-logged, delete one of the two entries.

## 6. Phone alerts from the Money app (optional)

Your bank apps already alert you right away. If you also want a "logged in Money" alert:

1. Get the Pushover app on each phone (pushover.net) and create an application there to get a token.
2. Add `PUSHOVER_USER` and `PUSHOVER_TOKEN` script properties.
3. By default, the alert only says how many transactions were logged, so Pushover never sees amounts or stores. Set `PUSH_DETAIL` to `true` if you want the amount and store in the alert.

## 7. Notifications from the Money app itself (optional, free)

The Money app can notify both phones when bank emails add transactions, even when the app is closed. The notification says how many came in, what was spent and received, and how many need a category. Tapping it opens **From bank emails**. No extra app is needed, so this replaces Pushover (step 6).

**How it stays private:** Mitch's script keeps the list of phones and sends each one an empty push. Apple and Google only carry "wake up Money". The phone then asks Mitch's script for the text. Adding a phone needs the sync key. The web app only answers these notification requests. It never shows or sends email.

**A. Mitch's script (the hub). Use a computer.**

1. Paste `loader.gs` into `Code.gs` and click **Save** (see *Updating the script later*).
2. In the function menu at the top, pick **setupPush** and click **Run**. The log should say *the self-test passed*. If it says it failed, stop and send me a screenshot.
3. Click **Deploy → New deployment**. Click the gear next to *Select type* and choose **Web app**.
4. Description: `Money notifications`. **Execute as: Me**. **Who has access: Anyone**. Click **Deploy**. Phones can't reach it with any other access setting.
5. Copy the **Web app URL** (it ends in `/exec`). This is the **bank alerts link**. It is not the sync address.

**B. Tonya's script.** Paste `loader.gs` into `Code.gs`, Save, then add a Script Property `PUSH_HUB_URL` with the bank alerts link. Her transactions then notify both phones too. She doesn't run setupPush or deploy anything.

**C. Each phone.**

1. iPhone: open Money from its **Home Screen icon**, not Safari. It needs iOS 16.4 or later. Android: open Money in Chrome or from its icon.
2. Make sure **Settings → Sync** is connected.
3. **Settings → Notifications**: paste the bank alerts link and tap **Turn on notifications**. Tap **Allow** when asked.
4. Tap **Send a test notification**. It should show within a few seconds.

**Later updates to Mitch's script** happen by themselves (see *Updating the script later*); the web link doesn't need redeploying.

**Reviewing counts on both phones.** When either phone taps **Looks right** or **Mark all as reviewed**, Mitch's script keeps that list and the other phone clears it the next time Money opens (and any old notification for it goes away). This needs notifications turned on on both phones. A phone that is offline sends its reviews when it's back online.

To see which phones are on the list, run **listPushPhones**. A phone that is reset or removes Money drops off the list by itself. To stop on one phone, tap **Turn off on this phone**.

## Turn it off

Run `removeTriggers` in the editor, or delete the project. To also take away Gmail access: myaccount.google.com → Security → Third-party connections → *Money bank alerts* → Remove access.

## Updating the script later

**Automatic (set up Dec 21, 2026 on both scripts).** The project's `Code.gs` holds only `apps-script/loader.gs`. Each time it runs (at most every 10 minutes) it reads `bank-alerts.gs` from the **main** branch here and runs that. A new copy is used only if it loads, keeps `checkBankAlerts` and `doPost`, and still reads a sample Wells Fargo alert. The copy in use and the one before it are kept in Script Properties, so the script keeps working if GitHub is down. If a new copy fails its first run, the script goes back to the copy before it and won't use that new copy again. The *Money notifications* web link runs the same copy, so it never needs redeploying. Each change is written to the **Updates** tab of the Bank alerts log. Nothing changes until a pull request is merged into main. To fetch right away, run `updateNow`. To pause, add the Script Property `LOADER_UPDATES` = `off`.

**Setting up a new script.** Open the **Money bank alerts** project at script.google.com, select everything in `Code.gs`, and paste the *contents* of `apps-script/loader.gs` over it (not its file name). Then tap **Save**, and if the script has a web link, click **Deploy → Manage deployments**, the pencil, **Version: New version**, **Deploy**. Script Properties (`MODE`, `DEFAULT_WHO`, the app address and key) and the log sheet are kept.

The newest copy is at https://raw.githubusercontent.com/mrmitchell68/household-money/main/apps-script/bank-alerts.gs

**Dec 17, 2026:** Wells Fargo "Your account update is here" balance emails are skipped. Clear deposit alerts such as Wells Fargo "You just got paid early!" are logged as income for the **Deposit amount**, even though they also show the available balance.

**Dec 21, 2026:** Ads from `media@scscu.com` and loan-rate offers are skipped (an auto-loan ad had been logged as $15.62). A "You made a payment" alert that goes to another account at the same bank (e.g. *To account: Wells Fargo ...2498*) is skipped as money moving between your own accounts; a bill payment to an outside company is still logged.

**Dec 29, 2026:** Checks are now logged. Wells Fargo never sends an email for a cleared check; it lists them in the daily "Your account update is here" (*Here's the rundown*) email under **Checks posted**, e.g. `Check # 101 $25.00`. Each check becomes a Spending entry in **Needs review** with a note like `Check #101 · Wells Fargo 1111 (auto)` (your account's last 4), so you can set the category in the app. The card purchases and bill payments in the same summary are left out because their own alerts already log them. The entry id is the account and check number, so a check listed twice is still one entry.
