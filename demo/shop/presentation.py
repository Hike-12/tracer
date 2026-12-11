def format_quote(order, priced, totals):
    return {"currency": "INR", "region": order["region"], "lines": priced, "totals": totals}


def staff_summary(quote):
    quantities = [line["quantity"] for line in quote["lines"]]
    return {"id": quote["id"], "item_count": sum(quantities),
            "total_cents": quote["totals"]["total_cents"], "currency": quote["currency"]}
