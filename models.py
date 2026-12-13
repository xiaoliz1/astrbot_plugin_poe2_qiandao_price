"""Data structures, price history, alert evaluator, and QQ formatters for Qiandao Divine Orb prices."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

HISTORY_LIMIT = 240  # ~20h at 5-min intervals per region


def normalize_region(raw: Any) -> str:
    val = str(raw or "").strip().casefold()
    if val in {"cn", "china", "qq", "tencent", "国服", "腾讯", "国服赛季"} or "国服" in val:
        return "cn"
    if val in {"intl", "international", "global", "国际", "国际服", "国际赛季"} or "国际" in val:
        return "international"
    return "international"


def region_label(region: str) -> str:
    return "国服" if normalize_region(region) == "cn" else "国际服"


def _opt_float(raw: Any) -> float | None:
    if raw is None or raw == "":
        return None
    try:
        v = float(raw)
        return round(v, 4) if v > 0 else None
    except (TypeError, ValueError):
        return None


def fmt_rmb(val: float | None) -> str:
    if val is None or val <= 0:
        return "暂无"
    return f"{val:.4f} 元"


def fmt_per_rmb(val: float | None) -> str:
    if val is None or val <= 0:
        return "-"
    return f"1元≈{1.0 / val:.4f}个"


def fmt_time_short(iso: str | None) -> str:
    raw = str(iso or "").strip()
    if not raw:
        return "未更新"
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return dt.astimezone().strftime("%m-%d %H:%M:%S")
    except ValueError:
        return raw[:19]


@dataclass
class RegionPriceSnapshot:
    """Latest Divine Orb RMB pricing snapshot for one region (cn or international)."""

    region: str
    zone_text: str = ""  # e.g. "国际 > 赛季 > 普通"
    item_name: str = "神圣石"
    # 买入价 = 匹配卖家最低标价（你想买 D 要花多少钱）
    buy_min_rmb: float | None = None
    # 卖出价 = 匹配买家最高收购价（你想卖 D 能卖多少钱）
    sell_max_rmb: float | None = None
    # 左侧通货列表参考价 & 1天成交均价
    ref_price_rmb: float | None = None
    avg_1d_rmb: float | None = None
    change_pct_text: str = ""
    volume_text: str = ""
    top_sellers: list[dict[str, Any]] = field(default_factory=list)
    top_buyers: list[dict[str, Any]] = field(default_factory=list)
    updated_at: str = ""
    buy_updated_at: str = ""
    sell_updated_at: str = ""
    auth_required: bool = False
    source_url: str = ""
    history: list[dict[str, Any]] = field(default_factory=list)

    @property
    def primary_rmb(self) -> float | None:
        """Best representative price for alerts/charts (prefer sell_max or buy_min)."""
        return self.buy_min_rmb or self.sell_max_rmb or self.ref_price_rmb or self.avg_1d_rmb

    def apply_push(self, payload: dict[str, Any], now_iso: str) -> None:
        """Merge an incoming extension snapshot while preserving the other tab's latest price."""
        if payload.get("auth_required"):
            self.auth_required = True
            self.updated_at = now_iso
            return

        self.auth_required = False
        zone = str(payload.get("zone_text") or "").strip()[:60]
        if zone:
            self.zone_text = zone
        item = str(payload.get("item_name") or "").strip()[:30]
        if item:
            self.item_name = item
        src_url = str(payload.get("source_url") or "").strip()[:400]
        if src_url:
            self.source_url = src_url

        buy_p = _opt_float(payload.get("buy_min_rmb"))
        sell_p = _opt_float(payload.get("sell_max_rmb"))
        ref_p = _opt_float(payload.get("ref_price_rmb"))
        avg_p = _opt_float(payload.get("avg_1d_rmb"))

        if buy_p is not None:
            self.buy_min_rmb = buy_p
            self.buy_updated_at = now_iso
        if sell_p is not None:
            self.sell_max_rmb = sell_p
            self.sell_updated_at = now_iso
        if ref_p is not None:
            self.ref_price_rmb = ref_p
        if avg_p is not None:
            self.avg_1d_rmb = avg_p

        chg = str(payload.get("change_pct_text") or "").strip()[:20]
        if chg:
            self.change_pct_text = chg
        vol = str(payload.get("volume_text") or "").strip()[:30]
        if vol:
            self.volume_text = vol

        if isinstance(payload.get("top_sellers"), list) and payload["top_sellers"]:
            self.top_sellers = [
                {
                    "nickname": str(r.get("nickname") or "")[:32],
                    "rmb_price": _opt_float(r.get("rmb_price")),
                    "stock_text": str(r.get("stock_text") or "")[:40],
                    "delivery_text": str(r.get("delivery_text") or "")[:32],
                }
                for r in payload["top_sellers"][:8]
                if isinstance(r, dict)
            ]
        if isinstance(payload.get("top_buyers"), list) and payload["top_buyers"]:
            self.top_buyers = [
                {
                    "nickname": str(r.get("nickname") or "")[:32],
                    "rmb_price": _opt_float(r.get("rmb_price")),
                    "stock_text": str(r.get("stock_text") or "")[:40],
                    "delivery_text": str(r.get("delivery_text") or "")[:32],
                }
                for r in payload["top_buyers"][:8]
                if isinstance(r, dict)
            ]

        self.updated_at = now_iso
        if self.buy_min_rmb or self.sell_max_rmb or self.ref_price_rmb:
            point = {
                "ts": now_iso,
                "buy": self.buy_min_rmb,
                "sell": self.sell_max_rmb,
                "ref": self.ref_price_rmb,
                "avg": self.avg_1d_rmb,
            }
            # Coalesce rapid pushes within 60s from buy+sell tab pair into one history point.
            if self.history and _seconds_between(self.history[-1].get("ts"), now_iso) < 60:
                self.history[-1] = point
            else:
                self.history.append(point)
                if len(self.history) > HISTORY_LIMIT:
                    self.history = self.history[-HISTORY_LIMIT:]

    def to_dict(self) -> dict[str, Any]:
        return {
            "region": self.region,
            "region_label": region_label(self.region),
            "zone_text": self.zone_text,
            "item_name": self.item_name,
            "buy_min_rmb": self.buy_min_rmb,
            "sell_max_rmb": self.sell_max_rmb,
            "ref_price_rmb": self.ref_price_rmb,
            "avg_1d_rmb": self.avg_1d_rmb,
            "change_pct_text": self.change_pct_text,
            "volume_text": self.volume_text,
            "top_sellers": self.top_sellers[:8],
            "top_buyers": self.top_buyers[:8],
            "updated_at": self.updated_at,
            "buy_updated_at": self.buy_updated_at,
            "sell_updated_at": self.sell_updated_at,
            "auth_required": self.auth_required,
            "source_url": self.source_url,
            "history": self.history[-HISTORY_LIMIT:],
        }

    @classmethod
    def from_dict(cls, region: str, payload: Any) -> RegionPriceSnapshot:
        norm = normalize_region(region)
        if not isinstance(payload, dict):
            return cls(region=norm)
        return cls(
            region=norm,
            zone_text=str(payload.get("zone_text") or ""),
            item_name=str(payload.get("item_name") or "神圣石"),
            buy_min_rmb=_opt_float(payload.get("buy_min_rmb")),
            sell_max_rmb=_opt_float(payload.get("sell_max_rmb")),
            ref_price_rmb=_opt_float(payload.get("ref_price_rmb")),
            avg_1d_rmb=_opt_float(payload.get("avg_1d_rmb")),
            change_pct_text=str(payload.get("change_pct_text") or ""),
            volume_text=str(payload.get("volume_text") or ""),
            top_sellers=list(payload.get("top_sellers") or [])[:8],
            top_buyers=list(payload.get("top_buyers") or [])[:8],
            updated_at=str(payload.get("updated_at") or ""),
            buy_updated_at=str(payload.get("buy_updated_at") or ""),
            sell_updated_at=str(payload.get("sell_updated_at") or ""),
            auth_required=bool(payload.get("auth_required", False)),
            source_url=str(payload.get("source_url") or ""),
            history=[x for x in (payload.get("history") or []) if isinstance(x, dict)][-HISTORY_LIMIT:],
        )


