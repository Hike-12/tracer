import sqlite3

connection = sqlite3.connect(":memory:")
cursor = connection.cursor()
cursor.execute("SELECT 'fixture-private-sql-value', 1")
connection.execute("SELECT 2")
connection.close()
