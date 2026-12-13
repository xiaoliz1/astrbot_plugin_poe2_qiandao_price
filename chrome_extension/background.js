/* Background service worker: relays DOM snapshots to LAN AstrBot & triggers gentle periodic sync. */

const DEFAULT_CFG = {
  enabled: true,
  pushUrl: "http://192.168.5.113:8788/api/qiandao/push",
  pushToken: "poe2-qiandao-2026",
  intervalMinutes: 5,
  autoReloadTab: true,
  autoToggleSellTab: true
};

async function getConfig() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_CFG));
  return { ...DEFAULT_CFG, ...stored };
}

async function scheduleAlarm() {
  const cfg = await getConfig();
  await chrome.alarms.clear("qiandao_sync");
  if (cfg.enabled) {
    const period = Math.max(2, Math.min(60, Number(cfg.intervalMinutes) || 5));
    chrome.alarms.create("qiandao_sync", { periodInMinutes: period });
  }
}

async function relayToAstrBot(payload) {
  const cfg = await getConfig();
  const url = String(cfg.pushUrl || "").trim();
  if (!url) {
    return { ok: false, error: "未填写 AstrBot 推送地址" };
  }
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Push-Token": String(cfg.pushToken || "").trim()
      },
      body: JSON.stringify(payload)
    });
    const text = await resp.text();
    let json = {};
    try { json = JSON.parse(text); } catch (_) {}
    if (!resp.ok || json.status === "error") {
      const errMsg = json.message || `HTTP ${resp.status}`;
      await chrome.storage.local.set({ lastStatus: `上报失败：${errMsg}`, lastPushAt: new Date().toISOString() });
      return { ok: false, error: errMsg };
    }
    const regionLbl = payload.region === "cn" ? "国服" : "国际服";
    const summary = payload.auth_required
      ? `⚠ ${regionLbl}需扫码登录（已通知QQ）`
      : `✅ ${regionLbl} 买:${payload.buy_min_rmb || "-"} / 卖:${payload.sell_max_rmb || "-"}`;
    await chrome.storage.local.set({
      lastStatus: summary,
      lastPushAt: new Date().toISOString(),
      [`last_${payload.region}`]: payload
    });
    return { ok: true, data: json.data };
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    await chrome.storage.local.set({ lastStatus: `连接 AstrBot 失败：${msg}`, lastPushAt: new Date().toISOString() });
    return { ok: false, error: msg };
  }
}

async function triggerAllQiandaoTabs(allowReload) {
  const cfg = await getConfig();
  if (!cfg.enabled) return;
  const tabs = await chrome.tabs.query({ url: "https://qiandao.com/currency/*" });
  for (const tab of tabs) {
    if (!tab.id) continue;
    if (allowReload && cfg.autoReloadTab && tab.url && !tab.url.includes("/login")) {
      chrome.tabs.reload(tab.id);
    } else {
      chrome.tabs.sendMessage(tab.id, { type: "SCRAPE_NOW", autoToggleSellTab: !!cfg.autoToggleSellTab }).catch(() => {});
    }
  }
}

chrome.runtime.onInstalled.addListener(() => { scheduleAlarm(); });
chrome.runtime.onStartup.addListener(() => { scheduleAlarm(); });

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "qiandao_sync") {
    triggerAllQiandaoTabs(true);
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "QIANDAO_SNAPSHOT") {
    relayToAstrBot(msg.payload).then(sendResponse);
    return true;
  }
  if (msg.type === "CONFIG_UPDATED") {
    scheduleAlarm().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === "MANUAL_SYNC_ALL") {
    triggerAllQiandaoTabs(false).then(() => sendResponse({ ok: true }));
    return true;
  }
});
