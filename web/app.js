let csrf = "";
let busy = false;
let bulk = false;
let batchToken = 0;
let currentStatus = null;
let focused = false;
let focusUsesFullscreen = false;
let expandedCamera = null;
let expansionUsesFullscreen = false;
let slideTimer = null;
let slideCamera = null;
const shownSlides = new Set();
let keepAwake = false;
let wakeLock = null;
let wakeRequest = false;
const SLIDE_DURATION_MS = 15000;
let mosaicLimit = 8;
let preferenceKey = null;
let preferenceSave = Promise.resolve();
let preferenceSavesPending=0;
let detectionSyncing=false;
let sessionRecovery=null;
let analysisCamera=null;
const preferredEconomy = new Set();
const detectionIds = new Set();
const webcamEnabled = new Set();
const detectionPending = new Set();
const economy = new Map();
const desired = new Map();
const qualities = new Map();
const snapshots = new Map();
const feeds = new Map();
const errors = new Map();
let views = new Map();
let cameraControls = [];
const $ = (id) => document.getElementById(id);

function serverManaged(id) { return !!currentStatus?.server_monitoring && (detectionIds.has(id)||webcamEnabled.has(id)); }
function frameAge(feed) {
  if(feed.age===null||feed.age===undefined)return Infinity;
  return feed.updatedAt ? (feed.age || 0) + (Date.now() - feed.updatedAt) / 1000 : Infinity;
}
function displayed(feed){
  return !!feed?.image && (!feed.mjpeg || !!views.get(feed.id)?.img.naturalWidth);
}
function isFresh(feed){
  return displayed(feed) && !["paused","retrying","queued","connecting","image_still"].includes(feed.state) && frameAge(feed)<=3;
}
function updateMetrics() {
  $("camera-count").textContent = String(currentStatus?.devices.length || 0);
  $("live-count").textContent = String([...feeds.values()].filter((f) => isFresh(f)).length);
  $("capture-count").textContent = String(snapshots.size);
  if(currentStatus?.authenticated&&feeds.size){
    const active=[...feeds.values()].filter(f=>f.state!=='paused'&&!economy.get(f.id)?.paused);
    const live=[...feeds.values()].filter(isFresh).length;
    $('session-label').textContent=live?`Conta conectada · ${live} ao vivo`:active.length?'Conta conectada · aguardando imagens':'Conta conectada · Economia pausada';
  }
}
function buttons() {
  const auth = !!currentStatus?.authenticated;
  const ready = auth && !!currentStatus?.snapshot_ready;
  $("mosaic-limit").disabled = busy || bulk;
  $("network").disabled = busy || !csrf;
  $("credentials").disabled = busy || bulk || !currentStatus?.configured;
  $("connect").disabled = busy || bulk || !currentStatus?.configured;
  $("refresh").disabled = busy || bulk || !auth;
  $("renew-session").disabled=busy||bulk||!auth;
  $("logout").disabled = busy || !auth;
  for (const id of ["slide-mode", "tv-slide"]) $(id).disabled = slideTimer === null && !views.size;
  $("watch-all").disabled = busy || bulk || !ready || !currentStatus?.devices.length;
  $("stop-all").disabled = busy || (!feeds.size && !desired.size && !economy.size && !bulk);
  for (const { id, capture, watch, stop, quality, saver, detector } of cameraControls) {
    const local=id.startsWith('webcam:');
    const cameraReady=auth&&(local?currentStatus?.webcam_available:currentStatus?.snapshot_ready);
    quality.disabled = busy || bulk || !cameraReady || local;
    detector.disabled = busy || bulk || !cameraReady || detectionPending.has(id) || (local&&!webcamEnabled.has(id));
    saver.disabled = busy || bulk || !cameraReady;
    capture.disabled = busy || bulk || !cameraReady || (local&&!webcamEnabled.has(id)) || (!!economy.get(id)?.paused || feeds.get(id)?.state === "paused") || (feeds.has(id) && !feeds.get(id).image);
    watch.disabled = busy || bulk || !cameraReady || feeds.has(id);
    stop.disabled = busy || (local?!webcamEnabled.has(id):(!feeds.has(id) && !desired.has(id) && !economy.has(id)));
  }
  updateMetrics();
}
function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}
function stopEconomy(id) {
  const schedule = economy.get(id);
  if (schedule) { clearTimeout(schedule.pauseTimer); clearTimeout(schedule.nextTimer); }
  economy.delete(id);
}
async function economyCycle(id) {
  if(serverManaged(id)){stopEconomy(id);return startOne(id,true);}
  const schedule = economy.get(id);
  if (!schedule) return;
  clearTimeout(schedule.pauseTimer); clearTimeout(schedule.nextTimer);
  schedule.paused = false;
  schedule.nextAt = Date.now() + 30 * 60 * 1000;
  schedule.pauseTimer = setTimeout(async () => {
    if (economy.get(id) !== schedule) return;
    const feed = feeds.get(id);
    const still=freezeFeed(id);if(still?.startsWith('data:image/jpeg;base64,'))snapshots.set(id,still);
    schedule.paused = true;
    await stopOne(id, true);
    paint(id); buttons();
  }, 5 * 60 * 1000);
  schedule.nextTimer = setTimeout(() => {
    if (economy.get(id) === schedule) return economyCycle(id);
  }, 30 * 60 * 1000);
  await startOne(id, true);
  render();
}
function savePreferences() {
  preferenceSavesPending++;
  const ids = [...preferredEconomy].filter(id => currentStatus?.devices.some(camera => camera.id === id));
  const payload = {economy_ids: ids, detection_ids:[...detectionIds].filter(id=>currentStatus?.devices.some(camera=>camera.id===id)), mosaic_limit: mosaicLimit,webcam_enabled_ids:[...webcamEnabled].filter(id=>currentStatus?.devices.some(c=>c.id===id))};
  payload.expected_chat_detection_revision=currentStatus?.preferences?.chat_detection_revision||0;
  const owner=currentStatus?.preferences_key;
  preferenceSave = preferenceSave.then(() => {
    if(owner!==currentStatus?.preferences_key)throw new Error("A conta mudou. Salve novamente.");
    return post("/api/preferences", payload).then(data=>{
      if(data.background_status && currentStatus){
        currentStatus.background_status=data.background_status;
        $("background-status").textContent=`Monitoramento em segundo plano: ${data.background_status.configured} câmera(s) habilitada(s). Fechar a página não interrompe os registros.`;
      }
      return data;
    });
  }).catch(error => {
    $("message").textContent = `Não foi possível confirmar as preferências. Recarregue para verificar: ${error.message}`;
  }).finally(()=>{preferenceSavesPending--;});
  return preferenceSave;
}

