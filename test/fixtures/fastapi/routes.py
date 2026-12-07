from fastapi import APIRouter, Header
from service import get_item
from service import reject_order

router = APIRouter(prefix="/items")


@router.post(
    "/{item_id}",
    status_code=201,
)
async def lookup(item_id: int, payload: dict, limit: int, authorization: str = Header()):
    item = get_item(item_id, limit)
    answer = {"item": item, "tag": payload["tag"], "authorization": authorization}
    return answer


@router.get("/failure")
async def broken_order():
    return reject_order(42)


@router.get("/overlap/{item_id}")
async def overlap(item_id: int):
    import asyncio
    from starlette.concurrency import run_in_threadpool

    await asyncio.sleep(0.04)
    item = await run_in_threadpool(get_item, item_id, 1)
    return {"item": item}
