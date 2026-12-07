from flask import Blueprint, request
from service import get_value

bp = Blueprint("fixture", __name__)


@bp.route("/widgets/<int:widget_id>", methods=["PUT", "PATCH"])
def update(widget_id):
    score = get_value(widget_id, request.get_json()["bonus"])
    return {"score": score, "tag": request.args["tag"], "source": request.headers["X-Fixture"]}


@bp.post("/alias")
def alias():
    value = request.get_json()["token"]
    return "The app returned " + value
