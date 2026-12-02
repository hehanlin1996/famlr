#!/usr/bin/env python3
"""Real Chrome + Playwright browser E2E verification for famlr Web Dashboard."""

import argparse
import os
import re
import shutil
from pathlib import Path
import sys
from playwright.sync_api import Page, sync_playwright


def resolve_browser_executable() -> str | None:
    env_bin = os.environ.get("CHROME_BIN", "").strip()
    if env_bin and Path(env_bin).is_file():
        return env_bin
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    for mac_path in (
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ):
        if Path(mac_path).is_file():
            return mac_path
    return None


def assert_modal_contract_and_bounds(page: Page) -> None:
    modal = page.locator("#ticket-modal.open")
    modal_text = modal.inner_text()
    if re.search(r"\bundefined\b", modal_text):
        raise AssertionError(f"Ticket modal leaked literal 'undefined' (DTO drift): {modal_text!r}")
    bad_buttons = page.evaluate(
        """() => [...document.querySelectorAll('#ticket-modal .panel-hdr button')].map(btn => {
            const r = btn.getBoundingClientRect();
            return { text: btn.textContent?.trim() ?? '', left: Math.round(r.left), right: Math.round(r.right), height: Math.round(r.height), vw: window.innerWidth };
        }).filter(b => b.left < 0 || b.right > b.vw || b.height > 52 || b.height < 20)"""
    )
    if bad_buttons:
        raise AssertionError(f"Ticket modal header action buttons clipped or out-of-bounds: {bad_buttons!r}")


def assert_text(locator, expected: str, timeout_ms: int = 8000) -> None:
    locator.wait_for(state="visible", timeout=timeout_ms)
    deadline_text = ""
    # Wait via Playwright's built-in assertion-like polling
    page = locator.page
    page.wait_for_function(
        """([el, exp]) => el && el.textContent && el.textContent.includes(exp)""",
        arg=[locator.element_handle(timeout=timeout_ms), expected],
        timeout=timeout_ms,
    )
    deadline_text = locator.inner_text()
    if expected not in deadline_text:
        raise AssertionError(f"Expected {expected!r} in {deadline_text!r}")


def wait_toast(page: Page, timeout_ms: int = 8000) -> str:
    toast = page.locator("#toast.show")
    toast.wait_for(state="visible", timeout=timeout_ms)
    return toast.inner_text()


def verify_i18n(page: Page) -> None:
    title = page.locator("#page-title")
    lang_btn = page.locator("#lang-toggle")
    title.wait_for(state="visible", timeout=8000)

    # Default is zh-CN -> toggle to en
    if lang_btn.inner_text().strip() == "EN":
        lang_btn.click()
    assert_text(title, "Board")
    assert_text(lang_btn, "中文")
    stored = page.evaluate("() => localStorage.getItem('famlr.lang')")
    if stored != "en":
        raise AssertionError(f"Expected localStorage famlr.lang='en', got {stored!r}")

    # Reload and verify persistence
    page.reload(wait_until="domcontentloaded")
    title.wait_for(state="visible", timeout=8000)
    assert_text(title, "Board")
    stored_after = page.evaluate("() => localStorage.getItem('famlr.lang')")
    if stored_after != "en":
        raise AssertionError(f"Expected persisted famlr.lang='en', got {stored_after!r}")

    # Toggle back to zh-CN
    lang_btn.click()
    assert_text(title, "看板")
    stored_zh = page.evaluate("() => localStorage.getItem('famlr.lang')")
    if stored_zh != "zh-CN":
        raise AssertionError(f"Expected localStorage famlr.lang='zh-CN', got {stored_zh!r}")


