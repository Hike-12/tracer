from repo import fetch
from repo import fail


def get_item(item_id, limit):
    offset = item_id + limit
    return fetch(offset)


def reject_order(order_id):
    return fail(order_id)
