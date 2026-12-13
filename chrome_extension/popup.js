const KEYS = [
  "enabled",
  "pushUrl",
  "pushToken",
  "intervalMinutes",
  "autoReloadTab",
  "autoToggleSellTab",
  "lastStatus",
  "lastPushAt"
];

async function loadPopup() {
  const d = await chrome.storage.local.get(KEYS);
  document.getElementById("pushUrl").value = d.pushUrl || "http://192.168.5.113:8788/api/qiandao/push";
  document.getElementById("pushToken").value = d.pushToken !== undefined ? d.pushToken : "poe2-qiandao-2026";
  document.getElementById("intervalMinutes").value = d.intervalMinutes || 5;
  document.getElementById("enabled").checked = d.enabled !== undefined ? !!d.enabled : true;
  document.getElementById("autoReloadTab").checked = d.autoReloadTab !== undefined ? !!d.autoReloadTab : true;
  document.getElementById("autoToggleSellTab").checked = d.autoToggleSellTab !== undefined ? !!d.autoToggleSellTab : true;

  if (d.lastStatus) {
    const t = d.lastPushAt ? new Date(d.lastPushAt).toLocaleTimeString() : "";
    document.getElementById("statusBox").textContent = `${d.lastStatus}${t ? " (" + t + ")" : ""}`;
  }
}

document.getElementById("btnSave").addEventListener("click", async () => {
  await chrome.storage.local.set({
    pushUrl: document.getElementById("pushUrl").value.trim(),
    pushToken: document.getElementById("pushToken").value.trim(),
    intervalMinutes: Math.max(2, Math.min(60, Number(document.getElementById("intervalMinutes").value) || 5)),
    enabled: document.getElementById("enabled").checked,
    autoReloadTab: document.getElementById("autoReloadTab").checked,
    autoToggleSellTab: document.getElementById("autoToggleSellTab").checked
  });
  await chrome.runtime.sendMessage({ type: "CONFIG_UPDATED" });
  document.getElementById("statusBox").textContent = "✅ 配置已保存，定时任务已更新";
});

document.getElementById("btnSync").addEventListener("click", async () => {
  document.getElementById("statusBox").textContent = "⏳ 正在采集当前已打开的千岛标签页…";
  await chrome.runtime.sendMessage({ type: "MANUAL_SYNC_ALL" });
  setTimeout(loadPopup, 3500);
});

loadPopup();
