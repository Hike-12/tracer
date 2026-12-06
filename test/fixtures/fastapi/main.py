import sqlite3
from contextlib import asynccontextmanager

from fastapi import FastAPI
from routes import router


@asynccontextmanager
async def lifespan(app):
    with sqlite3.connect(":memory:") as connection:
        connection.execute("SELECT 'startup'")
    yield
    with sqlite3.connect(":memory:") as connection:
        connection.execute("SELECT 'shutdown'")


app = FastAPI(lifespan=lifespan)
app.include_router(router, prefix="/api")
