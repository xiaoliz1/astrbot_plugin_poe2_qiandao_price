/* Content script: reads rendered Divine Orb prices on user's open qiandao.com/currency/* tab. */

(function () {
  const PRICE_RE = /1个\s*[=＝]\s*(\d+(?:\.\d+)?)\s*元/;
  const AVG_RE = /(\d+(?:\.\d+)?)\s*元\s*\/\s*个/;
  const CHG_RE = /([+-]?\d+(?:\.\d+)?%)/;
  const VOL_RE = /成交\s*([0-9.]+[万wW]?)/;
  const STOCK_RE = /库存\s*\d+\s*个(?:\s*起售\s*\d+\s*个)?/;
  const DELIV_RE = /平均\s*\d+\s*[分秒小时]+发货/;

  let _running = false;
  let _authPaused = false;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function isLoginOrChallengePage() {
    const href = String(window.location.href || "");
    const text = (document.body && document.body.innerText) || "";
    if (href.includes("/login")) return true;
    if (text.includes("千岛App扫码登录") || text.includes("扫码登录") || text.includes("请先登录")) {
      return true;
    }
    return false;
  }

  function detectRegionAndZone() {
    const text = (document.body && document.body.innerText) || "";
    // Match top-left breadcrumb like "国际 > 赛季 > 普通" or "国服 > 赛季 > 普通"
    const mZone = text.match(/(国服|国际)\s*[>\/]\s*(赛季|永久|标准|专家)[^\n]{0,20}/);
    const zoneText = mZone ? mZone[0].replace(/\s+/g, " ").trim() : "";
    if (zoneText.includes("国服") || text.includes("国服赛季/")) {
      return { region: "cn", zone_text: zoneText || "国服 > 赛季 > 普通" };
    }
    if (zoneText.includes("国际") || text.includes("国际赛季/")) {
      return { region: "international", zone_text: zoneText || "国际 > 赛季 > 普通" };
    }
    return { region: "international", zone_text: zoneText };
  }

  function detectActiveSide() {
    const text = (document.body && document.body.innerText) || "";
    if (text.includes("匹配买家") || text.includes("立即卖出")) return "sell";
    return "buy";
  }

  function parseLeftRefPrice() {
    const bodyText = (document.body && document.body.innerText) || "";
    // Locate the的神圣石 block in left currency list
    const idx = bodyText.indexOf("神圣石");
    if (idx === -1) return { ref_price_rmb: null, change_pct_text: "" };
    const snippet = bodyText.slice(idx, idx + 120);
    const pm = snippet.match(PRICE_RE);
    const cm = snippet.match(CHG_RE);
    return {
      ref_price_rmb: pm ? parseFloat(pm[1]) : null,
      change_pct_text: cm ? cm[1] : ""
    };
  }

  function parseCenterSummary() {
    const bodyText = (document.body && document.body.innerText) || "";
    const idx = bodyText.indexOf("价格走势");
    if (idx === -1) return { avg_1d_rmb: null, volume_text: "" };
    const snippet = bodyText.slice(idx, idx + 200);
    const am = snippet.match(AVG_RE);
    const vm = snippet.match(VOL_RE);
    return {
      avg_1d_rmb: am ? parseFloat(am[1]) : null,
      volume_text: vm ? vm[1] : ""
    };
  }

  function parseOfferRows() {
    const offers = [];
    const seen = new Set();
    // Walk visible candidate row elements containing "1个=" and "元"
    const nodes = document.querySelectorAll("div, li, tr");
    for (const el of nodes) {
      if (el.children.length > 10) continue;
      const txt = (el.innerText || "").trim();
      if (!txt || txt.length < 10 || txt.length > 260) continue;
      if (!txt.includes("1个") || !txt.includes("元")) continue;
      // Must look like a seller/buyer offer card (contains 库存 or 起售 or 发货 or 方式)
      if (!/(库存|起售|发货|交易|收购)/.test(txt)) continue;
      const pm = txt.match(PRICE_RE);
      if (!pm) continue;
      const price = parseFloat(pm[1]);
      if (!price || price <= 0) continue;

      const lines = txt.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const nickname = lines[0] && !lines[0].includes("1个") ? lines[0].slice(0, 32) : "商家";
      const stockM = txt.match(STOCK_RE);
      const delivM = txt.match(DELIV_RE);
      const sig = `${nickname}|${price}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      offers.push({
        nickname,
        rmb_price: price,
        stock_text: stockM ? stockM[0] : "",
        delivery_text: delivM ? delivM[0] : ""
      });
      if (offers.length >= 8) break;
    }
    return offers;
  }

  function findTabButton(label) {
    const candidates = document.querySelectorAll("div, span, button, a");
    for (const el of candidates) {
      if (el.children.length > 1) continue;
      const t = (el.innerText || "").trim();
      if (t === label) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 30 && rect.width < 260 && rect.height > 18 && rect.height < 64 && rect.top > 40 && rect.top < 260) {
          return el;
        }
      }
    }
    return null;
  }

  function collectCurrentSnapshot() {
    const { region, zone_text } = detectRegionAndZone();
    const side = detectActiveSide();
    const { ref_price_rmb, change_pct_text } = parseLeftRefPrice();
    const { avg_1d_rmb, volume_text } = parseCenterSummary();
    const offers = parseOfferRows();

    const payload = {
      region,
      zone_text,
      item_name: "神圣石",
      ref_price_rmb,
      avg_1d_rmb,
      change_pct_text,
      volume_text,
      source_url: window.location.href
    };
    if (side === "sell") {
      payload.top_buyers = offers;
      if (offers.length) {
        payload.sell_max_rmb = Math.max(...offers.map((o) => o.rmb_price));
      }
    } else {
      payload.top_sellers = offers;
      if (offers.length) {
        payload.buy_min_rmb = Math.min(...offers.map((o) => o.rmb_price));
      }
    }
    return { side, payload };
  }

  async function runScrapeCycle(autoToggleSellTab) {
    if (_running) return;
    _running = true;
    try {
      if (isLoginOrChallengePage()) {
        if (!_authPaused) {
          _authPaused = true;
          const { region, zone_text } = detectRegionAndZone();
          chrome.runtime.sendMessage({
            type: "QIANDAO_SNAPSHOT",
            payload: { region, zone_text, auth_required: true, source_url: window.location.href }
          });
        }
        return;
      }
      _authPaused = false;

      // Wait briefly for SPA offer list to finish rendering after reload
      for (let i = 0; i < 12; i++) {
        if (parseOfferRows().length > 0 || isLoginOrChallengePage()) break;
        await sleep(500);
      }
      if (isLoginOrChallengePage()) {
        _authPaused = true;
        const { region, zone_text } = detectRegionAndZone();
        chrome.runtime.sendMessage({
          type: "QIANDAO_SNAPSHOT",
          payload: { region, zone_text, auth_required: true, source_url: window.location.href }
        });
        return;
      }

      const first = collectCurrentSnapshot();
      if (first.payload.buy_min_rmb || first.payload.sell_max_rmb || first.payload.ref_price_rmb) {
        chrome.runtime.sendMessage({ type: "QIANDAO_SNAPSHOT", payload: first.payload });
      }

      // If logged in and user enabled autoToggleSellTab, gently check the opposite tab (卖出/买入)
      if (autoToggleSellTab) {
        const targetLabel = first.side === "buy" ? "卖出" : "买入";
        const tabBtn = findTabButton(targetLabel);
        if (tabBtn) {
          tabBtn.click();
          await sleep(2600);
          if (isLoginOrChallengePage()) {
            _authPaused = true;
            chrome.runtime.sendMessage({
              type: "QIANDAO_SNAPSHOT",
              payload: {
                region: first.payload.region,
                zone_text: first.payload.zone_text,
                auth_required: true,
                source_url: window.location.href
              }
            });
            return;
          }
          const second = collectCurrentSnapshot();
          if (second.payload.buy_min_rmb || second.payload.sell_max_rmb) {
            chrome.runtime.sendMessage({ type: "QIANDAO_SNAPSHOT", payload: second.payload });
          }
          // Return to 买入 tab so the page stays on a clean view
          const backBtn = findTabButton("买入");
          if (backBtn && second.side !== "buy") {
            backBtn.click();
          }
        }
      }
    } finally {
      _running = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "SCRAPE_NOW") {
      runScrapeCycle(!!msg.autoToggleSellTab).then(() => sendResponse({ ok: true }));
      return true;
    }
  });

  // Auto-run once on page load when enabled
  chrome.storage.local.get(["enabled", "autoToggleSellTab"], (cfg) => {
    const enabled = cfg.enabled !== undefined ? !!cfg.enabled : true;
    const autoToggle = cfg.autoToggleSellTab !== undefined ? !!cfg.autoToggleSellTab : true;
    if (enabled) {
      setTimeout(() => runScrapeCycle(autoToggle), 3200);
    }
  });
})();
