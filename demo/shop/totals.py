TAX_PERCENT = {"IN-MH": 18, "IN-KA": 18}


def add_totals(subtotal, discount, delivery, region):
    taxable = subtotal - discount
    tax = (taxable * TAX_PERCENT.get(region, 12) + 50) // 100
    return {"subtotal_cents": subtotal, "discount_cents": discount,
            "delivery_cents": delivery, "tax_cents": tax, "total_cents": taxable + delivery + tax}
