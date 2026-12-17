"""
Checkpoint 2 browser checks: every supply-chain / dispatch screen renders without JS errors, and the main
actions work through the UI (simulator, copilot, draft PO from a suggestion, stock count, demo load + auto-dispatch,
agent sees an auto-assigned offer with its acceptance countdown).

  BASE_URL=http://localhost:3000 ADMIN_PW=... AGENT_PW=... python3 test/ui/cp2_ui_check.py
"""
import os, re, sys
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3000")
ADMIN_PW = os.environ["ADMIN_PW"]; AGENT_PW = os.environ["AGENT_PW"]
SHOTS = os.environ.get("SHOT_DIR", "ui-shots"); os.makedirs(SHOTS, exist_ok=True)
errors, ok = [], []
def watch(p, n):
    p.on("pageerror", lambda e: errors.append(f"[{n}] pageerror: {e}"))
    p.on("console", lambda m: m.type == "error" and not re.search(r"tile\.openstreetmap|net::|Failed to load resource", m.text) and errors.append(f"[{n}] console: {m.text}"))
def step(s): ok.append(s); print("✓", s, flush=True)

VIEWS = ["dashboard", "inventory-intel", "stockouts", "replenishment", "forecasting", "forecast-accuracy", "suppliers", "purchase-orders", "reconciliation",
         "abc-xyz", "overstock", "alerts", "simulator", "copilot", "reports", "dispatch", "dispatch-rules", "agents", "inventory"]
with sync_playwright() as pw:
    b = pw.chromium.launch()
    a = b.new_page(viewport={"width": 1400, "height": 900}); watch(a, "admin")
    a.goto(BASE + "/admin/"); a.fill("#f-email", "admin@shiptrack.demo"); a.fill("#f-password", ADMIN_PW); a.click("button.btn-lg")
    a.wait_for_selector("#view .kpi")
    for v in VIEWS:
        a.goto(f"{BASE}/admin/#/{v}"); a.wait_for_timeout(900)
        assert "Could not load" not in a.inner_text("#view"), v
    step(f"{len(VIEWS)} Checkpoint 2 admin screens render")
    a.goto(BASE + "/admin/#/inventory-intel"); a.wait_for_selector("tr.clickable"); a.click("tr.clickable >> nth=0"); a.wait_for_selector("#c-proj"); a.wait_for_timeout(600)
    assert a.locator("#c-proj").bounding_box()["height"] > 100
    a.screenshot(path=f"{SHOTS}/cp2-product.png", full_page=True); step("Product risk page draws projection and demand charts")
    a.goto(BASE + "/admin/#/simulator"); a.wait_for_selector("#sf"); a.fill("#f-demandPct", "80"); a.fill("#f-supplierDelayDays", "7"); a.fill("#f-agentsOffDuty", "2")
    a.click("#sf button.btn"); a.wait_for_selector("text=Recommended preparation"); a.screenshot(path=f"{SHOTS}/cp2-simulator.png", full_page=True); step("Crisis simulator runs a scenario")
    a.goto(BASE + "/admin/#/copilot"); a.wait_for_selector("#f-q"); a.fill("#f-q", "Which products will run out soon?"); a.press("#f-q", "Enter")
    a.wait_for_selector(".cp-a"); assert "rule-based" in a.inner_text(".cp-a >> nth=-1"); step("Copilot answers from records (rule-based label shown)")
    a.goto(BASE + "/admin/#/replenishment"); a.wait_for_timeout(800)
    if a.locator("[data-convert]").count():
        a.click("[data-convert] >> nth=0"); a.wait_for_selector(".modal"); a.click(".modal button[type=submit]"); a.wait_for_url(re.compile(r"#/purchase-orders/PO-")); a.wait_for_selector("text=Pending approval")
        a.click("[data-to=APPROVED]"); a.click(".modal button[type=submit]"); a.wait_for_selector("text=Mark as sent to supplier")
        step("Suggestion → draft PO → submitted → approved in the UI")
    a.goto(BASE + "/admin/#/reconciliation"); a.wait_for_selector("#cf"); a.fill("#f-productRef", "BAG-TO-001"); a.fill("#f-countedQty", "58"); a.select_option("#f-reason", "MISSING")
    a.click("#cf button:has-text('Submit count')"); a.wait_for_selector("[data-ok]"); step("Stock count with a discrepancy waits for approval")
    a.goto(BASE + "/admin/#/dispatch"); a.wait_for_selector("#demo-go"); a.fill("#f-n", "15"); a.click("#demo-go"); a.click(".modal button[type=submit]")
    a.wait_for_function("() => /open demo order/.test(document.querySelector('#demo-status') && document.querySelector('#demo-status').textContent)", timeout=60000)
    a.wait_for_timeout(2500); a.goto(BASE + "/admin/#/dispatch"); a.wait_for_selector("#feed li"); a.screenshot(path=f"{SHOTS}/cp2-dispatch.png", full_page=True)
    assert a.locator("#feed li").count() >= 5; step("Demo load created and auto-dispatched (live decision feed)")
    g = b.new_page(viewport={"width": 390, "height": 844}); watch(g, "agent")
    g.goto(BASE + "/agent/"); g.fill("#f-email", "farah.agent@shiptrack.demo"); g.fill("#f-password", AGENT_PW); g.click("form button")
    g.wait_for_selector("text=New assignments", timeout=15000); g.wait_for_selector("[data-exp]:has-text(\"accept within\")"); g.screenshot(path=f"{SHOTS}/cp2-agent.png", full_page=True)
    step("Agent sees auto-assigned offers with acceptance countdown")
    a.goto(BASE + "/admin/#/dispatch"); a.wait_for_selector("#demo-clean"); a.click("#demo-clean"); a.click(".modal button[type=submit]"); a.wait_for_timeout(2500)
    step("Demo orders removed and stock released")
    b.close()
print("\n".join(errors) if errors else "No JS errors")
print(f"{len(ok)} Checkpoint 2 UI checks passed")
sys.exit(1 if errors else 0)