def verify_board_and_modal(page: Page, out_dir: Path) -> None:
    page.locator('.nav-btn[data-view="board"]').click()
    board = page.locator("#view-board")
    board.wait_for(state="visible", timeout=8000)
    board.locator(".card").first.wait_for(state="visible", timeout=8000)

    # Toggle Kanban <-> List
    layout_pills = board.locator(".board-bar .pills").nth(1).locator("button")
    layout_pills.nth(1).click()
    board.locator(".list-box .list-row").first.wait_for(state="visible", timeout=5000)
    layout_pills.nth(0).click()
    board.locator(".kanban .card").first.wait_for(state="visible", timeout=5000)

    # Source filter pills: Feishu / Cron / All
    src_pills = board.locator(".board-bar .pills").nth(0).locator("button")
    src_pills.filter(has_text="Feishu").click()
    if board.locator(".card").count() < 1:
        raise AssertionError("Expected at least 1 Feishu ticket on board")
    src_pills.filter(has_text="Cron").click()
    if board.locator(".card").count() < 1:
        raise AssertionError("Expected at least 1 Cron ticket on board")
    src_pills.nth(0).click()  # All sources

    # Goal filter
    goal_select = board.locator("#goal-filter")
    goal_select.select_option("none")
    if board.locator(".card").count() < 1:
        raise AssertionError("Expected at least 1 ticket with no goal")
    goal_select.select_option("all")

    # Open 3-layer Ticket Modal on active ticket
    board.locator(".card:not(.is-attn)").first.click()
    modal = page.locator("#ticket-modal.open")
    modal.wait_for(state="visible", timeout=8000)
    page.locator("#modal-title").wait_for(state="visible", timeout=5000)
    if modal.locator("#modal-body .layer").count() != 3:
        raise AssertionError(f"Expected 3 layers in ticket modal, got {modal.locator('#modal-body .layer').count()}")
    assert_modal_contract_and_bounds(page)

    # Submit follow-up
    modal.locator('#modal-body input[name="text"]').fill("Browser E2E followup")
    modal.locator('#modal-body button[type="submit"]').click()
    wait_toast(page)

    # Expand Layer 3 (<details> Terminal/Diff)
    details = modal.locator("#modal-body details.layer")
    details.locator("summary").click()
    page.wait_for_function(
        "() => document.querySelector('#modal-body details.layer')?.hasAttribute('open') === true",
        timeout=5000,
    )
    details.locator("pre").first.wait_for(state="visible", timeout=5000)
    page.screenshot(path=str(out_dir / "ticket-modal.png"), full_page=True)

    # Close modal and capture board
    page.locator("#modal-close-btn").click()
    page.locator("#ticket-modal.open").wait_for(state="hidden", timeout=5000)
    page.screenshot(path=str(out_dir / "board.png"), full_page=True)

    # Reopen active ticket and jump to Live Terminal
    board.locator(".card:not(.is-attn)").first.click()
    modal.wait_for(state="visible", timeout=8000)
    live_term_btn = modal.locator("#modal-terminal-btn")
    live_term_btn.wait_for(state="visible", timeout=5000)
    live_term_btn.click()
    page.locator("#ticket-modal.open").wait_for(state="hidden", timeout=5000)
    page.locator("#view-terminals").wait_for(state="visible", timeout=8000)
    page.locator('.nav-btn[data-view="board"]').click()
    board.wait_for(state="visible", timeout=8000)


def verify_inbox(page: Page, out_dir: Path) -> None:
    inbox_nav = page.locator('.nav-btn[data-view="inbox"]')
    inbox_nav.click()
    inbox = page.locator("#view-inbox")
    inbox.wait_for(state="visible", timeout=8000)

    badge = inbox_nav.locator(".badge")
    initial_count = int(badge.inner_text().strip())
    if initial_count < 2:
        raise AssertionError(f"Expected Inbox badge >= 2 (attention ticket + paused goal), got {initial_count}")

    items = inbox.locator(".split-list .split-item")
    if items.count() < 2:
        raise AssertionError(f"Expected >= 2 Inbox items, got {items.count()}")

    page.screenshot(path=str(out_dir / "inbox.png"), full_page=True)

    # Submit inline reply on the attention ticket (first item)
    inbox.locator('.split-detail input[name="text"]').fill("Inline reply from browser")
    inbox.locator('.split-detail button[type="submit"]').click()
    wait_toast(page)

    # Select paused goal and click Resume
    items.filter(has_text="Browser Paused Goal").first.click()
    resume_btn = inbox.locator(".split-detail button.btn-terra")
    resume_btn.wait_for(state="visible", timeout=5000)
    resume_btn.click()
    wait_toast(page)

    page.wait_for_function(
        """(prev) => {
            const el = document.querySelector('.nav-btn[data-view="inbox"] .badge');
            return el && Number(el.textContent.trim()) < prev;
        }""",
        arg=initial_count,
        timeout=8000,
    )


