from django.http import JsonResponse
from .service import calculate


def widget(request, item_id):
    limit = int(request.GET["limit"])
    return JsonResponse({"total": calculate(item_id, limit)})
