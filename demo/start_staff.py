import os

import uvicorn
from asgiref.wsgi import WsgiToAsgi
from flask import Flask

from shop.routes import staff_routes


def create_app():
    app = Flask(__name__)
    app.register_blueprint(staff_routes)
    return app


if __name__ == "__main__":
    uvicorn.run(WsgiToAsgi(create_app()), host="127.0.0.1",
                port=int(os.environ.get("INLINETRACE_DEMO_PORT", "8788")), lifespan="off")