def verify_goals(page: Page, out_dir: Path) -> None:
    page.locator('.nav-btn[data-view="goals"]').click()
    goals = page.locator("#view-goals")
    goals.wait_for(state="visible", timeout=8000)

    # Filter pills: Active -> Paused -> All
    goals.locator('.split-list .pills button[data-filter="active"]').click()
    goals.locator('.split-list .pills button[data-filter="paused"]').click()
    goals.locator('.split-list .pills button[data-filter="all"]').click()

    # Create new goal via + New form
    page.locator("#create-goal-btn").click()
    form = page.locator("#new-goal-form")
    form.wait_for(state="visible", timeout=5000)
    form.locator('input[name="title"]').fill("Browser E2E Goal")
    form.locator('button[type="submit"]').click()
    wait_toast(page)
    goals.locator(".split-list .split-item").filter(has_text="Browser E2E Goal").first.wait_for(state="visible", timeout=8000)

    # Edit & save inline Goal Wiki, then verify reload persistence
    wiki_ta = page.locator("#goal-wiki-ta")
    wiki_ta.wait_for(state="visible", timeout=5000)
    current_wiki = wiki_ta.input_value()
    wiki_ta.fill(current_wiki.rstrip() + "\n- Verified in Playwright\n")
    goals.locator(".split-detail .layer .panel-hdr button.btn-terra").click()
    wait_toast(page)

    page.reload(wait_until="domcontentloaded")
    page.locator('.nav-btn[data-view="goals"]').click()
    goals.wait_for(state="visible", timeout=8000)
    goals.locator(".split-list .split-item").filter(has_text="Browser E2E Goal").first.click()
    page.wait_for_function(
        "() => (document.querySelector('#goal-wiki-ta')?.value ?? '').includes('Verified in Playwright')",
        timeout=8000,
    )

    # Pause -> Resume -> Capture -> Cancel
    detail = goals.locator(".split-detail")
    detail.locator('button[data-action="pause"]').click()
    wait_toast(page)
    assert_text(goals.locator(".split-list .split-item.selected"), "paused")

    detail.locator('button[data-action="resume"]').click()
    wait_toast(page)
    assert_text(goals.locator(".split-list .split-item.selected"), "active")

    page.screenshot(path=str(out_dir / "goals.png"), full_page=True)

    detail.locator('button[data-action="cancel"]').click()
    wait_toast(page)
    assert_text(goals.locator(".split-list .split-item.selected"), "cancelled")


