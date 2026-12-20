"""hm-v1.15.0: "New from bank emails" banner, review screen and entry tags.
Seeds a throwaway browser profile with made-up entries (two from the bank-email reader, one typed in).
Run with the app served on 127.0.0.1:8788 (see README)."""
import json
from datetime import date

from playwright.sync_api import sync_playwright

URL = "http://127.0.0.1:8788/"
TODAY = date.today().isoformat()
ENTRIES = [
    {"id": "bank-1a28aaa", "type": "spending", "date": TODAY, "amountCents": 4312, "category": "Needs review",
     "note": "FOOD LION #2626 · Chase 4321 (auto)", "createdAt": TODAY + "T10:00:00Z", "synced": True},
    {"id": "bank-1a28bbb", "type": "income", "date": TODAY, "amountCents": 125000, "who": "Mitch",
     "note": "Deposit · Wells Fargo 4557 (auto)", "createdAt": TODAY + "T11:00:00Z", "synced": True},
    {"id": "e-typed-1", "type": "spending", "date": TODAY, "amountCents": 999, "category": "Groceries",
     "note": "typed in", "createdAt": TODAY + "T12:00:00Z", "synced": True},
]


def main():
    with sync_playwright() as p:
        b = p.chromium.launch(args=["--no-sandbox"])
        ctx = b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, service_workers="block")
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", lambda r: r.abort() if "127.0.0.1" not in r.request.url else r.continue_())
        page.goto(URL)
        page.evaluate("(s) => { localStorage.setItem('householdMoney.entries.v1', s); }", json.dumps(ENTRIES))
        page.reload()
        page.wait_for_selector("#view-home:not([hidden])")

        banner = page.locator("#auto-banner")
        assert banner.is_visible(), "banner shows when there are new emailed entries"
        assert page.locator("#auto-banner-title").inner_text() == "2 new from bank emails"
        line = page.locator("#auto-banner-line").inner_text()
        assert "$43.12 spent" in line and "-$" not in line and "$1,250.00" in line and "1 needs a category" in line, line
        # Home list tags emailed entries only
        assert page.locator("#recent .auto-tag.new").count() == 2
        assert page.locator("#recent .auto-tag.needs").count() == 1
        assert page.locator('#recent .entry[data-id="e-typed-1"] .auto-tag').count() == 0

        banner.click()
        page.wait_for_selector("#view-autos:not([hidden])")
        assert page.locator("#autos-new .entry").count() == 2
        assert page.locator("#autos-all-ok").is_visible()
        # "Looks right" on the deposit
        page.locator('#autos-new .entry[data-id="bank-1a28bbb"] button', has_text="Looks right").click()
        assert page.locator("#autos-new .entry").count() == 1
        assert page.locator('#autos-done .entry[data-id="bank-1a28bbb"]').count() == 1

        # editing the purchase (picking a category) counts as reviewing it
        page.locator('#autos-new .entry[data-id="bank-1a28aaa"] button', has_text="Edit").click()
        page.wait_for_selector("#view-spend:not([hidden])")
        # saving with an error (no amount) does not count as reviewed
        amt = page.locator("#spend-amount").input_value()
        page.fill("#spend-amount", "")
        page.locator("#view-spend button[type=submit]").first.click()
        assert page.locator("#spend-error").inner_text().strip(), "shows the amount error"
        assert page.evaluate("() => !JSON.parse(localStorage.getItem('hm.autoReviewed.v1') || '{}')['bank-1a28aaa']")
        page.fill("#spend-amount", amt)
        page.locator('#cat-chips label', has_text="Groceries").first.click()
        page.locator("#view-spend button[type=submit]").first.click()
        page.wait_for_selector("#view-home:not([hidden])")
        assert banner.is_hidden(), "banner goes away when nothing new is left"
        # hm-v1.18.0: the edited entry gets a new id (still "bank-") so the other phone picks up the edit
        saved = page.evaluate("() => JSON.parse(localStorage.getItem('householdMoney.entries.v1')).find(e => e.amountCents === 4312)")
        assert saved["category"] == "Groceries" and saved["id"].startswith("bank-") and saved["id"] != "bank-1a28aaa", saved
        assert page.evaluate("(id) => !!JSON.parse(localStorage.getItem('hm.autoReviewed.v1') || '{}')[id]", saved["id"])
        assert page.locator("#recent .auto-tag.new").count() == 0
        assert page.locator("#recent .auto-tag").count() == 2, "still marked as from a bank email"

        # survives a reload; a new emailed entry brings the banner back
        page.evaluate("""() => { const l = JSON.parse(localStorage.getItem('householdMoney.entries.v1'));
          l.push({id:'bank-1a28ccc', type:'spending', date:l[0].date, amountCents:500, category:'Online', note:'AMAZON · Citi 1111 (auto)', createdAt:'2099-01-01T00:00:00Z', synced:true});
          localStorage.setItem('householdMoney.entries.v1', JSON.stringify(l)); }""")
        page.reload()
        page.wait_for_selector("#view-home:not([hidden])")
        assert page.locator("#auto-banner-title").inner_text() == "1 new from bank email"
        assert "need" not in page.locator("#auto-banner-line").inner_text()
        assert errors == [], errors
        b.close()
    print("bank email review: OK")


if __name__ == "__main__":
    main()
