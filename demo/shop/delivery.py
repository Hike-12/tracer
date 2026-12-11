DELIVERY_CENTS = {"IN-MH": 250, "IN-KA": 350}


def delivery_for(region, subtotal):
    if subtotal >= 7000:
        return 0
    return DELIVERY_CENTS.get(region, 500)
