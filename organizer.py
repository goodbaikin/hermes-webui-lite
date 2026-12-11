"""Projects, pinned chats and message pins, kept by the WebUI in one JSON file.

All are keyed by a chat's lineage root id, which survives compression. A project only
groups chats: deleting it drops the grouping and never touches a session. A pin marks one
message id inside a chat and keeps a short excerpt so the list renders without the history.
Handlers run on one event loop and never await between load and save, so no lock is needed.
"""
import json
import os
import time
import uuid
from pathlib import Path

from aiohttp import web

ORGANIZER_PATH = Path.home() / ".hermes" / "webui-organizer.json"
_MAX_NAME = 100
_MAX_EXCERPT = 200


def _load():
    try:
        data = json.loads(ORGANIZER_PATH.read_text())
    except FileNotFoundError:
        data = {}
    return {"projects": data.get("projects", {}), "chat_projects": data.get("chat_projects", {}),
            "pins": data.get("pins", {}), "pinned_chats": data.get("pinned_chats", [])}


def _save(data):
    tmp = ORGANIZER_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    os.replace(tmp, ORGANIZER_PATH)
    return web.json_response(data)


async def _body(request):
    try:
        body = await request.json()
    except ValueError:
        raise web.HTTPBadRequest(text='{"error": "invalid JSON"}', content_type="application/json")
    return body if isinstance(body, dict) else {}


def _name(body):
    name = str(body.get("name") or "").strip()[:_MAX_NAME]
    if not name:
        raise web.HTTPBadRequest(text='{"error": "name required"}', content_type="application/json")
    return name


def _project(data, request):
    project_id = request.match_info["project_id"]
    if project_id not in data["projects"]:
        raise web.HTTPNotFound(text='{"error": "project not found"}', content_type="application/json")
    return project_id


async def get_organizer(request):
    return web.json_response(_load())


async def create_project(request):
    data, body = _load(), await _body(request)
    project_id = uuid.uuid4().hex[:12]
    data["projects"][project_id] = {"name": _name(body), "created_at": time.time()}
    if body.get("chat_id"):  # "New project" from a chat files that chat in it at once
        data["chat_projects"][str(body["chat_id"])] = project_id
    return _save(data)


async def rename_project(request):
    data, name = _load(), _name(await _body(request))
    data["projects"][_project(data, request)]["name"] = name
    return _save(data)


async def delete_project(request):
    data = _load()
    project_id = _project(data, request)
    del data["projects"][project_id]
    data["chat_projects"] = {chat: pid for chat, pid in data["chat_projects"].items() if pid != project_id}
    return _save(data)


async def set_chat_project(request):
    data, body = _load(), await _body(request)
    chat_id, project_id = request.match_info["chat_id"], body.get("project_id")
    if project_id is None:
        data["chat_projects"].pop(chat_id, None)
    elif project_id in data["projects"]:
        data["chat_projects"][chat_id] = project_id
    else:
        raise web.HTTPNotFound(text='{"error": "project not found"}', content_type="application/json")
    return _save(data)


async def pin_message(request):
    data, body = _load(), await _body(request)
    chat_id, message_id = request.match_info["chat_id"], request.match_info["message_id"]
    excerpt = " ".join(str(body.get("excerpt") or "").split())[:_MAX_EXCERPT]
    data["pins"].setdefault(chat_id, {})[message_id] = {"excerpt": excerpt, "pinned_at": time.time()}
    return _save(data)


async def unpin_message(request):
    data = _load()
    chat_id, message_id = request.match_info["chat_id"], request.match_info["message_id"]
    pins = data["pins"].get(chat_id, {})
    pins.pop(message_id, None)
    if not pins:
        data["pins"].pop(chat_id, None)
    return _save(data)


async def pin_chat(request):
    """Pin a chat to the top of the sidebar; the newest pin comes first."""
    data, chat_id = _load(), request.match_info["chat_id"]
    data["pinned_chats"] = [chat_id] + [c for c in data["pinned_chats"] if c != chat_id]
    return _save(data)


async def unpin_chat(request):
    data, chat_id = _load(), request.match_info["chat_id"]
    data["pinned_chats"] = [c for c in data["pinned_chats"] if c != chat_id]
    return _save(data)


async def merge_pinned_chats(request):
    """Append pins a browser kept locally before pins moved here, keeping their order."""
    data, body = _load(), await _body(request)
    ids = [str(c) for c in body.get("chat_ids") or [] if c]
    data["pinned_chats"] += [c for c in dict.fromkeys(ids) if c not in data["pinned_chats"]]
    return _save(data)


def add_routes(router):
    """Register before the /api catch-all proxy, which would otherwise forward these."""
    router.add_get("/api/webui/organizer", get_organizer)
    router.add_post("/api/webui/projects", create_project)
    router.add_patch("/api/webui/projects/{project_id}", rename_project)
    router.add_delete("/api/webui/projects/{project_id}", delete_project)
    router.add_put("/api/webui/chats/{chat_id}/project", set_chat_project)
    router.add_put("/api/webui/chats/{chat_id}/pin", pin_chat)
    router.add_delete("/api/webui/chats/{chat_id}/pin", unpin_chat)
    router.add_post("/api/webui/pinned-chats", merge_pinned_chats)
    router.add_put(r"/api/webui/chats/{chat_id}/pins/{message_id:\d+}", pin_message)
    router.add_delete(r"/api/webui/chats/{chat_id}/pins/{message_id:\d+}", unpin_message)
