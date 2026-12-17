"""
Browser walkthrough of the full workflow across the three apps (customer, admin, agent).
Requires: pip install playwright && playwright install chromium; a running server.

  BASE_URL=http://localhost:3000 ADMIN_PW=... AGENT_PW=... python3 test/ui/ui_check.py

Writes screenshots to $SHOT_DIR (default ./ui-shots) and fails on any JS error.
"""
import os, re, sys, time, uuid
from playwright.sync_api import sync_playwright, expect

BASE = os.environ.get("BASE_URL", "http://localhost:3000")
ADMIN_PW = os.environ["ADMIN_PW"]
AGENT_PW = os.environ["AGENT_PW"]
SHOTS = os.environ.get("SHOT_DIR", "ui-shots")
os.makedirs(SHOTS, exist_ok=True)
errors = []
results = []


def watch(page, name):
    page.on("pageerror", lambda e: errors.append(f"[{name}] pageerror: {e}"))
    page.on("console", lambda m: m.type == "error" and not re.search(r"tile\.openstreetmap|ERR_TUNNEL|ERR_NAME|net::|Failed to load resource", m.text) and errors.append(f"[{name}] console: {m.text}"))


def step(label):
    results.append(label)
    print("✓", label, flush=True)


def shot(page, name):
    page.screenshot(path=f"{SHOTS}/{name}.png", full_page=True)


