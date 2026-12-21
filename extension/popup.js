const $ = (id) => document.getElementById(id);
const API = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;

let trackers = [];

const DRAFT_KEY = "addFormDraft";

document.addEventListener("DOMContentLoaded", () => {
  loadTrackers();
  restoreDraft();

  $("tabTrackers").addEventListener("click", () => switchTab("trackers"));
  $("tabAdd").addEventListener("click", () => switchTab("add"));
  $("btnAdd").addEventListener("click", () => addTracker().catch(e => showAddError(e.message)));
  $("searchInput").addEventListener("input", renderTrackers);

  // Auto-save draft on every input so popup close doesn't lose data
  for (const id of ["addName", "addAsins", "addKeywords", "addMarketplace"]) {
    $(id).addEventListener("input", saveDraft);
    $(id).addEventListener("change", saveDraft);
  }
});

function saveDraft() {
  chrome.storage.local.set({ [DRAFT_KEY]: {
    name: $("addName").value,
    asins: $("addAsins").value,
    keywords: $("addKeywords").value,
    marketplace: $("addMarketplace").value,
  }});
}

function restoreDraft() {
  chrome.storage.local.get(DRAFT_KEY, (data) => {
    const d = data[DRAFT_KEY];
    if (!d) return;
    if (d.name) $("addName").value = d.name;
    if (d.asins) $("addAsins").value = d.asins;
    if (d.keywords) $("addKeywords").value = d.keywords;
    if (d.marketplace) $("addMarketplace").value = d.marketplace;
    // If draft has data, auto-switch to Add tab
    if (d.name || d.asins || d.keywords) switchTab("add");
  });
}

function clearDraft() {
  chrome.storage.local.remove(DRAFT_KEY);
}

function switchTab(tab) {
  $("tabTrackers").classList.toggle("active", tab === "trackers");
  $("tabAdd").classList.toggle("active", tab === "add");
  $("trackerListView").style.display = tab === "trackers" ? "block" : "none";
  $("addFormView").style.display = tab === "add" ? "block" : "none";
}

function loadTrackers() {
  chrome.storage.local.get("trackers", (data) => {
    trackers = data.trackers || [];
    renderTrackers();
  });
}

function saveTrackers() {
  chrome.storage.local.set({ trackers });
}

function renderTrackers() {
  const query = $("searchInput").value.toLowerCase().trim();
  const filtered = query
    ? trackers.filter(t => t.name.toLowerCase().includes(query) || t.asins.some(a => a.toLowerCase().includes(query)))
    : trackers;

  const list = $("trackerList");
  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty">${query ? "No matches found." : "No trackers yet. Click \"+ Add New\" to start."}</div>`;
    return;
  }

  list.innerHTML = filtered.map((t, i) => {
    const idx = trackers.indexOf(t);
    return `
    <div class="tracker-item" data-idx="${idx}">
      <div class="tracker-top">
        <div>
          <div class="tracker-name">${esc(t.name)}</div>
          <div class="tracker-meta">${t.asins.length} ASINs · ${t.keywords.length} KWs · ${t.marketplace === "amazon.com" ? "US" : "UK"}</div>
        </div>
        <div class="tracker-actions">
          <button class="btn-scan" data-action="scan" data-idx="${idx}">Scan</button>
          <a class="btn-view" href="${API}/track/${t.trackerId}" target="_blank">View</a>
          <button class="btn-delete" data-action="delete" data-idx="${idx}">✕</button>
        </div>
      </div>
      <div class="scan-status" id="status-${idx}"></div>
      <div class="progress-mini" id="progress-${idx}"><div class="progress-mini-bar" id="bar-${idx}" style="width:0%"></div></div>
    </div>`;
  }).join("");

  list.querySelectorAll("[data-action=scan]").forEach(btn => {
    btn.addEventListener("click", () => scanTracker(parseInt(btn.dataset.idx)));
  });
  list.querySelectorAll("[data-action=delete]").forEach(btn => {
    btn.addEventListener("click", () => deleteTracker(parseInt(btn.dataset.idx)));
  });
}

async function addTracker() {
  const name = $("addName").value.trim();
  const asinsRaw = $("addAsins").value.trim();
  const keywordsRaw = $("addKeywords").value.trim();
  const marketplace = $("addMarketplace").value;

  if (!name) { showAddError("Enter brand/name"); return; }
  if (!asinsRaw) { showAddError("Enter at least one ASIN"); return; }
  if (!keywordsRaw) { showAddError("Enter at least one keyword"); return; }

  const asins = asinsRaw.split(/[\n,]+/).map(a => a.trim().toUpperCase()).filter(Boolean);
  const keywords = keywordsRaw.split(/[\n]+/).map(k => k.trim()).filter(Boolean);

  $("btnAdd").disabled = true;
  $("btnAdd").textContent = "Connecting...";
  $("addError").style.display = "none";

  // Don't double-append ASIN if name already contains it
  const trackerName = name.toUpperCase().includes(asins[0]) ? name : `${name} - ${asins[0]}`;
  const body = JSON.stringify({ name: trackerName, marketplace, asins: asins.join(","), keywords: keywords.join("\n") });
  let resp;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      $("btnAdd").textContent = attempt === 1 ? "Connecting..." : `Retrying (${attempt}/3)...`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      resp = await fetch(`${API}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      break;
    } catch (e) {
      if (attempt === 3) {
        showAddError("Server is waking up. Wait 30 sec and try again.");
        return;
      }
      await new Promise(r => setTimeout(r, 5000));
    }
  }

  if (!resp.ok) {
    const err = await resp.json();
    showAddError(err.error || "Failed"); return;
  }

  const data = await resp.json();

  trackers.push({
    name: trackerName,
    trackerId: data.id,
    asins,
    keywords,
    marketplace,
  });
  saveTrackers();

  $("addName").value = "";
  $("addAsins").value = "";
  $("addKeywords").value = "";
  $("btnAdd").disabled = false;
  $("btnAdd").textContent = "Add & Scan";
  clearDraft();

  switchTab("trackers");
  renderTrackers();

  // Auto scan
  scanTracker(trackers.length - 1);
}

