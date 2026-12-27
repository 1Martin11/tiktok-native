"""Reload the feed and summarise the bodies of the item_list endpoints.

Usage: python cdp_bodies.py [seconds]

Shows which feed endpoints the logged-in page calls and what their payload looks
like (item count, first id, ad flag, playAddr, bitrate variants).
"""
import asyncio
import json
import sys

import cdp


def summarize(payload: dict) -> str:
    keys = list(payload.keys())[:12]
    items = payload.get("itemList") or payload.get("item_list") or payload.get("data") or []
    if not isinstance(items, list):
        items = []
    first = items[0] if items else {}
    video = first.get("video") or {}
    return json.dumps({
        "keys": keys,
        "n": len(items),
        "first_id": first.get("id"),
        "first_isAd": first.get("isAd"),
        "has_playAddr": bool(video.get("playAddr")),
        "bitrates": len(video.get("bitrateInfo") or []),
        "first_keys": sorted(first.keys())[:14],
    }, ensure_ascii=False)


async def main(seconds: float) -> None:
    async with cdp.connect() as socket:
        session = cdp.Session(socket)
        await session.call("Network.enable")
        await session.call("Page.enable")
        await session.call("Page.reload", {"ignoreCache": True})

        pending: dict[str, str] = {}
        loop = asyncio.get_event_loop()
        deadline = loop.time() + seconds
        while loop.time() < deadline:
            try:
                raw = await asyncio.wait_for(socket.recv(), timeout=max(0.2, deadline - loop.time()))
            except asyncio.TimeoutError:
                break
            message = json.loads(raw)
            method = message.get("method")
            if method == "Network.responseReceived":
                url = message["params"]["response"]["url"]
                if "item_list" in url and "/api/" in url:
                    pending[message["params"]["requestId"]] = url
            elif method == "Network.loadingFinished" and message["params"]["requestId"] in pending:
                request_id = message["params"]["requestId"]
                url = pending.pop(request_id)
                body = await session.call("Network.getResponseBody", {"requestId": request_id})
                text = body.get("body", "")
                print("===", url.split("?")[0])
                try:
                    print("   ", summarize(json.loads(text)))
                except Exception as error:  # noqa: BLE001
                    print("    parse error", error, text[:120])


if __name__ == "__main__":
    asyncio.run(main(float(sys.argv[1]) if len(sys.argv) > 1 else 15.0))
