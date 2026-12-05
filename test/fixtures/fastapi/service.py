from repo import fetch


def get_item(item_id, limit):
    offset = item_id + limit
    return fetch(offset)
