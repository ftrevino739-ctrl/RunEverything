const API_BASE = window.RUNEVERYTHING_API_URL || "";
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
  if (!file.name.toLowerCase().endsWith(".deb")) { status.textContent = "Por ahora solo se acepta el formato .deb."; return; }
  if (!API_BASE) { status.textContent = "La web está publicada. El servidor de ejecución todavía no está conectado."; return; }
  status.textContent = "Subiendo e inspeccionando paquete…";
  const body = new FormData(); body.append("file", file);
  try {
    const response = await fetch(`${API_BASE}/api/files/deb`, { method: "POST", body });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "No se pudo procesar el archivo.");
    render(data); status.textContent = "Paquete inspeccionado.";
  } catch (error) { status.textContent = error.message; }
}
function render(data) {
  const title = document.createElement("h2"); title.textContent = data.metadata.Package || data.filename;
  const list = document.createElement("dl"); list.className = "metadata";
  const labels = { Version: "Versión", Architecture: "Arquitectura", Maintainer: "Responsable", "Installed-Size": "Tamaño instalado", Depends: "Dependencias", Description: "Descripción" };
  for (const [key, label] of Object.entries(labels)) {
    const value = data.metadata[key]; if (!value) continue;
    const dt = document.createElement("dt"); const dd = document.createElement("dd");
    dt.textContent = label; dd.textContent = value; list.append(dt, dd);
  }
  const notice = document.createElement("p"); notice.className = "notice";
  notice.textContent = "El paquete se inspeccionó correctamente. La ejecución estará disponible cuando se conecte el entorno Linux aislado.";
  result.replaceChildren(title, list, notice); result.hidden = false;
}
