const API = location.protocol.startsWith("http") ? "/api" : "https://localhost:8443";
const POLL_MS = 5000;

const S = {
    token: sessionStorage.getItem("token"),
    refresh: sessionStorage.getItem("refresh"),
    rol: sessionStorage.getItem("rol"),
    nivel: sessionStorage.getItem("nivel"),
    codigo: sessionStorage.getItem("codigo"),
    view: null,
    timer: null,
    cache: {},
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtDate(value) {
    if (!value) return "—";
    const d = new Date(value);
    return isNaN(d) ? esc(value) : d.toLocaleString("es-PE", { dateStyle: "short", timeStyle: "short" });
}

function fmtMb(mb) {
    if (mb == null) return "—";
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
}

const BADGES = {
    RUNNING: "b-green", ACTIVE: "b-green", COMPLETED: "b-green", APPROVED: "b-green",
    DRAFT: "b-gray", ARCHIVED: "b-gray", ELIMINATED: "b-gray", DELETED: "b-gray", INACTIVE: "b-gray",
    PENDING: "b-yellow", VALIDATING: "b-yellow", APPROVAL_PENDING: "b-yellow",
    UPDATING: "b-blue", DEPLOYING: "b-blue", IN_PROGRESS: "b-blue", DEPLOY: "b-blue",
    UPDATE: "b-yellow",
    STOPPED: "b-orange", COMPENSATED: "b-orange", INCONSISTENT: "b-orange", SCHEDULED: "b-gray",
    FAILED: "b-red", REJECTED: "b-red", REJECTED_BY_OPERATOR: "b-red", REJECTED_BY_SYSTEM: "b-red", BLOCKED: "b-red", DESTROY: "b-red",
    FIRING: "b-red", TIMED_OUT: "b-red",
};

function badge(value) {
    return `<span class="badge ${BADGES[value] || "b-purple"}">${esc(value || "—")}</span>`;
}

function bar(pct) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    const cls = p >= 90 ? "crit" : p >= 70 ? "warn" : "";
    return `<div>${p.toFixed(0)}%</div><div class="bar ${cls}"><span style="width:${p}%"></span></div>`;
}

function toast(message, type = "") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    $("#toasts").appendChild(el);
    setTimeout(() => el.remove(), type === "err" ? 7000 : 4000);
}

async function copy(text, okMsg = "Copiado") {
    const val = String(text ?? "");
    let copied = false;
    if (navigator.clipboard && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(val);
            copied = true;
        } catch {
            copied = false;
        }
    }
    if (!copied) {
        const ta = document.createElement("textarea");
        ta.value = val;
        ta.setAttribute("readonly", "");
        ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        try {
            copied = document.execCommand("copy");
        } catch {
            copied = false;
        }
        ta.remove();
    }
    toast(copied ? okMsg : "No se pudo copiar automáticamente; selecciona el texto y usa Ctrl+C", copied ? "ok" : "err");
    return copied;
}

function errorText(err) {
    const d = err && err.data;
    if (d) {
        if (d.message) return d.code ? `${d.code}: ${d.message}` : d.message;
        if (typeof d.detail === "string") return d.detail;
        if (Array.isArray(d.detail)) return d.detail.map(x => `${(x.loc || []).slice(1).join(".")}: ${x.msg}`).join(" · ");
    }
    return err && err.message ? err.message : "Error desconocido";
}

class ApiError extends Error {
    constructor(status, data) {
        super(`HTTP ${status}`);
        this.status = status;
        this.data = data;
    }
}

async function rawRequest(method, path, body, auth = true) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth && S.token) headers.Authorization = `Bearer ${S.token}`;
    const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    if (text) {
        try { data = JSON.parse(text); } catch { data = { detail: text }; }
    }
    if (!res.ok) throw new ApiError(res.status, data);
    return data;
}

async function tryRefresh() {
    if (!S.refresh) return false;
    try {
        const data = await rawRequest("POST", "/auth/refresh", { refresh_token: S.refresh }, false);
        S.token = data.access_token;
        if (data.refresh_token) S.refresh = data.refresh_token;
        sessionStorage.setItem("token", S.token);
        sessionStorage.setItem("refresh", S.refresh);
        return true;
    } catch {
        return false;
    }
}

async function api(method, path, body) {
    try {
        return await rawRequest(method, path, body);
    } catch (err) {
        if (err.status === 401 && await tryRefresh()) return rawRequest(method, path, body);
        if (err.status === 401) {
            logout();
            toast("Tu sesión expiró, vuelve a ingresar.", "err");
        }
        throw err;
    }
}

const get = path => api("GET", path);
const post = (path, body) => api("POST", path, body);

async function cached(key, path) {
    if (!S.cache[key]) S.cache[key] = await get(path);
    return S.cache[key];
}

async function uploadBinary(path, file) {
    const sendOnce = async () => {
        const headers = { "Content-Type": "application/octet-stream" };
        if (S.token) headers.Authorization = `Bearer ${S.token}`;
        const res = await fetch(API + path, { method: "POST", headers, body: file });
        const text = await res.text();
        let data = null;
        if (text) {
            try { data = JSON.parse(text); } catch { data = { detail: text }; }
        }
        if (!res.ok) throw new ApiError(res.status, data);
        return data;
    };
    try {
        return await sendOnce();
    } catch (err) {
        if (err.status === 401 && await tryRefresh()) return sendOnce();
        throw err;
    }
}

function modal({ title, body, okText = "Aceptar", okClass = "primary", wide = false, onOk }) {
    $(".modal-card").classList.toggle("wide", Boolean(wide));
    $("#modal-title").textContent = title;
    $("#modal-body").innerHTML = body;
    const ok = $("#modal-ok");
    ok.textContent = okText;
    ok.className = `btn ${okClass}`;
    $("#modal").classList.remove("hidden");
    const close = () => $("#modal").classList.add("hidden");
    $("#modal-cancel").onclick = close;
    ok.onclick = async () => {
        ok.disabled = true;
        try {
            if ((await onOk($("#modal-body"))) !== false) close();
        } catch (err) {
            toast(errorText(err), "err");
        } finally {
            ok.disabled = false;
        }
    };
}

function confirmModal(title, message, okText, okClass, action) {
    modal({ title, body: `<p>${esc(message)}</p>`, okText, okClass, onOk: action });
}

function loading(text = "Cargando...") {
    return `<div class="loading"><span class="spinner"></span>${esc(text)}</div>`;
}

function stopPolling() {
    if (S.timer) clearInterval(S.timer);
    S.timer = null;
}

function startPolling(fn) {
    stopPolling();
    S.timer = setInterval(fn, POLL_MS);
}

const NAV = {
    consumidor: [
        ["home", "Inicio", "⌂"],
        ["slices", "Mis slices", "◫"],
        ["drafts", "Mis borradores", "✎"],
        ["new", "Nuevo slice", "+"],
        ["requests", "Mis solicitudes", "✉"],
    ],
    operador: [
        ["home", "Inicio", "⌂"],
        ["approvals", "Aprobaciones", "✓"],
        ["slices", "Slices", "◫"],
        ["users", "Usuarios", "♟"],
    ],
    admin: [
        ["monitoring", "Monitoreo", "◉"],
        ["approvals", "Aprobaciones", "✓"],
        ["slices", "Slices", "◫"],
        ["servers", "Servidores", "▤"],
        ["users", "Usuarios", "♟"],
        ["catalog", "Catálogo", "☰"],
    ],
};

function renderShell() {
    $("#login-view").classList.add("hidden");
    $("#app-view").classList.remove("hidden");
    const appEl = $("#app-view");
    appEl.classList.toggle("collapsed", localStorage.getItem("sidebarCollapsed") === "1");
    $("#sidebar-toggle").onclick = () => {
        const next = !appEl.classList.contains("collapsed");
        appEl.classList.toggle("collapsed", next);
        localStorage.setItem("sidebarCollapsed", next ? "1" : "0");
    };
    $("#user-codigo").textContent = S.codigo || "";
    $("#user-rol").textContent = S.nivel && S.nivel !== "null" ? `${S.rol} · ${S.nivel}` : S.rol;
    $("#nav").innerHTML = (NAV[S.rol] || NAV.consumidor)
        .map(([id, label, icon]) => `<button class="nav-item" data-view="${id}" title="${esc(label)}"><span class="nav-ico">${icon}</span><span class="nav-label">${label}</span></button>`).join("");
    $$(".nav-item").forEach(b => b.onclick = () => go(b.dataset.view));
}

function go(view, arg) {
    stopPolling();
    S.view = view;
    $$(".nav-item").forEach(b => b.classList.toggle("active", b.dataset.view === view));
    const main = $("#main");
    main.innerHTML = loading();
    const views = {
        home: viewHome, slices: viewSlices, drafts: viewDrafts, slice: viewSlice, new: viewEditor, edit: viewEditor,
        requests: viewRequests, approvals: viewApprovals, servers: viewServers, users: viewUsers, catalog: viewCatalog,
        monitoring: viewMonitoring,
    };
    Promise.resolve((views[view] || viewHome)(main, arg)).catch(err => {
        main.innerHTML = `<div class="card"><h3>No se pudo cargar</h3><p class="error">${esc(errorText(err))}</p></div>`;
    });
}

async function login(e) {
    e.preventDefault();
    const btn = $("#login-btn");
    $("#login-error").textContent = "";
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>';
    const codigo = $("#login-codigo").value.trim();
    try {
        const data = await rawRequest("POST", "/auth/login", { codigo, password: $("#login-password").value, client: "cli" }, false);
        Object.assign(S, { token: data.access_token, refresh: data.refresh_token, rol: data.rol, nivel: data.nivel, codigo, cache: {} });
        ["token", "refresh", "rol", "nivel", "codigo"].forEach(k => sessionStorage.setItem(k, S[k] ?? ""));
        renderShell();
        go(S.rol === "admin" ? "monitoring" : "home");
    } catch (err) {
        const msgs = { 401: "Código o contraseña incorrectos.", 403: "Usuario inactivo o bloqueado.", 429: "Demasiados intentos, espera un minuto." };
        $("#login-error").textContent = msgs[err.status] || (err.status ? errorText(err) : "No hay conexión con el API Gateway.");
    } finally {
        btn.disabled = false;
        btn.textContent = "Ingresar";
    }
}

function logout() {
    stopPolling();
    if (S.refresh) rawRequest("POST", "/auth/logout", { refresh_token: S.refresh }, false).catch(() => {});
    sessionStorage.clear();
    Object.assign(S, { token: null, refresh: null, rol: null, nivel: null, codigo: null, cache: {} });
    $("#app-view").classList.add("hidden");
    $("#login-view").classList.remove("hidden");
    $("#login-form").reset();
}

