const form = document.getElementById("login-form");
const status = document.getElementById("status");
const downloads = document.getElementById("downloads");
const links = [
  [document.getElementById("apk-link"), "/installers/android/app-debug.apk"],
  [document.getElementById("metadata-link"), "/installers/android/output-metadata.json"],
];

form.addEventListener("submit", async event => {
  event.preventDefault();
  downloads.hidden = true;
  for (const [link] of links) link.removeAttribute("href");
  const button = form.querySelector("button");
  button.disabled = true;
  status.classList.remove("text-danger");
  status.textContent = "Iniciando sesión…";
  try {
    const fields = new FormData(form);
    const response = await fetch("/api/login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: fields.get("username"), password: fields.get("password") }),
    });
    const result = await response.json();
    if (!response.ok || !result.data?.token) throw new Error(result.message || "No se pudo iniciar sesión");
    for (const [link, path] of links) {
      const url = new URL(path, location.origin);
      url.searchParams.set("token", result.data.token);
      link.href = url.href;
    }
    downloads.hidden = false;
    status.textContent = "Enlaces listos. Selecciona el archivo que deseas descargar.";
  } catch (error) {
    status.classList.add("text-danger");
    status.textContent = error.message;
  } finally { button.disabled = false; }
});