async function scanTracker(idx) {
  const t = trackers[idx];
  if (!t) return;

  const btn = document.querySelector(`[data-action=scan][data-idx="${idx}"]`);
  if (btn) { btn.disabled = true; btn.textContent = "Syncing..."; }

  const statusEl = $(`status-${idx}`);
  const progressEl = $(`progress-${idx}`);
  if (statusEl) { statusEl.classList.add("active"); statusEl.textContent = "Syncing keywords..."; }
  if (progressEl) progressEl.classList.add("active");

  // Sync keywords from server (picks up dashboard-added keywords)
  try {
    const r = await fetch(`${API}/api/tracker/${t.trackerId}`);
    if (r.ok) {
      const serverData = await r.json();
      if (serverData.keywords?.length) {
        t.keywords = serverData.keywords;
        saveTrackers();
      }
    }
  } catch (e) {}

  if (statusEl) statusEl.textContent = "Starting scan...";

  chrome.runtime.sendMessage({
    type: "START_SCAN",
    trackerId: t.trackerId,
    keywords: t.keywords,
    asins: t.asins,
    marketplace: t.marketplace,
  }, () => {
    if (chrome.runtime.lastError) return;
    pollTrackerStatus(idx);
  });
}

function pollTrackerStatus(idx) {
  chrome.runtime.sendMessage({ type: "GET_STATUS" }, (status) => {
    if (chrome.runtime.lastError) return;

    const statusEl = $(`status-${idx}`);
    const barEl = $(`bar-${idx}`);
    const btn = document.querySelector(`[data-action=scan][data-idx="${idx}"]`);

    if (!status || !status.active) {
      if (statusEl) {
        statusEl.textContent = status?.completed ? "✓ Scan complete!" : "Waiting...";
      }
      if (barEl) barEl.style.width = status?.completed ? "100%" : "0%";
      if (btn) { btn.disabled = false; btn.textContent = "Scan"; }
      if (!status?.completed) setTimeout(() => pollTrackerStatus(idx), 2000);
      return;
    }

    const pct = status.total ? Math.round((status.current / status.total) * 100) : 0;
    if (statusEl) statusEl.textContent = `"${status.keyword}" (${status.current}/${status.total} kws)`;
    if (barEl) barEl.style.width = pct + "%";

    setTimeout(() => pollTrackerStatus(idx), 1500);
  });
}

function deleteTracker(idx) {
  trackers.splice(idx, 1);
  saveTrackers();
  renderTrackers();
}

function showAddError(msg) {
  $("addError").textContent = msg;
  $("addError").style.display = "block";
  $("btnAdd").disabled = false;
  $("btnAdd").textContent = "Add & Scan";
}

function esc(s) {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}
