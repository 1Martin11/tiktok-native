"""Minimal Chrome DevTools Protocol client for the running TikTok Native webview.

Start the app with remote debugging enabled first:

    PowerShell:  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
    then:        & ".\\TikTok Native.exe" --debug-log

Every script in this folder imports this module and talks to the page target over
port 9222: read state (`window.__TTN.debug()`), call commands
(`window.__TTN.cmd("next")`), inspect DOM geometry or watch network traffic.
"""
import json
import urllib.request

import websockets

PORT = 9222


def page_ws() -> str:
    """WebSocket URL of the TikTok page target."""
    with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/list", timeout=5) as response:
        targets = json.load(response)
    for target in targets:
        if target.get("type") == "page" and "tiktok.com" in target.get("url", ""):
            return target["webSocketDebuggerUrl"]
    raise SystemExit("no TikTok page target found - is the app running with --remote-debugging-port=9222?")


def connect():
    """Open a CDP websocket connection (use as async context manager)."""
    return websockets.connect(page_ws(), max_size=96 * 1024 * 1024)


class Session:
    """One connection with a counter-based request/response helper."""

    def __init__(self, socket):
        self.socket = socket
        self.counter = 0

    async def call(self, method: str, params: dict | None = None) -> dict:
        self.counter += 1
        request_id = self.counter
        await self.socket.send(json.dumps({"id": request_id, "method": method, "params": params or {}}))
        while True:
            message = json.loads(await self.socket.recv())
            if message.get("id") == request_id:
                return message.get("result", {})

    async def evaluate(self, expression: str):
        """Evaluate JavaScript in the page and return the value (by value)."""
        result = await self.call("Runtime.evaluate", {
            "expression": expression,
            "returnByValue": True,
            "awaitPromise": True,
        })
        if "exceptionDetails" in result:
            return {"exception": json.dumps(result["exceptionDetails"])[:300]}
        return result.get("result", {}).get("value")