function stat(label, value, sub = "") {
    return `<div class="stat"><div class="muted">${esc(label)}</div><div class="value">${esc(value)}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
}

function quotaCard(c) {
    const labels = { vcpu: "vCPU", ram_mb: "RAM", disk_mb: "Disco" };
    const isMb = c.recurso === "ram_mb" || c.recurso === "disk_mb";
    const fmt = v => isMb ? fmtMb(v) : v;
    const total = Number(c.prometido) || 0;
    const used = (Number(c.consumido_activos) || 0) + (Number(c.reservado_pendientes) || 0);
    const pct = total > 0 ? (used / total) * 100 : 0;
    return `<div class="stat">
        <div class="muted">${esc(labels[c.recurso] || c.recurso)}</div>
        <div class="value">${esc(fmt(c.disponible))} <span class="muted" style="font-size:12px;font-weight:400">disp.</span></div>
        ${bar(pct)}
        <div class="sub">Total ${esc(fmt(total))} · Usado ${esc(fmt(c.consumido_activos))} · Pend. ${esc(fmt(c.reservado_pendientes))}</div>
    </div>`;
}

function filterSlices(list, query) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return list;
    return list.filter(s =>
        String(s.id).includes(q) ||
        (s.nombre || "").toLowerCase().includes(q) ||
        (s.estado || "").toLowerCase().includes(q) ||
        (s.zona_nombre || "").toLowerCase().includes(q)
    );
}

function summarizeZones(servers, zones) {
    return zones.map(z => {
        const list = servers.filter(s => s.zona_id === z.id && s.estado === "ACTIVE");
        const cpuTot = list.reduce((a, s) => a + (Number(s.total_cpu_cores) || 0), 0);
        const cpuUse = list.reduce((a, s) => a + (Number(s.vcpu_reserved) || 0), 0);
        const ramTot = list.reduce((a, s) => a + (Number(s.total_ram_mb) || 0), 0);
        const ramUse = list.reduce((a, s) => a + (Number(s.vram_mb_reserved) || 0), 0);
        const dskTot = list.reduce((a, s) => a + (Number(s.total_disk_mb) || 0), 0);
        const dskUse = list.reduce((a, s) => a + (Number(s.vdisk_mb_reserved) || 0), 0);
        return {
            id: z.id,
            nombre: z.nombre,
            estado: z.estado,
            cluster: z.cluster_id === 2 ? "OpenStack" : z.cluster_id === 1 ? "Linux" : "General",
            cpuPct: cpuTot > 0 ? (cpuUse / cpuTot) * 100 : 0,
            ramPct: ramTot > 0 ? (ramUse / ramTot) * 100 : 0,
            dskPct: dskTot > 0 ? (dskUse / dskTot) * 100 : 0,
            ramFree: Math.max(0, ramTot - ramUse),
            cpuFree: Math.max(0, cpuTot - cpuUse),
            dskFree: Math.max(0, dskTot - dskUse),
        };
    });
}

async function viewHome(main) {
    if (S.rol === "consumidor") {
        const [quota, slices, pendingReqs] = await Promise.all([
            get("/cruds/quota/me"),
            get("/cruds/slices"),
            get("/cruds/requests?estado=PENDING").catch(() => []),
        ]);
        const pendingIds = new Set(pendingReqs.map(r => r.slice_id));
        const deployed = slices.filter(s => s.estado === "RUNNING");
        const drafts = slices.filter(s => s.estado === "DRAFT");
        const running = slices.filter(s => s.estado === "RUNNING").length;
        const updating = slices.filter(s => s.estado === "UPDATING").length;
        const pendingDrafts = drafts.filter(d => pendingIds.has(d.id)).length;
        const editableDrafts = drafts.length - pendingDrafts;
        main.innerHTML = `
            <div class="page-head"><div><h2>Espacio de trabajo · ${esc(S.codigo)}</h2><p class="muted">Nivel ${esc(quota.nivel || S.nivel)}</p></div>
                <button class="btn primary" id="go-new">+ Nuevo slice</button></div>
            <div class="grid cols-4">
                ${stat("Slices desplegados", running, updating ? `${updating} en despliegue` : "En ejecución")}
                ${stat("Borradores", editableDrafts, pendingDrafts ? `Editables · ${pendingDrafts} en aprobación` : "Listos para editar o enviar")}
                ${quota.cuotas.map(quotaCard).join("")}
            </div>
            <div class="card" style="margin-top:18px">
                <div class="card-head">
                    <h3>Últimos slices desplegados</h3>
                    <div class="actions">
                        <input id="home-search-deployed" placeholder="Buscar desplegado..." style="width:200px">
                        <button class="btn small" id="go-slices">Ver todos</button>
                    </div>
                </div>
                <div id="home-deployed-wrap">${slicesTable(deployed.slice(0, 5))}</div>
            </div>
            <div class="card">
                <div class="card-head">
                    <h3>Mis borradores</h3>
                    <div class="actions">
                        <input id="home-search-drafts" placeholder="Buscar borrador..." style="width:200px">
                        <button class="btn small" id="go-drafts">Ver borradores</button>
                    </div>
                </div>
                <div id="home-drafts-wrap">${slicesTable(drafts.slice(0, 5))}</div>
            </div>`;
        $("#go-new").onclick = () => go("new");
        $("#go-slices").onclick = () => { S.cache.sliceFilter = ""; S.cache.slicePage = 1; go("slices"); };
        $("#go-drafts").onclick = () => { S.cache.draftPage = 1; go("drafts"); };
        $("#home-search-deployed").oninput = e => {
            $("#home-deployed-wrap").innerHTML = slicesTable(filterSlices(deployed, e.target.value).slice(0, 5));
            bindSliceLinks($("#home-deployed-wrap"));
        };
        $("#home-search-drafts").oninput = e => {
            $("#home-drafts-wrap").innerHTML = slicesTable(filterSlices(drafts, e.target.value).slice(0, 5));
            bindSliceLinks($("#home-drafts-wrap"));
        };
        bindSliceLinks(main);
        startPolling(async () => {
            if (S.view !== "home") return;
            const dEl = $("#home-search-deployed"), bEl = $("#home-search-drafts");
            if ((dEl && dEl.value) || (bEl && bEl.value)) return;
            const fresh = await get("/cruds/slices").catch(() => null);
            if (fresh && S.view === "home" && JSON.stringify(fresh.map(x => [x.id, x.estado])) !== JSON.stringify(slices.map(x => [x.id, x.estado]))) {
                go("home");
            }
        });
        return;
    }
    if (S.rol === "operador") {
        const [slices, pending, servers, zones] = await Promise.all([
            get("/cruds/slices"),
            get("/cruds/requests?estado=PENDING"),
            get("/cruds/servers").catch(() => []),
            cached("zones", "/cruds/zones").catch(() => []),
        ]);
        const running = slices.filter(s => s.estado === "RUNNING").length;
        const updating = slices.filter(s => s.estado === "UPDATING").length;
        const failed = slices.filter(s => s.estado === "FAILED").length;
        const attention = slices.filter(s => ["FAILED", "UPDATING"].includes(s.estado));
        const zoneStats = summarizeZones(servers, zones);
        main.innerHTML = `
            <div class="page-head"><div><h2>Panel de operador</h2><p class="muted">Supervisión operativa de solicitudes y capacidad por zona</p></div></div>
            <div class="grid cols-4">
                ${stat("Aprobaciones pendientes", pending.length, pending.length ? `<span class="badge b-yellow">Requieren revisión</span>` : `<span class="badge b-green">Al día</span>`)}
                ${stat("Slices en ejecución", running, `<span class="badge b-green">RUNNING</span>`)}
                ${stat("En despliegue", updating, `<span class="badge b-blue">UPDATING</span>`)}
                ${stat("Con fallo", failed, failed ? `<span class="badge b-red">Requieren atención</span>` : `<span class="badge b-gray">Sin incidencias</span>`)}
            </div>
            ${zoneStats.length ? `<div class="card" style="margin-top:18px">
                <div class="card-head"><h3>Ocupación por zona</h3><span class="muted">Capacidad agregada (sin detalles físicos)</span></div>
                <div class="grid cols-2">${zoneStats.map(z => `<div class="stat">
                    <div class="card-head" style="margin-bottom:8px">
                        <div><strong>${esc(z.nombre)}</strong> <span class="badge ${z.cluster === "OpenStack" ? "b-purple" : "b-blue"}">${esc(z.cluster)}</span></div>
                        ${badge(z.estado)}
                    </div>
                    <div class="grid cols-4" style="gap:10px">
                        <div><div class="muted">CPU</div>${bar(z.cpuPct)}</div>
                        <div><div class="muted">RAM</div>${bar(z.ramPct)}</div>
                        <div><div class="muted">Disco</div>${bar(z.dskPct)}</div>
                    </div>
                </div>`).join("")}</div>
            </div>` : ""}
            <div class="card">
                <div class="card-head"><h3>Solicitudes pendientes recientes</h3><button class="btn small" id="go-approvals">Ver aprobaciones</button></div>
                ${requestsTable(pending.slice(0, 5), true)}
            </div>
            <div class="card">
                <div class="card-head"><h3>Slices en curso o con fallo</h3><button class="btn small" id="go-op-slices">Ver slices</button></div>
                ${slicesTable(attention.slice(0, 5))}
            </div>`;
        $("#go-approvals").onclick = () => go("approvals");
        $("#go-op-slices").onclick = () => { S.cache.sliceFilter = ""; S.cache.slicePage = 1; go("slices"); };
        bindRequestLinks(main, "home");
        bindSliceLinks(main, "home");
        bindApprovalActions(main, () => go("home"));
        startPolling(async () => {
            if (S.view !== "home") return;
            const [fSlices, fPend] = await Promise.all([
                get("/cruds/slices").catch(() => null),
                get("/cruds/requests?estado=PENDING").catch(() => null),
            ]);
            if (!fSlices || !fPend || S.view !== "home") return;
            if (fPend.length !== pending.length || JSON.stringify(fSlices.map(x => [x.id, x.estado])) !== JSON.stringify(slices.map(x => [x.id, x.estado]))) {
                go("home");
            }
        });
        return;
    }

    const [servers, metrics, zones, allSlices] = await Promise.all([
        get("/cruds/servers"),
        get("/cruds/metrics/overview").catch(() => null),
        cached("zones", "/cruds/zones").catch(() => []),
        get("/cruds/slices").catch(() => []),
    ]);
    const totalCpu = servers.reduce((a, s) => a + s.total_cpu_cores, 0);
    const usedCpu = servers.reduce((a, s) => a + (Number(s.vcpu_reserved) || 0), 0);
    const totalRam = servers.reduce((a, s) => a + s.total_ram_mb, 0);
    const usedRam = servers.reduce((a, s) => a + (Number(s.vram_mb_reserved) || 0), 0);
    const totalDisk = servers.reduce((a, s) => a + s.total_disk_mb, 0);
    const usedDisk = servers.reduce((a, s) => a + (Number(s.vdisk_mb_reserved) || 0), 0);
    const cpuPct = totalCpu > 0 ? (usedCpu / totalCpu) * 100 : 0;
    const ramPct = totalRam > 0 ? (usedRam / totalRam) * 100 : 0;
    const diskPct = totalDisk > 0 ? (usedDisk / totalDisk) * 100 : 0;
    const activeSrv = servers.filter(s => s.estado === "ACTIVE").length;
    const activeZones = zones.filter(z => z.estado === "ACTIVE").length;
    const deployedSlices = allSlices.filter(s => ["RUNNING", "UPDATING", "STOPPED", "FAILED"].includes(s.estado));
    const runningSlices = deployedSlices.filter(s => s.estado === "RUNNING").length;
    const zoneStats = summarizeZones(servers, zones);
    main.innerHTML = `
        <div class="page-head">
            <div><h2>Panel de administrador</h2><p class="muted">Dashboard de infraestructura física, capacidad y equipos en tiempo real</p></div>
            <div class="actions">
                <button class="btn small" id="go-monitoring">Monitoreo</button>
                <button class="btn primary small" id="go-servers">Servidores</button>
            </div>
        </div>
        <div class="grid cols-4">
            ${stat("Slices desplegados", deployedSlices.length, `<span class="badge b-green">${runningSlices} en ejecución</span>`)}
            ${metrics ? stat("VMs", metrics.total_nodes, `<span class="badge b-blue">${metrics.running_nodes} en ejecución</span>`) : ""}
            ${stat("Servidores activos", `${activeSrv} / ${servers.length}`, activeSrv === servers.length ? `<span class="badge b-green">Todos operativos</span>` : `<span class="badge b-red">Revisar nodos</span>`)}
            ${stat("Zonas activas", `${activeZones} / ${zones.length}`, `<span class="badge b-purple">Clústeres</span>`)}
        </div>
        <div class="grid cols-2" style="margin-top:18px">
            <div class="card">
                <div class="card-head"><h3>Uso global de infraestructura</h3><span class="muted">Reservas vs capacidad física</span></div>
                <div class="grid cols-4" style="grid-template-columns:repeat(auto-fit,minmax(130px,1fr))">
                    ${donutGauge("vCPU Física", cpuPct, `${usedCpu} / ${totalCpu} vCPU`)}
                    ${donutGauge("RAM Física", ramPct, `${fmtMb(usedRam)} / ${fmtMb(totalRam)}`)}
                    ${donutGauge("Disco Físico", diskPct, `${fmtMb(usedDisk)} / ${fmtMb(totalDisk)}`)}
                </div>
            </div>
            <div class="card">
                <div class="card-head"><h3>Ocupación por zona</h3><span class="muted">Estado consolidado por clúster</span></div>
                <div class="row-editor">${zoneStats.map(z => `<div class="stat" style="padding:12px">
                    <div class="card-head" style="margin-bottom:8px">
                        <div><strong>${esc(z.nombre)}</strong> <span class="badge ${z.cluster === "OpenStack" ? "b-purple" : "b-blue"}">${esc(z.cluster)}</span></div>
                        ${badge(z.estado)}
                    </div>
                    <div class="grid cols-4" style="gap:10px;grid-template-columns:repeat(3,1fr)">
                        <div><div class="muted">CPU (${z.cpuPct.toFixed(0)}%)</div>${bar(z.cpuPct)}</div>
                        <div><div class="muted">RAM (${z.ramPct.toFixed(0)}%)</div>${bar(z.ramPct)}</div>
                        <div><div class="muted">Disco (${z.dskPct.toFixed(0)}%)</div>${bar(z.dskPct)}</div>
                    </div>
                </div>`).join("")}</div>
            </div>
        </div>
        <div class="card">
            <div class="card-head"><h3>Equipos físicos en tiempo real</h3><button class="btn small" id="go-servers-2">Detalle por zona</button></div>
            ${serversTable(servers)}
        </div>`;
    $("#go-servers").onclick = $("#go-servers-2").onclick = () => go("servers");
    $("#go-monitoring").onclick = () => go("monitoring");
    startPolling(async () => {
        if (S.view !== "home") return;
        const fSrv = await get("/cruds/servers").catch(() => null);
        if (fSrv && S.view === "home" && JSON.stringify(fSrv) !== JSON.stringify(servers)) go("home");
    });
}

function slicesTable(slices) {
    if (!slices.length) return `<div class="empty">No hay slices.</div>`;
    return `<div class="table-wrap"><table><thead><tr>
        <th>Nombre</th><th>Estado</th><th>Zona</th><th>Versión activa</th><th>Modificado</th><th></th>
    </tr></thead><tbody>${slices.map(s => `<tr>
        <td><strong>${esc(s.nombre)}</strong></td><td>${badge(s.estado)}</td>
        <td>${esc(s.zona_nombre || s.zona_id || "—")}</td><td>${s.version_activa_numero ? `v${s.version_activa_numero}` : (s.estado === "UPDATING" ? "En proceso" : "—")}</td>
        <td>${fmtDate(s.fecha_modificacion)}</td>
        <td><button class="btn small" data-slice="${s.id}">Ver</button></td>
    </tr>`).join("")}</tbody></table></div>`;
}

function bindSliceLinks(root, backTo = "slices") {
    $$("[data-slice]", root).forEach(b => b.onclick = () => {
        S.cache.sliceBack = backTo;
        go("slice", Number(b.dataset.slice));
    });
}

async function viewSlices(main) {
    const isAdmin = S.rol === "admin";
    if (S.cache.sliceFilter === "DRAFT") S.cache.sliceFilter = "";
    const filter = S.cache.sliceFilter || "";
    const query = S.cache.sliceQuery || "";
    const pageSize = 10;
    const rawSlices = await get(`/cruds/slices${filter ? `?estado=${filter}` : ""}`);
    const slices = rawSlices.filter(s => s.estado !== "DRAFT" && (isAdmin || s.estado !== "ELIMINATED"));
    const states = isAdmin
        ? ["", "RUNNING", "UPDATING", "STOPPED", "FAILED", "ELIMINATED"]
        : ["", "RUNNING", "UPDATING", "STOPPED", "FAILED"];
    main.innerHTML = `
        <div class="page-head"><div><h2>${S.rol === "consumidor" ? "Mis slices" : "Slices"}</h2><p class="muted" id="slices-count">${slices.length} resultados</p></div>
            <div class="actions">${S.rol === "consumidor" ? '<button class="btn primary" id="go-new">+ Nuevo slice</button>' : ""}
            <button class="btn" id="reload">Actualizar</button></div></div>
        <div class="page-head" style="margin-bottom:14px">
            <div class="tabs" style="margin-bottom:0">${states.map(s => `<button class="tab ${s === filter ? "active" : ""}" data-f="${s}">${s || "Todos"}</button>`).join("")}</div>
            <input id="slices-search" value="${esc(query)}" placeholder="Buscar por nombre, zona o estado..." style="max-width:280px">
        </div>
        <div class="card">
            <div id="slices-table-wrap"></div>
            <div class="actions" id="slices-pager" style="justify-content:space-between;align-items:center;margin-top:12px"></div>
        </div>`;

    const renderPage = () => {
        const filtered = filterSlices(slices, S.cache.sliceQuery || "");
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        let page = Number(S.cache.slicePage) || 1;
        if (page > totalPages) page = totalPages;
        if (page < 1) page = 1;
        S.cache.slicePage = page;
        const start = (page - 1) * pageSize;
        const slicePage = filtered.slice(start, start + pageSize);

        $("#slices-count").textContent = `${filtered.length} resultado${filtered.length === 1 ? "" : "s"}`;
        $("#slices-table-wrap").innerHTML = slicesTable(slicePage);
        bindSliceLinks($("#slices-table-wrap"));
        $("#slices-pager").innerHTML = filtered.length > pageSize
            ? `<span class="muted">Página ${page} de ${totalPages}</span>
               <div class="actions">
                   <button class="btn small" id="pg-prev" ${page <= 1 ? "disabled" : ""}>Anterior</button>
                   <button class="btn small" id="pg-next" ${page >= totalPages ? "disabled" : ""}>Siguiente</button>
               </div>`
            : "";
        if ($("#pg-prev")) $("#pg-prev").onclick = () => { S.cache.slicePage = page - 1; renderPage(); };
        if ($("#pg-next")) $("#pg-next").onclick = () => { S.cache.slicePage = page + 1; renderPage(); };
    };
    renderPage();

    $$(".tab", main).forEach(t => t.onclick = () => { S.cache.sliceFilter = t.dataset.f; S.cache.slicePage = 1; go("slices"); });
    $("#slices-search").oninput = e => { S.cache.sliceQuery = e.target.value; S.cache.slicePage = 1; renderPage(); };
    $("#reload").onclick = () => go("slices");
    if ($("#go-new")) $("#go-new").onclick = () => go("new");
    startPolling(async () => {
        if (S.view !== "slices") return;
        const freshRaw = await get(`/cruds/slices${filter ? `?estado=${filter}` : ""}`).catch(() => null);
        if (!freshRaw || S.view !== "slices") return;
        const fresh = freshRaw.filter(s => s.estado !== "DRAFT" && (isAdmin || s.estado !== "ELIMINATED"));
        if (JSON.stringify(fresh.map(x => [x.id, x.estado])) !== JSON.stringify(slices.map(x => [x.id, x.estado]))) {
            go("slices");
        }
    });
}

async function viewDrafts(main) {
    if (S.rol !== "consumidor") return go("home");
    const pageSize = 10;
    const [drafts, zones, pendingReqs] = await Promise.all([
        get("/cruds/slices?estado=DRAFT"),
        cached("zones", "/cruds/zones"),
        get("/cruds/requests?estado=PENDING").catch(() => []),
    ]);
    const pendingIds = new Set(pendingReqs.map(r => r.slice_id));
    const activeZones = zones.filter(z => z.estado === "ACTIVE");
    const query = S.cache.draftQuery || "";

    main.innerHTML = `
        <div class="page-head">
            <div><h2>Mis borradores</h2><p class="muted" id="drafts-count">${drafts.length} resultados</p></div>
            <div class="actions">
                <input type="file" id="draft-file" accept=".json,application/json" class="hidden">
                <button class="btn" id="import-draft">Importar JSON</button>
                <button class="btn primary" id="go-new-draft">+ Nuevo borrador</button>
                <button class="btn" id="reload-drafts">Actualizar</button>
            </div>
        </div>
        <div class="page-head" style="margin-bottom:14px">
            <span class="muted">Borradores creados o importados listos para editar, copiar o enviar.</span>
            <input id="drafts-search" value="${esc(query)}" placeholder="Buscar borrador por nombre o zona..." style="max-width:280px">
        </div>
        <div class="card">
            <div id="drafts-table-wrap"></div>
            <div class="actions" id="drafts-pager" style="justify-content:space-between;align-items:center;margin-top:12px"></div>
        </div>`;

    const draftsTable = rows => {
        if (!rows.length) return `<div class="empty">No hay borradores.</div>`;
        return `<div class="table-wrap"><table><thead><tr>
            <th>Nombre</th><th>Estado</th><th>Zona</th><th>Modificado</th><th></th>
        </tr></thead><tbody>${rows.map(d => {
            const isPend = pendingIds.has(d.id);
            return `<tr>
            <td><strong>${esc(d.nombre)}</strong></td>
            <td>${isPend ? badge("PENDING") : badge(d.estado)}</td>
            <td>${esc(d.zona_nombre || d.zona_id || "—")}</td>
            <td>${fmtDate(d.fecha_modificacion || d.fecha_creacion)}</td>
            <td><div class="actions" style="justify-content:flex-end">
                <button class="btn small" data-slice="${d.id}">Ver</button>
                ${isPend ? "" : `<button class="btn small" data-edit-draft="${d.id}">Editar</button>`}
                <button class="btn small" data-copy-draft="${d.id}">Copiar</button>
                <button class="btn small" data-exp-draft="${d.id}">Exportar</button>
                ${isPend ? "" : `<button class="btn small danger" data-del-draft="${d.id}">Borrar</button>`}
            </div></td>
        </tr>`;
        }).join("")}</tbody></table></div>`;
    };

    const renderPage = () => {
        const filtered = filterSlices(drafts, S.cache.draftQuery || "");
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        let page = Number(S.cache.draftPage) || 1;
        if (page > totalPages) page = totalPages;
        if (page < 1) page = 1;
        S.cache.draftPage = page;
        const start = (page - 1) * pageSize;
        const slicePage = filtered.slice(start, start + pageSize);

        $("#drafts-count").textContent = `${filtered.length} borrador${filtered.length === 1 ? "" : "es"}`;
        $("#drafts-table-wrap").innerHTML = draftsTable(slicePage);
        bindSliceLinks($("#drafts-table-wrap"));

        $$("[data-edit-draft]", $("#drafts-table-wrap")).forEach(b => b.onclick = async () => {
            const d = drafts.find(x => x.id === Number(b.dataset.editDraft));
            const [summary, topo] = await Promise.all([get(`/cruds/slices/${d.id}`), get(`/cruds/slices/${d.id}/topology`)]);
            go("edit", {
                mode: "draft",
                sliceId: d.id,
                version: summary.version_activa_numero || 1,
                name: summary.nombre,
                zonaId: summary.zona_id,
                spec: topo.spec,
            });
        });

        $$("[data-copy-draft]", $("#drafts-table-wrap")).forEach(b => b.onclick = async () => {
            const d = drafts.find(x => x.id === Number(b.dataset.copyDraft));
            const topo = await get(`/cruds/slices/${d.id}/topology`);
            modal({
                title: "Copiar borrador",
                body: `<label>Nombre de la copia<input id="m-copy-name" value="${esc(`${d.nombre}-copia`)}" maxlength="200"></label>
                       <label>Zona<select id="m-copy-zone">${activeZones.map(z => `<option value="${z.id}" ${z.id === d.zona_id ? "selected" : ""}>${esc(z.nombre)}</option>`).join("")}</select></label>`,
                okText: "Crear copia",
                onOk: async box => {
                    const name = $("#m-copy-name", box).value.trim();
                    if (!name) throw new Error("Ingresa un nombre para la copia.");
                    await post("/slices", { name, zona_id: Number($("#m-copy-zone", box).value), spec: topo.spec });
                    toast("Copia de borrador creada.", "ok");
                    go("drafts");
                },
            });
        });

        $$("[data-exp-draft]", $("#drafts-table-wrap")).forEach(b => b.onclick = async () => {
            const d = drafts.find(x => x.id === Number(b.dataset.expDraft));
            const topo = await get(`/cruds/slices/${d.id}/topology`);
            const payload = { name: d.nombre, zona_id: d.zona_id, spec: topo.spec };
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `${d.nombre || `draft-${d.id}`}.json`;
            a.click();
            URL.revokeObjectURL(url);
        });

        $$("[data-del-draft]", $("#drafts-table-wrap")).forEach(b => b.onclick = () => {
            const d = drafts.find(x => x.id === Number(b.dataset.delDraft));
            confirmModal(
                "Borrar borrador",
                `¿Eliminar el borrador "${d.nombre}"?`,
                "Borrar",
                "danger",
                async () => {
                    await api("DELETE", `/slices/${d.id}/versions/${d.version_activa_numero || 1}`);
                    toast("Borrador eliminado.", "ok");
                    go("drafts");
                },
            );
        });

        $("#drafts-pager").innerHTML = filtered.length > pageSize
            ? `<span class="muted">Página ${page} de ${totalPages}</span>
               <div class="actions">
                   <button class="btn small" id="dpg-prev" ${page <= 1 ? "disabled" : ""}>Anterior</button>
                   <button class="btn small" id="dpg-next" ${page >= totalPages ? "disabled" : ""}>Siguiente</button>
               </div>`
            : "";
        if ($("#dpg-prev")) $("#dpg-prev").onclick = () => { S.cache.draftPage = page - 1; renderPage(); };
        if ($("#dpg-next")) $("#dpg-next").onclick = () => { S.cache.draftPage = page + 1; renderPage(); };
    };
    renderPage();

    $("#drafts-search").oninput = e => { S.cache.draftQuery = e.target.value; S.cache.draftPage = 1; renderPage(); };
    $("#go-new-draft").onclick = () => go("new");
    $("#reload-drafts").onclick = () => go("drafts");
    $("#import-draft").onclick = () => $("#draft-file").click();
    $("#draft-file").onchange = async e => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        try {
            const raw = JSON.parse(await file.text());
            const spec = raw.spec ? raw.spec : raw;
            if (!spec || !Array.isArray(spec.vms)) throw new Error("El JSON debe contener 'vms' (o 'spec.vms').");
            const defaultName = (raw.name || file.name.replace(/\.json$/i, "") || "borrador-importado").slice(0, 200);
            modal({
                title: "Importar borrador JSON",
                body: `<label>Nombre del borrador<input id="m-imp-name" value="${esc(defaultName)}" maxlength="200"></label>
                       <label>Zona<select id="m-imp-zone">${activeZones.map(z => `<option value="${z.id}" ${z.id === raw.zona_id ? "selected" : ""}>${esc(z.nombre)}</option>`).join("")}</select></label>
                       <p class="muted">${spec.vms.length} VM(s) · ${(spec.links || []).length} enlace(s)</p>`,
                okText: "Importar",
                onOk: async box => {
                    const name = $("#m-imp-name", box).value.trim();
                    if (!name) throw new Error("Ingresa un nombre para el borrador.");
                    await post("/slices", { name, zona_id: Number($("#m-imp-zone", box).value), spec });
                    toast("Borrador importado.", "ok");
                    go("drafts");
                },
            });
        } catch (err) {
            toast(errorText(err), "err");
        } finally {
            e.target.value = "";
        }
    };
}

function liveNodes(topo) {
    return (topo.nodos || []).filter(n => n.estado_nodo !== "DELETED");
}

function ip(value) {
    return value ? String(value).replace(/\/32$/, "") : value;
}

function topologySvg(topo) {
    const nodes = liveNodes(topo);
    const specLinks = (topo.spec && topo.spec.links) || [];
    const rawLinks = specLinks.length
        ? specLinks.map(l => ({ name: l.name || "", endpoints: l.endpoints || [] }))
        : (topo.enlaces || []).map(e => ({ name: e.name || "", endpoints: (e.puertos || []).map(p => p.nodo_name) }));
    if (!nodes.length && !(topo.spec && topo.spec.vms && topo.spec.vms.length)) return `<div class="empty">Sin VMs.</div>`;
    const items = nodes.length ? nodes : topo.spec.vms.map(v => ({ name: v.name, estado_nodo: "DRAFT", imagen_nombre: v.image }));
    const publics = new Set(((topo.spec && topo.spec.vms) || []).filter(v => v.public).map(v => v.name));
    (topo.enlaces || []).forEach(e => (e.puertos || []).forEach(p => { if (p.public && p.nodo_name) publics.add(p.nodo_name); }));

    const w = 800, h = 380;
    const hasPublic = publics.size > 0;
    const cx = w / 2, cy = hasPublic ? h / 2 + 24 : h / 2;
    const rx = Math.min(270, w / 2 - 110);
    const ry = hasPublic ? 105 : 120;
    const pos = {};
    items.forEach((n, i) => {
        const a = (2 * Math.PI * i) / items.length - Math.PI / 2;
        pos[n.name] = items.length === 1 ? [cx, cy] : [cx + rx * Math.cos(a), cy + ry * Math.sin(a)];
    });

    const color = s => ({ RUNNING: "#3fb950", PENDING: "#d29922", FAILED: "#f85149", STOPPED: "#f0883e" }[s] || "#8b98a9");
    const defs = `<defs>
        <pattern id="topo-grid" width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#1e2633" stroke-width="1"/>
        </pattern>
        <radialGradient id="topo-glow" cx="50%" cy="50%" r="60%">
            <stop offset="0%" stop-color="#1a2740" stop-opacity="0.45"/>
            <stop offset="100%" stop-color="#0d1117" stop-opacity="0"/>
        </radialGradient>
        <filter id="node-shadow" x="-15%" y="-20%" width="130%" height="145%">
            <feDropShadow dx="0" dy="4" stdDeviation="5" flood-color="#000" flood-opacity="0.45"/>
        </filter>
    </defs>`;

    const bg = `<rect width="${w}" height="${h}" fill="#0d1117"/>
        <rect width="${w}" height="${h}" fill="url(#topo-grid)"/>
        <rect width="${w}" height="${h}" fill="url(#topo-glow)"/>`;

    let wanLayer = "";
    if (hasPublic) {
        const gx = w / 2, gy = 34;
        const wanLines = [...publics].filter(n => pos[n]).map(n => {
            const [nx, ny] = pos[n];
            return `<path d="M ${gx} ${gy + 16} Q ${(gx + nx) / 2} ${(gy + ny) / 2 - 18} ${nx} ${ny - 26}" fill="none" stroke="#a371f7" stroke-width="1.8" stroke-dasharray="5,4" opacity="0.8"/>`;
        }).join("");
        wanLayer = `${wanLines}
            <g filter="url(#node-shadow)">
                <rect x="${gx - 56}" y="${gy - 16}" width="112" height="32" rx="16" fill="#1b1830" stroke="#a371f7" stroke-width="1.5"/>
                <circle cx="${gx - 34}" cy="${gy}" r="5" fill="#a371f7"/>
                <text x="${gx + 8}" y="${gy + 4}" text-anchor="middle" fill="#e6edf3" font-size="11" font-weight="600">Internet</text>
            </g>`;
    }

    const linkParts = [];
    const showLinkLabels = rawLinks.length <= 6;
    rawLinks.forEach((l, idx) => {
        const eps = (l.endpoints || []).filter(e => pos[e]);
        if (eps.length < 2) return;
        if (eps.length > 2) {
            const bx = eps.reduce((s, e) => s + pos[e][0], 0) / eps.length;
            const by = eps.reduce((s, e) => s + pos[e][1], 0) / eps.length;
            eps.forEach(e => {
                const [ex, ey] = pos[e];
                linkParts.push(`<line x1="${bx}" y1="${by}" x2="${ex}" y2="${ey}" stroke="#4c8dff" stroke-width="2" opacity="0.75"/>`);
            });
            linkParts.push(`<g filter="url(#node-shadow)">
                <rect x="${bx - 38}" y="${by - 14}" width="76" height="28" rx="6" fill="#13223a" stroke="#4c8dff" stroke-width="1.5"/>
                <text x="${bx}" y="${by + 4}" text-anchor="middle" fill="#9cc3ff" font-size="10" font-weight="600">L2 Switch</text>
            </g>`);
            return;
        }
        const [x1, y1] = pos[eps[0]], [x2, y2] = pos[eps[1]];
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
        const dx = x2 - x1, dy = y2 - y1;
        const bend = items.length > 2 ? 14 : 0;
        const len = Math.hypot(dx, dy) || 1;
        const qx = mx - (dy / len) * bend, qy = my + (dx / len) * bend;
        linkParts.push(`<path d="M ${x1} ${y1} Q ${qx} ${qy} ${x2} ${y2}" fill="none" stroke="#4c8dff" stroke-width="2.2" opacity="0.78"/>`);
        if (showLinkLabels && l.name) {
            const lx = (x1 + 2 * qx + x2) / 4, ly = (y1 + 2 * qy + y2) / 4;
            const shortName = l.name.length > 14 ? l.name.slice(0, 13) + "…" : l.name;
            linkParts.push(`<rect x="${lx - 34}" y="${ly - 9}" width="68" height="17" rx="4" fill="#161b22" stroke="#2d3646" stroke-width="1"/>
                <text x="${lx}" y="${ly + 3}" text-anchor="middle" fill="#8b98a9" font-size="9">${esc(shortName)}</text>`);
        }
    });

    const vmIpMap = {};
    (topo.enlaces || []).forEach(e => (e.puertos || []).forEach(p => {
        if (p.nodo_name && p.ip && !vmIpMap[p.nodo_name]) vmIpMap[p.nodo_name] = ip(p.ip);
    }));

    const nodeCards = items.map(n => {
        const [x, y] = pos[n.name];
        const stColor = color(n.estado_nodo);
        const sub = S.rol === "admin"
            ? (ip(n.servidor_ip) || n.imagen_nombre || "")
            : (vmIpMap[n.name] || n.imagen_nombre || "");
        const shortSub = sub.length > 16 ? sub.slice(0, 15) + "…" : sub;
        const shortName = n.name.length > 13 ? n.name.slice(0, 12) + "…" : n.name;
        const isPub = publics.has(n.name);
        return `<g filter="url(#node-shadow)">
            <rect x="${x - 58}" y="${y - 26}" width="116" height="52" rx="10" fill="#161b22" stroke="${stColor}" stroke-width="2"/>
            <rect x="${x - 58}" y="${y - 26}" width="6" height="52" rx="3" fill="${stColor}"/>
            <rect x="${x - 44}" y="${y - 11}" width="16" height="12" rx="2" fill="none" stroke="#8b98a9" stroke-width="1.3"/>
            <line x1="${x - 41}" y1="${y - 5}" x2="${x - 31}" y2="${y - 5}" stroke="${stColor}" stroke-width="1.5"/>
            <text x="${x - 22}" y="${y - 2}" text-anchor="start" fill="#e6edf3" font-size="12" font-weight="600">${esc(shortName)}</text>
            <text x="${x - 22}" y="${y + 14}" text-anchor="start" fill="#8b98a9" font-size="10">${esc(shortSub)}</text>
            ${isPub ? `<rect x="${x + 14}" y="${y - 34}" width="44" height="15" rx="7" fill="#2a1e47" stroke="#a371f7" stroke-width="1"/>
                       <text x="${x + 36}" y="${y - 23}" text-anchor="middle" fill="#d2b4ff" font-size="8.5" font-weight="700">Pública</text>` : ""}
        </g>`;
    }).join("");

    return `<svg class="topology" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet">${defs}${bg}${wanLayer}${linkParts.join("")}${nodeCards}</svg>`;
}

