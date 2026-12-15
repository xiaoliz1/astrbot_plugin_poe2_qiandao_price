/* Content script: auto-refreshes & reads Divine Orb prices on user's open qiandao.com/currency/* tab. */

(function () {
  const PRICE_RE = /1\s*个\s*[=＝]\s*(\d+(?:\.\d+)?)\s*元/;
  const AVG_RE = /(\d+(?:\.\d+)?)\s*元\s*\/\s*个/;
  const CHG_RE = /([+-]?\d+(?:\.\d+)?%)/;
  const VOL_RE = /成交\s*([0-9.]+[万wW]?)/;
  const STOCK_RE = /(?:库存|数量|求购|需求)\s*\d+\s*个(?:\s*(?:起售|起收|限购)\s*\d+\s*个)?/;
  const DELIV_RE = /平均\s*\d+\s*[分秒小时天]+(?:发货|收货|成交)/;

  let _running = false;
  let _authPaused = false;
  let _nextRunAt = 0;
  let _pageTimer = null;
  let _badgeTimer = null;
  let _lastSummary = "初始化中…";

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function ensureStatusBadge() {
    let el = document.getElementById("qiandao-watcher-badge");
    if (!el && document.body) {
      el = document.createElement("div");
      el.id = "qiandao-watcher-badge";
      el.style.cssText = [
        "position:fixed",
        "right:14px",
        "bottom:14px",
        "z-index:99999",
        "background:rgba(15,20,32,0.88)",
        "color:#f5d878",
        "border:1px solid rgba(200,155,60,0.6)",
        "border-radius:999px",
        "padding:6px 12px",
        "font-size:12px",
        "font-family:system-ui,-apple-system,sans-serif",
        "box-shadow:0 4px 14px rgba(0,0,0,0.35)",
        "cursor:pointer",
        "user-select:none"
      ].join(";");
      el.title = "点击立即刷新并上报一次千岛神圣石价格";
      el.addEventListener("click", () => {
        chrome.storage.local.get(["autoToggleSellTab"], (cfg) => {
          const autoToggle = cfg.autoToggleSellTab !== undefined ? !!cfg.autoToggleSellTab : true;
          runScrapeCycle(autoToggle, true);
        });
      });
      document.body.appendChild(el);
    }
    return el;
  }

  function updateBadgeText(text) {
    if (text) _lastSummary = text;
    const el = ensureStatusBadge();
    if (!el) return;
    let countdown = "";
    if (_nextRunAt > Date.now()) {
      const rem = Math.max(0, Math.round((_nextRunAt - Date.now()) / 1000));
      const m = Math.floor(rem / 60);
      const s = String(rem % 60).padStart(2, "0");
      countdown = ` · 下次 ${m}:${s}`;
    }
    el.textContent = `💎 ${_lastSummary}${countdown}`;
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
    // Check explicit Buy-tab markers FIRST so stray header/footer text can never misclassify Buy as Sell.
    if (text.includes("匹配卖家") || text.includes("立即购买") || text.includes("买入方式")) {
      return "buy";
    }
    if (
      text.includes("匹配买家") ||
      text.includes("匹配求购") ||
      text.includes("求购列表") ||
      text.includes("卖出方式") ||
      text.includes("出售方式") ||
      text.includes("快速卖出") ||
      text.includes("立即卖出") ||
      text.includes("立即出售") ||
      text.includes("确认卖出") ||
      text.includes("确认出售")
    ) {
      return "sell";
    }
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
    const inputs = document.querySelectorAll("input");
    for (const inp of inputs) {
      const rect = inp.getBoundingClientRect();
      if (rect.width < 30 || rect.height < 14 || rect.top < 120 || rect.top > 750 || rect.left < 240) continue;
      const raw = String(inp.value || inp.getAttribute("placeholder") || "").trim();
      if (!/^\d+(?:\.\d{1,6})?$/.test(raw)) continue;
      const val = parseFloat(raw);
      if (!val || val === 1 || val < 0.05 || val > 500) continue;
      let p = inp.parentElement;
      let boxText = "";
      for (let depth = 0; depth < 4 && p; depth++) {
        boxText = p.innerText || "";
        if (boxText.includes("元")) break;
        p = p.parentElement;
      }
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
      if (el.children.length > 14) continue;
      const rect = el.getBoundingClientRect();
      // Right-hand offer list sits to the right of the left currency sidebar
      if (rect.width < 120 || rect.height < 24 || rect.left < 260) continue;
      const txt = (el.innerText || "").trim();
      if (!txt || txt.length < 8 || txt.length > 320) continue;
      if (!/1\s*个/.test(txt) || !txt.includes("元")) continue;
      if (!/(库存|起售|起收|发货|收货|交易|收购|求购|回收|信用|限购|数量|需求|面对面|邮寄|寄售|1\s*元\s*[=＝])/.test(txt)) continue;
      const pm = txt.match(PRICE_RE);
      if (!pm) continue;
      const price = parseFloat(pm[1]);
      if (!price || price <= 0) continue;

      const lines = txt.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const firstLine = lines.find((l) => !/1\s*个/.test(l) && !/1\s*元/.test(l) && !/^[\uE000-\uF8FF]+$/.test(l));
      const nickname = firstLine ? firstLine.slice(0, 32) : "商家";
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

  function clickElementSafely(el) {
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new MouseEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
    if (typeof el.click === "function") el.click();
  }

  function findRefreshListButton() {
    const all = document.querySelectorAll("div, span, button, a");
    for (const el of all) {
      if (el.children.length > 2) continue;
      const t = (el.innerText || "").trim();
      if (t === "刷新列表" || t === "刷新") {
        const r = el.getBoundingClientRect();
        if (r.width >= 24 && r.width <= 160 && r.height >= 14 && r.height <= 48 && r.top > 80 && r.top < 420) {
          return el;
        }
      }
    }
    return null;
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

  function fmtNowHHMM() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  async function runScrapeCycle(autoToggleSellTab, clickRefreshBtn) {
    if (_running) return;
    _running = true;
    try {
      updateBadgeText("正在刷新采集…");
      if (isLoginOrChallengePage()) {
        if (!_authPaused) {
          _authPaused = true;
          const { region, zone_text } = detectRegionAndZone();
          chrome.runtime.sendMessage({
            type: "QIANDAO_SNAPSHOT",
            payload: { region, zone_text, auth_required: true, source_url: window.location.href }
          });
        }
        updateBadgeText("⚠ 需要扫码登录");
        return;
      }
      _authPaused = false;

      // Click Qiandao's built-in "刷新列表" so live prices update WITHOUT resetting CN/INTL zone!
      if (clickRefreshBtn) {
        const refBtn = findRefreshListButton();
        if (refBtn) {
          clickElementSafely(refBtn);
          await sleep(1800);
        }
      }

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
        updateBadgeText("⚠ 需要扫码登录");
        return;
      }

      const first = collectCurrentSnapshot();
      let buyVal = first.payload.buy_min_rmb || null;
      let sellVal = first.payload.sell_max_rmb || null;
      if (buyVal || sellVal || first.payload.ref_price_rmb) {
        chrome.runtime.sendMessage({ type: "QIANDAO_SNAPSHOT", payload: first.payload });
      }

      if (autoToggleSellTab) {
        const pair = findBuySellTabPair();
        const targetSide = first.side === "buy" ? "sell" : "buy";
        const targetBtn = pair ? (targetSide === "sell" ? pair.sell : pair.buy) : null;
        if (targetBtn) {
          clickElementSafely(targetBtn);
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
            updateBadgeText("⚠ 卖出页需扫码登录");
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
            if (second.payload.buy_min_rmb) buyVal = second.payload.buy_min_rmb;
            if (second.payload.sell_max_rmb) sellVal = second.payload.sell_max_rmb;
            if (second.payload.buy_min_rmb || second.payload.sell_max_rmb) {
              chrome.runtime.sendMessage({ type: "QIANDAO_SNAPSHOT", payload: second.payload });
            }
          }
          const pairAfter = findBuySellTabPair();
          if (pairAfter && pairAfter.buy && targetSide === "sell") {
            clickElementSafely(pairAfter.buy);
          }
        }
      }
      const regLbl = first.payload.region === "cn" ? "国服" : "国际服";
      updateBadgeText(`${regLbl} ${fmtNowHHMM()} 买:${buyVal || "-"} / 卖:${sellVal || "-"}`);
    } finally {
      _running = false;
    }
  }

  function startPageSelfTimer() {
    if (_pageTimer) clearInterval(_pageTimer);
    if (_badgeTimer) clearInterval(_badgeTimer);
    chrome.storage.local.get(["enabled", "intervalMinutes", "autoToggleSellTab"], (cfg) => {
      const enabled = cfg.enabled !== undefined ? !!cfg.enabled : true;
      const mins = Math.max(2, Math.min(60, Number(cfg.intervalMinutes) || 5));
      const autoToggle = cfg.autoToggleSellTab !== undefined ? !!cfg.autoToggleSellTab : true;
      if (!enabled) {
        _nextRunAt = 0;
        updateBadgeText("已暂停上报");
        return;
      }
      const periodMs = mins * 60 * 1000;
      _nextRunAt = Date.now() + periodMs;
      _pageTimer = setInterval(() => {
        _nextRunAt = Date.now() + periodMs;
        runScrapeCycle(autoToggle, true);
      }, periodMs);
      _badgeTimer = setInterval(() => updateBadgeText(), 1000);
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "SCRAPE_NOW") {
      runScrapeCycle(!!msg.autoToggleSellTab, msg.clickRefresh !== false).then(() => {
        chrome.storage.local.get(["intervalMinutes"], (cfg) => {
          const mins = Math.max(2, Math.min(60, Number(cfg.intervalMinutes) || 5));
          _nextRunAt = Date.now() + mins * 60 * 1000;
        });
        sendResponse({ ok: true });
      });
      return true;
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.enabled || changes.intervalMinutes || changes.autoToggleSellTab)) {
      startPageSelfTimer();
    }
  });

  chrome.storage.local.get(["enabled", "autoToggleSellTab"], (cfg) => {
    const enabled = cfg.enabled !== undefined ? !!cfg.enabled : true;
    const autoToggle = cfg.autoToggleSellTab !== undefined ? !!cfg.autoToggleSellTab : true;
    startPageSelfTimer();
    if (enabled) {
      setTimeout(() => runScrapeCycle(autoToggle, false), 3200);
    }
  });
})();
