#!/usr/bin/env python3
"""Poteto-mode mobile Web E2E (375x812 touch) with deterministic daemon reply stub & UX guardrails."""

import argparse
import json
import os
import re
import shutil
import socket
import sqlite3
import sys
import threading
import time
from pathlib import Path
from playwright.sync_api import Page, sync_playwright

LEAK_PATTERNS = [
    ("internal_id", re.compile(r"\b(?:ticket|tkt|asgn|asg|trg|input|eval|outbox)_[a-zA-Z0-9_-]+\b")),
    ("feishu_id", re.compile(r"\b(?:oc|ou|om|omt)_[a-zA-Z0-9]{8,}\b")),
    ("source_thread_id", re.compile(r"\b(?:cron|feishu|local|telemetry)_[a-zA-Z0-9_-]+\b")),
    ("uuid_thread", re.compile(r"\blocal-[0-9a-f]{8}-[0-9a-f-]{12,}\b")),
    ("protocol_header", re.compile(r"\[(?:FAMLR WORKER INPUTS|Context Metadata)\]")),
    ("host_path", re.compile(r"/(?:data00|home|tmp|Users|var)/[^\s)]+")),
]


def unix_bus_rpc(sock_path: Path, token: str, payload: dict) -> dict:
    body = json.dumps(payload).encode("utf-8")
    req = (
        f"POST /v1/rpc HTTP/1.1\r\n"
        f"Host: localhost\r\n"
        f"Authorization: Bearer {token}\r\n"
        f"Content-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\n"
        f"Connection: close\r\n\r\n"
    ).encode("utf-8") + body

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(5.0)
        sock.connect(str(sock_path))
        sock.sendall(req)
        chunks: list[bytes] = []
        while True:
            data = sock.recv(4096)
            if not data:
                break
            chunks.append(data)

    raw = b"".join(chunks).decode("utf-8", errors="replace")
    _, _, json_body = raw.partition("\r\n\r\n")
    return json.loads(json_body) if json_body.strip() else {}


class DeterministicLocalReplyStub:
    """Watches state.db for new local:web-main triggers and replies via real BusServer RPC."""

    def __init__(self, famlr_home: Path) -> None:
        self.db_path = famlr_home / "state.db"
        self.sock_path = famlr_home / "famlr.sock"
        self.token = (famlr_home / "runtime" / "bus.token").read_text(encoding="utf-8").strip()
        self.seen_ids: set[str] = set()
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.replied_texts: list[str] = []

    def start(self) -> None:
        conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True)
        try:
            rows = conn.execute("SELECT id FROM triggers WHERE source = 'local'").fetchall()
            self.seen_ids.update(row[0] for row in rows)
        finally:
            conn.close()
        self.thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        self.thread.join(timeout=3.0)

    def _run(self) -> None:
        while not self.stop_event.is_set():
            try:
                conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True)
                try:
                    rows = conn.execute(
                        "SELECT id, payload FROM triggers WHERE source = 'local' ORDER BY rowid ASC"
                    ).fetchall()
                finally:
                    conn.close()

                for trigger_id, raw_payload in rows:
                    if trigger_id in self.seen_ids:
                        continue
                    self.seen_ids.add(trigger_id)
                    payload = json.loads(raw_payload)
                    thread_id = payload.get("channel", {}).get("thread", {}).get("id")
                    if thread_id != "web-main":
                        continue
                    text = str(payload.get("text", "")).strip()
                    time.sleep(0.35)
                    reply_text = "\n".join([
                        f"### Stub reply: {text}",
                        "",
                        "Here is **bold**, *italic*, and `inline_code`.",
                        "",
                        "- Bullet one",
                        "- Bullet two",
                        "",
                        "> Blockquote summary",
                        "",
                        "```ts",
                        "const ok = true",
                        "```",
                        "",
                        "| Item | State |",
                        "| --- | --- |",
                        "| Mobile | Ready |",
                        "",
                        "[SafeLink](https://example.com) [BadLink](javascript:alert(1)) <script>window.__xss=1</script>",
                    ])
                    unix_bus_rpc(
                        self.sock_path,
                        self.token,
                        {
                            "method": "reply",
                            "request": {
                                "channel": {
                                    "source": "local",
                                    "thread": {"source": "local", "id": "web-main"},
                                    "replyTo": trigger_id,
                                },
                                "purpose": "direct_reply",
                                "text": reply_text,
                                "idempotencyKey": f"stub-{trigger_id}",
                            },
                        },
                    )
                    self.replied_texts.append(reply_text)
            except Exception as exc:  # noqa: BLE001
                print(f"[stub] transient error: {exc}", file=sys.stderr)
            time.sleep(0.15)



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

