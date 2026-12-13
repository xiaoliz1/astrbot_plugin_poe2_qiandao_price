"""Unit tests for astrbot_plugin_poe2_qiandao_price."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from astrbot_plugin_poe2_qiandao_price.models import (
    RegionPriceSnapshot,
    evaluate_price_alerts,
    format_combined_report,
    normalize_region,
)


class QiandaoPriceTests(unittest.TestCase):
    def test_region_normalization_and_snapshot_merge(self):
        self.assertEqual(normalize_region("国服 > 赛季 > 普通"), "cn")
        self.assertEqual(normalize_region("国际 > 赛季 > 普通"), "international")

        snap = RegionPriceSnapshot(region="international")
        snap.apply_push(
            {
                "zone_text": "国际 > 赛季 > 普通",
                "buy_min_rmb": 3.0998,
                "ref_price_rmb": 3.9175,
                "avg_1d_rmb": 5.1042,
                "volume_text": "5.2w",
                "top_sellers": [{"nickname": "kfkdk", "rmb_price": 3.0998, "stock_text": "库存1个"}],
            },
            "2026-12-13T23:55:00+08:00",
        )
        self.assertEqual(snap.buy_min_rmb, 3.0998)
        self.assertIsNone(snap.sell_max_rmb)

        # Second push from 卖出 tab merges sell_max_rmb without wiping buy_min_rmb!
        snap.apply_push(
            {
                "zone_text": "国际 > 赛季 > 普通",
                "sell_max_rmb": 2.9500,
                "top_buyers": [{"nickname": "buyer1", "rmb_price": 2.95}],
            },
            "2026-12-13T23:55:10+08:00",
        )
        self.assertEqual(snap.buy_min_rmb, 3.0998)
        self.assertEqual(snap.sell_max_rmb, 2.95)
        self.assertEqual(len(snap.history), 1)  # coalesced within 60s

        restored = RegionPriceSnapshot.from_dict("international", snap.to_dict())
        self.assertEqual(restored.buy_min_rmb, 3.0998)
        self.assertEqual(restored.sell_max_rmb, 2.95)

    def test_price_alerts_and_report_formatting(self):
        alerts = evaluate_price_alerts(
            region="international",
            current_price=2.75,
            baseline_price=3.10,
            low_threshold=2.8,
            high_threshold=4.5,
            change_percent=5.0,
        )
        keys = [k for k, _ in alerts]
        self.assertIn("international:low", keys)
        self.assertIn("international:swing", keys)
        self.assertNotIn("international:high", keys)

        intl = RegionPriceSnapshot(region="international")
        intl.apply_push({"buy_min_rmb": 3.10, "sell_max_rmb": 2.95, "zone_text": "国际 > 赛季 > 普通"}, "2026-12-13T23:58:00+08:00")
        cn = RegionPriceSnapshot(region="cn")
        cn.apply_push({"buy_min_rmb": 4.20, "sell_max_rmb": 3.98, "zone_text": "国服 > 赛季 > 普通"}, "2026-12-13T23:58:00+08:00")
        report = format_combined_report(intl, cn)
        self.assertIn("3.1000 元/个", report)
        self.assertIn("2.9500 元/个", report)
        self.assertIn("4.2000 元/个", report)
        self.assertIn("3.9800 元/个", report)


if __name__ == "__main__":
    unittest.main()
