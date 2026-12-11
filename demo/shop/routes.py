from flask import Blueprint, request

from .pipeline import build_quote, review_quote


shop_routes = Blueprint("shop", __name__)
staff_routes = Blueprint("staff", __name__)


@shop_routes.post("/quotes")
def quote():
    try:
        return build_quote(request.get_json()), 201
    except (TypeError, ValueError) as error:
        return {"error": str(error)}, 422


@staff_routes.get("/quotes/<int:quote_id>")
def review(quote_id):
    result = review_quote(quote_id)
    return (result, 200) if result else ({"error": "Quote not found"}, 404)
