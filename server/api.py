"""Read-only local demo API. Run with python -m server.api from the repository root."""

from contextlib import closing
import sqlite3

from flask import Flask, Response, request

from server.seed import DATABASE, seed


def create_app(database=DATABASE):
    app = Flask(__name__)
    if not database.exists():
        seed(database)

    @app.after_request
    def web_demo(response):
        origin = request.headers.get("Origin")
        if origin in {"http://localhost:8081", "http://127.0.0.1:8081"}:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.vary.add("Origin")
        return response

    def read(key):
        with closing(sqlite3.connect(database)) as db:
            row = db.execute("SELECT body FROM demo WHERE key = ?", (key,)).fetchone()
        if not row:
            return {"error": "Unit not found"}, 404
        return Response(row[0], mimetype="application/json")

    @app.get("/v1/health")
    def health():
        return {"ok": True, "version": 1}

    @app.get("/v1/portfolio")
    def portfolio():
        return read("portfolio")

    @app.get("/v1/units/<unit_id>")
    def unit(unit_id):
        if unit_id == "portfolio":
            return {"error": "Unit not found"}, 404
        return read(unit_id)

    return app


if __name__ == "__main__":
    create_app().run(host="127.0.0.1", port=8000)