async function viewSlice(main, sliceId) {
    const render = async (first) => {
        const owner = S.rol === "consumidor";
        const isAdmin = S.rol === "admin";
        const [summary, topo, reqs, flavors, servers, zones, allSlices] = await Promise.all([
            get(`/cruds/slices/${sliceId}`),
            get(`/cruds/slices/${sliceId}/topology`),
            get("/cruds/requests").catch(() => []),
            !owner ? cached("flavors", "/cruds/flavors").catch(() => []) : Promise.resolve([]),
            !owner ? get("/cruds/servers").catch(() => []) : Promise.resolve([]),
            !owner ? cached("zones", "/cruds/zones").catch(() => []) : Promise.resolve([]),
            !owner ? get("/cruds/slices").catch(() => []) : Promise.resolve([]),
        ]);
        if (S.view !== "slice") return;
        S.cache.currentSlice = { summary, topo };
        const hasPending = owner && reqs.some(r => r.slice_id === sliceId && r.estado === "PENDING");
        const pendingApproval = !owner ? reqs.find(r => r.slice_id === sliceId && r.estado === "PENDING") : null;
        const failedReq = !owner && summary.estado === "FAILED"
            ? reqs.find(r => r.slice_id === sliceId && r.motivo)
            : null;
        let reviewCardHtml = "";
        if (pendingApproval) {
            const specVms = (topo.spec && topo.spec.vms) || [];
            const flvMap = Object.fromEntries(flavors.map(f => [f.name, f]));
            const reqRes = specVms.reduce((a, v) => {
                const f = flvMap[v.flavor];
                if (f) { a.vcpu += f.vcpu; a.ram += f.vram_mb; a.disk += f.vdisk_mb; }
                return a;
            }, { vcpu: 0, ram: 0, disk: 0 });
            const pubCount = specVms.filter(v => v.public).length;
            const allPublic = specVms.length >= 2 && pubCount === specVms.length;
            const zInfo = summarizeZones(servers, zones).find(z => z.id === summary.zona_id);
            const userSlices = allSlices.filter(s => s.usuario_id === summary.usuario_id && ["RUNNING", "UPDATING"].includes(s.estado)).length;
            const userPending = reqs.filter(r => r.usuario_codigo === pendingApproval.usuario_codigo && r.estado === "PENDING").length;
            const fitsZone = !zInfo || (reqRes.vcpu <= zInfo.cpuFree && reqRes.ram <= zInfo.ramFree);
            reviewCardHtml = `<div class="card" style="border-color:var(--primary)">
                <div class="card-head">
                    <div class="actions" style="align-items:center">
                        <h3>Criterios de revisión operativa</h3>
                        <span class="badge b-yellow">Solicitud PENDING</span>
                        <span class="badge b-blue">${esc(pendingApproval.usuario_codigo || "Consumidor")}</span>
                    </div>
                    <div class="actions">
                        <button class="btn small success" data-approve="${pendingApproval.deployment_id}">Aprobar</button>
                        <button class="btn small danger" data-reject="${pendingApproval.deployment_id}">Rechazar</button>
                    </div>
                </div>
                <div class="grid cols-4">
                    <div class="stat"><div class="muted">Recursos solicitados</div><div class="value" style="font-size:18px">${reqRes.vcpu} vCPU · ${fmtMb(reqRes.ram)}</div><div class="sub">${fmtMb(reqRes.disk)} disco · ${zInfo ? `<span class="badge ${zInfo.ramPct > 80 ? "b-red" : "b-green"}">Zona RAM ${zInfo.ramPct.toFixed(0)}%</span>` : ""}</div></div>
                    <div class="stat"><div class="muted">Exposición pública</div><div class="value" style="font-size:18px">${pubCount} de ${specVms.length} VMs</div><div class="sub">${allPublic ? `<span class="badge b-yellow">Todas piden IP pública</span>` : pubCount === 0 ? `<span class="badge b-blue">Solo red privada</span>` : `<span class="badge b-green">Exposición acotada</span>`}</div></div>
                    <div class="stat"><div class="muted">Estado de zona</div><div class="value" style="font-size:18px">${esc(summary.zona_nombre || "—")}</div><div class="sub">${zInfo ? badge(zInfo.estado) : ""} ${fitsZone ? `<span class="badge b-green">Capacidad OK</span>` : `<span class="badge b-red">Zona ajustada</span>`}</div></div>
                    <div class="stat"><div class="muted">Actividad del usuario</div><div class="value" style="font-size:18px">${userSlices} activos</div><div class="sub">${userPending} solicitud(es) en espera</div></div>
                </div>
            </div>`;
        }
        const isDraft = summary.estado === "DRAFT" && !summary.version_activa_numero;
        const canEditDraft = owner && isDraft && !hasPending;
        const canUpdate = owner && summary.estado === "RUNNING" && summary.version_activa_numero;
        const canDestroy = owner && !hasPending && ["DRAFT", "RUNNING", "STOPPED", "FAILED"].includes(summary.estado);
        const nodes = liveNodes(topo);
        const links = topo.enlaces || [];
        const ipsByNode = {};
        links.forEach(l => (l.puertos || []).forEach(p => {
            if (!p.nodo_name || !p.ip) return;
            ipsByNode[p.nodo_name] = ipsByNode[p.nodo_name] || [];
            ipsByNode[p.nodo_name].push(p.public ? `${ip(p.ip)} (Pública)` : ip(p.ip));
        }));
        const out = first ? "" : ($("#slice-out") ? $("#slice-out").innerHTML : "");
        const headBadge = isDraft && hasPending ? badge("PENDING") : badge(summary.estado);
        main.innerHTML = `
            <div class="page-head">
                <div><h2>${esc(summary.nombre)} ${headBadge}</h2>
                    <p class="muted">${isAdmin ? `Slice #${summary.id} · ` : ""}${esc(summary.zona_nombre || "")} · versión ${topo.numero_version ? `v${topo.numero_version}` : "—"}</p></div>
                <div class="actions">
                    <button class="btn" id="back">← Volver</button>
                    ${canEditDraft ? `<button class="btn" id="a-edit">Editar borrador</button>
                        <button class="btn" id="a-validate">Validar</button>
                        <button class="btn primary" id="a-deploy">${S.nivel === "basico" ? "Enviar a aprobación" : "Desplegar"}</button>` : ""}
                    ${canUpdate ? `<button class="btn primary" id="a-update">Modificar</button>` : ""}
                    ${canDestroy ? `<button class="btn danger" id="a-destroy">${isDraft ? "Borrar borrador" : "Destruir"}</button>` : ""}
                </div>
            </div>
            ${isDraft && hasPending ? `<div class="card" style="border-color:var(--yellow)"><p><strong>En espera de aprobación:</strong> esta solicitud fue enviada al operador y está en estado ${badge("PENDING")}. No se puede editar ni borrar hasta que sea atendida.</p></div>` : ""}
            ${reviewCardHtml}
            ${failedReq ? `<div class="card" style="border-color:var(--red)"><p><strong>Motivo del fallo:</strong> ${esc(failedReq.motivo)}</p></div>` : ""}
            <div class="grid cols-2">
                <div class="card"><h3>Datos</h3><dl class="kv">
                    <dt>Estado</dt><dd>${headBadge}</dd>
                    <dt>Zona</dt><dd>${esc(summary.zona_nombre || summary.zona_id || "—")}</dd>
                    <dt>Versión activa</dt><dd>${summary.version_activa_numero ? `v${summary.version_activa_numero}` : (summary.estado === "UPDATING" ? "En proceso" : "—")}</dd>
                    ${isAdmin ? `<dt>VLAN S-tag</dt><dd>${esc(summary.vlan_s ?? "—")}</dd>` : ""}
                    <dt>Creado</dt><dd>${fmtDate(summary.fecha_creacion)}</dd>
                    <dt>Modificado</dt><dd>${fmtDate(summary.fecha_modificacion)}</dd>
                    <dt>VMs / enlaces</dt><dd>${nodes.length || (topo.spec?.vms || []).length} / ${links.length || (topo.spec?.links || []).length}</dd>
                </dl></div>
                <div class="card"><h3>Leyenda</h3><dl class="kv">
                    <dt>${badge("RUNNING")}</dt><dd>VM en ejecución</dd>
                    <dt>${badge("PENDING")}</dt><dd>VM creándose</dd>
                    <dt>${badge("FAILED")}</dt><dd>VM con error</dd>
                    <dt><span class="badge b-purple">●</span></dt><dd>VM con acceso público</dd>
                    <dt><span class="badge b-blue">—</span></dt><dd>Enlace privado</dd>
                </dl></div>
            </div>
            <div class="card"><h3>Topología</h3>${topologySvg(topo)}</div>
            <div class="card"><h3>Máquinas virtuales</h3>${nodes.length ? `<div class="table-wrap"><table><thead><tr>
                <th>Nombre</th><th>Estado</th><th>Flavor</th><th>Recursos</th><th>Imagen</th><th>IP(s)</th>${isAdmin ? "<th>Servidor</th>" : ""}<th>VNC / Consola</th>
            </tr></thead><tbody>${nodes.map(n => `<tr>
                <td><strong>${esc(n.name)}</strong></td><td>${badge(n.estado_nodo)}</td><td>${esc(n.flavor_name || "—")}</td>
                <td>${n.vcpu ?? "?"} vCPU · ${fmtMb(n.vram_mb)} · ${fmtMb(n.vdisk_mb)}</td>
                <td>${esc(n.imagen_nombre || "—")}</td>
                <td>${(ipsByNode[n.name] || []).map(esc).join("<br>") || "—"}</td>
                ${isAdmin ? `<td>${esc(ip(n.servidor_ip) || n.servidor_id || "—")}</td>` : ""}
                <td>${n.estado_nodo === "RUNNING" ? `<div class="actions" style="align-items:center;gap:6px"><span>${n.puerto_vnc != null ? `:${esc(n.puerto_vnc)}` : "—"}</span><button class="btn small" data-console-node="${esc(n.id)}">Consola</button></div>` : esc(n.puerto_vnc ?? "—")}</td>
            </tr>`).join("")}</tbody></table></div>${nodes.some(n => n.estado_nodo === "RUNNING") ? `<p class="muted" style="margin-top:8px">Haz clic en <strong>Consola</strong> en cualquier VM en ejecución para obtener su túnel VNC, acceso y credenciales.</p>` : ""}` : specVmsTable(topo.spec)}</div>
            <div class="card"><h3>Enlaces</h3>${links.length ? `<div class="table-wrap"><table><thead><tr>
                <th>Enlace</th><th>Puertos</th>
            </tr></thead><tbody>${links.map(l => `<tr><td><strong>${esc(l.name)}</strong></td><td>${(l.puertos || []).map(p =>
                `<div>${esc(p.nodo_name || p.nodo_id)} ${p.public ? badge("PUBLIC") : ""} <span class="muted">${esc(ip(p.ip) || "")}${isAdmin ? ` ${esc(p.mac || "")} ${p.vlan_tag != null ? `VLAN ${esc(p.vlan_tag)}` : ""}` : ""}</span></div>`).join("")}</td></tr>`).join("")}
            </tbody></table></div>` : specLinksTable(topo.spec)}</div>
            <div class="card ${out ? "" : "hidden"}" id="slice-out-card"><div class="card-head"><h3>Resultado</h3><button class="btn small" id="close-out">Cerrar</button></div><div id="slice-out">${out}</div></div>`;
        $("#back").onclick = () => go(S.cache.sliceBack || (isDraft ? "drafts" : "slices"));
        $$("[data-console-node]", main).forEach(b => b.onclick = () => {
            const node = nodes.find(x => String(x.id) === String(b.dataset.consoleNode));
            if (!node) return;
            const gw = node.gateway_ip || "10.20.11.250";
            const imgLow = (node.imagen_nombre || "").toLowerCase();
            const credsRow = !node.cloud_init && imgLow.includes("cirros")
                ? `<dt>Credenciales</dt><dd>Usuario: <code>cirros</code> · Contraseña: <code>gocubsgo</code></dd>`
                : "";
            const nodeIps = (ipsByNode[node.name] || []).map(esc).join(", ") || "—";
            let body = `<dl class="kv" style="margin-bottom:12px">
                <dt>VM / Slice</dt><dd><strong>${esc(node.name)}</strong> · ${esc(summary.nombre)}</dd>
                <dt>Cluster / Zona</dt><dd>${esc(node.cluster_nombre || "—")} · ${esc(summary.zona_nombre || "—")}</dd>
                <dt>IP(s)</dt><dd>${nodeIps}</dd>
                ${credsRow}
            </dl>`;
            const isOpenStack = (node.cluster_nombre || "").toLowerCase() === "openstack";
            if (isOpenStack) {
                const sshCmd = `ssh -NL 56080:127.0.0.1:6080 ubuntu@${gw} -p 5821`;
                body += `<div class="card" style="margin-bottom:0">
                    <p style="margin-bottom:6px"><strong>1. Abre el túnel SSH hacia noVNC (puerto 6080):</strong></p>
                    <pre id="console-cmd" style="margin-bottom:8px;white-space:pre-wrap;word-break:break-all">${esc(sshCmd)}</pre>
                    <div class="actions" style="margin-bottom:10px"><button class="btn small" type="button" id="copy-console-cmd">Copiar comando</button></div>
                    <p style="margin-bottom:4px"><strong>2. Consola noVNC (token desde Nova):</strong></p>
                    <div id="os-novnc-box"><p class="muted">Obteniendo URL y token desde Nova...</p></div>
                </div>`;
            } else {
                const disp = Number(node.puerto_vnc);
                const hasVnc = !isNaN(disp) && disp > 0;
                const hostVnc = hasVnc ? 5900 + disp : 5901;
                const localPort = hasVnc ? 30000 + disp : 30001;
                const sshPort = node.ssh_port || 5811;
                const sshCmd = `ssh -NL ${localPort}:127.0.0.1:${hostVnc} ubuntu@${gw} -p ${sshPort}`;
                body += `<div class="card" style="margin-bottom:0">
                    <p style="margin-bottom:6px"><strong>1. Abre el túnel SSH desde tu PC:</strong></p>
                    <pre id="console-cmd" style="margin-bottom:8px;white-space:pre-wrap;word-break:break-all">${esc(sshCmd)}</pre>
                    <div class="actions" style="margin-bottom:10px"><button class="btn small" type="button" id="copy-console-cmd">Copiar comando</button></div>
                    <p class="muted"><strong>2. Conecta tu cliente VNC</strong> (RealVNC / TigerVNC) a <code>127.0.0.1:${localPort}</code></p>
                </div>`;
            }
            modal({ title: `Consola virtual · ${node.name}`, body, okText: "Cerrar", onOk: () => true });
            if ($("#copy-console-cmd")) $("#copy-console-cmd").onclick = () => copy($("#console-cmd").textContent, "Comando SSH copiado");
            if (isOpenStack) {
                const loadNoVnc = async () => {
                    const box = $("#os-novnc-box");
                    if (!box) return;
                    box.innerHTML = `<p class="muted">Obteniendo URL y token desde Nova...</p>`;
                    try {
                        const res = await api("GET", `/slices/${sliceId}/nodes/${encodeURIComponent(node.id)}/console`);
                        const cur = $("#os-novnc-box");
                        if (!cur) return;
                        const novncUrl = res?.url || "";
                        const tokenNote = res?.token ? ` (token: <code>${esc(res.token)}</code>)` : "";
                        cur.innerHTML = `
                            <pre id="console-novnc-url" style="margin-bottom:8px;white-space:pre-wrap;word-break:break-all">${esc(novncUrl)}</pre>
                            <div class="actions" style="margin-bottom:8px;flex-wrap:wrap">
                                <button class="btn small" type="button" id="copy-novnc-url">Copiar URL</button>
                                <a class="btn small primary" href="${esc(novncUrl)}" target="_blank" rel="noopener">Abrir consola noVNC ↗</a>
                                <button class="btn small ghost" type="button" id="refresh-novnc">Renovar token</button>
                            </div>
                            <p class="muted" style="font-size:12px">Abre primero el túnel SSH del paso 1 y luego entra al enlace de arriba${tokenNote}.</p>`;
                        $("#copy-novnc-url").onclick = () => copy(novncUrl, "URL noVNC copiada");
                        $("#refresh-novnc").onclick = loadNoVnc;
                    } catch (err) {
                        const cur = $("#os-novnc-box");
                        if (!cur) return;
                        cur.innerHTML = `<p style="color:var(--red);margin-bottom:6px">${esc(errorText(err))}</p><button class="btn small" type="button" id="refresh-novnc">Reintentar</button>`;
                        $("#refresh-novnc").onclick = loadNoVnc;
                    }
                };
                loadNoVnc();
            }
        });
        if (pendingApproval) bindApprovalActions(main, () => go(S.cache.sliceBack || "approvals"));
        $("#close-out").onclick = () => $("#slice-out-card").classList.add("hidden");
        const n = topo.numero_version;
        const showOut = html => { $("#slice-out").innerHTML = html; $("#slice-out-card").classList.remove("hidden"); };
        if ($("#a-edit")) $("#a-edit").onclick = () => go("edit", { mode: "draft", sliceId, version: n, spec: topo.spec, zonaId: summary.zona_id, name: summary.nombre });
        if ($("#a-validate")) $("#a-validate").onclick = async () => {
            try { showOut(validationHtml(await post(`/slices/${sliceId}/versions/${n}/validate`))); } catch (err) { toast(errorText(err), "err"); }
        };
        if ($("#a-plan")) $("#a-plan").onclick = async () => {
            try { showOut(planHtml(await post(`/slices/${sliceId}/versions/${n}/plan`))); } catch (err) { toast(errorText(err), "err"); }
        };
        if ($("#a-deploy")) $("#a-deploy").onclick = () => confirmModal(
            S.nivel === "basico" ? "Enviar a aprobación" : "Desplegar slice",
            `Se enviará la versión v${n} de "${summary.nombre}".`,
            S.nivel === "basico" ? "Enviar" : "Desplegar",
            "primary",
            async () => {
                const d = await post(`/slices/${sliceId}/versions/${n}/deploy`);
                showOut(deploymentHtml(d));
                toast(d.approval_status === "PENDING" ? "Despliegue enviado: espera aprobación del operador." : "Despliegue iniciado.", "ok");
                render(false);
            },
        );
        if ($("#a-update")) $("#a-update").onclick = () => go("edit", { mode: "update", sliceId, version: summary.version_activa_numero, spec: topo.spec, zonaId: summary.zona_id, name: summary.nombre });
        if ($("#a-destroy")) $("#a-destroy").onclick = () => isDraft
            ? confirmModal("Borrar borrador", `¿Eliminar el borrador v${n} de "${summary.nombre}"?`, "Borrar", "danger", async () => {
                await api("DELETE", `/slices/${sliceId}/versions/${n}`);
                toast("Borrador eliminado.", "ok");
                go("drafts");
            })
            : confirmModal("Destruir slice", `Se eliminarán todas las VMs y redes de "${summary.nombre}". No se puede deshacer.`, "Destruir", "danger", async () => {
                const d = await post(`/slices/${sliceId}/destroy`);
                showOut(deploymentHtml(d));
            toast("Destrucción iniciada.", "ok");
            render(false);
        });
    };
    await render(true);
    startPolling(() => render(false).catch(() => {}));
}

function specVmsTable(spec) {
    const vms = (spec && spec.vms) || [];
    if (!vms.length) return `<div class="empty">Sin VMs.</div>`;
    return `<div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Flavor</th><th>Imagen</th><th>Pública</th></tr></thead><tbody>
        ${vms.map(v => `<tr><td><strong>${esc(v.name)}</strong></td><td>${esc(v.flavor)}</td><td>${esc(v.image)}</td><td>${v.public ? "Sí" : "No"}</td></tr>`).join("")}
    </tbody></table></div>`;
}

function specLinksTable(spec) {
    const links = (spec && spec.links) || [];
    if (!links.length) return `<div class="empty">Sin enlaces.</div>`;
    return `<div class="table-wrap"><table><thead><tr><th>Enlace</th><th>Extremos</th></tr></thead><tbody>
        ${links.map(l => `<tr><td><strong>${esc(l.name)}</strong></td><td>${(l.endpoints || []).map(esc).join(" ↔ ")}</td></tr>`).join("")}
    </tbody></table></div>`;
}

function deltaText(d) {
    return d ? `${d.vcpu} vCPU · ${fmtMb(d.ram_mb)} RAM · ${fmtMb(d.disk_mb)} disco` : "—";
}

function validationHtml(v) {
    return `<dl class="kv">
        <dt>Válido</dt><dd>${v.valid ? badge("APPROVED") : badge("REJECTED")}</dd>
        <dt>Capas</dt><dd>${(v.layers || []).map(esc).join(", ") || "—"}</dd>
        <dt>Recursos</dt><dd>${deltaText(v.resource_delta)}</dd>
        <dt>Requiere aprobación</dt><dd>${v.requires_approval ? "Sí" : "No"}</dd>
    </dl>`;
}

function planHtml(p) {
    const s = p.summary || {};
    return `<dl class="kv" style="margin-bottom:12px">
        <dt>Disrupción máxima</dt><dd>${esc(s.disruption_max || "—")}</dd>
        <dt>Destructivo</dt><dd>${s.destructive ? "Sí" : "No"}</dd>
        <dt>Recursos</dt><dd>${deltaText(s.resource_delta)}</dd>
        <dt>Requiere aprobación</dt><dd>${p.requires_approval ? "Sí" : "No"}</dd>
    </dl>
    ${(p.intents || []).length ? `<div class="table-wrap"><table><thead><tr><th>Acción</th><th>Tipo</th><th>Estrategia</th><th>Disrupción</th><th>Cambios</th></tr></thead><tbody>
        ${p.intents.map(i => `<tr><td>${badge(i.kind)}</td><td>${esc(i.target && i.target.table)}</td><td>${esc(i.strategy || "—")}</td><td>${esc(i.disruption || "—")}</td>
        <td>${(i.changes || []).map(c => `<div class="muted">${esc(c.field)}: ${esc(JSON.stringify(c.before))} → ${esc(JSON.stringify(c.after))}</div>`).join("")}</td></tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">Sin cambios.</div>`}`;
}

function deploymentHtml(d) {
    const owner = S.rol === "consumidor";
    return `<dl class="kv">
        ${owner ? "" : `<dt>Deployment</dt><dd>#${esc(d.deployment_id)}</dd>`}
        <dt>Estado</dt><dd>${badge(d.state)}</dd>
        <dt>Aprobación</dt><dd>${badge(d.approval_status)}</dd>
        ${d.rejection_reason && !(owner && d.state === "FAILED") ? `<dt>Motivo</dt><dd>${esc(d.rejection_reason)}</dd>` : ""}
    </dl>`;
}

function buildTopologyPreset(type, count, defaultFlavor, defaultImage) {
    const minN = type === "anillo" ? 3 : 2;
    const maxN = type === "malla" ? 8 : 12;
    const n = Math.max(minN, Math.min(maxN, Number(count) || minN));
    const vms = Array.from({ length: n }, (_, idx) => ({
        name: `vm${idx + 1}`,
        flavor: defaultFlavor,
        image: defaultImage,
        public: idx === 0,
    }));
    const links = [];
    if (type === "lineal") {
        for (let i = 1; i < n; i++) links.push({ name: `l-vm${i}-vm${i + 1}`, endpoints: [`vm${i}`, `vm${i + 1}`] });
    } else if (type === "anillo") {
        for (let i = 1; i <= n; i++) {
            const next = i === n ? 1 : i + 1;
            links.push({ name: `l-vm${i}-vm${next}`, endpoints: [`vm${i}`, `vm${next}`] });
        }
    } else if (type === "malla") {
        for (let i = 1; i <= n; i++) {
            for (let j = i + 1; j <= n; j++) links.push({ name: `l-vm${i}-vm${j}`, endpoints: [`vm${i}`, `vm${j}`] });
        }
    } else if (type === "arbol") {
        for (let i = 1; i < n; i++) {
            const p = Math.floor((i - 1) / 2) + 1;
            links.push({ name: `l-vm${p}-vm${i + 1}`, endpoints: [`vm${p}`, `vm${i + 1}`] });
        }
    } else if (type === "bus") {
        links.push({ name: "lan-bus", endpoints: vms.map(v => v.name) });
    }
    return { vms, links };
}

async function viewEditor(main, ctx) {
    if (S.rol !== "consumidor") return go("home");
    const mode = (ctx && ctx.mode) || "create";
    const [zones, flavors, images, quota] = await Promise.all([
        cached("zones", "/cruds/zones"),
        cached("flavors", "/cruds/flavors"),
        cached("images", "/cruds/images"),
        get("/cruds/quota/me").catch(() => null),
    ]);
    const spec = JSON.parse(JSON.stringify((ctx && ctx.spec) || { schema_version: 1, vms: [], links: [] }));
    spec.vms = spec.vms || [];
    spec.links = spec.links || [];
    if (!spec.vms.length) spec.vms.push({ name: "vm1", flavor: (flavors[0] || {}).name || "", image: "", public: false });
    const titles = { create: "Nuevo slice", draft: "Editar borrador", update: "Modificar slice en ejecución" };
    const zoneId = () => Number((ctx && ctx.zonaId) || ($("#f-zone") && $("#f-zone").value) || (zones[0] || {}).id);
    const clusterOf = id => (zones.find(z => z.id === id) || {}).cluster_id;
    const imagesFor = () => images.filter(i => i.cluster_compatible == null || i.cluster_compatible === clusterOf(zoneId()));

    const modeBadge = mode === "update"
        ? `<span class="badge b-blue">Actualización</span>`
        : mode === "draft"
            ? `<span class="badge b-yellow">Borrador</span>`
            : `<span class="badge b-purple">Nuevo diseño</span>`;

    main.innerHTML = `
        <div class="page-head"><div><h2>${titles[mode]} ${modeBadge}</h2>
            <p class="muted">${mode === "create" ? "Diseña tu borrador de slice; puedes guardarlo o enviarlo a despliegue." : `${esc(ctx.name)} · ${mode === "update" ? `nueva versión a partir de v${ctx.version}` : `versión v${ctx.version}`}`}</p></div>
            <div class="actions"><button class="btn" id="back">Cancelar</button></div></div>
        <div class="editor-split">
            <div class="editor-main">
                ${mode !== "update" ? `<div class="card">
                    ${mode === "create" ? `<div class="grid form-3">
                        <label>Nombre del slice<input id="f-name" placeholder="mi-slice" maxlength="200"></label>
                        <label>Zona<select id="f-zone">${zones.filter(z => z.estado === "ACTIVE").map(z => `<option value="${z.id}">${esc(z.nombre)}${z.cluster_id === 2 ? " (OpenStack)" : z.cluster_id === 1 ? " (Linux)" : ""}</option>`).join("")}</select></label>
                        <label>Plantilla rápida<div class="actions" style="margin-top:6px;flex-wrap:nowrap">
                            <select id="f-preset"><option value="custom">Personalizado</option><option value="lineal">Lineal</option><option value="anillo">Anillo</option><option value="malla">Malla</option><option value="arbol">Árbol</option><option value="bus">Bus</option></select>
                            <input id="f-preset-n" type="number" min="2" max="12" value="3" style="width:72px" title="Cantidad de VMs">
                            <button class="btn small" type="button" id="apply-preset">Aplicar</button>
                        </div></label>
                    </div>` : `<div class="grid form-2">
                        <label>Plantilla rápida<div class="actions" style="margin-top:6px;flex-wrap:nowrap">
                            <select id="f-preset"><option value="custom">Personalizado</option><option value="lineal">Lineal</option><option value="anillo">Anillo</option><option value="malla">Malla</option><option value="arbol">Árbol</option><option value="bus">Bus</option></select>
                            <input id="f-preset-n" type="number" min="2" max="12" value="3" style="width:72px" title="Cantidad de VMs">
                            <button class="btn small" type="button" id="apply-preset">Aplicar</button>
                        </div></label>
                        <div>
                            <div class="muted" style="font-size:12px;margin-bottom:6px">Al aplicar plantilla</div>
                            <div class="actions" style="align-items:center">
                                <label class="check"><input type="checkbox" id="f-preset-append" checked> Agregar sin borrar actuales</label>
                                <select id="f-preset-anchor" style="width:auto" title="Conectar nueva topología a una VM existente"><option value="">Sin enlazar</option></select>
                            </div>
                        </div>
                    </div>`}
                    ${mode === "create" ? `<div class="actions" style="margin-top:10px;align-items:center">
                        <label class="check"><input type="checkbox" id="f-preset-append"> Combinar con VMs actuales</label>
                        <select id="f-preset-anchor" style="width:auto" title="Conectar nueva topología a una VM existente"><option value="">Sin enlazar</option></select>
                    </div>` : ""}
                </div>` : ""}
                <div class="tabs"><button class="tab active" data-t="form">Formulario</button><button class="tab" data-t="json">JSON</button></div>
                <div id="pane-form">
                    <div class="card">
                        <div class="card-head">
                            <div class="actions" style="align-items:center"><h3>Máquinas virtuales</h3><span class="badge b-blue" id="vms-count">${spec.vms.length} VM(s)</span></div>
                            <div class="actions">
                                <select id="all-flavor" style="width:auto"></select>
                                <select id="all-image" style="width:auto"></select>
                                <button class="btn small" type="button" id="apply-all">Aplicar a todas</button>
                                <button class="btn small primary" type="button" id="add-vm">+ VM</button>
                            </div>
                        </div>
                        <div class="row-editor" id="vms"></div>
                    </div>
                    <div class="card">
                        <div class="card-head">
                            <div class="actions" style="align-items:center"><h3>Enlaces</h3><span class="badge b-purple" id="links-count">${spec.links.length} enlace(s)</span></div>
                            <button class="btn small" type="button" id="add-link">+ Enlace</button>
                        </div>
                        <div class="row-editor" id="links"></div>
                    </div>
                </div>
                <div id="pane-json" class="card hidden"><textarea id="f-json"></textarea><p class="muted">Formato: schema_version, vms[name, flavor, image, public], links[name, endpoints].</p></div>
                <div class="actions" style="justify-content:flex-end">
                    ${mode === "draft" ? `<button class="btn danger" id="del-draft">Borrar borrador</button>` : ""}
                    ${mode !== "update" ? `<button class="btn" id="save-draft">Guardar borrador</button>` : ""}
                    <button class="btn primary" id="save">${mode === "update" ? "Aplicar cambios" : S.nivel === "basico" ? "Enviar a aprobación" : "Guardar y desplegar"}</button>
                </div>
            </div>
            <div class="editor-side">
                <div class="card"><h3>Topología en tiempo real</h3><div id="preview"></div></div>
                <div class="card">
                    <div class="card-head"><h3>Borrador en tiempo real</h3><span class="muted" id="quota-status"></span></div>
                    <div id="quota-preview" style="margin-bottom:12px"></div>
                    <pre class="out" id="live-json" style="max-height:240px"></pre>
                </div>
            </div>
        </div>`;

    const options = (list, value, key, label) => list.map(x => `<option value="${esc(x[key])}" ${x[key] === value ? "selected" : ""}>${esc(label(x))}</option>`).join("");
    const currentPayload = () => {
        const cleanSpec = {
            schema_version: 1,
            vms: (spec.vms || []).map(v => ({ name: v.name, flavor: v.flavor, image: v.image, public: !!v.public })),
            links: (spec.links || []).map(l => ({ name: l.name, endpoints: l.endpoints })),
        };
        if (mode === "create") {
            return {
                name: ($("#f-name") && $("#f-name").value.trim()) || "mi-slice",
                zona_id: zoneId(),
                spec: cleanSpec,
            };
        }
        return cleanSpec;
    };
    let quotaExceeded = false;
    const updateLive = () => {
        $("#preview").innerHTML = topologySvg({ spec, nodos: [] });
        $("#live-json").textContent = JSON.stringify(currentPayload(), null, 2);
        const flavorMap = Object.fromEntries(flavors.map(f => [f.name, f]));
        const req = spec.vms.reduce((acc, v) => {
            const f = flavorMap[v.flavor];
            if (f) { acc.vcpu += f.vcpu; acc.ram_mb += f.vram_mb; acc.disk_mb += f.vdisk_mb; }
            return acc;
        }, { vcpu: 0, ram_mb: 0, disk_mb: 0 });
        quotaExceeded = false;
        if (quota && quota.cuotas) {
            const byRes = Object.fromEntries(quota.cuotas.map(c => [c.recurso, c]));
            const items = [["vcpu", "vCPU", x => x], ["ram_mb", "RAM", fmtMb], ["disk_mb", "Disco", fmtMb]];
            $("#quota-preview").innerHTML = `<div class="grid cols-4" style="gap:8px">${items.map(([k, lbl, fmt]) => {
                const avail = Number((byRes[k] || {}).disponible ?? 0);
                const used = req[k];
                const pct = avail > 0 ? (used / avail) * 100 : (used > 0 ? 100 : 0);
                if (used > avail) quotaExceeded = true;
                return `<div><div class="muted">${lbl}: <strong>${fmt(used)}</strong> / ${fmt(avail)} disp.</div>${bar(pct)}</div>`;
            }).join("")}</div>`;
            $("#quota-status").innerHTML = quotaExceeded ? `<span class="badge b-red">Excede cuota</span>` : `<span class="badge b-green">Dentro de cuota</span>`;
        } else {
            $("#quota-preview").innerHTML = `<p class="muted">Resumen: ${req.vcpu} vCPU · ${fmtMb(req.ram_mb)} RAM · ${fmtMb(req.disk_mb)} Disco</p>`;
        }
    };
    const draw = () => {
        const imgs = imagesFor();
        $("#vms-count").textContent = `${spec.vms.length} VM(s)`;
        $("#links-count").textContent = `${spec.links.length} enlace(s)`;
        const selF = $("#all-flavor").value || (flavors[0] || {}).name || "";
        const selI = $("#all-image").value || (imgs[0] || {}).nombre || "";
        $("#all-flavor").innerHTML = options(flavors, selF, "name", f => `${f.name} · ${f.vcpu}c ${f.vram_mb}MB`);
        $("#all-image").innerHTML = `<option value="">Imagen...</option>${options(imgs, selI, "nombre", m => m.nombre)}`;
        $("#vms").innerHTML = spec.vms.map((v, i) => `<div class="row">
            <input data-i="${i}" data-k="name" value="${esc(v.name)}" placeholder="nombre">
            <select data-i="${i}" data-k="flavor">${options(flavors, v.flavor, "name", f => `${f.name} · ${f.vcpu}c ${f.vram_mb}MB ${f.vdisk_mb}MB`)}</select>
            <select data-i="${i}" data-k="image"><option value="">Imagen...</option>${options(imgs, v.image, "nombre", m => m.nombre)}</select>
            <label class="check"><input type="checkbox" data-i="${i}" data-k="public" ${v.public ? "checked" : ""}> Pública</label>
            <button class="btn small danger" data-del-vm="${i}">✕</button>
        </div>`).join("") || `<div class="empty">Agrega al menos una VM.</div>`;
        const names = spec.vms.map(v => v.name).filter(Boolean);
        if ($("#f-preset-anchor")) {
            const curAnchor = $("#f-preset-anchor").value;
            $("#f-preset-anchor").innerHTML = `<option value="">Sin enlazar</option>${names.map(n => `<option value="${esc(n)}" ${curAnchor === n ? "selected" : ""}>Conectar a ${esc(n)}</option>`).join("")}`;
        }
        $("#links").innerHTML = spec.links.map((l, i) => l.endpoints.length > 2
            ? `<div class="row link">
                <input data-l="${i}" data-k="name" value="${esc(l.name)}" placeholder="nombre">
                <span class="badge b-blue">Bus (${l.endpoints.length} VMs)</span>
                <div class="actions">${names.map(n => `<label class="check"><input type="checkbox" data-bus-l="${i}" data-bus-vm="${esc(n)}" ${l.endpoints.includes(n) ? "checked" : ""}> ${esc(n)}</label>`).join("")}</div>
                <button class="btn small danger" data-del-link="${i}">✕</button>
            </div>`
            : `<div class="row link">
                <input data-l="${i}" data-k="name" value="${esc(l.name)}" placeholder="nombre">
                <select data-l="${i}" data-k="a">${names.map(n => `<option ${l.endpoints[0] === n ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>
                <select data-l="${i}" data-k="b">${names.map(n => `<option ${l.endpoints[1] === n ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>
                <button class="btn small danger" data-del-link="${i}">✕</button>
            </div>`).join("") || `<div class="empty">Sin enlaces.</div>`;
        updateLive();
        $$("[data-bus-l]").forEach(chk => chk.onchange = () => {
            const l = spec.links[chk.dataset.busL];
            const vmName = chk.dataset.busVm;
            if (chk.checked) {
                if (!l.endpoints.includes(vmName)) l.endpoints.push(vmName);
            } else {
                if (l.endpoints.length <= 2) { chk.checked = true; return toast("Un enlace necesita al menos 2 VMs.", "err"); }
                l.endpoints = l.endpoints.filter(e => e !== vmName);
            }
            draw();
        });
        $$("#vms [data-k]").forEach(el => el.onchange = el.oninput = ev => {
            const v = spec.vms[el.dataset.i];
            const old = v.name;
            v[el.dataset.k] = el.type === "checkbox" ? el.checked : el.value.trim();
            if (el.dataset.k === "name") {
                spec.links.forEach(l => l.endpoints = l.endpoints.map(e => e === old ? v.name : e));
                if (ev.type === "change") draw();
            }
            updateLive();
        });
        $$("#links [data-k]").forEach(el => el.onchange = el.oninput = () => {
            const l = spec.links[el.dataset.l];
            if (el.dataset.k === "name") l.name = el.value.trim();
            if (el.dataset.k === "a") l.endpoints[0] = el.value;
            if (el.dataset.k === "b") l.endpoints[1] = el.value;
            updateLive();
        });
        $$("[data-del-vm]").forEach(b => b.onclick = () => {
            const name = spec.vms[b.dataset.delVm].name;
            spec.vms.splice(b.dataset.delVm, 1);
            spec.links = spec.links.filter(l => !l.endpoints.includes(name));
            draw();
        });
        $$("[data-del-link]").forEach(b => b.onclick = () => { spec.links.splice(b.dataset.delLink, 1); draw(); });
    };
    draw();

    $("#back").onclick = () => ctx && ctx.sliceId ? go("slice", ctx.sliceId) : go("slices");
    if ($("#f-name")) $("#f-name").oninput = updateLive;
    if ($("#f-zone")) $("#f-zone").onchange = () => {
        const valid = new Set(imagesFor().map(i => i.nombre));
        spec.vms.forEach(v => { if (!valid.has(v.image)) v.image = ""; });
        draw();
    };
    if ($("#apply-preset")) $("#apply-preset").onclick = () => {
        const type = $("#f-preset").value;
        if (type === "custom") return;
        const imgs = imagesFor();
        const preset = buildTopologyPreset(type, $("#f-preset-n").value, (flavors[0] || {}).name || "", (imgs[0] || {}).nombre || "");
        const appendMode = $("#f-preset-append") && $("#f-preset-append").checked && spec.vms.length > 0;
        if (!appendMode) {
            spec.vms = preset.vms;
            spec.links = preset.links;
        } else {
            const usedNames = new Set(spec.vms.map(v => v.name));
            const renameMap = {};
            let idx = 1;
            preset.vms.forEach(v => {
                while (usedNames.has(`vm${idx}`)) idx++;
                const nextName = `vm${idx}`;
                usedNames.add(nextName);
                renameMap[v.name] = nextName;
                spec.vms.push({ ...v, name: nextName });
            });
            const usedLinks = new Set(spec.links.map(l => l.name));
            preset.links.forEach(l => {
                const mapped = l.endpoints.map(ep => renameMap[ep] || ep);
                let lname = `l-${mapped[0]}-${mapped[mapped.length - 1]}`;
                let n = 1;
                while (usedLinks.has(lname)) lname = `l-${mapped[0]}-${mapped[mapped.length - 1]}-${++n}`;
                usedLinks.add(lname);
                spec.links.push({ name: lname, endpoints: mapped });
            });
            const anchor = $("#f-preset-anchor") ? $("#f-preset-anchor").value : "";
            const firstNew = renameMap[preset.vms[0].name];
            if (anchor && firstNew && usedNames.has(anchor)) {
                spec.links.push({ name: `l-${anchor}-${firstNew}`, endpoints: [anchor, firstNew] });
            }
            toast(`Se agregaron ${preset.vms.length} VMs (${type}) al diseño.`, "ok");
        }
        draw();
    };
    if ($("#apply-all")) $("#apply-all").onclick = () => {
        const f = $("#all-flavor").value;
        const img = $("#all-image").value;
        spec.vms.forEach(v => {
            if (f) v.flavor = f;
            if (img) v.image = img;
        });
        draw();
        toast("Flavor e imagen aplicados a todas las VMs.", "ok");
    };
    $("#add-vm").onclick = () => {
        let k = spec.vms.length + 1;
        while (spec.vms.some(v => v.name === `vm${k}`)) k++;
        spec.vms.push({ name: `vm${k}`, flavor: (flavors[0] || {}).name || "", image: "", public: false });
        draw();
    };
    $("#add-link").onclick = () => {
        if (spec.vms.length < 2) return toast("Necesitas al menos 2 VMs para un enlace.", "err");
        const [a, b] = [spec.vms[0].name, spec.vms[1].name];
        spec.links.push({ name: `l-${a}-${b}-${spec.links.length + 1}`, endpoints: [a, b] });
        draw();
    };
    $$(".tab", main).forEach(t => t.onclick = () => {
        $$(".tab", main).forEach(x => x.classList.toggle("active", x === t));
        if (t.dataset.t === "json") {
            $("#f-json").value = JSON.stringify(spec, null, 2);
        } else {
            try {
                const parsed = JSON.parse($("#f-json").value);
                spec.vms = parsed.vms || [];
                spec.links = parsed.links || [];
                draw();
            } catch {
                toast("JSON inválido, se mantienen los datos del formulario.", "err");
            }
        }
        $("#pane-form").classList.toggle("hidden", t.dataset.t !== "form");
        $("#pane-json").classList.toggle("hidden", t.dataset.t !== "json");
    });

    const submitEditor = async (deployAfter) => {
        let body = spec;
        if (!$("#pane-json").classList.contains("hidden")) {
            try { body = JSON.parse($("#f-json").value); } catch { return toast("JSON inválido.", "err"); }
        }
        body = {
            schema_version: 1,
            vms: (body.vms || []).map(v => ({ name: v.name, flavor: v.flavor, image: v.image, public: !!v.public })),
            links: (body.links || []).map(l => ({ name: l.name, endpoints: l.endpoints })),
        };
        if (!body.vms.length) return toast("Agrega al menos una VM.", "err");
        if (body.vms.some(v => !v.name)) return toast("Todas las VMs necesitan un nombre.", "err");
        if (new Set(body.vms.map(v => v.name)).size !== body.vms.length) return toast("Los nombres de las VMs no pueden repetirse.", "err");
        if (body.vms.some(v => !v.image)) return toast("Todas las VMs necesitan una imagen.", "err");
        if (body.links.some(l => !l.name)) return toast("Todos los enlaces necesitan un nombre.", "err");
        if (body.links.some(l => l.endpoints[0] === l.endpoints[1])) return toast("Un enlace no puede unir una VM consigo misma.", "err");
        if (deployAfter && quotaExceeded) return toast("El diseño excede tu cuota disponible. Ajusta los recursos o guarda como borrador.", "err");

        const btns = [$("#save"), $("#save-draft"), $("#del-draft")].filter(Boolean);
        btns.forEach(b => b.disabled = true);
        try {
            if (mode === "create") {
                const name = $("#f-name").value.trim();
                if (!name) { btns.forEach(b => b.disabled = false); return toast("Ponle un nombre al slice.", "err"); }
                const created = await post("/slices", { name, zona_id: Number($("#f-zone").value), spec: body });
                toast(`Borrador "${name}" guardado (${created.cluster}).`, "ok");
                if (deployAfter) {
                    const d = await post(`/slices/${created.slice_id}/versions/${created.numero_version}/deploy`);
                    toast(d.approval_status === "PENDING" ? "Solicitud enviada: espera aprobación del operador." : "Despliegue iniciado.", "ok");
                }
                go("slice", created.slice_id);
            } else if (mode === "draft") {
                await api("PUT", `/slices/${ctx.sliceId}/versions/${ctx.version}`, body);
                toast("Borrador guardado.", "ok");
                if (deployAfter) {
                    const d = await post(`/slices/${ctx.sliceId}/versions/${ctx.version}/deploy`);
                    toast(d.approval_status === "PENDING" ? "Solicitud enviada: espera aprobación del operador." : "Despliegue iniciado.", "ok");
                }
                go("slice", ctx.sliceId);
            } else {
                const v = await post(`/slices/${ctx.sliceId}/versions`, { from_version: ctx.version });
                const d = await post(`/slices/${ctx.sliceId}/versions/${v.numero_version}/update`, body);
                toast(d.approval_status === "PENDING" ? "Cambios enviados: espera aprobación." : "Actualización iniciada.", "ok");
                go("slice", ctx.sliceId);
            }
        } catch (err) {
            toast(errorText(err), "err");
            btns.forEach(b => b.disabled = false);
        }
    };

    $("#save").onclick = () => submitEditor(true);
    if ($("#save-draft")) $("#save-draft").onclick = () => submitEditor(false);
    if ($("#del-draft")) $("#del-draft").onclick = () => confirmModal(
        "Borrar borrador",
        `¿Eliminar la versión v${ctx.version} en borrador de "${ctx.name}"?`,
        "Borrar",
        "danger",
        async () => {
            await api("DELETE", `/slices/${ctx.sliceId}/versions/${ctx.version}`);
            toast("Borrador eliminado.", "ok");
            go("drafts");
        },
    );
}

function requestsTable(rows, withActions) {
    if (!rows.length) return `<div class="empty">No hay solicitudes.</div>`;
    const showId = withActions && S.rol === "admin";
    return `<div class="table-wrap"><table><thead><tr>
        ${showId ? "<th>#</th>" : ""}<th>Slice</th>${withActions ? "<th>Usuario</th>" : ""}<th>Tipo</th><th>Estado</th><th>Fecha</th><th>Motivo</th>${withActions ? "<th></th>" : ""}
    </tr></thead><tbody>${rows.map(r => {
        const rejected = (r.estado || "").startsWith("REJECTED");
        const reasonHtml = r.motivo
            ? (rejected ? `<span style="color:var(--red)">${esc(r.motivo)}</span>` : esc(r.motivo))
            : `<span class="muted">—</span>`;
        return `<tr>
        ${showId ? `<td>${r.id}</td>` : ""}
        <td>${withActions ? `<a href="#" data-slice-link="${r.slice_id}">${esc(r.slice_nombre || r.slice_id)}</a>` : `<strong>${esc(r.slice_nombre || "—")}</strong>`}</td>
        ${withActions ? `<td>${esc(r.usuario_codigo || r.usuario_id)}</td>` : ""}
        <td>${badge(r.tipo_deployment)}</td><td>${badge(r.estado)}</td>
        <td>${fmtDate(r.fecha_sol)}</td><td>${reasonHtml}</td>
        ${withActions ? `<td><div class="actions">${r.estado === "PENDING" ? `
            <button class="btn small success" data-approve="${r.deployment_id}">Aprobar</button>
            <button class="btn small danger" data-reject="${r.deployment_id}">Rechazar</button>` : ""}</div></td>` : ""}
    </tr>`;
    }).join("")}</tbody></table></div>`;
}

function bindRequestLinks(root, backTo = "approvals") {
    $$("[data-slice-link]", root).forEach(a => a.onclick = e => {
        e.preventDefault();
        S.cache.sliceBack = backTo;
        go("slice", Number(a.dataset.sliceLink));
    });
}

function bindApprovalActions(root, onDone) {
    const presets = [
        "Exceso de IPs públicas innecesarias",
        "Zona con alta carga o en mantenimiento",
        "Topología sobredimensionada para nivel básico",
        "Solicitud duplicada en curso",
    ];
    const decide = (id, approved) => {
        modal({
            title: approved ? "Aprobar despliegue" : "Rechazar despliegue",
            body: `<label>Motivo ${approved ? "(opcional)" : "(obligatorio)"}<textarea id="m-reason" style="min-height:90px" maxlength="2000"></textarea></label>
                ${approved ? "" : `<div class="tabs" style="margin-top:8px">${presets.map(p => `<button type="button" class="tab" data-reason-preset="${esc(p)}">${esc(p)}</button>`).join("")}</div>`}`,
            okText: approved ? "Aprobar" : "Rechazar",
            okClass: approved ? "primary" : "danger",
            onOk: async body => {
                const reason = $("#m-reason", body).value.trim();
                if (!approved && !reason) { toast("Indica el motivo del rechazo.", "err"); return false; }
                await post(`/slices/deployments/${id}/approve`, reason ? { approved, reason } : { approved });
                toast(approved ? "Despliegue aprobado." : "Despliegue rechazado.", "ok");
                onDone();
            },
        });
        $$("[data-reason-preset]", $("#modal-body")).forEach(b => b.onclick = () => {
            $("#m-reason", $("#modal-body")).value = b.dataset.reasonPreset;
        });
    };
    $$("[data-approve]", root).forEach(b => b.onclick = () => decide(b.dataset.approve, true));
    $$("[data-reject]", root).forEach(b => b.onclick = () => decide(b.dataset.reject, false));
}

async function viewRequests(main) {
    const filter = S.cache.reqFilter ?? "";
    const query = S.cache.reqQuery || "";
    const pageSize = 10;
    const rows = await get(`/cruds/requests${filter ? `?estado=${filter}` : ""}`);
    const states = ["", "PENDING", "APPROVED", "REJECTED_BY_OPERATOR", "REJECTED_BY_SYSTEM"];
    main.innerHTML = `
        <div class="page-head">
            <div><h2>Mis solicitudes</h2><p class="muted" id="req-count">${rows.length} resultados · Solo consulta de estado y motivo</p></div>
            <button class="btn" id="reload">Actualizar</button>
        </div>
        <div class="page-head" style="margin-bottom:14px">
            <div class="tabs" style="margin-bottom:0">${states.map(s => `<button class="tab ${s === filter ? "active" : ""}" data-f="${s}">${s || "Todas"}</button>`).join("")}</div>
            <input id="req-search" value="${esc(query)}" placeholder="Buscar por slice, tipo, estado o motivo..." style="max-width:300px">
        </div>
        <div class="card">
            <div id="req-table-wrap"></div>
            <div class="actions" id="req-pager" style="justify-content:space-between;align-items:center;margin-top:12px"></div>
        </div>`;

    const renderPage = () => {
        const q = (S.cache.reqQuery || "").trim().toLowerCase();
        const filtered = !q ? rows : rows.filter(r =>
            (r.slice_nombre || "").toLowerCase().includes(q) ||
            (r.tipo_deployment || "").toLowerCase().includes(q) ||
            (r.estado || "").toLowerCase().includes(q) ||
            (r.motivo || "").toLowerCase().includes(q)
        );
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        let page = Number(S.cache.reqPage) || 1;
        if (page > totalPages) page = totalPages;
        if (page < 1) page = 1;
        S.cache.reqPage = page;
        const start = (page - 1) * pageSize;

        $("#req-count").textContent = `${filtered.length} solicitud${filtered.length === 1 ? "" : "es"}`;
        $("#req-table-wrap").innerHTML = requestsTable(filtered.slice(start, start + pageSize), false);
        $("#req-pager").innerHTML = filtered.length > pageSize
            ? `<span class="muted">Página ${page} de ${totalPages}</span>
               <div class="actions">
                   <button class="btn small" id="rpg-prev" ${page <= 1 ? "disabled" : ""}>Anterior</button>
                   <button class="btn small" id="rpg-next" ${page >= totalPages ? "disabled" : ""}>Siguiente</button>
               </div>`
            : "";
        if ($("#rpg-prev")) $("#rpg-prev").onclick = () => { S.cache.reqPage = page - 1; renderPage(); };
        if ($("#rpg-next")) $("#rpg-next").onclick = () => { S.cache.reqPage = page + 1; renderPage(); };
    };
    renderPage();

    $$(".tab", main).forEach(t => t.onclick = () => { S.cache.reqFilter = t.dataset.f; S.cache.reqPage = 1; go("requests"); });
    $("#req-search").oninput = e => { S.cache.reqQuery = e.target.value; S.cache.reqPage = 1; renderPage(); };
    $("#reload").onclick = () => go("requests");
    startPolling(async () => {
        if (S.view !== "requests") return;
        const fresh = await get(`/cruds/requests${filter ? `?estado=${filter}` : ""}`).catch(() => null);
        if (fresh && S.view === "requests" && JSON.stringify(fresh.map(x => [x.id, x.estado])) !== JSON.stringify(rows.map(x => [x.id, x.estado]))) {
            go("requests");
        }
    });
}

async function viewApprovals(main) {
    const filter = S.cache.approvalFilter ?? "PENDING";
    const query = S.cache.approvalQuery || "";
    const pageSize = 10;
    const rows = await get(`/cruds/requests${filter ? `?estado=${filter}` : ""}`);
    const states = ["PENDING", "APPROVED", "REJECTED_BY_OPERATOR", "REJECTED_BY_SYSTEM", ""];
    main.innerHTML = `<div class="page-head"><div><h2>Aprobaciones</h2><p class="muted" id="appr-count">Solicitudes de despliegue de los consumidores</p></div>
        <button class="btn" id="reload">Actualizar</button></div>
        <div class="page-head" style="margin-bottom:14px">
            <div class="tabs" style="margin-bottom:0">${states.map(s => `<button class="tab ${s === filter ? "active" : ""}" data-f="${s}">${s || "Todas"}</button>`).join("")}</div>
            <input id="appr-search" value="${esc(query)}" placeholder="Buscar por slice, usuario, tipo o motivo..." style="max-width:300px">
        </div>
        <div class="card">
            <div id="appr-table-wrap"></div>
            <div class="actions" id="appr-pager" style="justify-content:space-between;align-items:center;margin-top:12px"></div>
        </div>`;

    const renderPage = () => {
        const q = (S.cache.approvalQuery || "").trim().toLowerCase();
        const filtered = !q ? rows : rows.filter(r =>
            (r.slice_nombre || "").toLowerCase().includes(q) ||
            (r.usuario_codigo || "").toLowerCase().includes(q) ||
            (r.tipo_deployment || "").toLowerCase().includes(q) ||
            (r.motivo || "").toLowerCase().includes(q)
        );
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        let page = Number(S.cache.approvalPage) || 1;
        if (page > totalPages) page = totalPages;
        if (page < 1) page = 1;
        S.cache.approvalPage = page;
        const start = (page - 1) * pageSize;

        $("#appr-count").textContent = `${filtered.length} solicitud${filtered.length === 1 ? "" : "es"}`;
        $("#appr-table-wrap").innerHTML = requestsTable(filtered.slice(start, start + pageSize), true);
        bindRequestLinks($("#appr-table-wrap"), "approvals");
        bindApprovalActions($("#appr-table-wrap"), () => go("approvals"));
        $("#appr-pager").innerHTML = filtered.length > pageSize
            ? `<span class="muted">Página ${page} de ${totalPages}</span>
               <div class="actions">
                   <button class="btn small" id="apg-prev" ${page <= 1 ? "disabled" : ""}>Anterior</button>
                   <button class="btn small" id="apg-next" ${page >= totalPages ? "disabled" : ""}>Siguiente</button>
               </div>`
            : "";
        if ($("#apg-prev")) $("#apg-prev").onclick = () => { S.cache.approvalPage = page - 1; renderPage(); };
        if ($("#apg-next")) $("#apg-next").onclick = () => { S.cache.approvalPage = page + 1; renderPage(); };
    };
    renderPage();

    $$(".tab", main).forEach(t => t.onclick = () => { S.cache.approvalFilter = t.dataset.f; S.cache.approvalPage = 1; go("approvals"); });
    $("#appr-search").oninput = e => { S.cache.approvalQuery = e.target.value; S.cache.approvalPage = 1; renderPage(); };
    $("#reload").onclick = () => go("approvals");
    startPolling(async () => {
        const fresh = await get(`/cruds/requests${filter ? `?estado=${filter}` : ""}`).catch(() => null);
        if (fresh && fresh.length !== rows.length && S.view === "approvals") go("approvals");
    });
}

function serversTable(servers) {
    if (!servers.length) return `<div class="empty">No hay servidores.</div>`;
    return `<div class="table-wrap"><table><thead><tr>
        <th>ID</th><th>IP</th><th>Zona</th><th>Estado</th><th>CPU</th><th>RAM</th><th>Disco</th>
    </tr></thead><tbody>${servers.map(s => `<tr>
        <td>${s.id}</td><td>${esc(s.ip_serv)}</td><td>${esc(s.zona_nombre || s.zona_id || "—")}</td><td>${badge(s.estado)}</td>
        <td>${bar(s.cpu_usage_pct)}<div class="muted">${s.vcpu_reserved}/${s.total_cpu_cores} vCPU</div></td>
        <td>${bar(s.ram_usage_pct)}<div class="muted">${fmtMb(s.vram_mb_reserved)}/${fmtMb(s.total_ram_mb)}</div></td>
        <td>${bar(s.disk_usage_pct)}<div class="muted">${fmtMb(s.vdisk_mb_reserved)}/${fmtMb(s.total_disk_mb)}</div></td>
    </tr>`).join("")}</tbody></table></div>`;
}

async function viewServers(main) {
    if (S.rol !== "admin") return go("home");
    const [servers, zones] = await Promise.all([get("/cruds/servers"), cached("zones", "/cruds/zones")]);
    main.innerHTML = `<div class="page-head"><div><h2>Servidores</h2><p class="muted">Capacidad y reservas por worker</p></div>
        <button class="btn" id="reload">Actualizar</button></div>
        ${zones.map(z => {
            const list = servers.filter(s => s.zona_id === z.id);
            return `<div class="card"><div class="card-head"><h3>${esc(z.nombre)} ${badge(z.estado)}</h3>
                <span class="muted">${z.cluster_id === 2 ? "OpenStack" : z.cluster_id === 1 ? "Linux" : ""} · CPU x${z.cpu_allocation_ratio_default} (máx x${z.cpu_allocation_ratio_limit}) · RAM x${z.ram_allocation_ratio_default}</span></div>
                ${serversTable(list)}</div>`;
        }).join("")}`;
    $("#reload").onclick = () => go("servers");
    startPolling(async () => {
        if (S.view !== "servers") return;
        const fresh = await get("/cruds/servers").catch(() => null);
        if (fresh && JSON.stringify(fresh) !== JSON.stringify(servers)) go("servers");
    });
}

async function viewUsers(main) {
    const users = await get("/cruds/users");
    const admin = S.rol === "admin";
    const query = S.cache.usersQuery || "";
    const pageSize = 10;
    main.innerHTML = `<div class="page-head"><div><h2>Usuarios</h2><p class="muted" id="users-count">${users.length} usuarios</p></div>
        <div class="actions">${admin ? '<button class="btn primary" id="new-user">+ Nuevo usuario</button>' : ""}<button class="btn" id="reload">Actualizar</button></div></div>
        <div class="page-head" style="margin-bottom:14px">
            <span class="muted">${admin ? "Gestión de cuentas y roles de acceso." : "Consulta de usuarios registrados."}</span>
            <input id="users-search" value="${esc(query)}" placeholder="Buscar por código, rol, nivel o estado..." style="max-width:280px">
        </div>
        <div class="card">
            <div id="users-table-wrap"></div>
            <div class="actions" id="users-pager" style="justify-content:space-between;align-items:center;margin-top:12px"></div>
        </div>`;

    const renderPage = () => {
        const q = (S.cache.usersQuery || "").trim().toLowerCase();
        const filtered = !q ? users : users.filter(u =>
            (u.codigo || "").toLowerCase().includes(q) ||
            (u.rol || "").toLowerCase().includes(q) ||
            (u.nivel || "").toLowerCase().includes(q) ||
            (u.estado || "").toLowerCase().includes(q)
        );
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        let page = Number(S.cache.usersPage) || 1;
        if (page > totalPages) page = totalPages;
        if (page < 1) page = 1;
        S.cache.usersPage = page;
        const start = (page - 1) * pageSize;
        const pageRows = filtered.slice(start, start + pageSize);

        $("#users-count").textContent = `${filtered.length} usuario${filtered.length === 1 ? "" : "s"}`;
        $("#users-table-wrap").innerHTML = pageRows.length ? `<div class="table-wrap"><table><thead><tr>
            ${admin ? "<th>ID</th>" : ""}<th>Código</th><th>Rol</th><th>Nivel</th><th>Estado</th><th>Creado</th>${admin ? "<th></th>" : ""}
        </tr></thead><tbody>${pageRows.map(u => `<tr>
            ${admin ? `<td>${u.id}</td>` : ""}<td><strong>${esc(u.codigo)}</strong></td><td>${esc(u.rol)}</td><td>${esc(u.nivel || "—")}</td>
            <td>${badge(u.estado)}</td><td>${fmtDate(u.fecha_creacion)}</td>
            ${admin ? `<td><div class="actions">
                ${u.rol === "consumidor" ? `<button class="btn small" data-quota-user="${u.id}">Cuota</button>` : ""}
                <button class="btn small" data-edit-user="${u.id}">Editar</button>
            </div></td>` : ""}
        </tr>`).join("")}</tbody></table></div>` : `<div class="empty">No hay usuarios.</div>`;

        if (admin) {
            $$("[data-edit-user]", $("#users-table-wrap")).forEach(b => b.onclick = () => openEditUser(Number(b.dataset.editUser)));
            $$("[data-quota-user]", $("#users-table-wrap")).forEach(b => b.onclick = async () => {
                const u = users.find(x => x.id === Number(b.dataset.quotaUser));
                const q = await get(`/cruds/quota/${u.id}`);
                modal({
                    title: `Cuota de ${u.codigo} (${q.nivel || u.nivel || "—"})`,
                    body: `<div class="grid cols-2">${(q.cuotas || []).map(quotaCard).join("")}</div>`,
                    okText: "Cerrar",
                    onOk: () => true,
                });
            });
        }
        $("#users-pager").innerHTML = filtered.length > pageSize
            ? `<span class="muted">Página ${page} de ${totalPages}</span>
               <div class="actions">
                   <button class="btn small" id="upg-prev" ${page <= 1 ? "disabled" : ""}>Anterior</button>
                   <button class="btn small" id="upg-next" ${page >= totalPages ? "disabled" : ""}>Siguiente</button>
               </div>`
            : "";
        if ($("#upg-prev")) $("#upg-prev").onclick = () => { S.cache.usersPage = page - 1; renderPage(); };
        if ($("#upg-next")) $("#upg-next").onclick = () => { S.cache.usersPage = page + 1; renderPage(); };
    };

    const roleFields = (u = {}) => `
        <label>Rol<select id="m-rol">${["consumidor", "operador", "admin"].map(r => `<option ${u.rol === r ? "selected" : ""}>${r}</option>`).join("")}</select></label>
        <label id="m-nivel-wrap">Nivel<select id="m-nivel">${["basico", "avanzado"].map(n => `<option ${u.nivel === n ? "selected" : ""}>${n}</option>`).join("")}</select></label>`;
    const syncNivel = body => {
        const toggle = () => $("#m-nivel-wrap", body).classList.toggle("hidden", $("#m-rol", body).value !== "consumidor");
        $("#m-rol", body).onchange = toggle;
        toggle();
    };
    const openEditUser = uid => {
        const u = users.find(x => x.id === uid);
        modal({
            title: `Editar ${u.codigo}`,
            body: `${roleFields(u)}
                <label>Estado<select id="m-estado">${["ACTIVE", "INACTIVE", "BLOCKED"].map(s => `<option ${u.estado === s ? "selected" : ""}>${s}</option>`).join("")}</select></label>
                <label>Nueva contraseña (opcional)<input id="m-pass" type="password" minlength="6"></label>`,
            okText: "Guardar",
            onOk: async body => {
                const rol = $("#m-rol", body).value;
                const data = { rol, estado: $("#m-estado", body).value };
                data.nivel = rol === "consumidor" ? $("#m-nivel", body).value : null;
                const pass = $("#m-pass", body).value;
                if (pass) {
                    if (pass.length < 6) { toast("La contraseña debe tener mínimo 6 caracteres.", "err"); return false; }
                    data.password = pass;
                }
                await api("PATCH", `/auth/usuarios/${u.id}`, data);
                toast("Usuario actualizado.", "ok");
                go("users");
            },
        });
        syncNivel($("#modal-body"));
    };

    renderPage();
    $("#users-search").oninput = e => { S.cache.usersQuery = e.target.value; S.cache.usersPage = 1; renderPage(); };
    $("#reload").onclick = () => go("users");
    if (!admin) return;
    $("#new-user").onclick = () => {
        modal({
            title: "Nuevo usuario",
            body: `<label>Código<input id="m-codigo"></label><label>Contraseña<input id="m-pass" type="password" minlength="6"></label>${roleFields({ rol: "consumidor", nivel: "basico" })}`,
            okText: "Crear",
            onOk: async body => {
                const rol = $("#m-rol", body).value;
                const data = { codigo: $("#m-codigo", body).value.trim(), password: $("#m-pass", body).value, rol };
                if (rol === "consumidor") data.nivel = $("#m-nivel", body).value;
                if (!data.codigo || data.password.length < 6) { toast("Código obligatorio y contraseña de mínimo 6 caracteres.", "err"); return false; }
                await post("/auth/usuarios", data);
                toast("Usuario creado.", "ok");
                go("users");
            },
        });
        syncNivel($("#modal-body"));
    };
}

async function viewCatalog(main) {
    if (S.rol !== "admin") return go("home");
    const [zones, flavors, images, servers, adminImgMeta, secRes] = await Promise.all([
        get("/cruds/zones"),
        get("/cruds/flavors?active_only=false"),
        get("/cruds/images?active_only=false"),
        get("/cruds/servers").catch(() => []),
        get("/slices/images").catch(() => null),
        get("/slices/security-rules").catch(() => ({ rules: [] })),
    ]);
    const securityRules = (secRes && secRes.rules) || [];
    const activeNodesByImg = Object.fromEntries(
        ((adminImgMeta && adminImgMeta.images) || []).map(i => [i.id, i.active_nodes || 0])
    );
    const mergedImages = (adminImgMeta && adminImgMeta.images && adminImgMeta.images.length) ? adminImgMeta.images : images;
    const linuxServers = (adminImgMeta && adminImgMeta.linux_servers) || servers.filter(s => (zones.find(z => z.id === s.zona_id)?.cluster_id || 1) === 1);
    const clusterBadge = id => id === 1
        ? `<span class="badge b-blue">Linux</span>`
        : id === 2
            ? `<span class="badge b-purple">OpenStack</span>`
            : `<span class="badge b-gray">Todos</span>`;
    const zoneNameById = Object.fromEntries(zones.map(z => [z.id, z.nombre]));
    const zoneClusterById = Object.fromEntries(zones.map(z => [z.id, z.cluster_id]));
    const zoneCapSummary = z => {
        const zs = servers.filter(s => s.zona_id === z.id);
        if (!zs.length) return `<span class="muted">Sin servidores</span>`;
        const freeCpu = zs.reduce((a, s) => a + Math.max(0, s.total_cpu_cores - (s.vcpu_reserved || 0)), 0);
        const freeRam = zs.reduce((a, s) => a + Math.max(0, s.total_ram_mb - (s.vram_mb_reserved || 0)), 0);
        const freeDisk = zs.reduce((a, s) => a + Math.max(0, s.total_disk_mb - (s.vdisk_mb_reserved || 0)), 0);
        return `<strong>${zs.length}</strong> srv · <span class="muted">${freeCpu}c / ${fmtMb(freeRam)} / ${fmtMb(freeDisk)} libres</span>`;
    };
    main.innerHTML = `<div class="page-head">
            <div><h2>Catálogo</h2><p class="muted">Zonas, flavors e imágenes disponibles</p></div>
            <div class="actions">
                <input id="cat-search" placeholder="Buscar flavor o imagen..." style="max-width:240px">
                <button class="btn" id="reload">Actualizar</button>
            </div>
        </div>
        <div class="card">
            <div class="card-head">
                <h3>Zonas de disponibilidad</h3>
                <button class="btn small primary" id="new-zone">+ Nueva zona</button>
            </div>
            <div class="table-wrap"><table><thead><tr>
                <th>ID</th><th>Nombre</th><th>Cluster</th><th>Estado</th><th>Servidores y espacio libre</th><th>Niveles</th><th>CPU (def/máx)</th><th>RAM (def/máx)</th><th>Disco (def/máx)</th><th></th>
            </tr></thead><tbody>${zones.map(z => `<tr><td>${z.id}</td><td><strong>${esc(z.nombre)}</strong></td><td>${clusterBadge(z.cluster_id)}</td><td>${badge(z.estado)}</td>
                <td>${zoneCapSummary(z)}</td>
                <td>${(z.niveles || []).length ? z.niveles.map(n => `<span class="badge b-gray">${esc(n)}</span>`).join(" ") : `<span class="muted">Ninguno</span>`}</td>
                <td>x${z.cpu_allocation_ratio_default} / x${z.cpu_allocation_ratio_limit}</td><td>x${z.ram_allocation_ratio_default} / x${z.ram_allocation_ratio_limit}</td>
                <td>x${z.disk_allocation_ratio_default} / x${z.disk_allocation_ratio_limit}</td>
                <td><button class="btn small" data-edit-zone="${z.id}">Editar</button></td></tr>`).join("")}</tbody></table></div>
        </div>
        <div class="grid cols-2">
            <div class="card"><h3>Flavors</h3><div id="cat-flavors"></div></div>
            <div class="card">
                <div class="card-head" style="flex-wrap:wrap;gap:8px">
                    <h3>Imágenes</h3>
                    <div class="actions" style="flex-wrap:wrap">
                        <button class="btn small" id="check-img-storage" title="Ver espacio en workers Linux">Espacio Linux</button>
                        <button class="btn small" id="purge-images-btn" title="Borrar imágenes base sin uso">Purgar sin uso</button>
                        <button class="btn small primary" id="import-image-btn">+ Importar imagen</button>
                    </div>
                </div>
                <div id="cat-images"></div>
            </div>
        </div>
        <div class="card">
            <div class="card-head" style="flex-wrap:wrap;gap:8px">
                <div>
                    <h3>Reglas de seguridad (Puertos públicos)</h3>
                    <p class="muted" style="font-size:12px">Se aplican automáticamente a VMs con acceso público en Linux (OVS) y OpenStack (Neutron SG). Los enlaces privados operan en Capa 2 libre.</p>
                </div>
                <button class="btn small primary" id="new-sec-rule">+ Nueva regla</button>
            </div>
            <div id="cat-sec-rules"></div>
        </div>`;

    const openZoneModal = (z = null) => {
        const isEdit = Boolean(z);
        const curNiveles = new Set(z ? (z.niveles || []) : ["avanzado"]);
        const renderServersPicker = clusterId => {
            const candidates = servers.filter(s => (zoneClusterById[s.zona_id] ?? clusterId) === clusterId);
            if (!candidates.length) return `<p class="muted">No hay servidores registrados en este cluster.</p>`;
            return `<div class="table-wrap" style="max-height:190px;overflow:auto"><table><thead><tr>
                <th></th><th>Servidor</th><th>Zona actual</th><th>Libre (vCPU / RAM / Disco)</th>
            </tr></thead><tbody>${candidates.map(s => {
                const inThis = z && s.zona_id === z.id;
                const hasRes = (s.vcpu_reserved || 0) > 0 || (s.vram_mb_reserved || 0) > 0 || (s.vdisk_mb_reserved || 0) > 0;
                const locked = !inThis && hasRes;
                const fCpu = Math.max(0, s.total_cpu_cores - (s.vcpu_reserved || 0));
                const fRam = Math.max(0, s.total_ram_mb - (s.vram_mb_reserved || 0));
                const fDisk = Math.max(0, s.total_disk_mb - (s.vdisk_mb_reserved || 0));
                return `<tr>
                    <td><input type="checkbox" name="z-srv" value="${s.id}" ${inThis ? "checked" : ""} ${locked ? "disabled" : ""}></td>
                    <td><strong>#${s.id}</strong> <span class="muted">${esc(ip(s.ip_serv))}</span></td>
                    <td>${esc(zoneNameById[s.zona_id] || "—")}${locked ? ` <span class="badge b-yellow">En uso</span>` : ""}</td>
                    <td class="muted">${fCpu}/${s.total_cpu_cores}c · ${fmtMb(fRam)}/${fmtMb(s.total_ram_mb)} · ${fmtMb(fDisk)}/${fmtMb(s.total_disk_mb)}</td>
                </tr>`;
            }).join("")}</tbody></table></div>`;
        };
        const initCluster = z ? Number(z.cluster_id || 1) : 1;
        modal({
            title: isEdit ? `Editar zona ${z.nombre}` : "Nueva zona de disponibilidad",
            wide: true,
            body: `
                <div class="grid form-3">
                    <label>Nombre<input id="z-nombre" value="${esc(z ? z.nombre : "")}" placeholder="ej. linx-3" maxlength="60"></label>
                    <label>Cluster<select id="z-cluster" ${isEdit ? "disabled" : ""}>
                        <option value="1" ${initCluster === 1 ? "selected" : ""}>Linux</option>
                        <option value="2" ${initCluster === 2 ? "selected" : ""}>OpenStack</option>
                    </select></label>
                    <label>Estado<select id="z-estado">
                        ${["ACTIVE", "MAINTENANCE", "DOWN"].map(st => `<option value="${st}" ${(z ? z.estado : "ACTIVE") === st ? "selected" : ""}>${st}</option>`).join("")}
                    </select></label>
                </div>
                <div class="grid form-3" style="margin-top:8px">
                    <label>CPU def<input id="z-cpu-d" type="number" step="0.1" min="1" value="${z ? z.cpu_allocation_ratio_default : 1.0}"></label>
                    <label>RAM def<input id="z-ram-d" type="number" step="0.1" min="1" value="${z ? z.ram_allocation_ratio_default : 1.0}"></label>
                    <label>Disco def<input id="z-dsk-d" type="number" step="0.1" min="1" value="${z ? z.disk_allocation_ratio_default : 1.0}"></label>
                    <label>CPU máx<input id="z-cpu-l" type="number" step="0.1" min="1" value="${z ? z.cpu_allocation_ratio_limit : 1.5}"></label>
                    <label>RAM máx<input id="z-ram-l" type="number" step="0.1" min="1" value="${z ? z.ram_allocation_ratio_limit : 1.5}"></label>
                    <label>Disco máx<input id="z-dsk-l" type="number" step="0.1" min="1" value="${z ? z.disk_allocation_ratio_limit : 1.5}"></label>
                </div>
                <div style="margin-top:10px">
                    <div class="muted" style="font-size:12px;margin-bottom:4px">Niveles con acceso</div>
                    <div class="actions">
                        <label class="check"><input type="checkbox" name="z-lvl" value="1" ${curNiveles.has("basico") ? "checked" : ""}> basico</label>
                        <label class="check"><input type="checkbox" name="z-lvl" value="2" ${curNiveles.has("avanzado") ? "checked" : ""}> avanzado</label>
                    </div>
                </div>
                <div style="margin-top:10px">
                    <div class="muted" style="font-size:12px;margin-bottom:4px">Asignar servidores libres del cluster (no se mueven servidores con VMs activas)</div>
                    <div id="z-srv-box">${renderServersPicker(initCluster)}</div>
                </div>`,
            okText: isEdit ? "Guardar cambios" : "Crear zona",
            onOk: async () => {
                const nombre = $("#z-nombre").value.trim();
                if (nombre.length < 2) return toast("Ingresa un nombre válido (mín. 2 caracteres).", "err"), false;
                const cluster_id = Number($("#z-cluster").value);
                const payload = {
                    nombre,
                    estado: $("#z-estado").value,
                    cpu_allocation_ratio_default: Number($("#z-cpu-d").value),
                    cpu_allocation_ratio_limit: Number($("#z-cpu-l").value),
                    ram_allocation_ratio_default: Number($("#z-ram-d").value),
                    ram_allocation_ratio_limit: Number($("#z-ram-l").value),
                    disk_allocation_ratio_default: Number($("#z-dsk-d").value),
                    disk_allocation_ratio_limit: Number($("#z-dsk-l").value),
                    nivel_ids: $$("input[name='z-lvl']:checked").map(x => Number(x.value)),
                    server_ids: $$("input[name='z-srv']:checked:not(:disabled)").map(x => Number(x.value)),
                };
                if (!isEdit) payload.cluster_id = cluster_id;
                if (isEdit) {
                    await api("PATCH", `/slices/zones/${z.id}`, payload);
                    toast(`Zona '${nombre}' actualizada.`, "ok");
                } else {
                    await post("/slices/zones", payload);
                    toast(`Zona '${nombre}' creada.`, "ok");
                }
                delete S.cache.zones;
                go("catalog");
            },
        });
        if ($("#z-cluster") && !isEdit) {
            $("#z-cluster").onchange = () => {
                $("#z-srv-box").innerHTML = renderServersPicker(Number($("#z-cluster").value));
            };
        }
    };
    $("#new-zone").onclick = () => openZoneModal();
    $$("[data-edit-zone]", main).forEach(b => b.onclick = () => openZoneModal(zones.find(x => x.id === Number(b.dataset.editZone))));

    const renderCatalog = (q = "") => {
        const s = q.trim().toLowerCase();
        const flv = !s ? flavors : flavors.filter(f => (f.name || "").toLowerCase().includes(s) || (f.descripcion || "").toLowerCase().includes(s));
        const visibleImgs = mergedImages.filter(i => i.estado !== "DELETED");
        const img = !s ? visibleImgs : visibleImgs.filter(i => (i.nombre || "").toLowerCase().includes(s) || (i.ruta_referencia || "").toLowerCase().includes(s));
        $("#cat-flavors").innerHTML = flv.length ? `<div class="table-wrap"><table><thead><tr><th>Nombre</th><th>vCPU</th><th>RAM</th><th>Disco</th><th>Estado</th></tr></thead><tbody>
            ${flv.map(f => `<tr><td><strong>${esc(f.name)}</strong><div class="muted">${esc(f.descripcion || "")}</div></td><td>${f.vcpu}</td><td>${fmtMb(f.vram_mb)}</td><td>${fmtMb(f.vdisk_mb)}</td><td>${f.activo ? `<span class="badge b-green">ACTIVE</span>` : `<span class="badge b-gray">INACTIVE</span>`}</td></tr>`).join("")}
        </tbody></table></div>` : `<div class="empty">Sin coincidencias.</div>`;
        $("#cat-images").innerHTML = img.length ? `<div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Cluster</th><th>Referencia</th><th>cloud-init</th><th>VMs</th><th>Estado</th><th></th></tr></thead><tbody>
            ${img.map(i => {
                const used = i.active_nodes ?? activeNodesByImg[i.id] ?? 0;
                const canDel = i.estado !== "DELETED" && used === 0;
                return `<tr><td><strong>${esc(i.nombre)}</strong>${i.diskmb_size ? `<div class="muted">${fmtMb(i.diskmb_size)}</div>` : ""}</td><td>${clusterBadge(i.cluster_compatible)}</td><td class="muted">${esc(i.ruta_referencia)}</td><td>${i.cloud_init ? `<span class="badge b-blue">Sí</span>` : `<span class="badge b-gray">No</span>`}</td><td>${used}</td><td>${badge(i.estado)}</td><td>${i.estado !== "DELETED" ? `<button class="btn small danger" data-del-img="${i.id}" ${canDel ? "" : `disabled title="En uso por ${used} VM(s)"`}>Eliminar</button>` : ""}</td></tr>`;
            }).join("")}
        </tbody></table></div>` : `<div class="empty">Sin coincidencias.</div>`;
        $$("[data-del-img]", $("#cat-images")).forEach(b => b.onclick = () => {
            const target = mergedImages.find(x => x.id === Number(b.dataset.delImg));
            if (!target) return;
            confirmModal(
                `Eliminar imagen · ${target.nombre}`,
                `Se eliminará '${target.ruta_referencia}' del almacenamiento del cluster compatible (si ninguna otra imagen activa la comparte) y pasará a estado DELETED.`,
                "Eliminar",
                "danger",
                async () => {
                    await api("DELETE", `/slices/images/${target.id}`);
                    toast(`Imagen '${target.nombre}' eliminada.`, "ok");
                    delete S.cache.images;
                    go("catalog");
                }
            );
        });
    };
    renderCatalog();
    $("#cat-search").oninput = e => renderCatalog(e.target.value);
    $("#reload").onclick = () => go("catalog");

    $("#check-img-storage").onclick = () => {
        modal({
            title: "Almacenamiento de imágenes · Workers Linux",
            wide: true,
            body: `<div id="img-stor-body">${loading("Consultando disco en workers Linux...")}</div>`,
            okText: "Cerrar",
            onOk: () => true,
        });
        get("/slices/images/storage").then(res => {
            const box = $("#img-stor-body");
            if (!box) return;
            const list = res?.servers || [];
            box.innerHTML = list.length ? `<div class="table-wrap"><table><thead><tr>
                <th>Servidor</th><th>Espacio libre</th><th>Archivos en base/</th><th>Estado</th>
            </tr></thead><tbody>${list.map(s => `<tr>
                <td><strong>#${s.server_id}</strong> <span class="muted">${esc(s.ip)}</span></td>
                <td>${s.error ? "—" : `${fmtMb(s.free_mb)} / ${fmtMb(s.total_mb)}`}</td>
                <td class="muted">${(s.files || []).length ? s.files.map(esc).join(", ") : "—"}</td>
                <td>${s.error ? `<span class="badge b-red">${esc(s.error)}</span>` : `<span class="badge b-green">OK</span>`}</td>
            </tr>`).join("")}</tbody></table></div>` : `<div class="empty">No hay workers Linux activos.</div>`;
        }).catch(err => {
            const box = $("#img-stor-body");
            if (box) box.innerHTML = `<p style="color:var(--red)">${esc(errorText(err))}</p>`;
        });
    };

    $("#purge-images-btn").onclick = () => {
        confirmModal(
            "Purgar imágenes sin uso",
            "Se eliminarán los archivos base en los workers Linux (y en Glance de registros ya borrados) que no pertenezcan a ninguna imagen ACTIVE ni a VMs existentes. ¿Continuar?",
            "Purgar almacenamiento",
            "danger",
            async () => {
                const res = await post("/slices/images/purge-unused", {});
                const linuxDel = (res?.linux?.removed || []).length;
                const osDel = (res?.openstack_removed || []).length;
                toast(`Limpieza completada (${linuxDel} archivo(s) Linux, ${osDel} en Glance).`, "ok");
                delete S.cache.images;
                go("catalog");
            }
        );
    };

    $("#import-image-btn").onclick = () => {
        const srvTable = linuxServers.length ? `<div class="table-wrap" style="max-height:145px;overflow:auto"><table><thead><tr>
            <th></th><th>Servidor Linux</th><th>Zona</th><th>Disco físico</th>
        </tr></thead><tbody>${linuxServers.map(s => `<tr>
            <td><input type="checkbox" name="img-srv" value="${s.id}" checked></td>
            <td><strong>#${s.id}</strong> <span class="muted">${esc(ip(s.ip || s.ip_serv))}</span></td>
            <td>${esc(s.zona_nombre || zoneNameById[s.zona_id] || "—")}</td>
            <td class="muted">${fmtMb(s.total_disk_mb)}</td>
        </tr>`).join("")}</tbody></table></div>` : `<p class="muted">No hay servidores Linux ACTIVE registrados.</p>`;

        modal({
            title: "Importar imagen de VM",
            wide: true,
            body: `
                <div class="grid form-3">
                    <label>Nombre en catálogo<input id="img-nombre" placeholder="ej. Debian 12" maxlength="80"></label>
                    <label>Referencia (archivo / Glance)<input id="img-ref" placeholder="ej. debian-12.qcow2" maxlength="120"></label>
                    <label>Plataforma destino<select id="img-platform">
                        <option value="both">Ambas (Linux + OpenStack)</option>
                        <option value="linux">Solo Linux</option>
                        <option value="openstack">Solo OpenStack (Glance)</option>
                    </select></label>
                </div>
                <div class="grid form-3" style="margin-top:8px">
                    <label>Formato disco<select id="img-format">
                        <option value="qcow2">qcow2</option>
                        <option value="raw">raw</option>
                    </select></label>
                    <label>Disco mín. (MB, opcional)<input id="img-disk" type="number" min="64" placeholder="Auto"></label>
                    <label class="check" style="align-self:end;padding-bottom:8px"><input type="checkbox" id="img-cloudinit" checked> Soporta cloud-init</label>
                </div>
                <div style="margin-top:10px">
                    <div class="actions" style="margin-bottom:6px">
                        <label class="check"><input type="radio" name="img-src" value="file" checked> Subir archivo (.qcow2 / .img)</label>
                        <label class="check"><input type="radio" name="img-src" value="url"> Importar desde URL HTTP/HTTPS</label>
                    </div>
                    <div id="img-file-wrap"><input id="img-file" type="file" accept=".img,.qcow2,.raw,.iso"></div>
                    <div id="img-url-wrap" class="hidden"><input id="img-url" type="url" placeholder="https://.../imagen.img"></div>
                </div>
                <div id="img-linux-box" style="margin-top:10px">
                    <div class="muted" style="font-size:12px;margin-bottom:4px">Workers Linux destino (se recomienda copiar en todos los activos):</div>
                    ${srvTable}
                </div>
                <p id="img-upload-status" class="muted" style="margin-top:8px;font-size:12px"></p>`,
            okText: "Importar imagen",
            onOk: async () => {
                const nombre = $("#img-nombre").value.trim();
                const ref = $("#img-ref").value.trim();
                const platform = $("#img-platform").value;
                const diskFormat = $("#img-format").value;
                const diskRaw = $("#img-disk").value.trim();
                const cloudInit = $("#img-cloudinit").checked;
                const srcMode = document.querySelector("input[name='img-src']:checked").value;
                const serverIds = $$("input[name='img-srv']:checked").map(x => Number(x.value));

                if (nombre.length < 2) return toast("Ingresa un nombre válido (mín. 2 caracteres).", "err"), false;
                if (!ref) return toast("Ingresa la referencia/nombre de archivo.", "err"), false;
                if ((platform === "linux" || platform === "both") && !serverIds.length) {
                    return toast("Selecciona al menos un worker Linux destino.", "err"), false;
                }

                const statusEl = $("#img-upload-status");
                if (srcMode === "file") {
                    const file = $("#img-file").files[0];
                    if (!file) return toast("Selecciona un archivo de imagen.", "err"), false;
                    statusEl.textContent = "Subiendo imagen y distribuyendo a las plataformas seleccionadas... no cierres esta ventana.";
                    const q = new URLSearchParams({
                        nombre,
                        ruta_referencia: ref,
                        platform,
                        cloud_init: String(cloudInit),
                        disk_format: diskFormat,
                        server_ids: serverIds.join(","),
                    });
                    if (diskRaw) q.set("diskmb_size", diskRaw);
                    await uploadBinary(`/slices/images/import-file?${q.toString()}`, file);
                } else {
                    const sourceUrl = $("#img-url").value.trim();
                    if (!sourceUrl) return toast("Ingresa la URL de origen.", "err"), false;
                    statusEl.textContent = "Descargando e importando imagen en las plataformas seleccionadas...";
                    await post("/slices/images/import-url", {
                        nombre,
                        source_url: sourceUrl,
                        ruta_referencia: ref,
                        platform,
                        cloud_init: cloudInit,
                        diskmb_size: diskRaw ? Number(diskRaw) : null,
                        disk_format: diskFormat,
                        server_ids: serverIds,
                    });
                }
                toast(`Imagen '${nombre}' importada correctamente.`, "ok");
                delete S.cache.images;
                go("catalog");
            },
        });
        $("#img-file").onchange = () => {
            const f = $("#img-file").files[0];
            if (f && !$("#img-ref").value.trim()) {
                $("#img-ref").value = f.name.replace(/[^A-Za-z0-9._-]/g, "-");
            }
        };
        $$("input[name='img-src']").forEach(r => r.onchange = () => {
            const isFile = r.value === "file" && r.checked;
            $("#img-file-wrap").classList.toggle("hidden", !isFile);
            $("#img-url-wrap").classList.toggle("hidden", isFile);
        });
        $("#img-platform").onchange = () => {
            const p = $("#img-platform").value;
            $("#img-linux-box").classList.toggle("hidden", p === "openstack");
        };
    };

    const fmtPort = r => r.protocol === "icmp"
        ? "Todos (ICMP)"
        : (r.port_min === r.port_max ? `${r.port_min}` : `${r.port_min}-${r.port_max}`);
    const renderSecurityRules = () => {
        $("#cat-sec-rules").innerHTML = securityRules.length ? `<div class="table-wrap"><table><thead><tr>
            <th>Regla</th><th>Dirección</th><th>Protocolo</th><th>Puerto(s)</th><th>CIDR origen</th><th>Estado</th><th></th>
        </tr></thead><tbody>${securityRules.map(r => `<tr>
            <td><strong>${esc(r.nombre)}</strong></td>
            <td><span class="badge b-gray">${esc(r.direction)}</span></td>
            <td><code>${esc(r.protocol.toUpperCase())}</code></td>
            <td>${esc(fmtPort(r))}</td>
            <td><code>${esc(r.remote_cidr)}</code></td>
            <td>${r.enabled ? `<span class="badge b-green">ACTIVA</span>` : `<span class="badge b-gray">INACTIVA</span>`}</td>
            <td><div class="actions">
                <button class="btn small" data-toggle-sec="${r.id}">${r.enabled ? "Desactivar" : "Activar"}</button>
                <button class="btn small danger" data-del-sec="${r.id}">Eliminar</button>
            </div></td>
        </tr>`).join("")}</tbody></table></div>` : `<div class="empty">No hay reglas configuradas (se aplicará SSH 22 + ICMP por defecto).</div>`;
        $$("[data-toggle-sec]", $("#cat-sec-rules")).forEach(b => b.onclick = async () => {
            const r = securityRules.find(x => x.id === Number(b.dataset.toggleSec));
            if (!r) return;
            await api("PATCH", `/slices/security-rules/${r.id}`, { enabled: !r.enabled });
            toast(`Regla '${r.nombre}' ${!r.enabled ? "activada" : "desactivada"}.`, "ok");
            go("catalog");
        });
        $$("[data-del-sec]", $("#cat-sec-rules")).forEach(b => b.onclick = () => {
            const r = securityRules.find(x => x.id === Number(b.dataset.delSec));
            if (!r) return;
            confirmModal(
                `Eliminar regla · ${r.nombre}`,
                `¿Eliminar la regla '${r.nombre}' (${r.protocol.toUpperCase()} ${fmtPort(r)})? Los nuevos despliegues públicos dejarán de permitir este tráfico.`,
                "Eliminar",
                "danger",
                async () => {
                    await api("DELETE", `/slices/security-rules/${r.id}`);
                    toast(`Regla '${r.nombre}' eliminada.`, "ok");
                    go("catalog");
                }
            );
        });
    };
    renderSecurityRules();

    $("#new-sec-rule").onclick = () => {
        modal({
            title: "Nueva regla de seguridad (Puertos públicos)",
            wide: true,
            body: `
                <div class="grid form-3">
                    <label>Nombre<input id="sec-nombre" placeholder="ej. HTTPS Web" maxlength="80"></label>
                    <label>Dirección<select id="sec-dir">
                        <option value="ingress">ingress (Entrada)</option>
                        <option value="egress">egress (Salida)</option>
                    </select></label>
                    <label>Protocolo<select id="sec-proto">
                        <option value="tcp">TCP</option>
                        <option value="udp">UDP</option>
                        <option value="icmp">ICMP</option>
                    </select></label>
                </div>
                <div class="grid form-3" style="margin-top:8px">
                    <label>Puerto inicio<input id="sec-pmin" type="number" min="1" max="65535" value="443"></label>
                    <label>Puerto fin<input id="sec-pmax" type="number" min="1" max="65535" placeholder="Igual al inicio"></label>
                    <label>CIDR origen<input id="sec-cidr" value="0.0.0.0/0" placeholder="0.0.0.0/0"></label>
                </div>
                <label class="check" style="margin-top:10px"><input type="checkbox" id="sec-enabled" checked> Activa para nuevos despliegues</label>`,
            okText: "Crear regla",
            onOk: async () => {
                const nombre = $("#sec-nombre").value.trim();
                const direction = $("#sec-dir").value;
                const protocol = $("#sec-proto").value;
                const remote_cidr = $("#sec-cidr").value.trim() || "0.0.0.0/0";
                const enabled = $("#sec-enabled").checked;
                if (nombre.length < 2) return toast("Ingresa un nombre válido.", "err"), false;
                let port_min = null, port_max = null;
                if (protocol !== "icmp") {
                    const pmin = Number($("#sec-pmin").value);
                    const pmaxRaw = $("#sec-pmax").value.trim();
                    const pmax = pmaxRaw ? Number(pmaxRaw) : pmin;
                    if (!pmin || pmin < 1 || pmin > 65535 || pmax < pmin || pmax > 65535) {
                        return toast("Rango de puertos inválido (1..65535).", "err"), false;
                    }
                    port_min = pmin;
                    port_max = pmax;
                }
                await post("/slices/security-rules", { nombre, direction, protocol, port_min, port_max, remote_cidr, enabled });
                toast(`Regla '${nombre}' creada.`, "ok");
                go("catalog");
            },
        });
        $("#sec-proto").onchange = () => {
            const isIcmp = $("#sec-proto").value === "icmp";
            $("#sec-pmin").disabled = isIcmp;
            $("#sec-pmax").disabled = isIcmp;
        };
    };
}

function monColorBar(pct, tone = "") {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    const cls = p >= 90 ? "crit" : p >= 70 ? "warn" : tone;
    return `<div style="font-size:12px;font-weight:600">${p.toFixed(1)}%</div><div class="bar ${cls}"><span style="width:${p}%"></span></div>`;
}

function donutGauge(label, pct, detail, colorOverride = null) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    const r = 38, c = 2 * Math.PI * r;
    const offset = c * (1 - p / 100);
    const stroke = colorOverride || (p >= 90 ? "var(--red)" : p >= 70 ? "var(--yellow)" : "var(--primary)");
    return `<div class="stat" style="display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px">
        <div class="muted" style="font-weight:600">${esc(label)}</div>
        <svg width="96" height="96" viewBox="0 0 96 96">
            <circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--bg)" stroke-width="9"/>
            <circle cx="48" cy="48" r="${r}" fill="none" stroke="${stroke}" stroke-width="9"
                stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}"
                transform="rotate(-90 48 48)"/>
            <text x="48" y="53" text-anchor="middle" fill="var(--text)" font-size="18" font-weight="700">${p.toFixed(0)}%</text>
        </svg>
        <div class="sub" style="margin-top:0">${esc(detail)}</div>
    </div>`;
}

function renderDeployStepper(d) {
    const st = d.estado;
    const isEndBad = st === "FAILED" || st === "COMPENSATED" || st === "REJECTED";
    const s1 = d.approval_estado === "APPROVED" ? "done" : st === "REJECTED" ? "err" : "wait";
    const s2 = st === "PENDING" ? "" : (d.links_total || d.ports_total || d.nodes_total) ? "done" : isEndBad ? "warn" : "active";
    const netDone = (d.links_total + d.ports_total) > 0 && d.links_created >= d.links_total && d.ports_attached >= d.ports_total;
    const s3 = st === "PENDING" ? "" : netDone ? "done" : st === "IN_PROGRESS" ? "active" : isEndBad ? "err" : "";
    const vmDone = d.nodes_total > 0 && d.nodes_running >= d.nodes_total;
    const s4 = st === "PENDING" ? "" : vmDone ? "done" : (st === "IN_PROGRESS" && netDone) ? "active" : isEndBad ? "warn" : "";
    const s5 = st === "COMPLETED" ? "done" : st === "COMPENSATED" ? "warn" : (st === "FAILED" || st === "REJECTED") ? "err" : "";
    return `<div class="mon-stepper">
        <div class="mon-step ${s1}"><div class="mon-step-title">1. Solicitud</div><div class="mon-step-sub">${esc(d.approval_estado || "PENDING")}</div></div>
        <div class="mon-step ${s2}"><div class="mon-step-title">2. Plan y Reservas</div><div class="mon-step-sub">${st === "PENDING" ? "En espera" : "Placement · Red · VNC"}</div></div>
        <div class="mon-step ${s3}"><div class="mon-step-title">3. Enlaces y Puertos</div><div class="mon-step-sub">${d.links_created}/${d.links_total} enlaces · ${d.ports_attached}/${d.ports_total} puertos</div></div>
        <div class="mon-step ${s4}"><div class="mon-step-title">4. Máquinas Virtuales</div><div class="mon-step-sub">${d.nodes_running}/${d.nodes_total} RUNNING</div></div>
        <div class="mon-step ${s5}"><div class="mon-step-title">5. Resultado</div><div class="mon-step-sub">${esc(st)}</div></div>
    </div>`;
}

async function viewMonitoring(main) {
    if (S.rol !== "admin") return go("home");
    const host = location.hostname || "localhost";
    const grafanaUrl = `http://${host}:3001`;
    const promUrl = `http://${host}:9090`;
    const temporalUrl = `http://${host}:8080`;

    const tab = S.cache.monTab || "overview";
    const depFilter = S.cache.monDepFilter ?? "";
    const alertCat = S.cache.monAlertCat ?? "";
    const grafanaDash = {
        "g-temporal": { uid: "cloudg3-temporal", label: "Grafana: Orquestación" },
        "g-capacidad": { uid: "cloudg3-capacidad", label: "Grafana: Capacidad" },
        "g-infra": { uid: "cloudg3-infra", label: "Grafana: Infraestructura" },
        "g-logs": { uid: "cloudg3-logs", label: "Grafana: Logs (Loki)" },
    };
    const navTabs = [
        ["overview", "Resumen y Gráficas"],
        ["deployments", "Despliegues en Tiempo Real"],
        ["alerts", "Alertas"],
        ["g-temporal", "Grafana: Orquestación"],
        ["g-capacidad", "Grafana: Capacidad"],
        ["g-infra", "Grafana: Infraestructura"],
        ["g-logs", "Grafana: Logs (Loki)"],
    ];

    const renderMonitoring = async () => {
        if (S.view !== "monitoring") return;
        const activeTab = S.cache.monTab || "overview";
        const activeFilter = S.cache.monDepFilter ?? "";
        const [ov, deps] = await Promise.all([
            get("/cruds/monitoring/overview"),
            activeTab === "deployments"
                ? get(`/cruds/monitoring/deployments${activeFilter ? `?estado=${activeFilter}` : ""}`)
                : Promise.resolve(null),
        ]);
        if (S.view !== "monitoring") return;

        let depDetail = null;
        let depDetailErr = null;
        if (activeTab === "deployments" && S.cache.monSelectedDep) {
            try {
                depDetail = await get(`/cruds/monitoring/deployments/${S.cache.monSelectedDep}`);
            } catch (err) {
                depDetailErr = errorText(err);
            }
        }

        const targetsUp = (ov.targets || []).filter(t => t.up).length;
        const targetsTot = (ov.targets || []).length;
        const targetsPct = targetsTot > 0 ? (targetsUp / targetsTot) * 100 : 0;
        const firingAlerts = (ov.alerts || []).filter(a => a.state === "firing");
        const activeDeps = (ov.deployments_by_state || []).filter(x => x.estado === "PENDING" || x.estado === "IN_PROGRESS").reduce((s, x) => s + x.total, 0);
        const ipPct = ov.public_ips_total > 0 ? (ov.public_ips_used / ov.public_ips_total) * 100 : 0;
        const sucColor = ov.success_rate_pct >= 90 ? "var(--green)" : ov.success_rate_pct >= 70 ? "var(--yellow)" : "var(--red)";
        const tgtColor = targetsPct >= 100 ? "var(--green)" : targetsPct >= 75 ? "var(--yellow)" : "var(--red)";

        let bodyHtml = "";
        if (activeTab === "overview") {
            const depMap = Object.fromEntries((ov.deployments_by_state || []).map(x => [x.estado, x.total]));
            const segDefs = [
                ["COMPLETED", "Completados", "#3fb950"],
                ["IN_PROGRESS", "En progreso", "#4c8dff"],
                ["PENDING", "Pendientes", "#d29922"],
                ["COMPENSATED", "Compensados", "#f0883e"],
                ["FAILED", "Fallidos", "#f85149"],
                ["REJECTED", "Rechazados", "#a371f7"],
            ];
            const depTotal = segDefs.reduce((a, [k]) => a + (depMap[k] || 0), 0) || 1;
            const segHtml = segDefs.map(([k, , col]) => {
                const n = depMap[k] || 0;
                return n > 0 ? `<div class="mon-seg" title="${k}: ${n}" style="width:${(n / depTotal) * 100}%;background:${col}"></div>` : "";
            }).join("");
            const legHtml = segDefs.map(([k, lbl, col]) =>
                `<span><span class="mon-dot" style="background:${col}"></span>${lbl}: <strong>${depMap[k] || 0}</strong></span>`
            ).join("");

            const osEntries = Object.entries(ov.openstack_apis || {});
            bodyHtml = `
                <div class="grid cols-4" style="margin-bottom:18px">
                    ${donutGauge("Éxito de despliegues", ov.success_rate_pct, `${depMap.COMPLETED || 0} completados · ${activeDeps} activos`, sucColor)}
                    ${donutGauge("Servicios Prometheus", targetsPct, `${targetsUp} / ${targetsTot} targets UP`, tgtColor)}
                    ${donutGauge("RAM Servidor app", ov.app_host ? ov.app_host.ram_pct : 0, ov.app_host ? `CPU ${ov.app_host.cpu_pct}% · Disco ${ov.app_host.disk_pct}%` : "Esperando node-exporter")}
                    ${donutGauge("Pool IPs Públicas", ipPct, `${ov.public_ips_used} / ${ov.public_ips_total} (10.60.5.0/24)`)}
                </div>

                <div class="grid cols-2">
                    <div class="card">
                        <div class="card-head"><h3>Distribución de despliegues y Temporal</h3><span class="badge ${ov.temporal_connected ? "b-green" : "b-red"}">${ov.temporal_connected ? "Temporal OK" : "Temporal sin conexión"}</span></div>
                        <div class="mon-seg-bar">${segHtml || '<div class="mon-seg" style="width:100%;background:var(--border)"></div>'}</div>
                        <div class="mon-legend">${legHtml}</div>
                        <h4 style="margin:16px 0 8px;font-size:13px;color:var(--muted)">Colas y Workers activos en Temporal</h4>
                        <div class="mon-queue-grid">${(ov.queues || []).map(q => `
                            <div class="mon-queue-item">
                                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                                    <strong style="font-size:12px">${esc(q.queue)}</strong>
                                    <span class="badge ${q.workers_online > 0 ? "b-green" : "b-red"}">${q.workers_online} worker${q.workers_online === 1 ? "" : "s"}</span>
                                </div>
                                <div class="muted" style="font-size:11px;overflow:hidden;text-overflow:ellipsis">${esc(q.identities.join(", ") || "Sin pollers activos")}</div>
                            </div>`).join("") || `<div class="muted">Sin datos de colas.</div>`}
                        </div>
                        ${osEntries.length ? `<div style="margin-top:14px"><span class="muted" style="font-size:12px">APIs OpenStack HeadNode: </span>${osEntries.map(([k, ok]) => `<span class="badge ${ok ? "b-green" : "b-red"}" style="margin-right:4px">${esc(k)}</span>`).join("")}</div>` : ""}
                    </div>

                    <div class="card">
                        <div class="card-head"><h3>Capacidad por Zona: Reservado vs. Uso Físico Real</h3><span class="muted">BD vs. infra-exporter</span></div>
                        <div class="mon-dual-row">${(ov.zones || []).map(z => `
                            <div class="mon-zone-box">
                                <div class="card-head" style="margin-bottom:6px">
                                    <div><strong>${esc(z.zona)}</strong> <span class="badge ${z.cluster === "openstack" ? "b-purple" : "b-blue"}">${esc(z.cluster)}</span></div>
                                    <span class="muted">${z.servers_up}/${z.servers_total} nodos online${z.vms_running_real != null ? ` · ${z.vms_running_real} QEMU` : ""}</span>
                                </div>
                                <div class="mon-mini-bars">
                                    <div><div class="muted">RAM Reservada</div>${monColorBar(z.reserved_ram_pct, "purple")}</div>
                                    <div><div class="muted">RAM Física Real</div>${z.real_ram_pct != null ? monColorBar(z.real_ram_pct, "ok") : `<div class="muted">—</div>`}</div>
                                    <div><div class="muted">CPU Física Real</div>${z.real_cpu_pct != null ? monColorBar(z.real_cpu_pct, "ok") : `<div class="muted">—</div>`}</div>
                                    <div><div class="muted">Disco Físico</div>${z.real_disk_pct != null ? monColorBar(z.real_disk_pct, "ok") : `<div class="muted">—</div>`}</div>
                                </div>
                            </div>`).join("")}
                        </div>
                    </div>
                </div>

                <div class="grid cols-2">
                    <div class="card">
                        <div class="card-head"><h3>Servidores Físicos (Linux + OpenStack)</h3><span class="muted">Medición directa vía Gateway</span></div>
                        ${(ov.hosts || []).length ? `<div class="table-wrap"><table><thead><tr>
                            <th>Host</th><th>IP</th><th>Zona</th><th>Estado</th><th>CPU</th><th>RAM</th><th>Disco</th><th>VMs</th>
                        </tr></thead><tbody>${ov.hosts.map(h => `<tr>
                            <td><strong>${esc(h.host_id)}</strong> <span class="muted">(${esc(h.role)})</span></td>
                            <td>${esc(h.ip)}</td><td>${esc(h.zona)}</td>
                            <td>${h.up ? `<span class="badge b-green">UP</span>` : `<span class="badge b-red">DOWN</span>`}</td>
                            <td>${h.up ? `${h.cpu_pct}%` : "—"}</td>
                            <td>${h.up ? `${h.ram_pct}%` : "—"}</td>
                            <td>${h.up ? `${h.disk_pct}%` : "—"}</td>
                            <td>${h.up ? h.vms_running : "—"}</td>
                        </tr>`).join("")}</tbody></table></div>` : `<div class="empty">Sin métricas de nodos físicos aún (revisa infra-exporter).</div>`}
                    </div>

                    <div class="card">
                        <div class="card-head"><h3>Top Contenedores en servidor app</h3><span class="muted">Consumo RAM / CPU</span></div>
                        ${(ov.containers || []).length ? `<div class="table-wrap"><table><thead><tr>
                            <th>Contenedor</th><th>RAM</th><th>CPU</th>
                        </tr></thead><tbody>${ov.containers.map(c => `<tr>
                            <td><code>${esc(c.name)}</code></td>
                            <td><strong>${c.ram_mb.toFixed(0)} MB</strong></td>
                            <td>${c.cpu_pct.toFixed(1)}%</td>
                        </tr>`).join("")}</tbody></table></div>` : `<div class="empty">Esperando métricas de cAdvisor.</div>`}
                    </div>
                </div>`;
        } else if (activeTab === "deployments") {
            const depStates = ["", "IN_PROGRESS", "PENDING", "COMPLETED", "COMPENSATED", "FAILED", "REJECTED"];
            const detailCardHtml = depDetailErr
                ? `<div class="card" style="border-color:var(--red)"><div class="card-head"><h3>No se pudo cargar el detalle</h3><button class="btn small" id="close-dep-detail">Cerrar</button></div><p class="error">${esc(depDetailErr)}</p></div>`
                : depDetail
                    ? `<div class="card" style="border-color:var(--primary)">
                        <div class="card-head">
                            <div class="actions" style="align-items:center">
                                <h3>Despliegue #${depDetail.id} · ${esc(depDetail.slice_nombre)}</h3>
                                ${badge(depDetail.estado)}
                                ${depDetail.temporal_status ? `<span class="badge b-purple">Temporal: ${esc(depDetail.temporal_status)}</span>` : ""}
                            </div>
                            <div class="actions">
                                ${depDetail.workflow_id ? `<a class="btn small" href="${esc(`${temporalUrl}/namespaces/default/workflows/${encodeURIComponent(depDetail.workflow_id)}${depDetail.run_id ? `/${encodeURIComponent(depDetail.run_id)}` : ""}/history`)}" target="_blank" rel="noopener">Abrir en Temporal UI ↗</a>` : ""}
                                <button class="btn small" id="close-dep-detail">Cerrar</button>
                            </div>
                        </div>
                        <p class="muted">Usuario: ${esc(depDetail.usuario_codigo)} · Cluster: ${esc(depDetail.cluster)} (${esc(depDetail.zona)}) · Workflow: <code>${esc(depDetail.workflow_id || "—")}</code></p>
                        ${renderDeployStepper(depDetail)}
                        ${["FAILED", "COMPENSATED", "REJECTED"].includes(depDetail.estado) && depDetail.error_message ? `<div class="card" style="border-color:var(--red);background:rgba(248,81,73,.07);margin-bottom:14px"><strong style="color:var(--red)">Detalle del fallo:</strong> <span>${esc(depDetail.error_message)}</span></div>` : ""}
                        <h4 style="margin-bottom:8px;font-size:13px;color:var(--muted)">Historial de actividades en Temporal (${depDetail.steps.length})</h4>
                        ${depDetail.steps.length ? `<div class="table-wrap"><table><thead><tr>
                            <th>Evento</th><th>Actividad</th><th>Cola Temporal</th><th>Worker</th><th>Estado</th><th>Intento</th><th>Duración</th><th>Error</th>
                        </tr></thead><tbody>${depDetail.steps.map(s => `<tr>
                            <td>#${s.event_id}</td>
                            <td><strong>${esc(s.activity_type)}</strong> <span class="muted">(${esc(s.activity_id)})</span></td>
                            <td><span class="badge ${s.task_queue === "openstack-queue" ? "b-purple" : s.task_queue === "linux-queue" ? "b-blue" : "b-gray"}">${esc(s.task_queue)}</span></td>
                            <td class="muted">${esc(s.worker_identity || "—")}</td>
                            <td>${badge(s.status)}</td>
                            <td>${s.attempt}</td>
                            <td>${s.duration_ms != null ? `${s.duration_ms} ms` : "—"}</td>
                            <td>${s.error ? `<span style="color:var(--red)">${esc(s.error)}</span>` : `<span class="muted">—</span>`}</td>
                        </tr>`).join("")}</tbody></table></div>` : `<div class="empty">Sin eventos de actividad disponibles desde Temporal todavía.</div>`}
                    </div>`
                    : "";
            bodyHtml = `
                <div class="page-head" style="margin-bottom:14px">
                    <div class="tabs" style="margin-bottom:0">${depStates.map(s => `<button class="tab ${s === activeFilter ? "active" : ""}" data-dep-f="${s}">${s || "Todos"}</button>`).join("")}</div>
                    <span class="muted">Actualización automática cada 5 s · Seguimiento en vivo desde Temporal + PostgreSQL</span>
                </div>
                ${detailCardHtml}
                <div class="card">
                    ${(deps || []).length ? `<div class="table-wrap"><table><thead><tr>
                        <th>#</th><th>Slice</th><th>Usuario</th><th>Cluster / Zona</th><th>Tipo</th><th>Estado</th><th>Actividad Temporal</th><th>Avance</th><th>Duración</th><th></th>
                    </tr></thead><tbody>${deps.map(d => `<tr>
                        <td><strong>#${d.id}</strong></td>
                        <td>${esc(d.slice_nombre)}</td>
                        <td>${esc(d.usuario_codigo)}</td>
                        <td><span class="badge ${d.cluster === "openstack" ? "b-purple" : "b-blue"}">${esc(d.cluster)}</span> <span class="muted">${esc(d.zona)}</span></td>
                        <td>${badge(d.tipo)}</td>
                        <td>${badge(d.estado)}</td>
                        <td>${d.current_activity ? `<span class="badge b-blue">${esc(d.current_activity)}</span>` : d.temporal_status ? badge(d.temporal_status) : `<span class="muted">${esc(d.workflow_id || "—")}</span>`}</td>
                        <td class="muted">${d.links_created}/${d.links_total} enl · ${d.ports_attached}/${d.ports_total} pto · ${d.nodes_running}/${d.nodes_total} VMs</td>
                        <td>${d.duration_seconds != null ? `${d.duration_seconds}s` : "—"}</td>
                        <td><button class="btn small ${S.cache.monSelectedDep === d.id ? "primary" : ""}" data-inspect-dep="${d.id}">${S.cache.monSelectedDep === d.id ? "Viendo" : "Detalle"}</button></td>
                    </tr>`).join("")}</tbody></table></div>` : `<div class="empty">No hay despliegues para este filtro.</div>`}
                </div>`;
        } else if (activeTab === "alerts") {
            const allAlerts = ov.alerts || [];
            const activeCat = S.cache.monAlertCat ?? "";
            const stateRank = s => (s === "firing" ? 0 : s === "pending" ? 1 : 2);
            const catBadges = { PLATAFORMA: "b-blue", INFRA: "b-purple", CAPACIDAD: "b-yellow", DESPLIEGUE: "b-orange", USUARIOS: "b-gray" };
            const catTabs = [["", "Todas"], ["DESPLIEGUE", "DESPLIEGUE"], ["USUARIOS", "USUARIOS"], ["INFRA", "INFRA"], ["CAPACIDAD", "CAPACIDAD"], ["PLATAFORMA", "PLATAFORMA"]];
            const alerts = allAlerts
                .filter(a => !activeCat || a.category === activeCat)
                .slice()
                .sort((a, b) => stateRank(a.state) - stateRank(b.state));
            bodyHtml = `
                <div class="card">
                    <div class="card-head"><h3>Reglas de Alerta (Prometheus)</h3><span class="badge ${firingAlerts.length ? "b-red" : "b-green"}">${firingAlerts.length} activas</span></div>
                    <div class="tabs" style="margin-bottom:12px">${catTabs.map(([id, lbl]) => `<button class="tab ${id === activeCat ? "active" : ""}" data-alert-cat="${esc(id)}">${esc(lbl)}</button>`).join("")}</div>
                    ${alerts.length ? `<div class="table-wrap"><table><thead><tr>
                        <th>Categoría</th><th>Alerta</th><th>Severidad</th><th>Estado</th><th>Resumen</th><th>Detalle</th>
                    </tr></thead><tbody>${alerts.map(a => {
                        const isActive = a.state === "firing" || a.state === "pending";
                        const whenText = isActive && a.active_at
                            ? `<div class="muted" style="font-size:11px;margin-top:4px">Desde ${fmtDate(a.active_at)}</div>`
                            : a.last_evaluation
                                ? `<div class="muted" style="font-size:11px;margin-top:4px">Eval. ${fmtDate(a.last_evaluation)}</div>`
                                : "";
                        const actionNote = isActive && a.action
                            ? `<div style="margin-top:6px;padding:6px 10px;border-left:3px solid ${a.severity === "critical" ? "var(--red)" : "var(--yellow)"};background:${a.severity === "critical" ? "rgba(239,68,68,.08)" : "rgba(245,158,11,.08)"};border-radius:4px;font-size:12px;color:var(--text)"><strong>Acción recomendada:</strong> ${esc(a.action)}</div>`
                            : "";
                        return `<tr>
                            <td><span class="badge ${catBadges[a.category] || "b-gray"}">${esc(a.category || "GENERAL")}</span></td>
                            <td><strong>${esc(a.name)}</strong></td>
                            <td><span class="badge ${a.severity === "critical" ? "b-red" : "b-yellow"}">${esc(a.severity)}</span></td>
                            <td>${a.state === "firing" ? badge("FIRING") : a.state === "pending" ? badge("PENDING") : `<span class="badge b-green">OK</span>`}${whenText}</td>
                            <td>${esc(a.summary || "—")}</td>
                            <td class="muted"><div>${esc(a.description || "—")}</div>${actionNote}</td>
                        </tr>`;
                    }).join("")}</tbody></table></div>` : `<div class="empty">${allAlerts.length ? "No hay alertas para esta categoría." : "Prometheus no reportó reglas configuradas todavía."}</div>`}
                </div>`;
        } else if (grafanaDash[activeTab]) {
            const d = grafanaDash[activeTab];
            const src = `${grafanaUrl}/d/${d.uid}?orgId=1&kiosk&theme=dark&refresh=10s`;
            bodyHtml = `
                <div class="card">
                    <div class="card-head">
                        <h3>${esc(d.label)}</h3>
                        <a class="btn small" href="${esc(src)}" target="_blank" rel="noopener">Pantalla completa ↗</a>
                    </div>
                    <iframe src="${esc(src)}" style="width:100%;height:700px;border:1px solid var(--border);border-radius:8px;background:var(--bg)"></iframe>
                </div>`;
        }

        main.innerHTML = `
            <div class="page-head">
                <div>
                    <h2>Centro de Monitoreo y Observabilidad</h2>
                    <p class="muted">Exclusivo Administrador · Prometheus, Temporal, Loki e Infraestructura</p>
                </div>
                <div class="actions">
                    <span class="badge ${ov.prometheus_connected ? "b-green" : "b-red"}">Prometheus</span>
                    <span class="badge ${ov.temporal_connected ? "b-green" : "b-red"}">Temporal</span>
                    <span class="badge ${firingAlerts.length ? "b-red" : "b-green"}">${firingAlerts.length} alertas</span>
                    <a class="btn small" href="${esc(`${grafanaUrl}/dashboards`)}" target="_blank" rel="noopener">Grafana ↗</a>
                    <a class="btn small" href="${esc(`${promUrl}/targets`)}" target="_blank" rel="noopener">Prometheus ↗</a>
                    <a class="btn small" href="${esc(`${temporalUrl}/namespaces/default/workflows`)}" target="_blank" rel="noopener">Temporal UI ↗</a>
                    <button class="btn small primary" id="mon-reload">Actualizar</button>
                </div>
            </div>
            <div class="tabs">${navTabs.map(([id, lbl]) => `<button class="tab ${id === activeTab ? "active" : ""}" data-mon-tab="${id}">${esc(lbl)}</button>`).join("")}</div>
            ${bodyHtml}`;

        $("#mon-reload").onclick = () => renderMonitoring().catch(err => toast(errorText(err), "err"));
        $$("[data-mon-tab]", main).forEach(b => b.onclick = () => {
            S.cache.monTab = b.dataset.monTab;
            renderMonitoring().catch(err => toast(errorText(err), "err"));
        });
        $$("[data-dep-f]", main).forEach(b => b.onclick = () => {
            S.cache.monDepFilter = b.dataset.depF;
            S.cache.monSelectedDep = null;
            renderMonitoring().catch(err => toast(errorText(err), "err"));
        });
        $$("[data-alert-cat]", main).forEach(b => b.onclick = () => {
            S.cache.monAlertCat = b.dataset.alertCat;
            renderMonitoring().catch(err => toast(errorText(err), "err"));
        });
        $$("[data-inspect-dep]", main).forEach(b => b.onclick = () => {
            S.cache.monSelectedDep = Number(b.dataset.inspectDep);
            renderMonitoring().catch(err => toast(errorText(err), "err"));
        });
        if ($("#close-dep-detail")) $("#close-dep-detail").onclick = () => {
            S.cache.monSelectedDep = null;
            renderMonitoring().catch(err => toast(errorText(err), "err"));
        };
    };

    S.cache.monTab = tab;
    S.cache.monDepFilter = depFilter;
    S.cache.monAlertCat = alertCat;
    await renderMonitoring();
    startPolling(() => {
        if (S.view !== "monitoring") return;
        if (grafanaDash[S.cache.monTab || "overview"]) return;
        renderMonitoring().catch(() => {});
    });
}

$("#login-form").addEventListener("submit", login);
$("#logout-btn").onclick = logout;
$("#modal").addEventListener("click", e => { if (e.target.id === "modal") $("#modal").classList.add("hidden"); });

if (S.token) {
    renderShell();
    go(S.rol === "admin" ? "monitoring" : "home");
}
