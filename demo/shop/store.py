import json
import os
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path


def connect():
    filename = os.environ.get("INLINETRACE_DEMO_DB") or str(Path(tempfile.gettempdir()) / "inlinetrace-demo.sqlite3")
    connection = sqlite3.connect(filename)
    with connection:
        connection.execute("CREATE TABLE IF NOT EXISTS products (sku TEXT PRIMARY KEY, title TEXT, price_cents INTEGER)")
        connection.execute("CREATE TABLE IF NOT EXISTS quotes (id INTEGER PRIMARY KEY, body TEXT)")
        connection.executemany("INSERT OR IGNORE INTO products VALUES (?, ?, ?)", [
            ("CANVAS", "Canvas bag", 1250), ("TEA", "Tea set", 3600), ("NOTEBOOK", "Notebook", 850),
        ])
    return connection


def load_catalog(skus):
    with closing(connect()) as connection:
        products = connection.execute("SELECT sku, title, price_cents FROM products").fetchall()
    return {sku: {"title": title, "price_cents": cents} for sku, title, cents in products if sku in skus}


def save_quote(quote):
    with closing(connect()) as connection, connection:
        cursor = connection.execute("INSERT INTO quotes (body) VALUES (?)", (json.dumps(quote),))
        return {"id": f"Q-{cursor.lastrowid}"}


def load_quote(quote_id):
    with closing(connect()) as connection:
        row = connection.execute("SELECT body FROM quotes WHERE id = ?", (quote_id,)).fetchone()
    return {"id": f"Q-{quote_id}", **json.loads(row[0])} if row else None
