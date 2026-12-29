// Bank alert parser: sample alerts in each bank's usual style, fakes blocked, non-purchases skipped.
// Pure Node. The samples are written to look like real alerts; check the "Bank alerts log" in
// preview mode against your own emails before switching MODE to live.
const assert = require("node:assert/strict");
const B = require("./_load_gs.js")("../apps-script/bank-alerts.gs");
const by = (n) => B.SENDERS.find((s) => s.name === n);
const opts = { date: "2026-12-13", defaultWho: "Mitch", whoByAccount: { "9012": "Tonya" } };
const run = (sender, subject, text) => B.parseAlert({ id: "m1", subject, text }, by(sender), opts);

// Sender and DKIM checks
assert.equal(B.senderFor("Chase <no.reply.alerts@chase.com>").name, "Chase");
assert.equal(B.senderFor("alerts@notify.wellsfargo.com").name, "Wells Fargo");
assert.equal(B.senderFor("Chase <alerts@chase.com.secure-login.net>"), null);
assert.equal(B.senderFor("x@notchase.com"), null);
assert.equal(B.dkimPasses(["mx.google.com; dkim=pass header.i=@chase.com header.s=x; spf=pass"], by("Chase")), true);
assert.equal(B.dkimPasses(["mx.google.com; dkim=pass header.i=@alerts.notify.wellsfargo.com"], by("Wells Fargo")), true);
assert.equal(B.dkimPasses(["mx.google.com; dkim=pass header.i=@evil.com; spf=pass smtp.mailfrom=chase.com"], by("Chase")), false);
assert.equal(B.dkimPasses(["mx.google.com; dkim=fail header.i=@chase.com"], by("Chase")), false);
assert.equal(B.dkimPasses([], by("Chase")), false);

// Chase card
let r = run("Chase", "Your $54.17 transaction with FOOD LION #2626",
  "Chase\nYou made a $54.17 transaction\nAccount\nChase Freedom (...4321)\nDate\nDec 13, 2026 at 1:02 PM ET\nMerchant\nFOOD LION #2626\nAmount\n$54.17\nYou are receiving this alert because...");
