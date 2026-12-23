const status = document.querySelector("#status");
const retry = document.querySelector("#retry");
const aux = document.querySelector("#aux");
const invoke = (command) => window.__TAURI__.core.invoke(command);
let pending = false;
function syncAux(hasError) {
  if (aux?.classList) aux.classList.toggle("is-visible", hasError);
}
async function refresh() {
  try {
    const state = await invoke("client_startup_state");
    document.querySelector("#version").textContent = `v${state.version}`;
    const hasError = Boolean(state.error);
    status.textContent = state.error || "正在打开 Elves 工作区…";
    status.classList.toggle("error", hasError);
    retry.hidden = !hasError;
    retry.disabled = state.starting || pending;
    syncAux(hasError);
  } catch (error) {
    status.textContent = String(error);
    status.classList.add("error");
    retry.hidden = false;
    syncAux(true);
  }
}
retry.addEventListener("click", async () => {
  if (pending) return;
  pending = true;
  retry.disabled = true;
  status.textContent = "正在启动 Harness…";
  status.classList.toggle("error", false);
  syncAux(false);
  try { await invoke("client_retry_startup"); } catch (error) { status.textContent = String(error); status.classList.add("error"); syncAux(true); }
  finally { pending = false; void refresh(); }
});
void refresh();
const timer = setInterval(() => void refresh(), 1000);
window.addEventListener("pagehide", () => clearInterval(timer), {once:true});
