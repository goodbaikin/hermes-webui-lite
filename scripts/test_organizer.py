#!/usr/bin/env python3
"""Projects and pins storage: run with any Python that has aiohttp (python3 scripts/test_organizer.py)."""
import asyncio, sys, tempfile
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import organizer
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

async def main():
    organizer.ORGANIZER_PATH = Path(tempfile.mkdtemp()) / "org.json"
    app = web.Application(); organizer.add_routes(app.router)
    async def fallback(r): return web.json_response({"proxied": True})
    app.router.add_get("/api/{path:.*}", fallback)
    async with TestClient(TestServer(app)) as c:
        d = await (await c.get("/api/webui/organizer")).json()
        assert d == {"projects": {}, "chat_projects": {}, "pins": {}, "pinned_chats": []}, d
        assert (await c.post("/api/webui/projects", json={"name": "  "})).status == 400
        d = await (await c.post("/api/webui/projects", json={"name": "仕事", "chat_id": "root1"})).json()
        pid = next(iter(d["projects"])); assert d["chat_projects"] == {"root1": pid}
        d = await (await c.put("/api/webui/chats/root2/project", json={"project_id": pid})).json()
        assert len(d["chat_projects"]) == 2
        assert (await c.put("/api/webui/chats/root2/project", json={"project_id": "nope"})).status == 404
        d = await (await c.patch(f"/api/webui/projects/{pid}", json={"name": "家"})).json()
        assert d["projects"][pid]["name"] == "家"
        d = await (await c.put("/api/webui/chats/root1/pins/42", json={"excerpt": "a\n  b"})).json()
        assert d["pins"]["root1"]["42"]["excerpt"] == "a b"
        d = await (await c.delete(f"/api/webui/projects/{pid}")).json()
        assert d["projects"] == {} and d["chat_projects"] == {} and "42" in d["pins"]["root1"]
        d = await (await c.delete("/api/webui/chats/root1/pins/42")).json()
        assert d["pins"] == {}
        await c.put("/api/webui/chats/a/pin"); d = await (await c.put("/api/webui/chats/b/pin")).json()
        assert d["pinned_chats"] == ["b", "a"], d
        d = await (await c.put("/api/webui/chats/a/pin")).json(); assert d["pinned_chats"] == ["a", "b"]
        d = await (await c.post("/api/webui/pinned-chats", json={"chat_ids": ["b", "x", "y", "x"]})).json()
        assert d["pinned_chats"] == ["a", "b", "x", "y"], d
        d = await (await c.delete("/api/webui/chats/b/pin")).json(); assert d["pinned_chats"] == ["a", "x", "y"]
        assert (await (await c.get("/api/webui/organizer")).json())["pinned_chats"] == ["a", "x", "y"]
        assert (await (await c.get("/api/sessions")).json()) == {"proxied": True}
    print("ORGANIZER OK")
asyncio.run(main())