async function syncChatDetection(){
  if(detectionSyncing||preferenceSavesPending||!currentStatus?.authenticated||!currentStatus?.preferences_key)return;
  detectionSyncing=true;const owner=currentStatus.preferences_key;
  try{
    const response=await fetch('/api/status',{cache:'no-store'});if(!response.ok)return;
    const data=await readResponse(response);
    if(preferenceSavesPending||data.preferences_key!==owner||currentStatus?.preferences_key!==owner||!data.authenticated)return;
    const revision=data.preferences?.chat_detection_revision||0;
    if(revision===(currentStatus.preferences?.chat_detection_revision||0))return;
    detectionIds.clear();for(const id of data.preferences?.detection_ids||[])detectionIds.add(id);
    currentStatus.preferences={...currentStatus.preferences,detection_ids:[...detectionIds],chat_detection_revision:revision};
    for(const {id,detector} of cameraControls){detector.className='person-detector'+(detectionIds.has(id)?' selected':'');detector.setAttribute?.('aria-pressed',String(detectionIds.has(id)));}
    $('message').textContent='Detecção atualizada pelo chat. Preferências sincronizadas com o servidor.';
    buttons();
  }catch{}finally{detectionSyncing=false;}
}
setInterval(syncChatDetection,15000);
async function toggleWebcam(id){
  const was=webcamEnabled.has(id);
  if(was)webcamEnabled.delete(id);else webcamEnabled.add(id);
  const saved=await savePreferences();
  if(!saved){if(was)webcamEnabled.add(id);else webcamEnabled.delete(id);render();return;}
  if(was)await stopOne(id,true);else await startOne(id,true);
  render();
}
async function toggleDetection(id) {
  if(detectionPending.has(id))return;
  const wasEnabled=detectionIds.has(id);
  if(wasEnabled)detectionIds.delete(id);else detectionIds.add(id);
  detectionPending.add(id);render();
  const wasViewing=feeds.has(id)||economy.has(id);
  const saved=await savePreferences();
  if(!saved){if(wasEnabled)detectionIds.add(id);else detectionIds.delete(id);}
  if(saved && currentStatus?.server_monitoring && wasViewing){
    stopEconomy(id);await stopOne(id,true);await watchCamera(id);
  }
  detectionPending.delete(id);render();
}
async function watchCamera(id) {
  if(id.startsWith('webcam:')&&!webcamEnabled.has(id))return toggleWebcam(id);
  if(serverManaged(id))return startOne(id,true);
  if (preferredEconomy.has(id)) {
    if (!economy.has(id)) economy.set(id, {paused:false});
    await economyCycle(id);
  } else await startOne(id);
}
async function toggleEconomy(id) {
  if(serverManaged(id)){
    const wasSaving=preferredEconomy.has(id);
    if(wasSaving)preferredEconomy.delete(id);else preferredEconomy.add(id);
    const saved=await savePreferences();
    if(!saved){if(wasSaving)preferredEconomy.add(id);else preferredEconomy.delete(id);render();return;}
    stopEconomy(id);await stopOne(id,true);await startOne(id,true);render();return;
  }
  if (preferredEconomy.has(id)) {
    preferredEconomy.delete(id);
    stopEconomy(id);
    await startOne(id);
  } else {
    preferredEconomy.add(id);
    economy.set(id, { paused: false });
    await economyCycle(id);
  }
  await savePreferences();
  render();
}
function paint(id) {
  const view = views.get(id);
  if (!view) return;
  const feed = feeds.get(id);
  const saving = economy.get(id);
  const snapshot = snapshots.get(id);
  const image = feed?.image || snapshot;
  if(view.still){view.still.hidden=!snapshot||(feed?.state==='receiving'&&feed.sequence>0&&view.img.naturalWidth>0);if(snapshot&&view.still.src!==snapshot)view.still.src=snapshot;}
  const fresh = isFresh(feed);
  view.card.className = "camera-card" + (id === (expandedCamera ?? slideCamera) ? " camera-expanded" : "") + (fresh ? " is-live" : errors.has(id) ? " is-error" : "");
  view.badge.textContent = feed ? feed.state === "paused" ? "ECONOMIA · PAUSADA" : fresh ? "● AO VIVO" : ["retrying","connecting"].includes(feed.state) ? "RECONECTANDO" : feed.state === "queued" ? "NA FILA" : feed.image ? "AGUARDANDO" : "CONECTANDO" : errors.has(id) ? "ATENÇÃO" : snapshot ? "CAPTURA" : "EM ESPERA";
  if(feed?.state==='image_still')view.badge.textContent='IMAGEM PARADA';
  view.img.hidden = !image || (!!feed?.mjpeg && !feed.sequence);
  view.placeholder.hidden = !!image;
  if(feed?.mjpeg&&feed.onTransportError)view.img.onerror=feed.onTransportError;
  if (image && (view.img.getAttribute?.('src')||view.img.src) !== image) view.img.src = image;
  view.img.onload = () => {
    if(feed?.mjpeg){feed.transportFailures=0;feed.transportDecoded=true;}
    if(view.still&&feed?.state==='receiving')view.still.hidden=true;
    view.badge.textContent=isFresh(feed)?"● AO VIVO":view.badge.textContent;
    updateMetrics();
    if (feed && view.img.naturalWidth) view.caption.textContent = `${feed.caption} Quadro integral: ${view.img.naturalWidth} × ${view.img.naturalHeight}.`;
  };
  view.caption.textContent = feed ? feed.caption + (view.img.naturalWidth ? ` Quadro integral: ${view.img.naturalWidth} × ${view.img.naturalHeight}.` : "") : errors.get(id) || (snapshot ? "Captura pontual desta sessão. A imagem não está sendo atualizada." : "Selecione Assistir para iniciar a transmissão.");
  if(id.startsWith('webcam:')&&!webcamEnabled.has(id)){
    view.badge.textContent='DESLIGADA';view.caption.textContent='Webcam do servidor desativada. Clique em Ativar webcam para iniciar.';
  }
  if (saving?.paused) {
    view.badge.textContent = "ECONOMIA · PAUSADA";
    view.caption.textContent = `Último quadro · câmera desconectada. Próxima abertura: ${new Date(saving.nextAt).toLocaleTimeString("pt-BR", {hour:"2-digit", minute:"2-digit"})}.`;
  }
  view.overlay.textContent = (saving?.paused || feed?.state === "paused") ? "IMAGEM PAUSADA · ECONOMIA DE DADOS" : feed ? fresh ? "TRANSMISSÃO CONTÍNUA · SEM ÁUDIO" : "AGUARDANDO NOVOS QUADROS" : snapshot ? "CAPTURA PONTUAL" : "DCS · MONITORAMENTO";
  if(feed?.state==='image_still')view.overlay.textContent='ÚLTIMO QUADRO · IMAGEM PARADA';
}
function render() {
  updateFullscreenActions();
  const oldViews=views;
  $("cameras").className = "camera-grid" + (mosaicLimit === 12 ? " mosaic-12" : "");
  $("cameras").replaceChildren();
  views = new Map();
  cameraControls = [];
  const devices = currentStatus?.devices || [];
  const search = ($("camera-search").value || "").trim().toLocaleLowerCase("pt-BR");
  const selected = [...devices.filter(c=>!c.local).slice(0,mosaicLimit),...devices.filter(c=>c.local)].filter((camera) => camera.name.toLocaleLowerCase("pt-BR").includes(search));
  $("empty").hidden = devices.length > 0;
  for (const camera of selected) {
    const card = element("article", "camera-card");
    const header = element("div", "camera-head");
    const identity = element("div", "camera-title");
    const titles = element("div");
    titles.append(element("h3", "", camera.name), element("small", "", `CÂMERA ${String(devices.indexOf(camera)+1).padStart(2,"0")} · ${camera.id}`));
    identity.append(element("span", "camera-glyph", "▣"), titles);
    const badge = element("span", "camera-badge", "EM ESPERA");
    header.append(identity, badge);
    const media = element("div", "camera-media");
    const placeholder = element("div", "camera-placeholder");
    placeholder.append(element("strong", "", "▣"), element("p", "", "Aguardando visualização"));
    const img = oldViews.get(camera.id)?.img || element("img");
    img.alt = `Câmera ${camera.name}`;
    img.title = "Clique para ampliar ou voltar ao mosaico";
    img.hidden = true;
    const still=oldViews.get(camera.id)?.still || element("img","camera-still");
    still.alt=`Último quadro de ${camera.name}`;still.hidden=true;
    const overlay = element("span", "camera-overlay");
    const expand = element("button", "camera-expand", "⛶");
    expand.type = "button";
    img.onclick = still.onclick = () => toggleExpanded(camera.id);
    expand.addEventListener("click", () => {
      const enlarged = toggleExpanded(camera.id);
      if (enlarged && !feeds.has(camera.id) && !desired.has(camera.id) && !economy.has(camera.id)) {
        return startOne(camera.id);
      }
    });
    media.append(placeholder, img, still, overlay, expand);
    const caption = element("p", "camera-caption");
    const controls = element("div", "camera-controls");
    const quality = element("select", "camera-quality");
    quality.setAttribute?.("aria-label", `Qualidade de ${camera.name}`);
    for (const [value, label] of [["balanced", "Equilibrada"], ["original", "SD original"], ["hd", "HD · sem redução"], ["fhd", "FHD · sem redução"]]) {
      const option = element("option", "", label); option.value = value; quality.append(option);
    }
    quality.value = qualities.get(camera.id) || "balanced";
    quality.addEventListener("change", async () => {
      qualities.set(camera.id, quality.value);
      if (feeds.has(camera.id)) { await stopOne(camera.id, true); await startOne(camera.id); }
    });
    const group = element("div", "control-group");
    const capture = element("button", "secondary", "Capturar");
    capture.addEventListener("click", () => action("/api/video/snapshot", { device_id: camera.id }));
    const watch = element("button", "play", camera.local?"Ativar webcam":"Assistir");
    watch.addEventListener("click", () => watchCamera(camera.id));
    const stop = element("button", "quiet stop", camera.local?"Desativar webcam":"Parar");
    stop.addEventListener("click", () => camera.local?toggleWebcam(camera.id):stopOne(camera.id));
    group.append(watch, stop, capture);
    const saver = element("button", "data-saver" + (preferredEconomy.has(camera.id) ? " selected" : ""), "Economia de dados");
    saver.setAttribute?.("aria-pressed", String(preferredEconomy.has(camera.id)));
    saver.title = "5 minutos ao vivo a cada 30 minutos; conexão fechada durante a pausa";
    saver.addEventListener("click", () => toggleEconomy(camera.id));
    const detector=element("button","person-detector"+(detectionIds.has(camera.id)?" selected":""),"Detectar pessoas");
    detector.setAttribute?.("aria-pressed",String(detectionIds.has(camera.id)));
    detector.title="Salvar fotos e vídeos de até 2 minutos quando detectar pessoas";
    detector.addEventListener("click",()=>toggleDetection(camera.id));
    const analysis=element('button','secondary','Ajustar análise');
    analysis.disabled=!currentStatus?.authenticated;
    analysis.addEventListener('click',()=>openAnalysis(camera));
    controls.append(group,saver,detector,analysis);
    media.append(quality);
    card.append(header, media, caption, controls);
    views.set(camera.id, { card, img, still, placeholder, badge, caption, overlay, expand });
    cameraControls.push({ id: camera.id, capture, watch, stop, quality, saver, detector });
    paint(camera.id);
    $("cameras").append(card);
  }
  if (devices.length && !selected.length) $("cameras").append(element("p", "hint", "Nenhuma câmera encontrada para esta busca."));
  for(const [id,old] of oldViews)if(!views.has(id)&&feeds.get(id)?.mjpeg)old.img.removeAttribute?.('src');
  if (expandedCamera !== null && !views.has(expandedCamera)) closeExpanded();
  if (slideCamera !== null && !views.has(slideCamera)) showSlide(null);
  syncPresentation();
  buttons();fitMosaic();
}
async function readResponse(response) {
  try {
    const data=await response.json();
    if(!data || typeof data!=="object" || Array.isArray(data))throw new Error("Invalid response");
    return data;
  } catch {
    const code=Number.isInteger(response.status)?response.status:0;
    const error=new Error(code>=500
      ? `O servidor ou túnel está temporariamente indisponível (HTTP ${code}).`
      : "O painel recebeu uma resposta inválida do servidor ou túnel. Verifique a conexão.");
    error.status=code>=500 || code===429?code:503;
    error.kind="connection";
    throw error;
  }
}
async function status() {
  const response = await fetch("/api/status", { cache: "no-store" });
  if (response.status === 401 && typeof window !== "undefined") window.location.replace("/access");
  const data = await readResponse(response);
  if (!response.ok) throw new Error(data.message || "Não foi possível consultar o servidor.");
  csrf = data.csrf;
  const wasAuthenticated = currentStatus?.authenticated;
  currentStatus = data;
  let restored = false;
  if (!data.authenticated) { preferenceKey=null; preferredEconomy.clear(); detectionIds.clear();webcamEnabled.clear(); }
  if (data.authenticated && data.preferences_key && data.preferences_key !== preferenceKey) {
    preferenceKey=data.preferences_key;
    preferredEconomy.clear(); detectionIds.clear();webcamEnabled.clear();
    for(const id of data.preferences?.webcam_enabled_ids||[])webcamEnabled.add(id);
    for (const id of data.preferences?.detection_ids || []) detectionIds.add(id);
    for (const id of data.preferences?.economy_ids || []) preferredEconomy.add(id);
    mosaicLimit=data.preferences?.mosaic_limit === 12 ? 12 : 8;
    $("mosaic-limit").value=String(mosaicLimit);
    restored=true;
  }
  if (!data.authenticated) { cancelAll(); snapshots.clear(); $("account-panel").open = true; const output=$("diagnostics-output");if(output){output.value="";output.hidden=true;} }
  if (data.authenticated && !wasAuthenticated) $("account-panel").open = false;
  $("session-label").textContent = data.authenticated ? data.image_health?.expected>0&&data.image_health?.fresh===0?"Conta conectada · sem imagens atuais":"Conta conectada" : "Conta desconectada";
  $("session-dot").className = data.authenticated ? "status-dot connected" : "status-dot";
  $("connect").textContent = "Entrar";
  $("remember-device").disabled=data.remember_available===false;
  if(data.remember_available===false){
    $("remember-device").checked=false;
    $("remember-hint").textContent="Sessão temporária: o armazenamento protegido ainda precisa ser preparado no servidor.";
  }
  $("login").hidden = !!data.authenticated;
  $("configuration").textContent = data.configured ? data.authenticated
    ? "Conta conectada. Consulte as câmeras e escolha quais deseja acompanhar."
    : data.auth_mode === "windows-experimental" ? "Entre com sua conta Yoosee para acessar as câmeras."
    : data.auth_mode === "account-experimental" ? "Modo antigo experimental. Para testar a API identificada no Windows, importe primeiro o instalador conforme as instruções do projeto."
    : "Pronto para testar a autenticação com a configuração SDK. Compatibilidade ainda não validada." : data.configuration_message;
  $("snapshot-status").textContent = data.auth_mode === "windows-experimental" ? data.snapshot_ready ? `Mosaico de até ${mosaicLimit} câmeras. Preferências salvas por conta.` : data.snapshot_message || "" : "";
  if (data.detection_message) $("snapshot-status").textContent += " " + data.detection_message;
  $("mosaic-label").textContent = `MOSAICO · ATÉ ${mosaicLimit} CÂMERAS`;
  render();
  $('webcam-status').textContent=data.authenticated?(data.webcam_message||''):'';
  const monitoring=data.background_status;
  $("background-status").textContent=data.authenticated && data.server_monitoring
    ? `Monitoramento em segundo plano: ${monitoring?.configured || 0} câmera(s) habilitada(s), ${monitoring?.paused || 0} em pausa. Fechar a página não interrompe os registros.` : "";
  if (restored && !busy && data.snapshot_ready) await startAll();
}
async function post(path, body, keepalive = false) {
  try {
    const response = await fetch(path, { method: "POST", cache: "no-store", keepalive,
      signal: keepalive ? undefined : AbortSignal.timeout(12000),
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(body) });
    if (response.status === 401 && typeof window !== "undefined") window.location.replace("/access");
    const data = await readResponse(response);
    if (!response.ok) { const error = new Error(data.message || "Falha na consulta."); error.status = response.status; error.kind = data.error; throw error; }
    return data;
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") throw new Error("O painel não respondeu a tempo. Tente novamente.");
    if(error instanceof TypeError) throw new Error("A conexão com o painel foi perdida. Verifique o servidor, o túnel e a internet.");
    throw error;
  }
}
function freezeFeed(id){
  const feed=feeds.get(id),img=views.get(id)?.img;
  if(!feed?.mjpeg)return feed?.image||null;
  try{
    if(!img?.naturalWidth)return null;
    const canvas=document.createElement('canvas');canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
    canvas.getContext('2d').drawImage(img,0,0);return canvas.toDataURL('image/jpeg',.85);
  }catch{return null;}
}
function continuousLimit(){
  // HTTP/1 browsers commonly allow only six connections to one origin. Leave
  // capacity for commands/metadata instead of filling every slot with MJPEG.
  const timings=globalThis.performance?.getEntriesByType?.('resource')||[];
  return timings.some(entry=>entry.name?.split('?')[0].endsWith('/api/status')&&['h2','h3'].includes(entry.nextHopProtocol))?12:4;
}
function continuousSource(feed){
  feed.transportOpen=true;feed.transportStarted=Date.now();feed.transportDecoded=false;feed.image=`/api/video/mjpeg?device_id=${encodeURIComponent(feed.id)}&stream_id=${encodeURIComponent(feed.handle)}&t=${Date.now()}`;
  const img=views.get(feed.id)?.img;
  feed.onTransportError=()=>{
    if(feeds.get(feed.id)!==feed||!feed.mjpeg||!feed.transportOpen||!views.has(feed.id))return;
    const still=freezeFeed(feed.id);if(still)snapshots.set(feed.id,still);
    feed.transportOpen=false;
    if(feed.state==='paused'){if(still)feed.image=still;paint(feed.id);return;}
    feed.transportFailures=(feed.transportFailures||0)+1;
    if(feed.transportFailures>=5){feed.mjpeg=false;feed.image=null;paint(feed.id);return;}
    feed.transportTimer=setTimeout(()=>{if(feeds.get(feed.id)===feed&&feed.state!=='paused'&&!feed.transportOpen){continuousSource(feed);paint(feed.id);}},1500);
  };
  if(img)img.onerror=feed.onTransportError;
}
function cancelOne(id) {
  const feed = feeds.get(id);
  if(feed&&!feed.mjpeg&&feed.image?.startsWith('data:image/jpeg;base64,'))snapshots.set(id,feed.image);
  if(feed?.mjpeg){const still=freezeFeed(id);if(still)snapshots.set(id,still);feed.transportOpen=false;clearTimeout(feed.transportTimer);views.get(id)?.img.removeAttribute?.('src');}
  if (feed?.timer !== null && feed?.timer !== undefined) clearTimeout(feed.timer);
  feeds.delete(id);
  return feed;
}
function forget(id) {
  const intent = desired.get(id);
  if (intent?.timer !== undefined) clearTimeout(intent.timer);
  desired.delete(id);
}
function reconnect(id, error) {
  const intent = desired.get(id);
  const retryable = !error.status || error.status >= 500 || error.status === 429 ||
    ["video_timeout", "video_stale", "video_native", "video_decode", "video_resources", "video_stopped", "video_busy", "video_idle"].includes(error.kind);
  if (!intent || !retryable || !currentStatus?.authenticated) return;
  const delay = Math.min(60000, 2000 * 2 ** Math.min(intent.attempts++, 5));
  errors.set(id, `${error.message} Nova tentativa em ${delay / 1000}s.`);
  intent.timer = setTimeout(() => {
    if (desired.get(id) === intent) return startOne(id, intent.mosaic, true);
  }, delay);
}
function cancelAll() {
  for (const id of [...economy.keys()]) stopEconomy(id);
  for (const id of [...desired.keys()]) forget(id);
  batchToken++;
  bulk = false;
  for (const id of [...feeds.keys()]) cancelOne(id);
}
async function stopOne(id, preserveEconomy = false) {
  if (!preserveEconomy) stopEconomy(id);
  forget(id);
  const feed = cancelOne(id);
  paint(id); buttons();
  if (feed) {
    try { await post("/api/video/stop", { device_id: id, ...(feed.handle ? { stream_id: feed.handle } : {}) }); }
    catch (error) { $("message").textContent = error.message; }
  }
  paint(id); buttons();
}
async function stopAll() {
  cancelAll();
  render();
  try { await post("/api/video/stop", {}); $("message").textContent = currentStatus?.server_monitoring ? "Visualizações encerradas. Câmeras com Detectar pessoas continuam monitorando no servidor." : "Todas as transmissões foram encerradas."; }
  catch (error) { $("message").textContent = error.message; }
}
async function startOne(id, mosaic = false, retry = false) {
  if (busy || feeds.has(id)) {
    if (retry) reconnect(id, new Error("Aguardando o painel ficar disponível."));
    return;
  }
  if (!retry) { forget(id); desired.set(id, { mosaic, attempts: 0 }); }
  const feed = { id, handle: null, sequence: 0, image: null, age: null, updatedAt: null, timer: null, caption: "Conectando. Aguardando o primeiro quadro…" };
  feeds.set(id, feed); errors.delete(id); render();
  try {
    const chosen=qualities.get(id)||'balanced';
    const attempts=desired.get(id)?.attempts||0;
    const effective=attempts>=4?'balanced':attempts>=2&&chosen==='fhd'?'hd':chosen;
    const data = await post("/api/video/start", { device_id: id, mosaic, quality: effective });
    feed.handle = data.stream_id;
    feed.mjpeg=!!currentStatus?.mjpeg_available&&[...feeds.values()].filter(other=>other.mjpeg).length<continuousLimit();
    if(feed.mjpeg)continuousSource(feed);
    paint(id);
    if (feeds.get(id) !== feed) {
      await post("/api/video/stop", { device_id: id, stream_id: feed.handle });
      return;
    }
    feed.timer = setTimeout(() => pollFeed(feed), 0);
  } catch (error) {
    if (feeds.get(id) === feed) {
      cancelOne(id); errors.set(id, error.message); reconnect(id, error);
      $("message").textContent = error.message;
      render();
    }
  }
}
async function startAll(event) {
  if (busy || bulk) return;
  const token = ++batchToken;
  bulk = true;
  setFocus(true,!!event?.isTrusted);
  buttons();
  $("message").textContent = "Abrindo o mosaico. As câmeras conectam de forma independente…";
  for (const camera of [...(currentStatus?.devices||[]).filter(c=>!c.local).slice(0,mosaicLimit),...(currentStatus?.devices||[]).filter(c=>c.local&&webcamEnabled.has(c.id))]) {
    if (token !== batchToken) break;
    if (serverManaged(camera.id)) { await startOne(camera.id,true); continue; }
    if (preferredEconomy.has(camera.id)) {
      if (!economy.has(camera.id)) { economy.set(camera.id, {paused:false}); await economyCycle(camera.id); }
      continue;
    }
    await startOne(camera.id, true);
  }
  if (token === batchToken) { bulk = false; $("message").textContent = "Mosaico iniciado. Cada câmera recebe imagens de forma independente."; buttons(); }
}
async function restoreDeviceSession(){
  if(!currentStatus?.remembered)return false;
  if(sessionRecovery)return sessionRecovery;
  const previous=csrf;
  sessionRecovery=(async()=>{
    try{
      await status();
      if(!currentStatus?.authenticated||csrf===previous)return false;
      cancelAll();render();await startAll();return true;
    }catch{return false;}
  })();
  try{return await sessionRecovery;}finally{sessionRecovery=null;}
}
async function pollFeed(feed) {
  if (feeds.get(feed.id) !== feed) return;
  try {
    const data = await post("/api/video/frame", { device_id: feed.id, stream_id: feed.handle, after: feed.sequence, ...(feed.mjpeg?{metadata_only:true}:{}) });
    if (feeds.get(feed.id) !== feed) return;
    if (data.device_id !== feed.id) throw new Error("A câmera da transmissão mudou. Inicie novamente.");
    if (!feed.mjpeg && typeof data.image === "string" && data.image.startsWith("data:image/jpeg;base64,")) {
      feed.image = data.image; feed.sequence = data.sequence;
      if (desired.has(feed.id)) desired.get(feed.id).attempts = 0;
    }
    if(feed.mjpeg){
      // Receiving metadata does not prove that the browser decoded the MJPEG.
      const img=views.get(feed.id)?.img;
      if(data.state==='receiving'&&feed.transportOpen&&!img?.naturalWidth&&Date.now()-feed.transportStarted>=6000){
        feed.mjpeg=false;feed.transportOpen=false;clearTimeout(feed.transportTimer);
        img?.removeAttribute?.('src');feed.image=snapshots.get(feed.id)||null;
        feed.sequence=0;feed.state='connecting';feed.caption='Recuperando a imagem no navegador…';paint(feed.id);
        feed.timer=setTimeout(()=>pollFeed(feed),100);return;
      }
      feed.sequence=data.sequence;
      if(data.state!=='receiving'&&data.sequence>0&&feed.cachedSequence!==data.sequence){
        feed.cachedSequence=data.sequence;
        // Read only the server's existing frame; this never starts a camera.
        try{
          const cached=await post('/api/video/frame',{device_id:feed.id,stream_id:feed.handle,after:0});
          if(feeds.get(feed.id)!==feed)return;
          if(cached.state!=='receiving'&&typeof cached.image==='string'&&cached.image.startsWith('data:image/jpeg;base64,')){
            snapshots.set(feed.id,cached.image);feed.image=cached.image;feed.transportOpen=false;clearTimeout(feed.transportTimer);
          }
        }catch{/* Keep the prior valid picture if the cache is unavailable. */}
      }
      if(data.state==='receiving'&&Date.now()-(feed.lastRemembered||0)>3000){
        const still=freezeFeed(feed.id);if(still){snapshots.set(feed.id,still);feed.lastRemembered=Date.now();}
      }
      if(data.state==='receiving'&&data.age_seconds!=null&&data.age_seconds<=3&&desired.has(feed.id))desired.get(feed.id).attempts=0;
      if(data.state==='paused'&&feed.transportOpen){const still=freezeFeed(feed.id);clearTimeout(feed.transportTimer);if(still){feed.transportOpen=false;feed.image=still;}}
      else if(data.state==='receiving'&&!feed.transportOpen){continuousSource(feed);}
    }
    feed.health = data.health;
    feed.state = data.state;
    feed.age = data.age_seconds;
    feed.updatedAt = Date.now();
    feed.caption = data.state === "paused" ? `${feed.image ? "Último quadro · conexão fechada" : "Câmera pausada para economizar dados"}. Nova janela em ${Math.ceil((data.next_open_seconds || 0)/60)} min. Agendamento mantido pelo servidor.`
      : data.state === "retrying" ? `${data.message || "Reconectando a câmera."} Nova tentativa em ${data.retry_seconds || 0}s pelo servidor.`
      : data.state === "queued" ? "Na fila de conexão. A abertura é limitada para proteger o servidor."
      : data.state === "connecting" ? "Reconectando a fonte. O último quadro não é ao vivo."
      : data.state === "image_still" ? `Imagem parada há ${Math.floor(data.age_seconds||0)}s. Último quadro preservado; isso não confirma falha se a cena for estática.`
      : Number.isFinite(data.age_seconds) && data.age_seconds > 3 ? `Sem novos quadros há ${Math.floor(data.age_seconds)} segundos…`
      : !Number.isFinite(data.age_seconds) ? "Aguardando o primeiro quadro válido…"
      : !displayed(feed) ? "Servidor recebendo quadros; aguardando a imagem no navegador…"
      : feed.image ? `Recebendo imagens · ${data.health?.fps ?? "—"} fps · ${data.health?.resolution?.join(" × ") || "resolução em leitura"} · sem áudio.${data.health?.detection?.error ? " Falha na análise; nova tentativa automática." : data.health?.detection?.age_seconds !== undefined ? " Análise há "+data.health.detection.age_seconds+"s · "+data.health.detection.people+" pessoa(s)." : ""}` : data.state === "queued" ? "Na fila de conexão. As câmeras abrem em etapas para manter a estabilidade." : "Conectando. Aguardando o primeiro quadro…";
    paint(feed.id); buttons();
    feed.timer = setTimeout(() => pollFeed(feed), feed.mjpeg ? 1500 : data.state === "paused" ? 1000 : data.image ? 200 : 300);
  } catch (error) {
    if (feeds.get(feed.id) !== feed) return;
    cancelOne(feed.id); errors.set(feed.id, error.message);
    if(error.kind==='authentication'){await status().catch(()=>{});$("account-panel").open=true;return;}
    if (error.status === 403 && await restoreDeviceSession())return;
    if (error.status === 403) {
      cancelAll(); snapshots.clear();
      try { await status(); } catch { render(); }
      $("message").textContent = "A sessão expirou. Entre novamente para continuar.";
      return;
    }
    try { await post("/api/video/stop", { device_id: feed.id, stream_id: feed.handle }); } catch { /* Idle lease is the final fallback. */ }
    reconnect(feed.id, error);
    $("message").textContent = error.message;
    paint(feed.id); buttons();
  }
}
async function action(path, body) {
  let openCameras = false;
  if (busy) return;
  busy = true; buttons();
  $("message").textContent = path === "/api/video/snapshot" ? "Capturando imagem…" : "Consultando…";
  if (path === "/api/connectivity") $("network-results").textContent = "Testando a comunicação com os servidores…";
  try {
    if (["/api/login", "/api/logout", "/api/devices"].includes(path)) {
      const hadFeeds = feeds.size > 0 || desired.size > 0 || bulk;
      cancelAll(); if(path!=="/api/devices")snapshots.clear(); errors.clear();
      if (hadFeeds) try { await post("/api/video/stop", {}); } catch { /* Session operation also closes streams. */ }
    }
    // Snapshot can take up to one minute; no new login or automatic retries.
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(body) });
    const data = await readResponse(response);
    if (!response.ok) throw new Error(data.message || "Falha na consulta.");
    if (path === "/api/video/snapshot" && typeof data.image === "string" && data.image.startsWith("data:image/jpeg;base64,")) {
      snapshots.set(body.device_id, data.image); errors.delete(body.device_id);
    }
    if (path === "/api/connectivity") {
      $("network-results").replaceChildren();
      for (const observation of data.observations) {
        const result = observation.protocol_response ? "API respondeu" : observation.reachable ? "servidor acessível; API não confirmada" : "sem comunicação";
        $("network-results").append(element("p", "", `${observation.host}: ${result}.`));
      }
      $("network-results").append(element("p", "", data.message));
    }
    $("message").textContent = data.message || "Consulta concluída.";
    if (path === "/api/login") {
      $("message").textContent = "Conta conectada. Buscando suas câmeras…";
      await post("/api/devices", {});
      openCameras = true;
    }
  } catch (error) {
    $("message").textContent = error.message;
    if (path === "/api/video/snapshot") errors.set(body.device_id, error.message);
    if (path === "/api/connectivity") $("network-results").textContent = error.message;
  } finally {
    try { await status(); } catch (error) { $("message").textContent = error.message; }
    busy = false; buttons();
    if (openCameras && currentStatus?.authenticated && currentStatus?.snapshot_ready) await startAll();
  }
}
// Refresh the HttpOnly cookie and local idle lease, even when cameras are stopped.
if (typeof setInterval !== "undefined") setInterval(() => {
  fetch("/api/status", { cache: "no-store", signal: AbortSignal.timeout(12000) })
    .then(response => response.ok ? readResponse(response) : null)
    .then(data => {
      if(data?.authenticated){
        currentStatus.image_health=data.image_health;
        $('session-label').textContent=data.image_health?.expected>0&&data.image_health?.fresh===0?'Conta conectada · sem imagens atuais':'Conta conectada';
      }
      if(data?.authenticated&&currentStatus?.remembered&&data.csrf!==csrf)restoreDeviceSession().catch(()=>{});
      if (data && currentStatus?.authenticated && !data.authenticated) {
        cancelAll(); snapshots.clear();
        status().catch(() => {});
        $("message").textContent = "A sessão terminou. Entre novamente para continuar.";
      }
    }).catch(() => {});
}, 5 * 60 * 1000);
if (typeof setInterval !== "undefined") setInterval(() => {
  for (const feed of feeds.values()) {
    if (feed.image && feed.state !== "paused" && Number.isFinite(frameAge(feed)) && frameAge(feed) > 3) feed.caption = `Sem novos quadros há ${Math.floor(frameAge(feed))} segundos…`;
    paint(feed.id);
  }
  updateMetrics();
}, 1000);
$("login").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const username = form.elements.username.value;
  const password = form.elements.password.value;
  const country_code = form.elements.country_code.value;
  form.elements.password.value = "";
  return action("/api/login", { username, password, country_code,remember:$("remember-device").checked!==false&&!$("remember-device").disabled });
});
function openAnalysis(camera){
  analysisCamera=camera.id;
  const c={confidence:.55,min_height:.01,night_auto:true,night_confidence:.5,dwell_enabled:true,dwell_seconds:60,line_enabled:false,line_axis:'x',line_position:.5,line_direction:'both',...(currentStatus?.preferences?.analysis_settings?.[camera.id]||{})};
  $('analysis-title').textContent='Análise · '+camera.name;
  for(const [id,value] of [['confidence',c.confidence*100],['min-height',c.min_height*100],['night-confidence',c.night_confidence*100],['dwell-seconds',c.dwell_seconds],['axis',c.line_axis],['position',c.line_position*100],['direction',c.line_direction]])$('analysis-'+id).value=String(typeof value==='number'?Math.round(value):value);
  for(const [id,value] of [['night',c.night_auto],['dwell',c.dwell_enabled],['line',c.line_enabled]])$('analysis-'+id).checked=value;
  $('analysis-message').textContent='';$('analysis-panel').hidden=false;$('analysis-confidence').focus?.();
}
$('analysis-close').addEventListener('click',()=>{$('analysis-panel').hidden=true;});
$('analysis-form').addEventListener('submit',async event=>{
  event.preventDefault();$('analysis-save').disabled=true;
  const settings={confidence:Number($('analysis-confidence').value)/100,min_height:Number($('analysis-min-height').value)/100,night_auto:$('analysis-night').checked,night_confidence:Number($('analysis-night-confidence').value)/100,dwell_enabled:$('analysis-dwell').checked,dwell_seconds:Number($('analysis-dwell-seconds').value),line_enabled:$('analysis-line').checked,line_axis:$('analysis-axis').value,line_position:Number($('analysis-position').value)/100,line_direction:$('analysis-direction').value};
  try{
    const result=await post('/api/analysis/settings',{device_id:analysisCamera,settings});
    currentStatus.preferences=currentStatus.preferences||{};currentStatus.preferences.analysis_settings=currentStatus.preferences.analysis_settings||{};
    currentStatus.preferences.analysis_settings[analysisCamera]=result.settings;$('analysis-panel').hidden=true;
    $('message').textContent=result.message;
  }catch(error){$('analysis-message').textContent=error.message;}
  finally{$('analysis-save').disabled=false;}
});
$('renew-session').addEventListener('click',()=>action('/api/account/renew',{}));
$("refresh").addEventListener("click", () => action("/api/devices", {}));
$("network").addEventListener("click", () => action("/api/connectivity", {}));
$("logout").addEventListener("click", () => { $("login").reset(); action("/api/logout", {}); });
function updateFullscreenActions(){
  $("fullscreen-actions").hidden=!(focused||expandedCamera);
}
function syncPresentation() {
  const visibleCamera = expandedCamera ?? slideCamera;
  for (const [id, view] of views) {
    const enlarged = id === visibleCamera;
    view.card.classList.toggle("camera-expanded", enlarged);
    view.card.inert = visibleCamera !== null && !enlarged;
    view.expand.textContent = enlarged ? "✕" : "⛶";
    view.expand.title = enlarged ? "Voltar ao mosaico" : "Ampliar câmera";
    view.expand.setAttribute?.("aria-label", view.expand.title);
  }
  for (const id of ["slide-mode", "tv-slide"]) {
    $(id).textContent = slideTimer === null ? "Modo slide" : "Parar slides";
    $(id).setAttribute?.("aria-pressed", String(slideTimer !== null));
  }
  updateFullscreenActions();
}
function showSlide(id) {
  slideCamera = id;
  syncPresentation();
}
function nextSlide() {
  const next = [...views.keys()].find(id => !shownSlides.has(id) && isFresh(feeds.get(id)));
  if (next === undefined) {
    shownSlides.clear();
    showSlide(null);
  } else {
    shownSlides.add(next);
    showSlide(next);
  }
  slideTimer = setTimeout(nextSlide, SLIDE_DURATION_MS);
}
function stopSlides() {
  if (slideTimer === null) return;
  clearTimeout(slideTimer);
  slideTimer = null;
  shownSlides.clear();
  showSlide(null);
  buttons();
}
function toggleSlides() {
  if (slideTimer !== null) {
    stopSlides();
    return;
  }
  closeExpanded(false);
  if (!focused) setFocus(true, true);
  slideTimer = setTimeout(nextSlide, SLIDE_DURATION_MS);
  syncPresentation();
  buttons();
}
function paintWakeLock(message) {
  for (const id of ["keep-awake", "tv-awake"]) {
    const button = $(id);
    button.textContent = message;
    button.setAttribute?.("aria-pressed", String(!!wakeLock));
  }
}
async function acquireWakeLock() {
  if (!keepAwake || wakeLock || wakeRequest || document.visibilityState === "hidden") return;
  wakeRequest = true;
  try {
    const lock = await globalThis.navigator.wakeLock.request("screen");
    if (!keepAwake || document.visibilityState === "hidden" || lock.released) {
      await lock.release();
      return;
    }
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock !== lock) return;
      wakeLock = null;
      paintWakeLock(keepAwake ? "Reativar tela ativa" : "Manter tela ativa");
    });
    paintWakeLock("Tela ativa · desligar");
  } catch {
    paintWakeLock(keepAwake ? "Reativar tela ativa" : "Manter tela ativa");
  } finally {
    wakeRequest = false;
  }
}
function releaseWakeLock() {
  const lock = wakeLock;
  wakeLock = null;
  if (lock) lock.release().catch(() => {});
  paintWakeLock("Manter tela ativa");
}
function toggleWakeLock() {
  if (wakeLock || wakeRequest) {
    keepAwake = false;
    releaseWakeLock();
  } else {
    keepAwake = true;
    return acquireWakeLock();
  }
}
for (const id of ["slide-mode", "tv-slide"]) $(id).addEventListener("click", toggleSlides);
for (const id of ["keep-awake", "tv-awake"]) {
  $(id).addEventListener("click", toggleWakeLock);
  if (!globalThis.navigator?.wakeLock?.request) {
    $(id).disabled = true;
    $(id).textContent = "Tela ativa indisponível";
  }
}
document.addEventListener?.("visibilitychange", acquireWakeLock);
function fitMosaic(){
  if(!focused)return;
  const count=views.size;if(!count)return;
  const width=typeof window!=='undefined'?window.innerWidth:1920;
  const height=(typeof window!=='undefined'?window.innerHeight:1080)-($('fullscreen-actions').offsetHeight||54);
  let best={score:-1,columns:1,rows:count};
  for(let columns=1;columns<=count;columns++){
    const rows=Math.ceil(count/columns);
    const cellWidth=Math.max(1,(width-(columns-1)*4-8)/columns);
    const cellHeight=Math.max(1,(height-(rows-1)*4-8)/rows-26);
    const imageWidth=Math.min(cellWidth,cellHeight*16/9);
    const score=imageWidth*imageWidth*9/16*count;
    if(score>best.score)best={score,columns,rows};
  }
  $('cameras').style?.setProperty('--tv-cols',String(best.columns));
  $('cameras').style?.setProperty('--tv-rows',String(best.rows));
}
function setFocus(value,fullscreen=false) {
  if (!value) stopSlides();
  focused = value;
  updateFullscreenActions();
  focusUsesFullscreen = value && (fullscreen || focusUsesFullscreen);
  $("dashboard").className = focused ? "focus-mode" : "";
  $("focus-mode").textContent = focused ? "⛶ Sair da visão completa" : "⛶ Visão completa";
  $("focus-mode").title='Somente imagens, nomes e estado das câmeras. Use Voltar ao menu para sair.';
  if(value&&fullscreen)document.documentElement?.requestFullscreen?.().catch(()=>{});
  if(!value&&!expandedCamera&&document.fullscreenElement)document.exitFullscreen?.().catch(()=>{});
  fitMosaic();
}
$("focus-mode").addEventListener("click", () => setFocus(!focused,true));
if(typeof window!=='undefined')window.addEventListener('resize',fitMosaic);
$("tv-exit").addEventListener("click", () => {
  closeExpanded(false);
  setFocus(false);
  $("focus-mode").focus?.();
});
$("mosaic-limit").value="8";
$("mosaic-limit").addEventListener("change", async () => {
  mosaicLimit=$("mosaic-limit").value === "12" ? 12 : 8;
  $("mosaic-label").textContent=`MOSAICO · ATÉ ${mosaicLimit} CÂMERAS`;
  await savePreferences();
  const active=feeds.size>0 || economy.size>0;
  const keep=new Set((currentStatus?.devices || []).slice(0,mosaicLimit).map(camera=>camera.id));
  for(const id of new Set([...feeds.keys(),...economy.keys()])) if(!keep.has(id)) await stopOne(id);
  render();
  if(active) await startAll();
});
$("camera-search").addEventListener("input", render);
$("watch-all").addEventListener("click", startAll);
$("stop-all").addEventListener("click", stopAll);
if (typeof window !== "undefined") window.addEventListener("pagehide", () => {
  const hadFeeds = feeds.size > 0 || desired.size > 0 || bulk;
  keepAwake = false;
  if (globalThis.navigator?.wakeLock?.request) releaseWakeLock();
  stopSlides();
  cancelAll();
  if (hadFeeds) post("/api/video/stop", {}, true).catch(() => {});
});
status().catch((error) => { $("message").textContent = error.message; });