def assert_no_leaks(text: str, location: str) -> None:
    for label, pattern in LEAK_PATTERNS:
        match = pattern.search(text)
        if match:
            raise AssertionError(f"Leaked {label} ({match.group(0)!r}) in {location}: {text!r}")


def check_horizontal_overflow(page: Page, label: str) -> int:
    overflow = int(page.evaluate("() => Math.round(document.documentElement.scrollWidth - window.innerWidth)"))
    if overflow > 1:
        raise AssertionError(f"Horizontal overflow {overflow}px detected on mobile {label}")
    return overflow


def verify_board_ux(page: Page, out_dir: Path) -> dict:
    board = page.locator("#view-board")
    board.wait_for(state="visible", timeout=8000)
    board.locator(".card").first.wait_for(state="visible", timeout=8000)
    overflow = check_horizontal_overflow(page, "board")

    cards_metrics = page.evaluate(
        """() => [...document.querySelectorAll('#view-board .card')].map(card => ({
            height: Math.round(card.getBoundingClientRect().height),
            title: card.querySelector('.card-title')?.textContent?.trim() ?? '',
            summary: card.querySelector('.card-status')?.textContent?.trim() ?? '',
            fullText: card.innerText.trim(),
        }))"""
    )
    if not cards_metrics:
        raise AssertionError("Expected at least 1 Kanban card on mobile board")

    max_height = 0
    for index, card in enumerate(cards_metrics):
        max_height = max(max_height, card["height"])
        if card["height"] > 190:
            raise AssertionError(f"Mobile Kanban card #{index} too tall: {card['height']}px (>190px): {card}")
        if len(card["title"]) > 70:
            raise AssertionError(f"Mobile Kanban card #{index} title too long ({len(card['title'])}): {card['title']!r}")
        if len(card["summary"]) > 110:
            raise AssertionError(f"Mobile Kanban card #{index} summary too long ({len(card['summary'])}): {card['summary']!r}")
        assert_no_leaks(card["fullText"], f"board card #{index}")

    page.screenshot(path=str(out_dir / "mobile-board.png"), full_page=True)

    # Open ticket modal and verify no overflow on mobile sheet
    board.locator(".card").first.tap()
    page.locator("#ticket-modal.open").wait_for(state="visible", timeout=5000)
    check_horizontal_overflow(page, "ticket-modal")
    modal_text = page.locator("#ticket-modal.open").inner_text()
    if re.search(r"\bundefined\b", modal_text):
        raise AssertionError(f"Mobile ticket modal leaked literal 'undefined': {modal_text!r}")
    clipped_btns = page.evaluate(
        """() => [...document.querySelectorAll('#ticket-modal .panel-hdr button')].map(btn => {
            const r = btn.getBoundingClientRect();
            return { text: btn.textContent?.trim() ?? '', left: Math.round(r.left), right: Math.round(r.right), vw: window.innerWidth };
        }).filter(b => b.left < 0 || b.right > b.vw)"""
    )
    if clipped_btns:
        raise AssertionError(f"Mobile ticket modal header buttons clipped: {clipped_btns!r}")
    page.screenshot(path=str(out_dir / "mobile-ticket-modal.png"), full_page=True)
    page.locator("#modal-close-btn").tap()
    page.locator("#ticket-modal.open").wait_for(state="hidden", timeout=5000)

    return {"cardCount": len(cards_metrics), "maxCardHeightPx": max_height, "overflowPx": overflow}


