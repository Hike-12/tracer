"""Time 25 warm Flask requests with live capture, including writing each trace."""

import json
import sys
import tempfile
from pathlib import Path
from statistics import median
from time import perf_counter


def main():
    sys.dont_write_bytecode = True
    project = Path(__file__).resolve().parents[1]
    fixture = project / "test/fixtures/flask"
    sys.path[:0] = [str(project / "runners"), str(fixture)]
    from live_trace import install

    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory)
        (folder / "capture").write_text("benchmark")
        (folder / "work.py").write_text(
            "def transform(body):\n"
            "    total = 0\n"
            "    for i in range(120):\n"
            "        total += body['price'] * i\n"
            "    body['total'] = total\n"
            "    return body\n"
        )
        sys.path.insert(0, directory)
        from work import transform

        install({"roots": [str(fixture), directory], "includeLibraries": False, "directory": directory})
        from app import create_app
        from flask import request

        app = create_app()

        @app.post("/calculate")
        def calculate():
            return transform(request.get_json())

        client = app.test_client()
        for name in ("PATCH", "loop"):
            times = []
            for repeat in range(28):
                start = perf_counter()
                if name == "PATCH":
                    response = client.patch("/v1/widgets/19?tag=bench", json={"bonus": 3}, headers={"X-Fixture": "bench"})
                else:
                    response = client.post("/calculate", json={"price": 4, "cart": [{"id": j, "size": 16} for j in range(8)]})
                result = response.get_json()
                elapsed = (perf_counter() - start) * 1000
                assert response.status_code == 200
                file, = folder.glob("*.json")
                trace = json.loads(file.read_text())["snapshot"]
                assert trace["steps"] and trace["result"]["status"] == 200 and not trace.get("error")
                if name == "loop":
                    assert result["total"] == 28560
                    assert any(row["count"] == 120 for f in trace["files"].values() for row in f["lines"].values())
                else:
                    assert result["tag"] == "bench"
                file.unlink()
                if repeat >= 3:
                    times.append(elapsed)
            print(f"{name}: {median(times):.2f} ms median ({len(times)} warm requests)", flush=True)


if __name__ == "__main__":
    main()
