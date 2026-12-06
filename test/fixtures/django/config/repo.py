from django.db import connection


def fetch(item_id, limit):
    with connection.cursor() as cursor:
        cursor.execute("SELECT %s + %s", [item_id, limit])
        total = cursor.fetchone()[0]
    return total
