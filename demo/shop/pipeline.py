from typing import Optional

from .cart import normalize_cart
from .delivery import delivery_for
from .discounts import discount_for
from .presentation import format_quote, staff_summary
from .pricing import price_items
from .store import load_catalog, load_quote, save_quote
from .totals import add_totals


def build_quote(cart: dict) -> dict:
    order = normalize_cart(cart)
    skus = [item["sku"] for item in order["items"]]
    catalog = load_catalog(skus)
    priced = price_items(order["items"], catalog)
    subtotal = sum(item["line_cents"] for item in priced)
    discount = discount_for(subtotal, order["coupon"])
    delivery = delivery_for(order["region"], subtotal)
    totals = add_totals(subtotal, discount, delivery, order["region"])
    quote = format_quote(order, priced, totals)
    saved = save_quote(quote)
    return {"id": saved["id"], **quote}


def review_quote(quote_id: int) -> Optional[dict]:
    quote = load_quote(quote_id)
    return staff_summary(quote) if quote else None
