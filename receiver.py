"""Lightweight LAN HTTP receiver for the Qiandao Chrome Extension."""

from __future__ import annotations

import hmac
import logging
from typing import Any

from aiohttp import web

LOGGER = logging.getLogger("astrbot_plugin_poe2_qiandao_price.receiver")


class QiandaoPushReceiver:
    """Accepts authenticated JSON price pushes from the user's Chrome Extension."""

    def __init__(self, plugin: Any) -> None:
        self.plugin = plugin
        self._runner: web.AppRunner | None = None
        self._site: web.TCPSite | None = None
        self._host = ""
        self._port = 0
        self.last_error: str | None = None

    @property
    def is_running(self) -> bool:
        return self._runner is not None and self._site is not None

    @property
    def listen_addr(self) -> str:
        return f"http://{self._host}:{self._port}" if self.is_running else ""

    def _check_token(self, request: web.Request, body: dict[str, Any]) -> bool:
        expected = str(self.plugin._get_config("push_token", "") or "").strip()
        if not expected:
            return True
        provided = (
            request.headers.get("X-Push-Token", "").strip()
            or request.query.get("token", "").strip()
            or str(body.get("token") or "").strip()
        )
        if not provided:
            return False
        return hmac.compare_digest(provided, expected)

    @web.middleware
    async def _cors_middleware(self, request: web.Request, handler: Any) -> web.StreamResponse:
        if request.method == "OPTIONS":
            resp = web.Response(status=204)
        else:
            resp = await handler(request)
        resp.headers["Access-Control-Allow-Origin"] = "*"
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type, X-Push-Token"
        return resp

    def build_app(self) -> web.Application:
        app = web.Application(middlewares=[self._cors_middleware])
        app.router.add_get("/api/qiandao/health", self.handle_health)
        app.router.add_get("/api/qiandao/latest", self.handle_latest)
        app.router.add_post("/api/qiandao/push", self.handle_push)
        return app

    async def start(self) -> None:
        if self.is_running:
            return
        if not self.plugin._bool_cfg("receiver_enabled", True):
            return
        host = str(self.plugin._get_config("receiver_host", "0.0.0.0") or "0.0.0.0").strip()
        try:
            port = max(1024, min(65535, int(self.plugin._get_config("receiver_port", 8788) or 8788)))
        except (TypeError, ValueError):
            port = 8788
        try:
            app = self.build_app()
            runner = web.AppRunner(app, access_log=None)
            await runner.setup()
            site = web.TCPSite(runner, host=host, port=port)
            await site.start()
            self._runner = runner
            self._site = site
            self._host = host
            self._port = port
            self.last_error = None
            LOGGER.info("千岛神圣石接收服务已启动：http://%s:%d/api/qiandao/push", host, port)
        except Exception as exc:
            self.last_error = f"启动接收端口 {host}:{port} 失败：{str(exc)[:180]}"
            LOGGER.warning("%s", self.last_error)
            await self.stop()

    async def stop(self) -> None:
        if self._runner is not None:
            try:
                await self._runner.cleanup()
            except Exception:
                pass
        self._runner = None
        self._site = None
        self._host = ""
        self._port = 0

    async def handle_health(self, _request: web.Request) -> web.Response:
        return web.json_response({"status": "ok", "plugin": "astrbot_plugin_poe2_qiandao_price"})

    async def handle_latest(self, request: web.Request) -> web.Response:
        if not self._check_token(request, {}):
            return web.json_response({"status": "error", "message": "Token 无效"}, status=401)
        data = await self.plugin.get_dashboard_state()
        return web.json_response({"status": "ok", "data": data})

    async def handle_push(self, request: web.Request) -> web.Response:
        try:
            body = await request.json()
        except Exception:
            body = {}
        if not isinstance(body, dict):
            return web.json_response({"status": "error", "message": "无效 JSON"}, status=400)
        if not self._check_token(request, body):
            return web.json_response({"status": "error", "message": "X-Push-Token 鉴权失败"}, status=401)

        result = await self.plugin.ingest_extension_push(body)
        return web.json_response({"status": "ok", "data": result})