def verify_chat(page: Page, out_dir: Path) -> None:
    if page.locator("#top-chat-btn").count() != 0:
        raise AssertionError("Expected top-right #top-chat-btn to be removed")

    # Pause policy first so no live agent is spawned
    pause_btn = page.locator("#pause-btn")
    if page.locator(".sidebar-foot .dot.paused").count() == 0:
        pause_btn.click()
        page.locator(".sidebar-foot .dot.paused").wait_for(state="visible", timeout=5000)

    page.locator('.nav-btn[data-view="chat"]').click()
    chat = page.locator("#view-chat")
    chat.wait_for(state="visible", timeout=8000)
    assert_text(page.locator("#page-title"), "与 Famlr 对话")

    chat_input = page.locator("#chat-input")
    chat_input.click()
    chat_input.type("Line 1")
    chat_input.press("Shift+Enter")
    chat_input.type("Line 2")
    chat_input.press("Control+Enter")
    chat_input.type("Hello **bold** `code` [Example](https://example.com) from Playwright E2E")
    draft_value = chat_input.input_value()
    if draft_value.count("\n") != 2:
        raise AssertionError(f"Expected 2 newlines in #chat-input before submit, got {draft_value!r}")
    chat_input.press("Enter")

    user_bubble = chat.locator(".msg-u").last
    user_bubble.wait_for(state="visible", timeout=5000)
    if user_bubble.locator("br").count() < 2:
        raise AssertionError("Expected multiline <br> elements in .msg-u")
    user_bubble.locator("strong", has_text="bold").wait_for(state="visible", timeout=5000)
    user_bubble.locator("code", has_text="code").wait_for(state="visible", timeout=5000)
    user_bubble.locator('a[href="https://example.com"]', has_text="Example").wait_for(state="visible", timeout=5000)
    page.locator("#chat-waiting-indicator").wait_for(state="visible", timeout=5000)
    page.wait_for_function(
        "() => document.querySelector('#chat-send-btn')?.disabled === false",
        timeout=5000,
    )
    page.screenshot(path=str(out_dir / "chat.png"), full_page=True)

    # Resume policy
    if page.locator(".sidebar-foot .dot.paused").count() > 0:
        pause_btn.click()
        page.locator(".sidebar-foot .dot:not(.paused)").wait_for(state="visible", timeout=5000)


def verify_wiki(page: Page, out_dir: Path) -> None:
    page.locator('.nav-btn[data-view="wiki"]').click()
    wiki = page.locator("#view-wiki")
    wiki.wait_for(state="visible", timeout=8000)

    identity_item = page.locator("#wiki-list .wiki-item", has_text="IDENTITY.md").first
    identity_item.wait_for(state="visible", timeout=8000)
    identity_item.click()
    assert_text(page.locator("#wiki-name"), "IDENTITY.md")

    user_md_item = page.locator("#wiki-list .wiki-item", has_text="USER.md").first
    user_md_item.wait_for(state="visible", timeout=8000)
    user_md_item.click()
    assert_text(page.locator("#wiki-name"), "USER.md")

    editor = page.locator("#wiki-editor")
    original = editor.input_value()
    editor.fill(original.rstrip() + "\n<!-- verify-web-browser -->\n")
    page.locator("#wiki-save-btn").click()
    wait_toast(page)

    # Reload and verify Wiki persistence
    page.reload(wait_until="domcontentloaded")
    page.locator('.nav-btn[data-view="wiki"]').click()
    wiki.wait_for(state="visible", timeout=8000)
    page.locator("#wiki-list .wiki-item", has_text="USER.md").first.click()
    page.wait_for_function(
        "() => (document.querySelector('#wiki-editor')?.value ?? '').includes('verify-web-browser')",
        timeout=8000,
    )
    page.screenshot(path=str(out_dir / "wiki.png"), full_page=True)


