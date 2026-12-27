"""Extended tests: speed reset, loop, ad skip, download (all over CDP).

Usage: python cdp_test2.py
"""
import asyncio
import json

import cdp

STATE = """(() => {
  const v = [...document.querySelectorAll('video')].find((x) => x.currentSrc) || null;
  const d = window.__TTN.debug();
  return JSON.stringify({id: d.currentId, ad: d.engine.ad, ads: d.ads, doom: d.settings.doomscroll, loop: d.settings.loop,
    speed: d.settings.speed, watched: d.engine.watched, paused: v ? v.paused : null, rate: v ? v.playbackRate : null,
    t: v ? Math.round(v.currentTime * 10) / 10 : null, dur: v ? Math.round(v.duration * 10) / 10 : null});
})()"""


async def main() -> None:
    async with cdp.connect() as socket:
        session = cdp.Session(socket)

        async def state() -> dict:
            raw = await session.evaluate(STATE)
            if isinstance(raw, dict):  # exception object from cdp.Session
                raise SystemExit(f"evaluate failed: {raw}")
            return json.loads(raw)

        async def cmd(name: str) -> None:
            await session.evaluate(f"window.__TTN.cmd({json.dumps(name)})")

        # 1) speed back to 1.0
        for _ in range(3):
            current = await state()
            if abs(current["speed"] - 1.0) < 0.001:
                break
            await cmd("speed-up" if current["speed"] < 1.0 else "speed-down")
            await asyncio.sleep(0.3)
        print("speed reset ->", (await state())["speed"])

        # 2) loop: jump to the end, the video must restart and stay on the same item
        await cmd("toggle-loop")
        await asyncio.sleep(0.3)
        await session.evaluate(
            "(() => { const v = [...document.querySelectorAll('video')].find((x) => x.currentSrc); "
            "if (v) v.currentTime = Math.max(0, v.duration - 0.4); })()"
        )
        before = await state()
        await asyncio.sleep(3.0)
        after = await state()
        print("loop before:", before["id"], before["t"], "-> after:", after["id"], after["t"], "loopFlag:", after["loop"])
        await cmd("toggle-loop")
        await asyncio.sleep(0.2)

        # 3) ad skip: advance to the ad item and watch what happens
        ads = (await state())["ads"]
        target = ads[0] if ads else None
        print("ad target:", target)
        reached = False
        for _ in range(15):
            current = await state()
            if target and current["id"] == target:
                reached = True
                break
            await cmd("next")
            await asyncio.sleep(2.2)
        print("reached ad:", reached, (await state())["id"])
        if reached:
            await asyncio.sleep(4.0)
            print("after ad wait:", json.dumps(await state()))

        # 4) download the current video
        await cmd("download")
        await asyncio.sleep(1.0)
        print("download triggered for", (await state())["id"])


if __name__ == "__main__":
    asyncio.run(main())
