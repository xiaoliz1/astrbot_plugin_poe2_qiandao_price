/* Content script: reads rendered Divine Orb prices on user's open qiandao.com/currency/* tab. */

(function () {
  const PRICE_RE = /1个\s*[=＝]\s*(\d+(?:\.\d+)?)\s*元/;
  const AVG_RE = /(\d+(?:\.\d+)?)\s*元\s*\/\s*个/;
  const CHG_RE = /([+-]?\d+(?:\.\d+)?%)/;
  const VOL_RE = /成交\s*([0-9.]+[万wW]?)/;
  const STOCK_RE = /(?:库存|数量|求购|需求)\s*\d+\s*个(?:\s*(?:起售|起收|限购)\s*\d+\s*个)?/;
  const DELIV_RE = /平均\s*\d+\s*[分秒小时天]+(?:发货|收货|成交)/;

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
    // Match top-left zone selector like "国际服/赛季/普通", "国服/赛季/普通", "国际 > 赛季 > 普通"
    const mZone = text.match(/(国服|国际服?)\s*[>\/]\s*(赛季|永久|标准|专家)[^\n]{0,24}/);
    const zoneText = mZone ? mZone[0].replace(/\s+/g, " ").trim() : "";
    if (zoneText.includes("国服") || text.includes("国服/赛季") || text.includes("国服赛季/")) {
      return { region: "cn", zone_text: zoneText || "国服/赛季/普通" };
    }
    if (zoneText.includes("国际") || text.includes("国际服/赛季") || text.includes("国际赛季/")) {
      return { region: "international", zone_text: zoneText || "国际服/赛季/普通" };
    }
    return { region: "international", zone_text: zoneText };
  }

  function detectActiveSide() {
    const text = (document.body && document.body.innerText) || "";
    const hasSellSignal =
      text.includes("匹配买家") ||
      text.includes("匹配求购") ||
      text.includes("求购列表") ||
      text.includes("卖出方式") ||
      text.includes("出售方式") ||
      text.includes("快速卖出") ||
      text.includes("立即卖出") ||
      text.includes("立即出售") ||
      text.includes("确认卖出") ||
      text.includes("确认出售") ||
      text.includes("发布出售");
    if (hasSellSignal) return "sell";
    const hasBuySignal =
      text.includes("匹配卖家") ||
      text.includes("买入方式") ||
      text.includes("立即购买");
    if (hasBuySignal) return "buy";
    return "buy";
  }

  function parseLeftRefPrice() {
    const bodyText = (document.body && document.body.innerText) || "";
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

  function parseCenterPriceInput() {
    // Center trade box has "价格  [ 1 个 ] ⇄ [ 4.0800 元 ]"
    const inputs = document.querySelectorAll("input");
    for (const inp of inputs) {
      const rect = inp.getBoundingClientRect();
      if (rect.width < 30 || rect.height < 14 || rect.top < 120 || rect.top > 700) continue;
      const raw = String(inp.value || inp.getAttribute("placeholder") || "").trim();
      if (!/^\d+(?:\.\d{1,6})?$/.test(raw)) continue;
      const val = parseFloat(raw);
      if (!val || val === 1 || val < 0.05 || val > 500) continue;
      const boxText = (inp.parentElement && inp.parentElement.parentElement && inp.parentElement.parentElement.innerText) || "";
      if (boxText.includes("元") && (boxText.includes("个") || boxText.includes("价格") || boxText.includes("单价"))) {
        return val;
      }
    }
    return null;
  }

  function parseOfferRows() {
    const offers = [];
    const seen = new Set();
    const nodes = document.querySelectorAll("div, li, tr");
    for (const el of nodes) {
      if (el.children.length > 12) continue;
      const txt = (el.innerText || "").trim();
      if (!txt || txt.length < 10 || txt.length > 280) continue;
      if (!txt.includes("1个") || !txt.includes("元")) continue;
      // Exclude left-side currency list entries (those contain % change or multiple currencies)
      if (CHG_RE.test(txt)) continue;
      if (!/(库存|起售|起收|发货|收货|交易|收购|求购|回收|信用|限购|数量|需求|面对面|邮寄|寄售)/.test(txt)) continue;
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

  function findBuySellTabPair() {
    const buyNodes = [];
    const sellNodes = [];
    const all = document.querySelectorAll("div, span, button, a, li");
    for (const el of all) {
      if (el.children.length > 2) continue;
      const t = (el.innerText || "").trim();
      if (t !== "买入" && t !== "卖出") continue;
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.width > 460 || r.height < 14 || r.height > 90) continue;
      if (r.top < 40 || r.top > 520) continue;
      if (t === "买入") buyNodes.push({ el, r });
      else sellNodes.push({ el, r });
    }
    // Find the side-by-side pair on the same horizontal row (the main Buy / Sell tabs)
    let best = null;
    for (const b of buyNodes) {
      for (const s of sellNodes) {
        if (Math.abs(b.r.top - s.r.top) <= 28 && s.r.left > b.r.left && s.r.left - b.r.left < 520) {
          const area = b.r.width * b.r.height + s.r.width * s.r.height;
          if (!best || area > best.area) {
            best = { buy: b.el, sell: s.el, area };
          }
        }
      }
    }
    return best;
  }

  function clickElementSafely(el) {
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new MouseEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
    if (typeof el.click === "function") el.click();
  }

  function collectCurrentSnapshot(forcedSide) {
    const { region, zone_text } = detectRegionAndZone();
    const side = forcedSide || detectActiveSide();
    const { ref_price_rmb, change_pct_text } = parseLeftRefPrice();
    const { avg_1d_rmb, volume_text } = parseCenterSummary();
    const offers = parseOfferRows();
    const centerPrice = parseCenterPriceInput();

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
      } else if (centerPrice) {
        payload.sell_max_rmb = centerPrice;
      }
    } else {
      payload.top_sellers = offers;
      if (offers.length) {
        payload.buy_min_rmb = Math.min(...offers.map((o) => o.rmb_price));
      } else if (centerPrice) {
        payload.buy_min_rmb = centerPrice;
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

      // Gently switch to the opposite tab (卖出 / 买入) to capture both buy and sell prices
      if (autoToggleSellTab) {
        const pair = findBuySellTabPair();
        const targetSide = first.side === "buy" ? "sell" : "buy";
        const targetBtn = pair ? (targetSide === "sell" ? pair.sell : pair.buy) : null;
        if (targetBtn) {
          clickElementSafely(targetBtn);
          // Poll up to 4.5s for the opposite tab to load
          for (let i = 0; i < 9; i++) {
            await sleep(500);
            if (isLoginOrChallengePage()) break;
            if (detectActiveSide() === targetSide && (parseOfferRows().length > 0 || parseCenterPriceInput())) {
              await sleep(400);
              break;
            }
          }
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
          const detectedNow = detectActiveSide();
          const bodyAfter = (document.body && document.body.innerText) || "";
          const switchedOk =
            detectedNow === targetSide ||
            (targetSide === "sell" && !bodyAfter.includes("匹配卖家") && !bodyAfter.includes("立即购买")) ||
            (targetSide === "buy" && !bodyAfter.includes("匹配买家") && !bodyAfter.includes("立即卖出"));
          if (switchedOk) {
            const second = collectCurrentSnapshot(targetSide);
            if (second.payload.buy_min_rmb || second.payload.sell_max_rmb) {
              chrome.runtime.sendMessage({ type: "QIANDAO_SNAPSHOT", payload: second.payload });
            }
          }
          // Return to 买入 tab so the page stays on a clean view
          const pairAfter = findBuySellTabPair();
          if (pairAfter && pairAfter.buy && targetSide === "sell") {
            clickElementSafely(pairAfter.buy);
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