def verify_control(page: Page, out_dir: Path) -> None:
    page.locator('.nav-btn[data-view="control"]').click()
    control = page.locator("#view-control")
    control.wait_for(state="visible", timeout=8000)

    main_driver = page.locator("#ctrl-main-driver")
    main_driver.wait_for(state="visible", timeout=5000)
    main_driver_options = main_driver.locator("option").all_inner_texts()
    for expected_driver in ("claude", "codex", "agy", "traex", "pi", "dsh"):
        if expected_driver not in main_driver_options:
            raise AssertionError(f"Expected {expected_driver!r} in #ctrl-main-driver options: {main_driver_options}")

    # Update maxWorkers
    max_workers = page.locator("#ctrl-max-workers")
    max_workers.select_option("6")
    page.wait_for_function(
        "() => document.querySelector('#ctrl-max-workers')?.value === '6'",
        timeout=5000,
    )

    # Toggle cron source off & back on
    cron_row = control.locator(".setting-row", has_text="cron").first
    cron_btn = cron_row.locator("button")
    initial_cron_label = cron_btn.inner_text().strip()
    cron_btn.click()
    page.wait_for_function(
        """(prev) => {
            const rows = [...document.querySelectorAll('#view-control .setting-row')];
            const row = rows.find(r => r.textContent && r.textContent.includes('cron'));
            const btn = row?.querySelector('button');
            return btn && btn.textContent.trim() !== prev;
        }""",
        arg=initial_cron_label,
        timeout=5000,
    )
    cron_btn.click()
    page.wait_for_function(
        """(expected) => {
            const rows = [...document.querySelectorAll('#view-control .setting-row')];
            const row = rows.find(r => r.textContent && r.textContent.includes('cron'));
            const btn = row?.querySelector('button');
            return btn && btn.textContent.trim() === expected;
        }""",
        arg=initial_cron_label,
        timeout=5000,
    )

    # Ensure no duplicate local rows in Sources
    local_rows = control.locator(".setting-row strong", has_text="local")
    if local_rows.count() != 1:
        raise AssertionError(f"Expected exactly 1 local row in Control view, got {local_rows.count()}")

    # Policy Rollback
    rollback_btn = page.locator("#ctrl-rollback-btn")
    rollback_btn.wait_for(state="visible", timeout=5000)
    rollback_btn.click()
    wait_toast(page)
    page.wait_for_function(
        "() => document.querySelector('#ctrl-max-workers')?.value !== '6'",
        timeout=5000,
    )
    page.screenshot(path=str(out_dir / "control.png"), full_page=True)


def verify_terminals(page: Page, out_dir: Path) -> None:
    page.locator('.nav-btn[data-view="terminals"]').click()
    terminals = page.locator("#view-terminals")
    terminals.wait_for(state="visible", timeout=8000)
    if "herdr" in page.locator("#page-title").inner_text().lower() or "herdr" in terminals.locator(".split-list strong").first.inner_text().lower():
        raise AssertionError("Expected Host Sessions UI titles to have zero 'Herdr' brand coupling")

    lock_btn = page.locator("#terminal-lock-toggle")
    lock_btn.wait_for(state="visible", timeout=5000)
    if page.locator("#terminal-input-box").count() != 0:
        raise AssertionError("Expected terminal input box to be hidden while read-only locked")

    # Verify terminal theme switcher & persistence
    theme_select = page.locator("#terminal-theme-select")
    theme_select.wait_for(state="visible", timeout=5000)
    theme_select.select_option("tokyo-night")
    page.locator("#view-terminals .ansi-terminal.theme-tokyo-night").wait_for(state="visible", timeout=5000)
    theme_select.select_option("solarized-light")
    page.locator("#view-terminals .ansi-terminal.theme-solarized-light").wait_for(state="visible", timeout=5000)
    if page.evaluate("() => localStorage.getItem('famlr.terminalTheme')") != "solarized-light":
        raise AssertionError("Expected famlr.terminalTheme to persist in localStorage")
    theme_select.select_option("warm-dark")

    # Verify Copy Output button & Read-Only Lock toggle
    page.locator("#view-terminals button", has_text="复制输出").click()
    lock_btn.click()
    page.locator("#terminal-input-box").wait_for(state="visible", timeout=5000)
    lock_btn.click()
    if page.locator("#terminal-input-box").count() != 0:
        raise AssertionError("Expected terminal input box to hide after re-locking")
    page.screenshot(path=str(out_dir / "terminals.png"), full_page=True)


def verify_logs(page: Page, out_dir: Path) -> None:
    page.locator('.nav-btn[data-view="logs"]').click()
    logs = page.locator("#view-logs")
    logs.wait_for(state="visible", timeout=8000)

    pre = page.locator("#logs-pre")
    pre.wait_for(state="visible", timeout=5000)
    if not pre.inner_text().strip():
        raise AssertionError("Expected non-empty daemon log content")

    pills = page.locator("#log-target-pills button")
    pills.filter(has_text="cron").click()
    page.wait_for_timeout(300)
    pills.filter(has_text="daemon").click()
    page.locator("#logs-refresh-btn").click()
    page.wait_for_timeout(300)
    if not pre.inner_text().strip():
        raise AssertionError("Expected non-empty daemon log content after refresh")
    page.screenshot(path=str(out_dir / "logs.png"), full_page=True)


