"""Bank screenshot import (hm-v1.14.0): turns the text read from bank-app screenshots into transactions.
All data here is made up. Checks: balance rows ignored, overlapping screenshots counted once, rows cut off
at the bottom dropped, round-ups and savings transfers combined, card payments, checks, paychecks, transfers,
and rows already in the app left unchecked. System Chrome; Google is never contacted."""
from playwright.sync_api import sync_playwright

URL = "http://127.0.0.1:8788/"
CATS = ["Tithes", "Groceries", "Cards", "Online", "Amazon", "Eating Out", "Gas", "Prescription", "Maintenance"]

# Layout A (date or Pending + amount, description below), as read from two overlapping screenshots.
SHOT_1 = """12:25 B40 0
Everyday Checking ...1111
$500.00
Available balance
Search by keyword
(c) Pending $40.10
PURCHASE WM
SUPERCENT
TESTVILLE NC
CARD1234
@ Pending $12.00
PURCHASE
SUNNY CAFE
TESTVILLE NC
CARD1234
Posting Date Ending Daily
12/11/2026 Balance
$900.00
@ 12/11/2026 $1.00
SAVE AS YOU GO
TRANSFER DEBIT
TO XXXXXXXX9999
(c) 12/11/2026 $20.00
RECURRING
TRANSFER
TO FIRST CREDIT
UNION SAV
XXXX1111
(c) 12/11/2026 $15.00
RECURRING
TRANSFER
TO SECOND BANK
SAVINGS XXXX2222
(c) 12/11/2026 $10.00
RECURRING
TRANSFER
TO FIRST CREDIT
UNION CHK XXXX3333
@ 12/11/2026 +$700.00
ACME CORP
PAYROLL 261211
(c) 12/11/2026 $25.50
PURCHASE
AUTHORIZED ON
12/10 FOOD LION
#1 TESTVILLE NC
S30634406 4437142 CARD ...
9) 12/10/2026 $3.00
1] @ <"""

SHOT_2 = """Posting Date Ending Daily
/10/ Balance
12/10/2026 $880.00
) 12/10/2026 $3.00
SAVE AS YOU GO
TRANSFER DEBIT
TO XXXXXXXX9999
) 12/10/2026 $55.00
~ CHECK #123
&) 12/10/2026 $100.00
CITICARD
ONLINE
PAYMENT
MITCHELL TEST
(c) 12/10/2026 $100.00
CHASE
CREDIT CRD
EPAY 261205
(c) 12/10/2026 $25.50
PURCHASE
AUTHORIZED ON
12/09 FOOD LION
#1 TESTVILLE NC
CARD ...
(c) 12/10/2026 $9.99
RECURRING
PAYMENT
AUTHORIZED
ON 12/08 NETFLIX
COM CA
(c) 12/10/2026 +$50.00
ONLINE
TRANSFER
FROM SAVINGS"""

# Layout B (description and amount on one line, under date headings), like many card apps.
CARD_SHOT = """Recent activity
Dec 12, 2026
SHELL OIL 123 $45.67
AMAZON MKTPL*AB12 $19.99
Dec 11, 2026
PAYMENT THANK YOU +$200.00
Current balance $1,234.56"""


