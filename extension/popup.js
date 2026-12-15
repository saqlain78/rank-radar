const $ = (id) => document.getElementById(id);
const API = "https://rank-radar.onrender.com";

document.addEventListener("DOMContentLoaded", () => {
  chrome.storage.local.get(["asins", "keywords", "marketplace", "name", "lastTrackerId"], (data) => {
    if (data.asins) $("asins").value = data.asins;
    if (data.keywords) $("keywords").value = data.keywords;
    if (data.marketplace) $("marketplace").value = data.marketplace;
    if (data.name) $("name").value = data.name;
    if (data.lastTrackerId) {
      $("dashLink").style.display = "block";
      $("dashUrl").href = `${API}/track/${data.lastTrackerId}`;
    }
  });

  const btn = $("scanBtn");
  if (btn) {
    btn.addEventListener("click", () => {
      startScan().catch(e => showError("Error: " + e.message));
    });
  }
});

async function startScan() {
  $("scanBtn").textContent = "Starting...";
  const asinsRaw = $("asins").value.trim();
  const keywordsRaw = $("keywords").value.trim();
  const marketplace = $("marketplace").value;
  const name = $("name").value.trim() || "My Tracker";

  if (!asinsRaw) { showError("Enter at least one ASIN"); return; }
  if (!keywordsRaw) { showError("Enter at least one keyword"); return; }

  const asins = asinsRaw.split(/[\n,]+/).map(a => a.trim()).filter(Boolean);
  const keywords = keywordsRaw.split(/[\n]+/).map(k => k.trim()).filter(Boolean);

  if (asins.length === 0) { showError("Enter valid ASINs"); return; }
  if (keywords.length === 0) { showError("Enter valid keywords"); return; }

  // Save for next time
  chrome.storage.local.set({ asins: asinsRaw, keywords: keywordsRaw, marketplace, name });

  $("scanBtn").disabled = true;
  $("error").style.display = "none";
  $("status").classList.add("active");
  $("statusText").textContent = "Creating tracker...";
  $("progressBar").style.width = "0%";

  try {
    // Create tracker via API
    const resp = await fetch(`${API}/api/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        marketplace,
        asins: asins.join(","),
        keywords: keywords.join("\n"),
      }),
    });

    if (!resp.ok) {
      const err = await resp.json();
      showError(err.error || "Failed to create tracker"); return;
    }

    const data = await resp.json();
    const trackerId = data.id;

    chrome.storage.local.set({ lastTrackerId: trackerId });
    $("dashLink").style.display = "block";
    $("dashUrl").href = `${API}/track/${trackerId}`;

    $("statusText").textContent = "Starting scan...";

    // Tell background to scan with all data
    chrome.runtime.sendMessage({
      type: "START_SCAN",
      trackerId,
      keywords,
      asins,
      marketplace,
      name
    }, () => {
      if (chrome.runtime.lastError) {
        showError("Extension error: " + chrome.runtime.lastError.message);
        return;
      }
      setTimeout(pollStatus, 2000);
    });
  } catch (e) {
    showError("Network error: " + e.message);
  }
}

function pollStatus() {
  chrome.runtime.sendMessage({ type: "GET_STATUS" }, (status) => {
    if (chrome.runtime.lastError) {
      showError("Lost connection to extension.");
      return;
    }

    if (!status) {
      $("statusText").textContent = "Waiting...";
      setTimeout(pollStatus, 2000);
      return;
    }

    if (!status.active && status.total === 0) {
      $("statusText").textContent = "Loading tracker...";
      setTimeout(pollStatus, 2000);
      return;
    }

    if (!status.active && status.total > 0) {
      $("statusText").textContent = "Scan complete! Check dashboard ↓";
      $("progressBar").style.width = "100%";
      $("scanBtn").disabled = false;
      $("scanBtn").textContent = "Scan Again";
      return;
    }

    const pct = status.total ? Math.round((status.current / status.total) * 100) : 0;
    $("statusText").textContent = `Scanning: "${status.keyword}" (${status.current + 1}/${status.total})`;
    $("progressBar").style.width = pct + "%";

    setTimeout(pollStatus, 1500);
  });
}

function showError(msg) {
  $("error").textContent = msg;
  $("error").style.display = "block";
  $("scanBtn").disabled = false;
  $("status").classList.remove("active");
}