def verify_mobile(browser, url: str, out_dir: Path, page_errors: list[str], console_errors: list[str]) -> None:
    context = browser.new_context(viewport={"width": 375, "height": 812}, has_touch=True, is_mobile=True)
    page = context.new_page()
    page.route("**/favicon.ico", lambda route: route.fulfill(status=204, body=""))
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    try:
        page.goto(url, wait_until="domcontentloaded")
        menu_btn = page.locator("#mobile-menu-btn")
        menu_btn.wait_for(state="visible", timeout=8000)
        if page.locator(".sidebar.open").count() != 0:
            raise AssertionError("Expected mobile sidebar drawer to be initially closed")

        menu_btn.click()
        page.locator(".sidebar.open").wait_for(state="visible", timeout=5000)
        page.locator("#sidebar-backdrop.open").wait_for(state="visible", timeout=5000)
        page.wait_for_timeout(300)
        page.screenshot(path=str(out_dir / "mobile-drawer.png"), full_page=True)

        views = ["board", "inbox", "goals", "chat", "terminals", "wiki", "control", "logs"]
        for index, view_id in enumerate(views):
            if index > 0:
                menu_btn.click()
                page.locator(".sidebar.open").wait_for(state="visible", timeout=5000)
                page.wait_for_timeout(250)
            page.locator(f'.nav-btn[data-view="{view_id}"]').click()
            page.locator(f"#view-{view_id}").wait_for(state="visible", timeout=8000)
            page.wait_for_timeout(250)
            if page.locator(".sidebar.open").count() != 0:
                raise AssertionError(f"Expected mobile drawer to close after selecting {view_id}")
            overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
            if overflow > 1:
                raise AssertionError(f"Horizontal overflow {overflow}px detected on mobile view {view_id}")
            if view_id in ("board", "terminals"):
                page.screenshot(path=str(out_dir / f"mobile-{view_id}.png"), full_page=True)
    finally:
        context.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Playwright E2E check for famlr Web Dashboard")
    parser.add_argument("--url", required=True, help="Base URL of running famlr web server")
    parser.add_argument("--out-dir", required=True, help="Directory to write screenshots")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    page_errors: list[str] = []
    console_errors: list[str] = []

    with sync_playwright() as p:
        exe_path = resolve_browser_executable()
        launch_kwargs = {"headless": True, "args": ["--no-sandbox"]}
        if exe_path:
            launch_kwargs["executable_path"] = exe_path
        browser = p.chromium.launch(**launch_kwargs)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        # web/index.html has no <link rel="icon">, so Chrome auto-requests /favicon.ico (404)
        page.route("**/favicon.ico", lambda route: route.fulfill(status=204, body=""))
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

        try:
            page.goto(args.url, wait_until="domcontentloaded")
            verify_i18n(page)
            verify_board_and_modal(page, out_dir)
            verify_inbox(page, out_dir)
            verify_goals(page, out_dir)
            verify_chat(page, out_dir)
            verify_wiki(page, out_dir)
            verify_control(page, out_dir)
            verify_terminals(page, out_dir)
            verify_logs(page, out_dir)
        finally:
            context.close()

        verify_mobile(browser, args.url, out_dir, page_errors, console_errors)
        browser.close()

    if page_errors or console_errors:
        print(f"BROWSER_ERRORS page_errors={page_errors!r} console_errors={console_errors!r}", file=sys.stderr)
        return 1

    screenshots = sorted(p.name for p in out_dir.glob("*.png"))
    print(f"SMOKE_WEB_BROWSER_OK screenshots={','.join(screenshots)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
