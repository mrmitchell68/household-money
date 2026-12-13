"""Sync safety (hm-v1.13.0): no secrets in the code, the key and photo data never sit in the
localStorage queue, entries are only marked synced once a pull shows them, and a bad pull
cannot wipe entries. System Chrome; Google is never contacted."""
import re
from pathlib import Path
from playwright.sync_api import sync_playwright

URL = "http://127.0.0.1:8788/"
ROOT = Path(__file__).resolve().parent.parent


def check_no_secrets():
    for path in [ROOT / "index.html", ROOT / "sw.js", ROOT / "README.md"]:
        text = path.read_text()
        assert not re.search(r"script\.google\.com/macros/s/[A-Za-z0-9_-]{20,}", text), path
        assert "hm-7k3p9q2m4n8r" not in text, path


def entry(i, synced):
    return {"id": "e%d" % i, "type": "spending", "date": "2026-12-01", "category": "Groceries",
            "amountCents": 100 + i, "note": "", "createdAt": "2026-12-01T12:00:00.000Z",
            "hasPhoto": False, "receiptName": "", "synced": synced}


def remote(i):
    return {"id": "e%d" % i, "type": "spending", "date": "2026-12-01", "category": "Groceries", "amountCents": 100 + i}


def main():
    check_no_secrets()
    with sync_playwright() as p:
        b = p.chromium.launch(channel="chrome", headless=True)
        ctx = b.new_context()
        hits = []
        ctx.route("**/*script.google.com/**", lambda route: (hits.append(route.request.url), route.abort()))
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(URL)
        page.wait_for_function("() => window.HM && HM.mergePulledEntries")

        # Settings: bad values refused, good values kept on this phone only.
        cfg = page.evaluate("""() => {
          const bad1 = HM.setSyncConfig('https://evil.example.com/exec', 'abcdefghijklmnop');
          const bad2 = HM.setSyncConfig('https://script.google.com/macros/s/AAAAAAAAAAAAAAAAAAAAAAAA/exec', 'short');
          const before = HM.syncConfigured();
          const ok = HM.setSyncConfig(' https://script.google.com/macros/s/AAAAAAAAAAAAAAAAAAAAAAAA/exec ', 'abcdefghijklmnop');
          const after = HM.syncConfigured();
          const stored = localStorage.getItem('hm.sync.url');
          HM.forgetSyncConfig();
          return { bad1, bad2, before, ok, after, stored, gone: !HM.syncConfigured() && !localStorage.getItem('hm.sync.token') };
        }""")
        print("CONFIG", cfg)
        assert cfg["bad1"] and cfg["bad2"] and cfg["before"] is False
        assert cfg["ok"] == "" and cfg["after"] is True and cfg["gone"] is True
        assert cfg["stored"] == "https://script.google.com/macros/s/AAAAAAAAAAAAAAAAAAAAAAAA/exec"

        # Queue: key stripped, photo data moved to IndexedDB, repeat saves of one entry collapse.
        q = page.evaluate("""async () => {
          localStorage.removeItem('hm.syncQueue');
          HM.enqueueSync({ token: 'secret-key-123', id: 'x1', kind: 'Spending', amount: 1 });
          HM.enqueueSync({ token: 'secret-key-123', id: 'x1', kind: 'Spending', amount: 2 });
          HM.enqueueSync({ action: 'saveReceipt', token: 'secret-key-123', name: 'r.jpg', mime: 'image/jpeg', data: '/9j/4AAQ' });
          const raw = localStorage.getItem('hm.syncQueue');
          const list = JSON.parse(raw);
          const rec = list.find(p => p.action === 'saveReceipt');
          await new Promise(r => setTimeout(r, 200));
          const held = await HM.idbGet(rec.ref);
          localStorage.removeItem('hm.syncQueue');
          return { n: list.length, amount: list[0].amount, hasSecret: raw.includes('secret-key'), hasData: raw.includes('/9j/'), held: held && held.data };
        }""")
        print("QUEUE", q)
        assert q["n"] == 2 and q["amount"] == 2
        assert q["hasSecret"] is False and q["hasData"] is False and q["held"] == "/9j/4AAQ"

        # Pull merge rules.
        def run(local, remote_list):
            page.evaluate("(local) => localStorage.setItem('householdMoney.entries.v1', JSON.stringify(local))", local)
            page.reload()
            page.wait_for_function("() => window.HM && HM.mergePulledEntries")
            return page.evaluate("""(remoteList) => {
              const res = HM.mergePulledEntries(remoteList);
              const after = JSON.parse(localStorage.getItem('householdMoney.entries.v1'));
              return { res, ids: after.map(e => e.id).sort(), synced: after.filter(e => e.synced).map(e => e.id).sort() };
            }""", remote_list)

        # 1. Unconfirmed entry is never deleted just because the sheet lacks it; confirmed ones get marked.
        r1 = run([entry(1, False), entry(2, False)], [remote(1)])
        print("CONFIRM", r1)
        assert r1["ids"] == ["e1", "e2"] and r1["synced"] == ["e1"]

        # 2. Empty pull never wipes synced entries.
        r2 = run([entry(i, True) for i in range(1, 6)], [])
        print("EMPTY_PULL", r2)
        assert r2["ids"] == ["e1", "e2", "e3", "e4", "e5"] and r2["res"]["heldBack"] == 5

        # 3. A big sudden drop is held back.
        r3 = run([entry(i, True) for i in range(1, 11)], [remote(1), remote(2)])
        print("BIG_DROP", r3)
        assert len(r3["ids"]) == 10 and r3["res"]["heldBack"] == 8

        # 4. A normal delete from the other phone still goes through.
        r4 = run([entry(i, True) for i in range(1, 11)], [remote(i) for i in range(1, 10)])
        print("ONE_DELETE", r4)
        assert "e10" not in r4["ids"] and len(r4["ids"]) == 9 and r4["res"]["heldBack"] == 0

        # 5. The Settings form shows "Not connected" by default.
        page.goto(URL + "#/settings")
        page.wait_for_selector("#sync-form")
        status = page.locator("#sync-form-status").text_content()
        print("FORM", status)
        assert "Not connected" in status

        assert errors == [], errors
        assert hits == [], hits
        b.close()
    print("PASS")


if __name__ == "__main__":
    main()
