def discount_for(subtotal, coupon):
    if coupon == "SAVE10" and subtotal >= 3000:
        return subtotal // 10
    if coupon == "WELCOME" and subtotal >= 2000:
        return 300
    return 0