assert.equal(r.action, "log"); assert.equal(r.entry.kind, "Spending"); assert.equal(r.entry.amount, 54.17);
assert.equal(r.entry.category, "Groceries"); assert.match(r.entry.note, /^FOOD LION #2626 · Chase 4321/); assert.equal(r.entry.id, "bank-m1");

// Capital One card
r = run("Capital One", "A new transaction was charged to your account",
  "Hi Mitch, As requested, we're notifying you that on December 13, 2026, at SHELL OIL 5744, a pending authorization or purchase in the amount of $41.02 was placed or charged on your Capital One Quicksilver account ending in 7788.");
assert.equal(r.action, "log"); assert.equal(r.entry.amount, 41.02); assert.match(r.entry.note, /^SHELL OIL 5744 · Capital One 7788/);
assert.equal(r.entry.category, "Needs review");

// Citi card
r = run("Citi", "A $129.99 transaction was made on your Costco account",
  "Citi Alerts\nCard ending in 3344\nMerchant AMAZON MKTPL*AB12C\nDate 12/13/2026\nTime 02:05 PM ET\nAmount $129.99");
assert.equal(r.action, "log"); assert.equal(r.entry.category, "Online"); assert.match(r.entry.note, /Citi 3344/);

// Wells Fargo debit purchase and deposit
r = run("Wells Fargo", "Wells Fargo card purchase",
  "Purchase alert\nA purchase was made with your debit card ending in 5566.\nAmount $8.75\nMerchant detail CVS/PHARMACY #1234\nDate 12/13/2026");
assert.equal(r.action, "log"); assert.equal(r.entry.kind, "Spending"); assert.equal(r.entry.category, "Medical");
r = run("Wells Fargo", "Direct deposit posted",
  "A direct deposit was posted to your account ending in 1122.\nAmount $1,842.10\nFrom: ACME PAYROLL");
assert.equal(r.action, "log"); assert.equal(r.entry.kind, "Income"); assert.equal(r.entry.who, "Mitch"); assert.equal(r.entry.amount, 1842.10);
assert.equal(r.entry.category, "");

// SECU deposit to an account mapped to Tonya; SECU debit purchase
r = run("SECU", "SECU Deposit Alert", "A deposit of $600.00 was posted to your account ending in 9012.");
// "deposit ... posted" phrased differently: still a deposit
assert.equal(r.action, "log"); assert.equal(r.entry.kind, "Income"); assert.equal(r.entry.who, "Tonya");
r = run("SECU", "Debit Card Alert", "Your SECU Visa debit card ending in 4455 was used for a purchase of $23.10 at DOLLAR GENERAL #9 on 12/13/2026.");
assert.equal(r.action, "log"); assert.equal(r.entry.amount, 23.1); assert.match(r.entry.note, /^DOLLAR GENERAL #9 · SECU 4455/);

// SC State CU, unknown layout: still logged with what it can find
r = run("SC State CU", "eAlert: Debit Card Transaction", "A debit card transaction of $15.00 posted to share 0001. Description: SUBWAY 33127");
assert.equal(r.action, "log"); assert.match(r.entry.note, /^SUBWAY 33127/);

// Things that must not be logged
assert.equal(run("Chase", "Your credit card payment is scheduled", "Payment amount $250.00").action, "skip");
assert.equal(run("Wells Fargo", "Transfer confirmation", "You transferred $100.00 to savings").action, "skip");
assert.equal(run("Citi", "Your statement is ready", "Statement balance $812.44").action, "skip");
assert.equal(run("Capital One", "Transaction declined", "A $12.00 purchase at X was declined").action, "skip");
assert.equal(run("Chase", "Thank you for your payment", "We received your payment of $300.00").action, "skip");
assert.equal(run("SECU", "New device sign in", "A new device signed in").action, "skip");
assert.equal(run("Chase", "Refund posted", "A refund of $20.00 from STORE").action, "check");
assert.equal(run("Wells Fargo", "Account update", "Something happened").action, "skip");
// Ads from the banks' marketing addresses or with ad subjects
const ad = (from, subject, text) => B.parseAlert({ id: "m9", from, subject, text }, by("Capital One"), opts).action;
assert.equal(ad("Capital One <rewards-and-benefits@communication.capitalone.com>", "Hey Tonya, there's $100 with your name on it", "Earn $100.00 cash bonus at Walmart"), "skip");
assert.equal(ad("Capital One <capitalone@notification.capitalone.com>", "Limited time offer", "Get $25.00 at Amazon"), "skip");
assert.equal(ad("Capital One <capitalone@notification.capitalone.com>", "A new transaction was charged to your account", "on Dec 13, 2026, at SHELL OIL 5744, a pending authorization or purchase in the amount of $41.02 was placed on your account ending in 7788."), "log");
// Real alerts from the usual alert addresses still pass
assert.equal(B.parseAlert({ id: "c1", from: "Chase <no.reply.alerts@chase.com>", subject: "Your $5.00 transaction with SUBWAY", text: "Merchant SUBWAY Amount $5.00" }, by("Chase"), opts).action, "log");
assert.equal(B.parseAlert({ id: "w1", from: "Wells Fargo Alerts <alerts@notify.wellsfargo.com>", subject: "Wells Fargo card purchase", text: "Amount $8.75 Merchant detail CVS" }, by("Wells Fargo"), opts).action, "log");
const noWho = B.parseAlert({ id: "m2", subject: "Direct deposit posted", text: "Amount $10.00 deposit was posted" }, by("Wells Fargo"), { date: "2026-12-13" });
assert.equal(noWho.action, "check");

// HTML bodies
assert.match(B.htmlToText("<table><tr><td>Merchant</td><td>FOOD&nbsp;LION</td></tr><tr><td>Amount</td><td>&#36;5.00</td></tr></table>"), /FOOD LION[\s\S]*\$5\.00/);

// Wells Fargo's daily "Your account update is here" email lists balances, not a purchase.
assert.equal(run("Wells Fargo", "Your account update is here", "Everyday Checking ...4557 Available balance $620.95 Card purchase").action, "skip");
assert.equal(run("Wells Fargo", "Your Wells Fargo contact information has been updated", "x").action, "skip");

// Wells Fargo Early Pay Day paycheck (Dec 17, 2026 email, as read from the user's screenshot): logged as
// income for the deposit amount, not the available balance, even though it mentions the balance.
r = run("Wells Fargo", "You just got paid early!",
  "WELLS FARGO\n$146.53 is now in account ...4557\nYour deposit is available right now with Early Pay Day1.\nDeposit amount:\n$146.53\nDeposited by:\nPREMIEREQU468256 PAYROLL 121826 2273040 Mitchell A Henderson\nAvailable balance:\n$422.44\nYour available balance is $422.44.\nThis amount will show as pending until your deposit is received, but you can use the money now.\nGo to accounts\nLearn more about how Early Pay Day works.");
assert.equal(r.action, "log"); assert.equal(r.entry.kind, "Income"); assert.equal(r.entry.amount, 146.53);
assert.equal(r.entry.who, "Mitch"); assert.match(r.entry.note, /^Deposit · Wells Fargo 4557 \(auto\)$/);
// balance listed before the deposit amount: still the deposit amount
r = run("Wells Fargo", "You just got paid early!", "Available balance: $422.44\nDeposit amount: $146.53\naccount ...4557");
assert.equal(r.entry.amount, 146.53);
// a deposit-looking transfer between your own accounts is still skipped; balance summaries still skipped
assert.equal(run("Wells Fargo", "Transfer deposit posted", "You transferred $100.00 to savings. Your deposit was posted.").action, "skip");
assert.equal(run("Wells Fargo", "Your account update is here", "Everyday Checking ...4557 Available balance $620.95 Card purchase").action, "skip");
assert.equal(run("Wells Fargo", "Balance alert", "Your available balance is $25.00 on account ...4557").action, "skip");

// SECU's real alert (Dec 19): no dollar sign on the amount.
r = run("SECU", "Debit Card Transaction Alert", "Debit Card 9401 A charge of 35.49 at FIREHOUSE SUBS 10306 EC on 12/19 08:06 PM ET has been approved.");
assert.equal(r.action, "log"); assert.equal(r.entry.kind, "Spending"); assert.equal(r.entry.amount, 35.49);
assert.match(r.entry.note, /^FIREHOUSE SUBS 10306 EC · SECU 9401/);
r = run("SECU", "Deposit Alert", "A deposit of 1,250.00 was posted to your account ending in 9012.");
assert.equal(r.action, "log"); assert.equal(r.entry.kind, "Income"); assert.equal(r.entry.amount, 1250);
// Still no amount at all: still skipped.
assert.equal(run("SECU", "Debit Card Transaction Alert", "Your card was used.").action, "skip");

// Real misreads from the Dec 18-19 log.
// SC State CU auto-loan ad from media@scscu.com was logged as $15.62 spending.
r = B.parseAlert({ id: "m2", from: "State Credit Union <media@scscu.com>", subject: "Auto Loan Rates as low as 3.95% APR",
  text: "Rates from 3.95% APR to 16.75% APR and are subject to change. Payments as low as $15.62 per $1,000 borrowed." }, by("SC State CU"), opts);
assert.equal(r.action, "skip");
// Wells Fargo "You made a payment" from checking to a Wells Fargo card/loan was logged as $74.88 spending.
r = run("Wells Fargo", "You made a payment", "Amount: $74.88\nFrom account: Everyday Checking ...0676\nTo account: Wells Fargo ...2498\nDate: 12/19/2026");
assert.equal(r.action, "skip");
// A bill payment to an outside company is still spending.
r = run("Wells Fargo", "You made a payment", "Amount: $72.78\nFrom account: Everyday Checking ...0676\nPayee: DUKE ENERGY\nDate: 12/19/2026");
assert.equal(r.action, "log"); assert.equal(r.entry.amount, 72.78);
// Real purchase alerts still log.
r = run("Wells Fargo", "Your card was used for an online, phone, or mail purchase",
  "Card ending in 6307\nMerchant detail AMAZON MKTPLACE PMTS , Amzn.com/bill , WA\nAmount $20.21");
assert.equal(r.action, "log"); assert.equal(r.entry.amount, 20.21);

// Checks: Wells Fargo lists cleared checks only inside the daily "Here's the rundown" email.
// (Made-up account, check numbers and amounts.)
const rundownHtml = `<h1>Here's the rundown</h1><p>for account ...1111</p><a>Go to accounts</a>
<h3><strong>Balance summary</strong></h3><p>Ending balance: <strong>$500.00</strong></p>
<p>Available balance<sup>1</sup>: <strong>$450.00</strong></p>
<h3><strong>Withdrawals</strong></h3>PURCHASE AUTHORIZED ON 01/02 SAMPLE STORE ANYTOWN NC S000000000000000 CARD 0000 $12.34
SAMPLE POWER BILL PAY 000000 JANE DOE $60.00<hr>
<h3><strong>Checks posted</strong></h3>Check # 101 $25.00<hr><p>As of 01/03/2027 at 12:52 a.m., Central Time</p>
<p>1. Available balance ... This balance may not reflect all of your transactions, such as checks you have written or debit card transactions.</p>`;
const rundown = B.htmlToText(rundownHtml);
r = B.parseAlert({ id: "g1", from: "Wells Fargo <alerts@notify.wellsfargo.com>", subject: "Your account update is here", text: rundown }, by("Wells Fargo"), opts);
assert.equal(r.action, "log");
assert.equal(r.entries.length, 1, "only the check, not the card purchases already logged from their own alerts");
assert.deepEqual(r.entries[0], { id: "bank-check-1111-101", date: "2026-12-13", kind: "Spending", who: "", category: "Needs review",
  amount: 25, note: "Check #101 \u00b7 Wells Fargo 1111 (auto)", receipt: "" });
// Several checks, and the comma style of Gmail's plain-text version.
r = B.parseAlert({ id: "g2", subject: "Your account update is here",
  text: "Here's the rundown for account ...2222 Balance summary Ending balance: $1,000.00 Checks posted Check # 102, $30.00 Check # 104, $1,200.00 As of 01/04/2027" }, by("Wells Fargo"), opts);
assert.deepEqual(r.entries.map((e) => [e.id, e.amount]), [["bank-check-2222-102", 30], ["bank-check-2222-104", 1200]]);
// A summary with no checks is still skipped, and the "checks you have written" footnote is not a check.
r = B.parseAlert({ id: "g3", subject: "Your account update is here",
  text: "Here's the rundown for account ...2222 Balance summary Ending balance: $1,000.00 As of 01/04/2027. This balance may not reflect all of your transactions, such as checks you have written." }, by("Wells Fargo"), opts);
assert.equal(r.action, "skip");
r = B.parseAlert({ id: "g4", subject: "You just got paid early!",
  text: "Deposit amount: $100.00 for account ...1111. Such as checks you have written or debit card transactions." }, by("Wells Fargo"), opts);
assert.notEqual(r.reason, "check posted");
assert.deepEqual(B.findPostedChecks("Checks posted Check # 0 $0.00"), []);

console.log("bank alert tests: OK");
