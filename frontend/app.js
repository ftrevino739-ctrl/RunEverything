const API_BASE = "http://127.0.0.1:8000";
const input = document.querySelector("#file");
const dropzone = document.querySelector("#dropzone");
const status = document.querySelector("#status");
const result = document.querySelector("#result");
input.addEventListener("change", () => { if (input.files[0]) upload(input.files[0]); });
for (const name of ["dragenter", "dragover"]) dropzone.addEventListener(name, event => { event.preventDefault(); dropzone.classList.add("dragging"); });
for (const name of ["dragleave", "drop"]) dropzone.addEventListener(name, event => { event.preventDefault(); dropzone.classList.remove("dragging"); });
dropzone.addEventListener("drop", event => { const file = event.dataTransfer.files[0]; if (file) upload(file); });
async function upload(file) {
  result.hidden = true;
  if (!file.name.toLowerCase().endsWith(".deb")) { status.textContent = "Select a .deb package."; return; }
  status.textContent = "Uploading and inspecting package…";
  const body = new FormData(); body.append("file", file);
  try {
    const response = await fetch(`${API_BASE}/api/files/deb`, { method: "POST", body });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Upload failed");
    render(data); status.textContent = "Package inspected.";
  } catch (error) { status.textContent = error.message; }
}
function render(data) {
  const title = document.createElement("h2"); title.textContent = data.metadata.Package || data.filename;
  const list = document.createElement("dl"); list.className = "metadata";
  const labels = { Version: "Version", Architecture: "Architecture", Maintainer: "Maintainer", "Installed-Size": "Installed size", Depends: "Dependencies", Description: "Description" };
  for (const [key, label] of Object.entries(labels)) {
    const value = data.metadata[key]; if (!value) continue;
    const dt = document.createElement("dt"); const dd = document.createElement("dd");
    dt.textContent = label; dd.textContent = value; list.append(dt, dd);
  }
  const notice = document.createElement("p"); notice.className = "notice";
  notice.textContent = "Package inspection is complete. Running applications will be enabled after the isolated Linux runner and browser display are implemented.";
  result.replaceChildren(title, list, notice); result.hidden = false;
}
