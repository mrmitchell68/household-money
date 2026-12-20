"""hm-v1.18.0: an edit on one phone reaches the other phone.
Two browser profiles stand in for Mitch's and Tonya's phones, sharing a fake sheet that follows
the sheet script's rules (save by id, delete by id, JSONP pull). Google is never contacted.
Run with the app served on 127.0.0.1:8788 (see README)."""
import json, re
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

URL = "http://127.0.0.1:8788/"
SYNC = "https://script.google.com/macros/s/SYNCSYNCSYNCSYNCSYNCSYNC/exec"
KEY = "test-sync-key-0000000"
sheet = {}
deletes = []


def to_remote(p):
    kind = {"Spending": "spending", "Income": "income", "Savings": "savings"}[p["kind"]]
    return {"id": p["id"], "type": kind, "date": p["date"], "amountCents": round(p["amount"] * 100),
            "who": p.get("who", ""), "category": p.get("category", ""), "note": p.get("note", ""),
            "receiptName": p.get("receipt", "")}


def fake(route):
    req = route.request
    if req.method == "POST":
        p = json.loads(req.post_data)
        assert p.get("token") == KEY
        if p.get("action") == "delete":
            deletes.append(p["id"]); sheet.pop(p["id"], None)
        elif not p.get("action") and p.get("id"):
            sheet[p["id"]] = to_remote(p)
        return route.fulfill(status=200, body="ok")
    q = parse_qs(urlparse(req.url).query)
    cb = q["callback"][0]
    body = cb + "(" + json.dumps({"entries": list(sheet.values()), "categories": [], "reminders": []}) + ")"
    return route.fulfill(status=200, content_type="application/javascript", body=body)


def phone(b):
    ctx = b.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
    ctx.route("**/*", lambda r: fake(r) if r.request.url.startswith(SYNC) else (r.continue_() if "money.test" in r.request.url else r.abort()))
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    # The app skips the sheet on localhost/127.0.0.1, so serve it as a normal host name.
    page.goto(URL)
    page.wait_for_function("() => window.HM && HM.setSyncConfig")
    return page, errors


def entries(page):
    return page.evaluate("() => JSON.parse(localStorage.getItem('householdMoney.entries.v1') || '[]')")


def main():
    sheet.update({
        "e-food": {"id": "e-food", "type": "spending", "date": "2026-12-18", "amountCents": 4312, "category": "Groceries", "note": "Food Lion", "who": "", "receiptName": ""},
        "e-pay": {"id": "e-pay", "type": "income", "date": "2026-12-18", "amountCents": 125000, "who": "Mitch", "category": "", "note": "Paycheck", "receiptName": ""},
        "bank-abc": {"id": "bank-abc", "type": "spending", "date": "2026-12-19", "amountCents": 1999, "category": "Needs review", "note": "AMAZON · Citi 1111 (auto)", "who": "", "receiptName": ""},
    })
    with sync_playwright() as p:
        b = p.chromium.launch(args=["--no-sandbox", "--host-resolver-rules=MAP money.test 127.0.0.1"])
        global URL
        URL = "http://money.test:8788/"
        mitch, e1 = phone(b)
        tonya, e2 = phone(b)
        for pg in (mitch, tonya):
            assert pg.evaluate("([u, k]) => HM.setSyncConfig(u, k)", [SYNC, KEY]) == ""
            pg.reload()
            pg.wait_for_function("() => JSON.parse(localStorage.getItem('householdMoney.entries.v1') || '[]').length === 3")

        # Mitch fixes the spending amount and the paycheck amount.
        mitch.goto(URL + "#/spend/e-food")
        mitch.fill("#spend-amount", "45.00")
        mitch.click("#spend-save")
        mitch.wait_for_selector("#view-home:not([hidden])")
        mitch.goto(URL + "#/income/e-pay")
        mitch.fill("#income-amount", "1300.00")
        mitch.locator("#income-form button[type=submit]").click()
        mitch.wait_for_selector("#view-home:not([hidden])")
        mitch.wait_for_function("() => true")
        mitch.wait_for_timeout(1500)
        assert "e-food" in deletes and "e-pay" in deletes, deletes
        amounts = sorted(e["amountCents"] for e in sheet.values())
        assert amounts == [1999, 4500, 130000], amounts
        assert len(sheet) == 3, sheet.keys()

        # Tonya's phone gets the edits on its next check, with no leftover old copies.
        tonya.evaluate("() => document.dispatchEvent(new Event('visibilitychange'))")
        tonya.wait_for_function("() => { const l = JSON.parse(localStorage.getItem('householdMoney.entries.v1') || '[]'); return l.length === 3 && l.some(e => e.amountCents === 4500) && l.some(e => e.amountCents === 130000); }")
        t = entries(tonya)
        assert not any(e["id"] in ("e-food", "e-pay") for e in t), t
        food = [e for e in t if e["amountCents"] == 4500][0]
        assert food["category"] == "Groceries" and food["note"] == "Food Lion"

        # Tonya fixes the category on the bank-email entry. It stays a bank-email entry, counts as
        # reviewed, and Mitch sees the new category.
        tonya.goto(URL + "#/spend/bank-abc")
        tonya.locator('#cat-chips label', has_text="Online").first.click()
        tonya.click("#spend-save")
        tonya.wait_for_selector("#view-home:not([hidden])")
        tonya.wait_for_timeout(1500)
        new_bank = [e for e in sheet.values() if e["amountCents"] == 1999]
        assert len(new_bank) == 1 and new_bank[0]["id"].startswith("bank-") and new_bank[0]["id"] != "bank-abc", new_bank
        assert new_bank[0]["category"] == "Online"
        reviewed = tonya.evaluate("() => JSON.parse(localStorage.getItem('hm.autoReviewed.v1') || '{}')")
        assert new_bank[0]["id"] in reviewed, reviewed
        mitch.evaluate("() => document.dispatchEvent(new Event('visibilitychange'))")
        mitch.wait_for_function("(id) => JSON.parse(localStorage.getItem('householdMoney.entries.v1') || '[]').some(e => e.id === id && e.category === 'Online')", arg=new_bank[0]["id"])
        assert len(entries(mitch)) == 3

        assert not (e1 or e2), e1 + e2
        b.close()
    print("edit sync tests passed")


if __name__ == "__main__":
    main()