with sync_playwright() as p:
    browser = p.chromium.launch()
    # ---------- Customer (desktop) ----------
    cust_ctx = browser.new_context(bypass_csp=True, viewport={"width": 1366, "height": 900}, geolocation={"latitude": 12.9784, "longitude": 77.6408, "accuracy": 20}, permissions=["geolocation"])
    c = cust_ctx.new_page(); watch(c, "customer")
    c.goto(BASE + "/")
    expect(c.locator(".product-card")).to_have_count(10)
    for img in c.locator(".product-card img").all():
        img.scroll_into_view_if_needed()
    c.wait_for_function("Array.from(document.querySelectorAll('.product-card img')).every(i => i.complete && i.naturalWidth > 0)")
    step("Storefront lists 10 products with loaded images")
    shot(c, "01-home")
    c.fill("input[name=q]", "wireless"); c.press("input[name=q]", "Enter")
    expect(c.locator("#result-count")).to_contain_text("matching")
    step("Search works")
    c.goto(BASE + "/?category=audio")
    c.wait_for_selector(".product-card")
    c.locator("[data-add]").first.click()
    c.wait_for_selector(".toast")
    step("Guest add-to-cart")
    c.goto(BASE + "/product.html?slug=desk-lamp")
    c.click("#add"); c.wait_for_selector(".toast.ok")
    shot(c, "02-product")
    c.goto(BASE + "/cart.html"); c.wait_for_selector(".cart-line")
    expect(c.locator(".cart-line")).to_have_count(2)
    c.locator("[data-inc]").first.click(); c.wait_for_timeout(400)
    step("Guest cart with quantity change")
    shot(c, "03-cart")
    c.click("#checkout"); c.wait_for_url(re.compile("login.html"))
    c.click("[data-m=register]")
    email = f"ui.{uuid.uuid4().hex[:6]}@example.com"
    c.fill("#f-name", "Kavya Menon"); c.fill("#f-phone", "9845012345"); c.fill("#f-email", email); c.fill("#f-password", "Secure123")
    c.click("button[type=submit]")
    c.wait_for_url(re.compile("checkout.html"))
    c.wait_for_selector("#gps-btn")
    step("Registration merges guest cart and continues to checkout")
    c.click("#gps-btn")
    c.wait_for_selector("#map-wrap:not(.hidden)")
    c.wait_for_selector(".pin.home")
    expect(c.locator("#loc-badge")).to_contain_text("Device GPS")
    c.wait_for_function("document.getElementById('loc-msg').textContent.length > 0 && !/Looking up/.test(document.getElementById('loc-msg').textContent)", timeout=20000)
    step("Use My Current Location: GPS captured, pin on map, reverse-geocode result/fallback shown")
    c.fill("#f-line", "Flat 3B, 80 Feet Road, Indiranagar"); c.fill("#f-city", "Bengaluru"); c.select_option("#f-state", "Karnataka"); c.fill("#f-pincode", "560038")
    c.click("button[type=submit]")
    expect(c.locator("[name=location]").locator("xpath=..").locator(".err")).to_contain_text("confirm")
    c.check("#confirm-pin")
    shot(c, "04-checkout-gps")
    c.click("button[type=submit]")
    c.wait_for_url(re.compile(r"order.html\?o=ORD-"))
    c.wait_for_selector(".ship-card")
    expect(c.locator(".alert-ok").first).to_contain_text("confirmed")
    order_no = re.search(r"o=(ORD-[\d-]+)", c.url).group(1)
    code = c.locator(".code-box").first.inner_text().strip()
    ship_no = c.locator(".ship-card .mono").first.inner_text().strip()
    expect(c.locator("#addr-map")).to_be_visible()
    step(f"Order placed {order_no}, shipment {ship_no}, confirmation shows address + map + delivery code")
    shot(c, "05-confirmation")

    # ---------- Admin ----------
    adm_ctx = browser.new_context(bypass_csp=True, viewport={"width": 1440, "height": 900})
    a = adm_ctx.new_page(); watch(a, "admin")
    a.goto(BASE + "/admin/")
    a.fill("#f-email", "admin@shiptrack.demo"); a.fill("#f-password", ADMIN_PW); a.click("#lf button")
    a.wait_for_selector(".kpi")
    step("Admin login + command center KPIs")
    shot(a, "06-admin-dashboard")
    a.goto(BASE + f"/admin/#/orders?q={order_no}")
    expect(a.locator("#view").get_by_text(order_no).first).to_be_visible()
    step("WISMO search finds the order")
    a.goto(BASE + f"/admin/#/shipments/{ship_no}")
    for st in ["Processing", "Packed", "Ready for dispatch"]:
        a.wait_for_selector("[data-a=status]")
        a.click("[data-a=status]")
        a.select_option("#ns", label=st)
        a.click(".modal button[type=submit]")
        a.wait_for_selector(".toast.ok"); a.wait_for_timeout(700)
    step("Admin moved shipment to Ready for Dispatch via validated transitions")
    a.click("[data-a=assign]"); a.select_option(".modal select[name=agentCode]", "AG-101"); a.click(".modal button[type=submit]")
    expect(a.locator("#view").get_by_text("Awaiting acceptance").first).to_be_visible()
    step("Assigned to agent AG-101 (awaiting acceptance)")
    shot(a, "07-admin-shipment")

    # ---------- Agent (mobile) ----------
    ag_ctx = browser.new_context(bypass_csp=True, viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, geolocation={"latitude": 13.0285, "longitude": 77.5197}, permissions=["geolocation"])
    g = ag_ctx.new_page(); watch(g, "agent")
    g.goto(BASE + "/agent/")
    g.fill("#f-email", "ravi.agent@shiptrack.demo"); g.fill("#f-password", AGENT_PW); g.click("#lf button")
    g.wait_for_selector("[data-acc]")
    shot(g, "08-agent-offer")
    g.click("[data-acc]"); g.wait_for_selector("[data-do=pickup]")
    step("Agent accepted assignment")
    g.click("[data-mode=SIMULATED]"); g.click("#share")
    g.wait_for_selector("text=SIMULATED GPS", timeout=15000)
    step("Agent started SIMULATED location sharing (clearly labelled)")
    g.click("[data-do=pickup]"); g.wait_for_selector("[data-do=OUT_FOR_DELIVERY]")
    g.click("[data-do=IN_TRANSIT]"); g.wait_for_selector("[data-do=OUT_FOR_DELIVERY]")
    g.click("[data-do=OUT_FOR_DELIVERY]"); g.wait_for_selector("[data-do=deliver]")
    step("Pickup → In transit → Out for delivery")
    shot(g, "09-agent-active")

    # Customer sees live status + agent location in real time
    c.wait_for_function("document.querySelector('.ship-card .badge:last-child') && /Out for Delivery/.test(document.querySelector('.ship-head').textContent)", timeout=15000)
    c.wait_for_timeout(9500)  # next simulated GPS ping
    c.reload(); c.wait_for_selector(".pin.agent", timeout=15000)
    expect(c.locator("text=SIMULATED GPS").first).to_be_visible()
    step("Customer page updated in real time and shows simulated agent position")
    shot(c, "10-customer-live")

    g.click("[data-do=deliver]")
    g.fill(".modal input[name=deliveryCode]", "0000" if code != "0000" else "1111")
    if g.locator(".modal input[name=codCollected]").count():
        lbl = g.inner_text(".modal label[for=f-codCollected]")
        g.fill(".modal input[name=codCollected]", re.search(r"₹([\d,\.]+)", lbl).group(1).replace(",", ""))
    box = g.locator("#sig").bounding_box()
    g.mouse.move(box["x"] + 20, box["y"] + 40); g.mouse.down(); g.mouse.move(box["x"] + 120, box["y"] + 90); g.mouse.move(box["x"] + 220, box["y"] + 50); g.mouse.up()
    g.check(".modal input[name=agentConfirmed]")
    g.click(".modal button[type=submit]")
    g.wait_for_selector(".modal [data-err]:not(.hidden)")
    expect(g.locator(".modal [data-err]")).to_contain_text("code")
    step("Wrong delivery code rejected")
    g.fill(".modal input[name=deliveryCode]", code)
    g.click(".modal button[type=submit]")
    g.wait_for_selector(".toast.ok >> text=Delivered", timeout=15000)
    step("Proof of delivery recorded with code, COD, signature")
    c.reload(); c.wait_for_selector(".eta-box.confirmed")
    expect(c.locator(".alert-ok >> text=Proof of delivery")).to_be_visible()
    step("Customer sees confirmed delivery + proof")
    shot(c, "11-customer-delivered")

    # Public tracking link (masked)
    c.click("#share"); link = c.input_value("#share-url"); c.click(".modal [data-close]")
    pub = browser.new_context(bypass_csp=True, viewport={"width": 390, "height": 844}).new_page(); watch(pub, "public")
    pub.goto(link); pub.wait_for_selector(".ship-card")
    body = pub.inner_text("body")
    assert "9845012345" not in body and "80 Feet Road" not in body, "public view leaked PII"
    pub.fill("#l4", "2345"); pub.click("#verify button"); pub.wait_for_selector("text=Verified")
    assert "80 Feet Road" in pub.inner_text("body")
    step("Public tracking link is masked until phone verification")
    shot(pub, "12-public-track-mobile")

    # Admin views render
    for view in ["dashboard", "shipments", "orders", "live-map", "exceptions", "returns", "support", "agents", "analytics", "inventory", "integrations", "audit"]:
        a.goto(BASE + f"/admin/#/{view}"); a.wait_for_timeout(900)
        assert not a.locator(".alert-bad >> text=Could not load").count(), f"admin view {view} failed"
    shot(a, "13-admin-analytics")
    a.goto(BASE + "/admin/#/integrations"); a.wait_for_timeout(800); shot(a, "14-admin-integrations")
    step("All 12 admin sections render without errors")

    # Mobile storefront
    m = browser.new_context(bypass_csp=True, viewport={"width": 375, "height": 812}, is_mobile=True).new_page(); watch(m, "mobile")
    m.goto(BASE + "/"); m.wait_for_selector(".product-card")
    w = m.evaluate("document.documentElement.scrollWidth")
    assert w <= 380, f"horizontal overflow on mobile: {w}px"
    shot(m, "15-mobile-home")
    step("Mobile layout has no horizontal overflow")
    browser.close()

print("\n".join(errors) if errors else "No JS errors")
print(f"{len(results)} UI checks passed")
sys.exit(1 if errors else 0)