def main():
    with sync_playwright() as p:
        b = p.chromium.launch(channel="chrome", headless=True)
        ctx = b.new_context()
        ctx.add_init_script("localStorage.setItem('householdMoney.categories.v1', JSON.stringify(%s))" % repr(CATS).replace("'", '"'))
        ctx.route("**/*script.google.com/**", lambda route: route.abort())
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(URL)
        page.wait_for_function("() => window.HM && HM.parseBankPages")

        def rows(texts, seed):
            return page.evaluate("""([texts, seed]) => HM.buildBankRows(HM.parseBankPages(texts, { today: '2026-12-14' }), 'Mitch', seed)
              .map(r => ({ date: r.date, kind: r.kind, cents: r.cents, cat: r.category || '', who: r.who, add: !!r.add, note: r.note, inApp: !!r.inApp }))""",
                                 [texts, seed])

        r = rows([SHOT_1, SHOT_2], [])
        for x in r:
            print(x)
        by = lambda pred: [x for x in r if pred(x)]
        # Balance rows ($500, $900, $880) are never transactions.
        assert not by(lambda x: x["cents"] in (50000, 90000, 88000)), "balance row read as a transaction"
        # Food Lion $25.50 on 12/10 (auth) and 12/09 (auth) are two different purchases; overlap counts once each.
        fl = by(lambda x: "Food Lion" in x["note"])
        assert sorted(x["date"] for x in fl) == ["2026-12-09", "2026-12-10"], fl
        assert all(x["cat"] == "Groceries" for x in fl)
        # The $3.00 cut off at the bottom of shot 1 is the round-up from shot 2: round-ups total 1 + 3.
        ru = by(lambda x: x["note"].startswith("Save As You Go"))
        assert len(ru) == 1 and ru[0]["cents"] == 400 and ru[0]["kind"] == "savings", ru
        sv = by(lambda x: x["note"].startswith("Savings:"))
        assert len(sv) == 1 and sv[0]["cents"] == 3500 and sv[0]["who"] == "Mitch", sv
        assert by(lambda x: x["kind"] == "income" and x["cents"] == 70000 and x["note"] == "Pay")
        cards = by(lambda x: x["cat"] == "Cards")
        assert sorted(x["note"] for x in cards) == ["Chase card payment", "Citi card payment"], cards
        chk = by(lambda x: x["note"] == "Check #123")
        assert chk and chk[0]["cat"] == "" and chk[0]["add"], chk
        skips = by(lambda x: x["kind"] == "skip")
        assert sorted(x["cents"] for x in skips) == [1000, 5000], skips   # transfer to checking, transfer in
        pend = by(lambda x: "(pending)" in x["note"])
        assert len(pend) == 2 and all(x["date"] == "2026-12-14" for x in pend), pend
        assert by(lambda x: "Walmart" in x["note"] and x["cat"] == "Groceries")
        assert by(lambda x: "NETFLIX" in x["note"].upper() and x["date"] == "2026-12-08" and x["cat"] == "Online")
        assert not by(lambda x: x["note"] == "Description cut off"), "cut-off row should merge with its full copy"

        # Already in the app: same amount, close date, shared word -> unchecked. Each app entry matches once.
        seed = [
            {"id": "a1", "type": "spending", "date": "2026-12-13", "amountCents": 4010, "note": "Walmart", "category": "Groceries"},
            {"id": "a2", "type": "spending", "date": "2026-12-10", "amountCents": 2550, "note": "Food Lion", "category": "Groceries"},
            {"id": "a3", "type": "income", "date": "2026-12-11", "amountCents": 70000, "note": "Pay", "who": "Mitch"},
            {"id": "a4", "type": "savings", "date": "2026-12-11", "amountCents": 3500, "note": "", "who": "Mitch"},
        ]
        r = rows([SHOT_1, SHOT_2], seed)
        in_app = sorted((x["note"][:12], x["date"]) for x in r if x["inApp"])
        print("IN APP", in_app)
        assert len(in_app) == 4, in_app
        fl = [x for x in r if "Food Lion" in x["note"]]
        assert [x["date"] for x in fl if x["inApp"]] == ["2026-12-10"], fl   # the same-day one is the match
        assert [x["date"] for x in fl if x["add"]] == ["2026-12-09"], fl

        # Layout B
        c = rows([CARD_SHOT], [])
        print("CARD", c)
        assert any(x["cents"] == 4567 and x["date"] == "2026-12-12" and x["cat"] == "Gas" for x in c)
        assert any(x["cents"] == 1999 and x["cat"] == "Amazon" for x in c)
        assert any(x["cents"] == 20000 and x["kind"] == "skip" for x in c)
        assert not any(x["cents"] == 123456 for x in c)

        # The screen: choose a person first; Add needs a category on the check.
        page.goto(URL + "#/bank")
        page.wait_for_selector("#bank-files", state="attached")
        page.evaluate("() => HM.readBankScreenshots([])")
        assert errors == [], errors
        b.close()
    print("PASS")


if __name__ == "__main__":
    main()
