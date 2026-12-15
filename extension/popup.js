const $ = (id) => document.getElementById(id);

chrome.storage.local.get("trackerId", (data) => {
  if (data.trackerId) $("trackerId").value = data.trackerId;
});

function startScan() {
  const trackerId = $("trackerId").value.trim();
  if (!trackerId) {
    showError("Enter your Tracker ID from the dashboard URL");
    return;
  }

  chrome.storage.local.set({ trackerId });
  $("scanBtn").disabled = true;
  $("error").style.display = "none";
  $("status").classList.add("active");
  $("statusText").textContent = "Starting scan...";

  chrome.runtime.sendMessage({ type: "START_SCAN", trackerId }, (resp) => {
    if (chrome.runtime.lastError) {
      showError("Extension error. Try reloading.");
      return;
    }
    pollStatus();
  });
}

function pollStatus() {
  chrome.runtime.sendMessage({ type: "GET_STATUS" }, (status) => {
    if (!status || !status.active) {
      $("statusText").textContent = "Scan complete!";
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
}
