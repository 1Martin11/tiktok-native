"""Download test: skip to a normal (non-live, non-ad) video and trigger the download.

Usage: python cdp_download_test.py
"""
import asyncio

import cdp


async def main() -> None:
    async with cdp.connect() as socket:
        session = cdp.Session(socket)

        # Turn DoomScroll off so the download is not interrupted by a jump.
        current = await session.evaluate("window.__TTN.debug()")
        if current["settings"]["doomscroll"]:
            await session.evaluate("window.__TTN.cmd('toggle-doomscroll')")
            await asyncio.sleep(0.3)

        for _ in range(15):
            data = await session.evaluate("window.__TTN.debug()")
            current_id = data["currentId"]
            normal = current_id and not current_id.startswith("live_") and data["currentItem"] is not None
            if normal:
                break
            await session.evaluate("window.__TTN.cmd('next')")
            await asyncio.sleep(2.5)
        else:
            print("no regular video found")
            return

        print("downloading", current_id, "|", data["currentItem"]["author"])
        await session.evaluate("window.__TTN.cmd('download')")
        await asyncio.sleep(1.0)
        # DoomScroll back on
        await session.evaluate("window.__TTN.cmd('toggle-doomscroll')")


if __name__ == "__main__":
    asyncio.run(main())