function toggleExpanded(id) {
  const wasEnlarged = (expandedCamera ?? slideCamera) === id;
  stopSlides();
  if (wasEnlarged) {
    closeExpanded();
    return false;
  }
  expandedCamera = id;
  if (!document.fullscreenElement) {
    expansionUsesFullscreen = true;
    document.documentElement?.requestFullscreen?.().catch(() => {});
  }
  syncPresentation();
  return true;
}
function closeExpanded(exitFullscreen = true) {
  if (expandedCamera === null) return;
  expandedCamera = null;
  if (exitFullscreen && expansionUsesFullscreen && document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  }
  expansionUsesFullscreen = false;
  syncPresentation();
}
document.addEventListener?.("fullscreenchange", () => {
  if (!document.fullscreenElement) {
    closeExpanded();
    if (focusUsesFullscreen) setFocus(false);
  }
  fitMosaic();
});
document.addEventListener?.("keydown", event => {
  if (event.key !== "Escape") return;
  if (!$("analysis-panel").hidden) $("analysis-panel").hidden = true;
  else if (expandedCamera !== null) closeExpanded();
  else if (slideTimer !== null) stopSlides();
  else if (focused) setFocus(false);
});

if(typeof window!=='undefined')window.dcsClientDiagnostics=()=>({cameras:[...(currentStatus?.devices||[])].slice(0,14).map(camera=>({id:camera.id,state:feeds.get(camera.id)?.state||(desired.has(camera.id)?'retrying':'stopped'),mjpeg:!!feeds.get(camera.id)?.mjpeg,error:errors.has(camera.id),reconnecting:!!desired.get(camera.id)?.timer}))});
