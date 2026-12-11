def price_items(items, catalog):
    lines = []
    for item in items:
        sku = item["sku"]
        product = catalog.get(sku)
        if not product:
            raise ValueError(f"Unknown SKU: {sku}")
        price = product["price_cents"]
        line = {
            "sku": sku,
            "title": product["title"],
            "quantity": item["quantity"],
            "unit_cents": price,
            "line_cents": price * item["quantity"],
        }
        lines.append(line)
    return lines
