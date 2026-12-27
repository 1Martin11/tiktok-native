"""Run JavaScript inside the app's webview and print the result.

Usage:
  python cdp_eval.py "JSON.stringify(window.__TTN.debug())"
  python cdp_eval.py @script.js
"""
import asyncio
import json
import sys

import cdp


async def main(expression: str) -> None:
    async with cdp.connect() as socket:
        session = cdp.Session(socket)
        value = await session.evaluate(expression)
        print(value if isinstance(value, str) else json.dumps(value, ensure_ascii=False))


if __name__ == "__main__":
    argument = sys.argv[1]
    if argument.startswith("@"):
        with open(argument[1:], encoding="utf-8") as handle:
            argument = handle.read()
    asyncio.run(main(argument))