def _seconds_between(iso_a: str | None, iso_b: str | None) -> float:
    if not iso_a or not iso_b:
        return 999999.0
    try:
        a = datetime.fromisoformat(str(iso_a).replace("Z", "+00:00"))
        b = datetime.fromisoformat(str(iso_b).replace("Z", "+00:00"))
        return abs((b - a).total_seconds())
    except ValueError:
        return 999999.0


def evaluate_price_alerts(
    *,
    region: str,
    current_price: float | None,
    baseline_price: float | None,
    low_threshold: float = 0.0,
    high_threshold: float = 0.0,
    change_percent: float = 5.0,
) -> list[tuple[str, str]]:
    """Return list of ``(alert_key, human_message)`` triggered by current price."""
    if current_price is None or current_price <= 0:
        return []
    label = region_label(region)
    alerts: list[tuple[str, str]] = []
    if low_threshold > 0 and current_price <= low_threshold:
        alerts.append(
            (
                f"{region}:low",
                f"📉【{label}神圣石跌破低价线】当前 {current_price:.4f} 元/个（≤ 预警线 {low_threshold:g} 元）",
            )
        )
    if high_threshold > 0 and current_price >= high_threshold:
        alerts.append(
            (
                f"{region}:high",
                f"📈【{label}神圣石涨破高价线】当前 {current_price:.4f} 元/个（≥ 预警线 {high_threshold:g} 元）",
            )
        )
    if (
        change_percent > 0
        and baseline_price is not None
        and baseline_price > 0
    ):
        pct = ((current_price - baseline_price) / baseline_price) * 100.0
        if abs(pct) >= change_percent:
            arrow = "🚀 大涨" if pct > 0 else "🔻 大跌"
            alerts.append(
                (
                    f"{region}:swing",
                    f"{arrow}【{label}神圣石剧烈波动】{baseline_price:.4f} → {current_price:.4f} 元/个（{pct:+.1f}%）",
                )
            )
    return alerts


