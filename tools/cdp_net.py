"""Watch the app's network responses (CDP Network domain).

Usage: python cdp_net.py [reload|scroll] [seconds]
Prints how often each /api/ path was requested.
"""
import asyncio
import json
import sys

import cdp


async def main(mode: str, seconds: float) -> None:
    async with cdp.connect() as socket:
        session = cdp.Session(socket)
        await session.call("Network.enable")
        await session.call("Page.enable")
        if mode == "reload":
            await session.call("Page.reload", {"ignoreCache": True})
        elif mode == "scroll":
            await session.evaluate("window.__TTN && window.__TTN.cmd('next')")

        seen: dict[str, int] = {}
        loop = asyncio.get_event_loop()
        deadline = loop.time() + seconds
        while loop.time() < deadline:
            try:
                raw = await asyncio.wait_for(socket.recv(), timeout=max(0.2, deadline - loop.time()))
            except asyncio.TimeoutError:
                break
            message = json.loads(raw)
            if message.get("method") == "Network.responseReceived":
                url = message["params"]["response"]["url"]
                if "/api/" in url:
                    path = url.split("?")[0]
                    seen[path] = seen.get(path, 0) + 1

        print("---- seen /api/ paths ----")
        for path, count in sorted(seen.items()):
            print(f"{count:3d}x  {path}")


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "none"
    seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 20.0
    asyncio.run(main(mode, seconds))
