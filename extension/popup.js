const $ = (id) => document.getElementById(id);

document.addEventListener("DOMContentLoaded", () => {
  chrome.storage.local.get("trackerId", (data) => {
    if (data.trackerId) $("trackerId").value = data.trackerId;
  });
  $("scanBtn").addEventListener("click", startScan);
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
  $("progressBar").style.width = "0%";

  chrome.runtime.sendMessage({ type: "START_SCAN", trackerId }, (resp) => {
    if (chrome.runtime.lastError) {
      showError("Extension error: " + chrome.runtime.lastError.message);
      return;
    }
    // Wait a bit for the scan to actually start before polling
    setTimeout(pollStatus, 2000);
  });
}

function pollStatus() {
  chrome.runtime.sendMessage({ type: "GET_STATUS" }, (status) => {
    if (chrome.runtime.lastError) {
      showError("Lost connection. Check chrome://extensions for errors.");
      return;
    }

    if (!status) {
      $("statusText").textContent = "Waiting for scan to start...";
      setTimeout(pollStatus, 2000);
      return;
    }

    if (!status.active && status.total === 0) {
      // Scan hasn't started yet, keep waiting
      $("statusText").textContent = "Loading tracker data...";
      setTimeout(pollStatus, 2000);
      return;
    }

    if (!status.active && status.total > 0) {
      // Scan finished
      $("statusText").textContent = "Scan complete! Check your dashboard.";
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