def open_mobile_view(page: Page, view_id: str) -> None:
    page.locator("#mobile-menu-btn").tap()
    page.locator(".sidebar.open").wait_for(state="visible", timeout=5000)
    page.locator(f'.nav-btn[data-view="{view_id}"]').tap()
    page.locator(".sidebar.open").wait_for(state="hidden", timeout=5000)
    page.locator(f"#view-{view_id}").wait_for(state="visible", timeout=8000)
    page.wait_for_timeout(250)


def verify_inbox_ux(page: Page, out_dir: Path) -> dict:
    open_mobile_view(page, "inbox")
    inbox = page.locator("#view-inbox")
    inbox.locator(".split-item").first.wait_for(state="visible", timeout=8000)
    overflow = check_horizontal_overflow(page, "inbox")

    items_metrics = page.evaluate(
        """() => [...document.querySelectorAll('#view-inbox .split-item')].map(item => ({
            height: Math.round(item.getBoundingClientRect().height),
            title: item.querySelector('.inbox-item-title')?.textContent?.trim() ?? '',
            summary: item.querySelector('.inbox-item-summary')?.textContent?.trim() ?? '',
            fullText: item.innerText.trim(),
        }))"""
    )
    if not items_metrics:
        raise AssertionError("Expected at least 1 Inbox item on mobile")

    max_height = 0
    for index, item in enumerate(items_metrics):
        max_height = max(max_height, item["height"])
        if item["height"] > 160:
            raise AssertionError(f"Mobile Inbox item #{index} too tall: {item['height']}px (>160px): {item}")
        if len(item["title"]) > 70:
            raise AssertionError(f"Mobile Inbox item #{index} title too long ({len(item['title'])}): {item['title']!r}")
        if len(item["summary"]) > 110:
            raise AssertionError(f"Mobile Inbox item #{index} summary too long ({len(item['summary'])}): {item['summary']!r}")
        assert_no_leaks(item["fullText"], f"inbox item #{index}")

    page.screenshot(path=str(out_dir / "mobile-inbox.png"), full_page=True)
    return {"itemCount": len(items_metrics), "maxItemHeightPx": max_height, "overflowPx": overflow}


def verify_mobile_chat_e2e(page: Page, out_dir: Path) -> dict:
    if page.locator("#top-chat-btn").count() != 0:
        raise AssertionError("Expected top-right #top-chat-btn to be removed")

    open_mobile_view(page, "chat")
    chat = page.locator("#view-chat")
    chat.wait_for(state="visible", timeout=8000)
    title_text = page.locator("#page-title").inner_text().strip()
    if title_text not in ("与 Famlr 对话", "Chat with Famlr"):
        raise AssertionError(f"Unexpected chat title: {title_text!r}")
    if "Main" in title_text or "famlr-main" in title_text:
        raise AssertionError(f"Chat title should not reference Main/famlr-main: {title_text!r}")
    check_horizontal_overflow(page, "chat-initial")

    # 1. Send message from mobile Web and verify real SSE Markdown reply arrives
    ping_1 = "Mobile E2E ping 1"
    page.locator("#chat-input").fill(ping_1)
    page.locator("#chat-send-btn").tap()
    chat.locator(".msg-u", has_text=ping_1).wait_for(state="visible", timeout=5000)
    reply_1 = chat.locator(".msg-a", has_text=f"Stub reply: {ping_1}")
    reply_1.wait_for(state="visible", timeout=10000)
    reply_1.locator('a[href="https://example.com"]').wait_for(state="visible", timeout=10000)

    # Verify Markdown elements & XSS protection
    for selector in ["h3", "strong", "em", "code", "pre code", "ul li", "blockquote", "table", 'a[href="https://example.com"]']:
        if reply_1.locator(selector).count() < 1:
            raise AssertionError(f"Expected Markdown selector {selector!r} in assistant reply")
    if page.evaluate("() => window.__xss !== undefined || document.querySelectorAll('#view-chat script').length > 0"):
        raise AssertionError("XSS script execution or <script> element detected in #view-chat")
    if reply_1.locator('a[href^="javascript:"]').count() != 0:
        raise AssertionError("Unsafe javascript: link rendered in #view-chat")

    # 2. Send second message, immediately reload (simulating mobile tab discard/refresh), and verify recovery
    ping_2 = "Mobile E2E reload ping 2"
    page.locator("#chat-input").fill(ping_2)
    page.locator("#chat-send-btn").tap()
    chat.locator(".msg-u", has_text=ping_2).wait_for(state="visible", timeout=5000)

    page.reload(wait_until="domcontentloaded")
    open_mobile_view(page, "chat")
    chat.wait_for(state="visible", timeout=8000)
    chat.locator(".msg-u", has_text=ping_1).wait_for(state="visible", timeout=8000)
    chat.locator(".msg-a", has_text=f"Stub reply: {ping_1}").wait_for(state="visible", timeout=8000)
    chat.locator(".msg-u", has_text=ping_2).wait_for(state="visible", timeout=8000)
    chat.locator(".msg-a", has_text=f"Stub reply: {ping_2}").wait_for(state="visible", timeout=10000)
    check_horizontal_overflow(page, "chat-after-reply")

    page.screenshot(path=str(out_dir / "mobile-chat-reply.png"), full_page=True)
    return {"messagesVerified": [ping_1, ping_2], "chatTitle": title_text}


