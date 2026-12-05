from starlette.applications import Starlette
from starlette.responses import RedirectResponse
from starlette.routing import Mount, Route


def redirect_home(request):
    status = 307
    return RedirectResponse("/target", status_code=status)


web = Starlette(routes=[Mount("/mounted", routes=[Route("/home", redirect_home)])])
