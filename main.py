"""AstrBot plugin: PoE2 Qiandao Divine Orb (CN & International) price tracker & QQ notifier."""

from __future__ import annotations

import asyncio
import copy
import logging
import time
from datetime import datetime
from typing import Any

from astrbot.api import AstrBotConfig
from astrbot.api.event import AstrMessageEvent, MessageChain, filter
from astrbot.api.message_components import Plain
from astrbot.api.star import Context, Star, register

from .models import (
    RegionPriceSnapshot,
    evaluate_price_alerts,
    format_combined_report,
    format_region_block,
    normalize_region,
    region_label,
)
from .receiver import QiandaoPushReceiver

LOGGER = logging.getLogger("astrbot_plugin_poe2_qiandao_price")
PLUGIN_NAME = "astrbot_plugin_poe2_qiandao_price"

KV_SNAPSHOTS_KEY = "qiandao_price_snapshots"
KV_SUBS_KEY = "qiandao_price_subscriptions"
KV_RULES_KEY = "qiandao_price_rules"


@register(
    PLUGIN_NAME,
    "xiaoliz1",
    "PoE2 千岛神圣石D价通知",
    "1.0.0",
)
class Poe2QiandaoPricePlugin(Star):
    """Receives CN/International Divine Orb prices from user's Chrome extension and notifies QQ."""

    def __init__(self, context: Context, config: AstrBotConfig) -> None:
        super().__init__(context)
        self.config = config
        self._lock = asyncio.Lock()
        self._loaded = False

        self._snapshots: dict[str, RegionPriceSnapshot] = {
            "international": RegionPriceSnapshot(region="international"),
            "cn": RegionPriceSnapshot(region="cn"),
        }
        self._subscriptions: dict[str, dict[str, Any]] = {}
        self._rules: dict[str, Any] = {}
        self._baselines: dict[str, float] = {}
        self._alert_cooldowns: dict[str, float] = {}
        self._last_broadcast_at: float = 0.0

        self._receiver = QiandaoPushReceiver(self)
        self._broadcast_task: asyncio.Task[None] | None = None
        self._web_api_count = self._register_web_apis(context)
        self._boot_task: asyncio.Task[None] | None = asyncio.create_task(self._bootstrap())

    def _get_config(self, key: str, default: Any = None) -> Any:
        try:
            return self.config.get(key, default)
        except Exception:
            return default

    def _bool_cfg(self, key: str, default: bool = False) -> bool:
        val = self._get_config(key, default)
        if isinstance(val, str):
            return val.strip().casefold() in {"1", "true", "yes", "on", "是"}
        return bool(val)

    def _float_cfg(self, key: str, default: float = 0.0) -> float:
        try:
            return max(0.0, float(self._get_config(key, default) or 0.0))
        except (TypeError, ValueError):
            return default

    def _int_cfg(self, key: str, default: int, low: int, high: int) -> int:
        try:
            v = int(self._get_config(key, default) or default)
        except (TypeError, ValueError):
            v = default
        return max(low, min(high, v))

    def _effective_rule(self, key: str, default: Any) -> Any:
        if key in self._rules and self._rules[key] is not None:
            return self._rules[key]
        return self._get_config(key, default)

    async def _bootstrap(self) -> None:
        await self._ensure_loaded()
        await self._receiver.start()
        self._broadcast_task = asyncio.create_task(self._broadcast_loop())

    async def terminate(self) -> None:
        for task in (self._boot_task, self._broadcast_task):
            if task and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        await self._receiver.stop()

    async def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        async with self._lock:
            if self._loaded:
                return
            try:
                saved_snaps = await self.get_kv_data(KV_SNAPSHOTS_KEY, {})
                if isinstance(saved_snaps, dict):
                    for reg in ("international", "cn"):
                        if reg in saved_snaps:
                            self._snapshots[reg] = RegionPriceSnapshot.from_dict(
                                reg, saved_snaps[reg]
                            )
                            if self._snapshots[reg].primary_rmb:
                                self._baselines[reg] = float(self._snapshots[reg].primary_rmb)

                saved_subs = await self.get_kv_data(KV_SUBS_KEY, {})
                if isinstance(saved_subs, dict):
                    for umo, row in saved_subs.items():
                        if isinstance(umo, str) and umo.strip() and isinstance(row, dict):
                            self._subscriptions[umo.strip()] = {
                                "umo": umo.strip(),
                                "label": str(row.get("label") or umo.strip())[:60],
                                "created_at": str(row.get("created_at") or ""),
                            }

                saved_rules = await self.get_kv_data(KV_RULES_KEY, {})
                if isinstance(saved_rules, dict):
                    self._rules = dict(saved_rules)
            except Exception:
                LOGGER.exception("读取千岛 D 价持久化数据失败")
            finally:
                self._loaded = True

    async def _save_locked(self) -> bool:
        try:
            await self.put_kv_data(
                KV_SNAPSHOTS_KEY,
                {k: v.to_dict() for k, v in self._snapshots.items()},
            )
            await self.put_kv_data(KV_SUBS_KEY, self._subscriptions)
            await self.put_kv_data(KV_RULES_KEY, self._rules)
            return True
        except Exception:
            LOGGER.exception("保存千岛 D 价数据失败")
            return False

    async def _send_to_chat(self, umo: str, text: str) -> bool:
        try:
            chain = MessageChain([Plain(text)])
            await self.context.send_message(umo, chain)
            return True
        except Exception:
            LOGGER.exception("推送千岛 D 价通知失败（%s）", umo)
            return False

    async def _broadcast_text(self, text: str) -> int:
        async with self._lock:
            umos = list(self._subscriptions.keys())
        sent = 0
        for umo in umos:
            if await self._send_to_chat(umo, text):
                sent += 1
        return sent

    async def _broadcast_loop(self) -> None:
        while True:
            try:
                await asyncio.sleep(30.0)
                await self._ensure_loaded()
                enabled = bool(self._effective_rule("broadcast_enabled", True))
                if not enabled:
                    continue
                interval_mins = max(
                    5,
                    min(
                        1440,
                        int(self._effective_rule("broadcast_interval_minutes", 60) or 60),
                    ),
                )
                now_ts = time.time()
                last_ts = float(self._rules.get("_last_broadcast_ts") or 0.0)
                if now_ts - last_ts < interval_mins * 60.0:
                    continue
                async with self._lock:
                    if not self._subscriptions:
                        continue
                    intl = copy.deepcopy(self._snapshots["international"])
                    cn = copy.deepcopy(self._snapshots["cn"])
                if not intl.updated_at and not cn.updated_at:
                    continue

                # Avoid spamming stale identical prices if Chrome extension stopped pushing
                newest_age_secs = self._newest_snapshot_age_seconds(intl, cn)
                stale_limit_secs = max(interval_mins * 120.0, 5400.0)
                if newest_age_secs is not None and newest_age_secs > stale_limit_secs:
                    last_stale_ts = float(self._rules.get("_last_stale_alert_ts") or 0.0)
                    if now_ts - last_stale_ts >= 6 * 3600.0:
                        async with self._lock:
                            self._rules["_last_stale_alert_ts"] = now_ts
                            self._rules["_last_broadcast_ts"] = now_ts
                            await self._save_locked()
                        hours = round(newest_age_secs / 3600.0, 1)
                        await self._broadcast_text(
                            f"⚠️【千岛 D 价采集暂停提醒】\n"
                            f"已超过 {hours} 小时未收到 Chrome 扩展的新报价，已暂停重复播报旧价格。\n"
                            "请检查网页版 Chrome 是否在线、千岛页面是否已打开或需重新扫码登录。"
                        )
                    continue

                async with self._lock:
                    self._rules["_last_broadcast_ts"] = now_ts
                    self._rules["_last_stale_alert_ts"] = 0.0
                    await self._save_locked()
                self._last_broadcast_at = time.monotonic()
                msg = format_combined_report(
                    intl, cn, title="⏰ PoE2 千岛神圣石定时播报"
                )
                await self._broadcast_text(msg)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                LOGGER.warning("千岛定时播报循环异常：%s", str(exc)[:200])

    @staticmethod
    def _newest_snapshot_age_seconds(
        intl: RegionPriceSnapshot, cn: RegionPriceSnapshot
    ) -> float | None:
        ages: list[float] = []
        now_dt = datetime.now().astimezone()
        for snap in (intl, cn):
            raw = str(snap.updated_at or "").strip()
            if not raw:
                continue
            try:
                dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=now_dt.tzinfo)
                ages.append(max(0.0, (now_dt - dt).total_seconds()))
            except ValueError:
                pass
        return min(ages) if ages else None

    async def ingest_extension_push(self, body: dict[str, Any]) -> dict[str, Any]:
        """Process one price push from the user's Chrome extension and fire alerts if triggered."""
        await self._ensure_loaded()
        region = normalize_region(body.get("region") or body.get("zone_text") or "international")
        now_iso = datetime.now().astimezone().isoformat(timespec="seconds")

        alerts_to_send: list[str] = []
        async with self._lock:
            snap = self._snapshots[region]
            was_auth_required = snap.auth_required
            snap.apply_push(body, now_iso)
            await self._save_locked()

            now_mono = time.monotonic()
            cooldown_secs = max(
                1,
                int(self._effective_rule("alert_cooldown_minutes", 15) or 15),
            ) * 60.0

            if snap.auth_required:
                if (
                    bool(self._effective_rule("auth_alert_enabled", True))
                    and (
                        not was_auth_required
                        or now_mono - self._alert_cooldowns.get(f"{region}:auth", 0.0)
                        >= max(cooldown_secs, 1800.0)
                    )
                ):
                    self._alert_cooldowns[f"{region}:auth"] = now_mono
                    alerts_to_send.append(
                        f"🔐【千岛登录提醒】{region_label(region)}神圣石监控页检测到跳转登录/需要验证，已自动暂停上报。\n"
                        "请前往 Windows 虚拟机的 Chrome 浏览器手动扫码登录后恢复。"
                    )
            elif bool(self._effective_rule("alert_enabled", True)):
                cur_price = snap.primary_rmb
                base_price = self._baselines.get(region)
                prefix = "cn" if region == "cn" else "intl"
                low_th = float(self._effective_rule(f"{prefix}_low_alert", 0.0) or 0.0)
                high_th = float(self._effective_rule(f"{prefix}_high_alert", 0.0) or 0.0)
                chg_pct = float(self._effective_rule("alert_change_percent", 5.0) or 0.0)

                triggered = evaluate_price_alerts(
                    region=region,
                    current_price=cur_price,
                    baseline_price=base_price,
                    low_threshold=low_th,
                    high_threshold=high_th,
                    change_percent=chg_pct,
                )
                for akey, amsg in triggered:
                    last_t = self._alert_cooldowns.get(akey, 0.0)
                    if now_mono - last_t >= cooldown_secs:
                        self._alert_cooldowns[akey] = now_mono
                        alerts_to_send.append(amsg + "\n\n" + format_region_block(snap))
                        if akey.endswith(":swing") and cur_price:
                            self._baselines[region] = cur_price

                if cur_price and region not in self._baselines:
                    self._baselines[region] = cur_price

            snap_dict = snap.to_dict()

        sent_count = 0
        for msg in alerts_to_send:
            sent_count += await self._broadcast_text(msg)
        return {"snapshot": snap_dict, "alerts_triggered": len(alerts_to_send), "sent": sent_count}

    async def get_dashboard_state(self) -> dict[str, Any]:
        await self._ensure_loaded()
        async with self._lock:
            return {
                "snapshots": {
                    "international": self._snapshots["international"].to_dict(),
                    "cn": self._snapshots["cn"].to_dict(),
                },
                "subscriptions": list(self._subscriptions.values()),
                "rules": {
                    "broadcast_enabled": bool(self._effective_rule("broadcast_enabled", True)),
                    "broadcast_interval_minutes": int(
                        self._effective_rule("broadcast_interval_minutes", 60) or 60
                    ),
                    "alert_enabled": bool(self._effective_rule("alert_enabled", True)),
                    "alert_cooldown_minutes": int(
                        self._effective_rule("alert_cooldown_minutes", 15) or 15
                    ),
                    "alert_change_percent": float(
                        self._effective_rule("alert_change_percent", 5.0) or 0.0
                    ),
                    "intl_low_alert": float(self._effective_rule("intl_low_alert", 0.0) or 0.0),
                    "intl_high_alert": float(self._effective_rule("intl_high_alert", 0.0) or 0.0),
                    "cn_low_alert": float(self._effective_rule("cn_low_alert", 0.0) or 0.0),
                    "cn_high_alert": float(self._effective_rule("cn_high_alert", 0.0) or 0.0),
                    "auth_alert_enabled": bool(self._effective_rule("auth_alert_enabled", True)),
                },
                "receiver": {
                    "running": self._receiver.is_running,
                    "port": int(self._get_config("receiver_port", 8788) or 8788),
                    "token": str(self._get_config("push_token", "") or ""),
                    "error": self._receiver.last_error,
                },
            }

    async def update_rules(self, body: dict[str, Any]) -> dict[str, Any]:
        await self._ensure_loaded()
        allowed_bool = {"broadcast_enabled", "alert_enabled", "auth_alert_enabled"}
        allowed_int = {"broadcast_interval_minutes", "alert_cooldown_minutes"}
        allowed_float = {
            "alert_change_percent",
            "intl_low_alert",
            "intl_high_alert",
            "cn_low_alert",
            "cn_high_alert",
        }
        async with self._lock:
            for k in allowed_bool:
                if k in body:
                    self._rules[k] = bool(body[k])
            for k in allowed_int:
                if k in body:
                    try:
                        self._rules[k] = max(1, min(1440, int(body[k])))
                    except (TypeError, ValueError):
                        pass
            for k in allowed_float:
                if k in body:
                    try:
                        self._rules[k] = max(0.0, float(body[k]))
                    except (TypeError, ValueError):
                        pass
            await self._save_locked()
        return await self.get_dashboard_state()

    def _register_web_apis(self, context: Context) -> int:
        register_fn = getattr(context, "register_web_api", None)
        if not callable(register_fn):
            return 0
        try:
            from astrbot.api.web import error_response, json_response, request as web_request
        except ImportError:
            return 0

        async def api_state():
            try:
                return json_response({"status": "ok", "data": await self.get_dashboard_state()})
            except Exception as exc:
                return error_response(str(exc), status_code=500)

        async def api_rules():
            try:
                body = await web_request.json({})
                return json_response(
                    {"status": "ok", "data": await self.update_rules(body if isinstance(body, dict) else {})}
                )
            except Exception as exc:
                return error_response(str(exc), status_code=500)

        async def api_broadcast_now():
            try:
                await self._ensure_loaded()
                async with self._lock:
                    intl = copy.deepcopy(self._snapshots["international"])
                    cn = copy.deepcopy(self._snapshots["cn"])
                msg = format_combined_report(intl, cn, title="🔔 PoE2 千岛神圣石手动播报")
                sent = await self._broadcast_text(msg)
                return json_response({"status": "ok", "data": {"sent": sent}})
            except Exception as exc:
                return error_response(str(exc), status_code=500)

        async def api_sub_delete():
            try:
                body = await web_request.json({})
                umo = str((body or {}).get("umo", "")).strip()
                async with self._lock:
                    self._subscriptions.pop(umo, None)
                    await self._save_locked()
                return json_response({"status": "ok", "data": {"deleted": umo}})
            except Exception as exc:
                return error_response(str(exc), status_code=500)

        routes = [
            (f"/{PLUGIN_NAME}/state", api_state, ["GET"], "获取千岛神圣石实时状态与历史"),
            (f"/{PLUGIN_NAME}/rules", api_rules, ["POST"], "保存播报与价格预警规则"),
            (f"/{PLUGIN_NAME}/broadcast", api_broadcast_now, ["POST"], "立即向所有订阅QQ播报当前D价"),
            (f"/{PLUGIN_NAME}/subs/delete", api_sub_delete, ["POST"], "移除指定QQ订阅会话"),
        ]
        for path, fn, methods, desc in routes:
            register_fn(path, fn, methods, desc)
        return len(routes)

    # ---------------- QQ Commands ----------------

    @filter.command("d价")
    async def cmd_d_price(self, event: AstrMessageEvent):
        """查看千岛国服与国际服神圣石最新买入/卖出 D 价。"""
        await self._ensure_loaded()
        async with self._lock:
            intl = copy.deepcopy(self._snapshots["international"])
            cn = copy.deepcopy(self._snapshots["cn"])
        yield event.plain_result(format_combined_report(intl, cn))

    @filter.command("千岛")
    async def cmd_qiandao(self, event: AstrMessageEvent):
        """同 /d价，查看千岛神圣石最新报价。"""
        async for res in self.cmd_d_price(event):
            yield res

    @filter.command("d价订阅")
    async def cmd_subscribe(self, event: AstrMessageEvent):
        """订阅本 QQ 群/私聊的千岛神圣石定时播报与涨跌预警。"""
        await self._ensure_loaded()
        umo = str(getattr(event, "unified_msg_origin", "") or "").strip()
        if not umo:
            yield event.plain_result("无法识别当前会话标识。")
            return
        now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
        tail = umo.rsplit(":", 1)[-1] if ":" in umo else umo
        prefix = "私聊" if ("friend" in umo.lower() or "private" in umo.lower()) else "群聊"
        async with self._lock:
            self._subscriptions[umo] = {
                "umo": umo,
                "label": f"{prefix}·{tail}",
                "created_at": now_iso,
            }
            await self._save_locked()
        yield event.plain_result(
            "✅ 已开启本会话的【千岛神圣石 D 价通知】！\n"
            "将接收国服 & 国际服神圣石的定时播报、涨跌阈值预警及掉登录提醒。\n"
            "随时发送 /d价 查看实时价格，发送 /d价预警 国际服 3.0 4.5 设置预警线。"
        )

    @filter.command("千岛订阅")
    async def cmd_subscribe_alias(self, event: AstrMessageEvent):
        """同 /d价订阅，订阅千岛神圣石通知。"""
        async for res in self.cmd_subscribe(event):
            yield res

    @filter.command("d价退订")
    async def cmd_unsubscribe(self, event: AstrMessageEvent):
        """取消本 QQ 群/私聊的千岛神圣石通知。"""
        await self._ensure_loaded()
        umo = str(getattr(event, "unified_msg_origin", "") or "").strip()
        async with self._lock:
            existed = self._subscriptions.pop(umo, None) is not None
            await self._save_locked()
        yield event.plain_result(
            "已取消本会话的千岛神圣石 D 价通知。" if existed else "本会话尚未订阅千岛神圣石通知。"
        )

    @filter.command("千岛退订")
    async def cmd_unsubscribe_alias(self, event: AstrMessageEvent):
        """同 /d价退订，取消千岛神圣石通知。"""
        async for res in self.cmd_unsubscribe(event):
            yield res

    @filter.command("d价预警")
    async def cmd_set_alert(
        self,
        event: AstrMessageEvent,
        region_arg: str = "",
        low_arg: str = "",
        high_arg: str = "",
    ):
        """设置价格预警线：/d价预警 <国服|国际服> <低价元> <高价元>（填 0 关闭）。"""
        await self._ensure_loaded()
        if not region_arg:
            yield event.plain_result(
                "用法：/d价预警 <国服|国际服> <低价元> <高价元>\n"
                "示例：/d价预警 国际服 2.8 4.2（跌破2.8元或涨破4.2元提醒，填 0 表示不限制）"
            )
            return
        reg = normalize_region(region_arg)
        prefix = "cn" if reg == "cn" else "intl"
        try:
            low_v = max(0.0, float(low_arg or 0))
            high_v = max(0.0, float(high_arg or 0))
        except ValueError:
            yield event.plain_result("价格格式错误，请输入数字（例如：/d价预警 国际服 2.8 4.2）。")
            return
        async with self._lock:
            self._rules[f"{prefix}_low_alert"] = low_v
            self._rules[f"{prefix}_high_alert"] = high_v
            await self._save_locked()
        yield event.plain_result(
            f"✅ 已更新【{region_label(reg)}神圣石】价格预警线：\n"
            f"• 跌破低价预警：{f'≤ {low_v:g} 元' if low_v > 0 else '未启用'}\n"
            f"• 涨破高价预警：{f'≥ {high_v:g} 元' if high_v > 0 else '未启用'}"
        )
