def normalize_cart(cart: dict) -> dict:
    region = cart["region"].strip().upper()
    coupon = (cart.get("coupon") or "").strip().upper()
    combined = {}
    for item in cart["items"]:
        sku = item["sku"].strip().upper()
        quantity = int(item["qty"])
        if not sku or quantity < 1:
            raise ValueError("Each item needs a SKU and a positive quantity.")
        combined[sku] = combined.get(sku, 0) + quantity
    if not combined:
        raise ValueError("Add at least one item.")
    items = [{"sku": sku, "quantity": quantity} for sku, quantity in combined.items()]
    return {"region": region, "coupon": coupon, "items": items}