def format_region_block(snap: RegionPriceSnapshot) -> str:
    label = region_label(snap.region)
    zone = f"（{snap.zone_text}）" if snap.zone_text else ""
    if snap.auth_required:
        return f"【{label}神圣石{zone}】⚠ 千岛登录已过期，请前往虚拟机重新扫码登录"
    if not snap.updated_at:
        return f"【{label}神圣石】暂无数据（等待虚拟机 Chrome 扩展上报）"

    lines = [f"【{label} · {snap.item_name}{zone}】"]
    if snap.buy_min_rmb:
        lines.append(
            f"  🛒 最低卖家价（买入）：{snap.buy_min_rmb:.4f} 元/个（{fmt_per_rmb(snap.buy_min_rmb)}）"
        )
    if snap.sell_max_rmb:
        lines.append(
            f"  💰 最高收购价（卖出）：{snap.sell_max_rmb:.4f} 元/个（{fmt_per_rmb(snap.sell_max_rmb)}）"
        )
    extra_parts: list[str] = []
    if snap.ref_price_rmb:
        extra_parts.append(f"参考 {snap.ref_price_rmb:.4f} 元")
    if snap.avg_1d_rmb:
        extra_parts.append(f"1日均价 {snap.avg_1d_rmb:.4f} 元")
    if snap.change_pct_text:
        extra_parts.append(f"涨跌 {snap.change_pct_text}")
    if snap.volume_text:
        extra_parts.append(f"成交 {snap.volume_text}")
    if extra_parts:
        lines.append("  📊 " + "｜".join(extra_parts))
    lines.append(f"  🕒 更新：{fmt_time_short(snap.updated_at)}")
    return "\n".join(lines)


def format_combined_report(
    intl: RegionPriceSnapshot,
    cn: RegionPriceSnapshot,
    *,
    title: str = "💎 PoE2 千岛神圣石实时 D 价播报",
) -> str:
    return "\n\n".join(
        [
            title,
            format_region_block(intl),
            format_region_block(cn),
        ]
    )
