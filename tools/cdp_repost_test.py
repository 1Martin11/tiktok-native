"""Dry run of the repost button: every request is blocked, so nothing reaches TikTok.

Usage: python cdp_repost_test.py [ok]
With "ok" the repost request gets a fake success answer instead of an error.
Prints the repost request and the message the HUD shows.
"""
import asyncio
import base64
import json
import sys

import cdp


FAKE_OK = base64.b64encode(b'{"status_code":0}').decode()
TOASTS = "[...document.getElementById('ttn-host').shadowRoot.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')"


async def main(fake_ok: bool) -> None:
    async with cdp.connect() as socket:
        session = cdp.Session(socket)
        blocked: list[str] = []
        armed = False
        shown: set[str] = set()

        async def pump(seconds: float) -> None:
            loop = asyncio.get_event_loop()
            deadline = loop.time() + seconds
            while loop.time() < deadline:
                try:
                    message = json.loads(await asyncio.wait_for(socket.recv(), max(0.05, deadline - loop.time())))
                except asyncio.TimeoutError:
                    return
                value = message.get("result", {}).get("result", {}).get("value")
                if value:
                    shown.add(value)
                if message.get("method") != "Fetch.requestPaused":
                    continue
                request = message["params"]["request"]
                if armed:
                    blocked.append(f"{request['method']} {request['url'].split('?')[0]}")
                session.counter += 1
                paused = message["params"]["requestId"]
                if fake_ok and "/upvote/" in request["url"]:
                    answer = {"method": "Fetch.fulfillRequest", "params": {
                        "requestId": paused, "responseCode": 200, "body": FAKE_OK,
                        "responseHeaders": [{"name": "Content-Type", "value": "application/json"}],
                    }}
                else:
                    answer = {"method": "Fetch.failRequest", "params": {
                        "requestId": paused, "errorReason": "BlockedByClient",
                    }}
                await socket.send(json.dumps({"id": session.counter, **answer}))

        async def send(expression: str) -> None:
            session.counter += 1
            await socket.send(json.dumps({
                "id": session.counter, "method": "Runtime.evaluate",
                "params": {"expression": expression, "returnByValue": True},
            }))

        await session.call("Network.enable")
        await session.call("Network.setBypassServiceWorker", {"bypass": True})
        await session.call("Fetch.enable", {"patterns": [{"urlPattern": "*"}]})
        armed = True
        await send("window.__TTN.cmd('repost')")
        for _ in range(16):
            await pump(0.5)
            await send(TOASTS)
        await pump(0.5)
        print("requests blocked:", len(blocked))
        print("repost request:", [entry for entry in blocked if "/upvote/" in entry])
        print("HUD message:", sorted(shown))
        # Leave the page while still blocked so nothing can be retried later.
        await send("window.stop()")
        await pump(1)
        await session.call("Page.navigate", {"url": "about:blank"})
        await session.call("Fetch.disable")


if __name__ == "__main__":
    asyncio.run(main("ok" in sys.argv[1:]))
