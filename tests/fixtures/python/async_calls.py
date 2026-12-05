import asyncio


async def worker(value):
    await asyncio.sleep(0)
    doubled = value * 2
    await asyncio.sleep(0)
    return doubled


async def main():
    results = await asyncio.gather(worker(10), worker(20))
    assert results == [20, 40]


asyncio.run(main())
