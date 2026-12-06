from .repo import fetch


def calculate(item_id, limit):
    total = fetch(item_id, limit)
    return total