def verify_all_views_overflow(page: Page, out_dir: Path) -> None:
    page.locator("#mobile-menu-btn").tap()
    page.locator(".sidebar.open").wait_for(state="visible", timeout=5000)
    page.screenshot(path=str(out_dir / "mobile-drawer.png"), full_page=True)
    page.locator("#sidebar-backdrop.open").tap(position={"x": 340, "y": 200})
    page.locator(".sidebar.open").wait_for(state="hidden", timeout=5000)

    for view_id in ["goals", "terminals", "wiki", "control", "logs"]:
        open_mobile_view(page, view_id)
        check_horizontal_overflow(page, view_id)


def main() -> int:
    parser = argparse.ArgumentParser(description="Mobile 375x812 Playwright E2E for famlr Web Dashboard")
    parser.add_argument("--url", required=True, help="Base URL of running famlr web server")
    parser.add_argument("--out-dir", required=True, help="Directory to write mobile screenshots & report")
    parser.add_argument("--famlr-home", required=True, help="Isolated FAMLR_HOME for deterministic reply stub")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    stub = DeterministicLocalReplyStub(Path(args.famlr_home))
    stub.start()

    page_errors: list[str] = []
    console_errors: list[str] = []
    failed_urls: list[str] = []

    try:
        with sync_playwright() as p:
            exe_path = resolve_browser_executable()
            launch_kwargs = {"headless": True, "args": ["--no-sandbox"]}
            if exe_path:
                launch_kwargs["executable_path"] = exe_path
            browser = p.chromium.launch(**launch_kwargs)
            context = browser.new_context(
                viewport={"width": 375, "height": 812},
                has_touch=True,
                is_mobile=True,
            )
            page = context.new_page()
            page.route("**/favicon.ico", lambda route: route.fulfill(status=204, body=""))
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("response", lambda res: failed_urls.append(f"{res.status} {res.url}") if res.status >= 400 else None)

            try:
                page.goto(args.url, wait_until="domcontentloaded")
                board_report = verify_board_ux(page, out_dir)
                inbox_report = verify_inbox_ux(page, out_dir)
                chat_report = verify_mobile_chat_e2e(page, out_dir)
                verify_all_views_overflow(page, out_dir)
            finally:
                context.close()
                browser.close()
    finally:
        stub.stop()

    if page_errors or console_errors:
        print(f"MOBILE_BROWSER_ERRORS page_errors={page_errors!r} console_errors={console_errors!r} failed_urls={failed_urls!r}", file=sys.stderr)
        return 1

    report = {
        "viewport": {"width": 375, "height": 812},
        "board": board_report,
        "inbox": inbox_report,
        "chat": chat_report,
        "stubRepliesDelivered": stub.replied_texts,
    }
    (out_dir / "mobile-ux-report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")

    screenshots = sorted(p.name for p in out_dir.glob("*.png"))
    print(f"SMOKE_WEB_MOBILE_OK screenshots={','.join(screenshots)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
