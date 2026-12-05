import sqlite3


def fetch(offset):
    with sqlite3.connect(":memory:") as connection:
        result = connection.execute("SELECT ? * 2", (offset,)).fetchone()[0]
    return result
