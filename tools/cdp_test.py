"""Smoke test: call __TTN.cmd(...) and verify the effect through window.__TTN.debug().

Usage: python cdp_test.py
"""
import asyncio
import json

import cdp

VIDEO_STATE = """(() => {
  const vids = [...document.querySelectorAll('video')].filter((v) => v.currentSrc);
  const v = vids[0] || null;
  const d = window.__TTN.debug();
  return JSON.stringify({
    id: d.currentId,
    item: d.currentItem ? (d.currentItem.author + ' | ' + String(d.currentItem.desc).slice(0, 30)) : null,
    ad: d.engine.ad,
    doom: d.settings.doomscroll,
    loop: d.settings.loop,
    speed: d.settings.speed,
    watched: d.engine.watched,
    paused: v ? v.paused : null,
    rate: v ? v.playbackRate : null,
    muted: v ? v.muted : null,
    t: v ? Math.round(v.currentTime * 10) / 10 : null,
    dur: v ? Math.round(v.duration * 10) / 10 : null,
    items: d.items,
  });
})()"""


async def main() -> None:
    async with cdp.connect() as socket:
        session = cdp.Session(socket)

        async def state(label: str) -> None:
            print(f"{label:18s} {await session.evaluate(VIDEO_STATE)}")

        async def cmd(name: str, wait: float = 0.0) -> None:
            await session.evaluate(f"window.__TTN.cmd({json.dumps(name)})")
            if wait:
                await asyncio.sleep(wait)

        await state("start")
        await cmd("speed-up", 0.4)
        await state("after speed-up")
        await cmd("speed-down", 0.4)
        await cmd("speed-down", 0.4)
        await state("after speed--")
        await cmd("toggle-mute", 0.4)
        await state("after mute")
        await cmd("toggle-mute", 0.3)
        await cmd("toggle-play", 0.4)
        await state("after play/pause")
        await cmd("toggle-play", 0.3)
        await cmd("next", 2.5)
        await state("after next")
        await cmd("prev", 2.5)
        await state("after prev")
        await cmd("toggle-doomscroll", 0.4)
        await state("after doomscroll")


if __name__ == "__main__":
    asyncio.run(main())
