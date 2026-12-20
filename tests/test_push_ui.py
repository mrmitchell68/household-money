"""Settings -> Notifications (hm-v1.16.0). The push service and the bank alerts link are faked,
so Google is never contacted. Checks the sync key goes only to the bank alerts link when
turning on, the service worker's saved settings never hold it, and Test and Turn off work."""
import json
from playwright.sync_api import sync_playwright

URL = "http://127.0.0.1:8788/"
SYNC = "https://script.google.com/macros/s/SYNCSYNCSYNCSYNCSYNCSYNC/exec"
HUB = "https://script.google.com/macros/s/HUBHUBHUBHUBHUBHUBHUBHUB/exec"
KEY = "test-sync-key-0000"
# A valid P-256 public key (uncompressed point), base64url.
PUB = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM"

STUB = """
(() => {
  const fake = { endpoint: 'https://fcm.googleapis.com/fcm/send/fake-phone-123456', options: {},
    unsubscribe: () => { window.__unsubscribed = true; window.__sub = null; localStorage.removeItem('__fakesub'); return Promise.resolve(true); } };
  // Like a real phone, the subscription lasts across reloads.
  window.__sub = localStorage.getItem('__fakesub') ? fake : null;
  PushManager.prototype.getSubscription = function () { return Promise.resolve(window.__sub); };
  PushManager.prototype.subscribe = function (o) {
    window.__subscribeKeyLen = new Uint8Array(o.applicationServerKey).length;
    fake.options = { applicationServerKey: new Uint8Array(o.applicationServerKey).buffer };
    localStorage.setItem('__fakesub', '1');
    window.__sub = fake; return Promise.resolve(fake);
  };
})();
"""


def main():
    with sync_playwright() as p:
        b = p.chromium.launch(channel="chrome", headless=True)
        ctx = b.new_context(permissions=["notifications"])
        ctx.add_init_script(STUB)
        posts, gets, other = [], [], []

        def hub(route):
            req = route.request
            if req.url.startswith(HUB) and req.method == "GET":
                gets.append(req.url)
                return route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True, "publicKey": PUB}))
            if req.url == HUB and req.method == "POST":
                body = json.loads(req.post_data)
                if body.get("action") == "reviewedSync":   # hm-v1.17.0 shared review; tested in test_shared_review.py
                    return route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True, "reviewed": {}}))
                posts.append(body)
                return route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True}))
            other.append(req.url)
            return route.abort()

        ctx.route("**/*script.google.com/**", hub)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(URL)
        page.wait_for_function("() => window.HM && HM.setSyncConfig")
        page.evaluate("() => navigator.serviceWorker.ready")
        page.goto(URL + "#/settings")
        status = page.locator("#push-status")
        assert "Off on this phone" in status.inner_text(), status.inner_text()

        # Sync must be connected first.
        page.fill("#push-hub", HUB)
        page.click("#push-on")
        assert "Connect Sync" in status.inner_text()
        assert posts == [] and gets == []

        assert page.evaluate("(a) => HM.setSyncConfig(a[0], a[1])", [SYNC, KEY]) == ""
        # The sync address is refused as the bank alerts link.
        page.fill("#push-hub", SYNC)
        page.click("#push-on")
        assert "sync address" in status.inner_text()
        page.fill("#push-hub", "https://evil.example.com/exec")
        page.click("#push-on")
        assert "must start with" in status.inner_text()

        # Turn on.
        page.fill("#push-hub", HUB)
        page.click("#push-on")
        page.wait_for_function("() => /^On\\./.test(document.getElementById('push-status').textContent)")
        assert gets and gets[0] == HUB + "?action=pushKey", gets
        assert page.evaluate("() => window.__subscribeKeyLen") == 65
        sub = posts[-1]
        assert sub["action"] == "pushSubscribe" and sub["key"] == KEY, sub
        assert sub["endpoint"] == "https://fcm.googleapis.com/fcm/send/fake-phone-123456"
        assert len(sub["phoneId"]) >= 22
        assert page.is_visible("#push-test") and page.is_visible("#push-off")

        # What the service worker reads: hub, phone code, public key. No sync key.
        cfg = page.evaluate("""async () => {
          const c = await caches.open('hm-push'); const r = await c.match('./__push-config'); return r ? await r.text() : '';
        }""")
        assert KEY not in cfg and json.loads(cfg) == {"hub": HUB, "phoneId": sub["phoneId"], "publicKey": PUB}, cfg
        assert KEY not in page.evaluate("() => localStorage.getItem('hm.push.v1')")

        # Test notification uses only the phone code.
        page.click("#push-test")
        page.wait_for_function("() => /Test sent/.test(document.getElementById('push-status').textContent)")
        assert posts[-1] == {"action": "pushTest", "phoneId": sub["phoneId"]}, posts[-1]

        # Reload keeps the same phone code and does not sign up again (address unchanged).
        n = len(posts)
        page.reload()
        page.wait_for_timeout(5000)
        assert len(posts) == n, posts[n:]
        page.goto(URL + "#/settings")
        assert page.input_value("#push-hub") == HUB
        assert "On." in status.inner_text()

        # Turn off.
        page.click("#push-off")
        page.wait_for_function("() => /Off on this phone/.test(document.getElementById('push-status').textContent)")
        assert posts[-1] == {"action": "pushUnsubscribe", "phoneId": sub["phoneId"]}
        assert page.evaluate("() => window.__unsubscribed") is True
        assert page.evaluate("() => localStorage.getItem('hm.push.v1')") is None
        assert page.evaluate("async () => !!(await (await caches.open('hm-push')).match('./__push-config'))") is False
        assert not page.is_visible("#push-test")

        assert other == [], other
        assert errors == [], errors
        b.close()
    print("push settings tests passed")


if __name__ == "__main__":
    main()
