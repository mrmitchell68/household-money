"""hm-v1.17.0: "Looks right" on one phone clears the review on the other phone.
Two separate browser profiles stand in for Mitch's and Tonya's phones. The bank alerts link
is faked with the same rules as the hub script (reviewedSync), so Google is never contacted.
Run with the app served on 127.0.0.1:8788 (see README)."""
import json, time
from datetime import date
from playwright.sync_api import sync_playwright

URL = "http://127.0.0.1:8788/"
HUB = "https://script.google.com/macros/s/HUBHUBHUBHUBHUBHUBHUBHUB/exec"
TODAY = date.today().isoformat()
ENTRIES = [
    {"id": "bank-1a28aaa", "type": "spending", "date": TODAY, "amountCents": 4312, "category": "Groceries",
     "note": "FOOD LION #2626 · Chase 4321 (auto)", "createdAt": TODAY + "T10:00:00Z", "synced": True},
    {"id": "bank-1a28bbb", "type": "spending", "date": TODAY, "amountCents": 1999, "category": "Online",
     "note": "AMAZON · Citi 1111 (auto)", "createdAt": TODAY + "T11:00:00Z", "synced": True},
    {"id": "bank-1a28ccc", "type": "income", "date": TODAY, "amountCents": 125000, "who": "Tonya",
     "note": "Deposit · SECU 2222 (auto)", "createdAt": TODAY + "T12:00:00Z", "synced": True},
]
shared = {}
online = {"up": True}


def hub(route):
    req = route.request
    if req.url != HUB or req.method != "POST" or not online["up"]:
        return route.abort()
    body = json.loads(req.post_data)
    assert body["action"] == "reviewedSync", body
    if body.get("phoneId") not in ("phone-mitch-00000000000000", "phone-tonya-00000000000000"):
        return route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": False}))
    for i in body.get("ids") or []:
        shared.setdefault(i, int(time.time()))
    return route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True, "reviewed": shared}))


def phone(b, phone_id):
    ctx = b.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
    ctx.route("**/*", lambda r: hub(r) if "script.google.com" in r.request.url else (r.continue_() if "127.0.0.1" in r.request.url else r.abort()))
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(URL)
    page.evaluate("([s, p]) => { localStorage.setItem('householdMoney.entries.v1', s); localStorage.setItem('hm.push.v1', p); }",
                  [json.dumps(ENTRIES), json.dumps({"hub": HUB, "phoneId": phone_id, "publicKey": "x", "endpoint": "https://fcm.googleapis.com/x", "on": True})])
    page.reload()
    page.wait_for_selector("#view-home:not([hidden])")
    return page, errors


def new_count(page):
    return page.locator("#autos-new .entry").count()


def main():
    with sync_playwright() as p:
        b = p.chromium.launch(args=["--no-sandbox"])
        mitch, e1 = phone(b, "phone-mitch-00000000000000")
        tonya, e2 = phone(b, "phone-tonya-00000000000000")
        assert mitch.locator("#auto-banner-title").inner_text() == "3 new from bank emails"
        assert tonya.locator("#auto-banner-title").inner_text() == "3 new from bank emails"

        # Mitch approves one with "Looks right".
        mitch.goto(URL + "#/from-email")
        mitch.wait_for_selector("#view-autos:not([hidden])")
        mitch.locator('#autos-new .entry[data-id="bank-1a28aaa"] button', has_text="Looks right").click()
        mitch.wait_for_function("() => document.querySelectorAll('#autos-new .entry').length === 2")
        mitch.wait_for_function("() => JSON.parse(localStorage.getItem('hm.autoReviewedOut.v1') || '[]').length === 0")
        assert "bank-1a28aaa" in shared

        # Tonya opens the review screen (as from the notification): it's already gone there.
        tonya.goto(URL + "#/from-email")
        tonya.wait_for_function("() => document.querySelectorAll('#autos-new .entry').length === 2")
        assert tonya.locator('#autos-done .entry[data-id="bank-1a28aaa"]').count() == 1

        # Tonya taps "Mark all as reviewed": Mitch's phone clears on its next check (coming back to the app).
        tonya.locator("#autos-all-ok").click()
        tonya.wait_for_function("() => document.querySelectorAll('#autos-new .entry').length === 0")
        mitch.goto(URL + "#/")
        mitch.evaluate("() => document.dispatchEvent(new Event('visibilitychange'))")
        mitch.wait_for_function("() => document.getElementById('auto-banner').hidden === true")

        # Offline: the review waits on the phone and goes out once it can.
        for k in list(shared): del shared[k]
        online["up"] = False
        third, e3 = phone(b, "phone-tonya-00000000000000")
        third.goto(URL + "#/from-email")
        third.locator('#autos-new .entry[data-id="bank-1a28ccc"] button', has_text="Looks right").click()
        third.wait_for_timeout(500)
        assert "bank-1a28ccc" in third.evaluate("() => JSON.parse(localStorage.getItem('hm.autoReviewedOut.v1') || '[]')")
        online["up"] = True
        third.evaluate("() => window.dispatchEvent(new Event('online'))")
        third.wait_for_function("() => JSON.parse(localStorage.getItem('hm.autoReviewedOut.v1') || '[]').length === 0")
        assert "bank-1a28ccc" in shared

        assert not (e1 or e2 or e3), e1 + e2 + e3
        b.close()
    print("shared review tests passed")


if __name__ == "__main__":
    main()
