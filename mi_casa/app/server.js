// Mi Casa — servidor propio para controlar Nuki, Reolink, Shelly y Ring sin Home Assistant.
// Corre como complemento (add-on) en el Home Assistant Green, pero no usa HA para nada.
import express from "express";
import httpProxy from "http-proxy";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { interpretar, hecho, esSi } from "./voz.js";
import { arrancarHomeKit, estadoHomeKit } from "./homekit.js";
import { arrancarCoche } from "./coche.js";
import { arrancarLuz } from "./luz.js";
import { arrancarFacturas } from "./facturas.js";
import { arrancarPiscina } from "./piscina.js";
import { arrancarIA } from "./ia.js";
import { arrancarIpFija } from "./ipfija.js";
import { arrancarEnergia } from "./energia.js";
import { arrancarAvisos } from "./avisos.js";
import { arrancarConsumos } from "./consumos.js";
import { arrancarSurf } from "./surf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.DATA_DIR || "/data";
const PORT = Number(process.env.PORT || 8099);
const GO2RTC_BIN = process.env.GO2RTC_BIN || "/usr/local/bin/go2rtc";
fs.mkdirSync(DATA, { recursive: true });

/* ---------------- almacenamiento sencillo en /data ---------------- */
const file = (n) => path.join(DATA, n);
function load(n, def) { try { return JSON.parse(fs.readFileSync(file(n), "utf8")); } catch { return def; } }
function save(n, v) { const tmp = file(n) + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(v, null, 2)); fs.renameSync(tmp, file(n)); }

const opts = Object.assign({
  pin: "", nuki_token: "", shelly_cloud_server: "", shelly_cloud_key: "",
  reolink_user: "admin", reolink_password: "", gemini_key: "", tavily_key: "", demo: false,
}, load("options.json", {}));

let ubicaciones = load("ubicaciones.json", [
  { id: "casa", nombre: "Casa", emoji: "🏠" },
  { id: "caravana", nombre: "Caravana", emoji: "🚐" },
  { id: "carino", nombre: "Cariño", emoji: "🏢" },
]);
let dispositivos = load("dispositivos.json", []);
let personas = load("personas.json", ["Diego", "Alba"]);
let eventos = load("eventos.json", []).filter((e) => !/^Nuki Web/i.test(e.texto || "")); // limpia los avisos viejos de "Nuki Web ()"
let sesiones = load("sesiones.json", {});
let secretos = load("secretos.json", {}); // token de Ring (se renueva solo) y llave de Siri
if (!secretos.voz_token) { secretos.voz_token = crypto.randomBytes(18).toString("base64url"); save("secretos.json", secretos); }

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const oyentes = new Set(); // pantallas conectadas en directo (tablet del salón, móviles abiertos)
function emitir(obj) { const linea = `data: ${JSON.stringify(obj)}\n\n`; for (const r of oyentes) { try { r.write(linea); } catch {} } }
function evento(e) {
  const { voz, ...resto } = e;
  const ev = { id: crypto.randomUUID(), ts: Date.now(), ...resto };
  eventos.unshift(ev);
  eventos = eventos.slice(0, 400);
  save("eventos.json", eventos);
  emitir(ev);
  if (voz) hablar(voz, ev.tipo);
}
// VOZ: la tablet dice en alto lo que pasa (voz de Google de Home Assistant, en español)
const audios = new Map(); // id -> mp3 (los últimos)
async function hablar(texto, tipo) {
  let audio = null;
  try {
    const motor = (await ha("/states")).map((x) => x.entity_id).filter((i) => i.startsWith("tts.")).sort((a) => (a.includes("google") ? -1 : 1))[0];
    if (!motor) throw new Error("sin voz en Home Assistant");
    const r = await ha("/tts_get_url", { engine_id: motor, message: texto, language: "es", cache: true });
    const ruta = r.path || new URL(r.url).pathname;
    const base = haBase ? haBase.replace(/\/api$/, "") : null;
    const mp3 = await fetchT(base + ruta, { headers: { Authorization: `Bearer ${HA_TOKEN}` } }, 10000);
    if (!mp3.ok) throw new Error(`HTTP ${mp3.status}`);
    const id = crypto.randomUUID().slice(0, 12);
    audios.set(id, Buffer.from(await mp3.arrayBuffer()));
    while (audios.size > 30) audios.delete(audios.keys().next().value);
    audio = `/api/voz-audio/${id}`;
  } catch (e) { log("Voz:", e.message); }
  emitir({ tipo: "voz", de: tipo, texto, audio }); // sin audio, la tablet lo intenta con su propia voz
}


// voz de Home Assistant → mp3 guardado aquí (lo usa el asistente de IA como plan B)
async function vozMp3(texto) {
  const motor = (await ha("/states")).map((x) => x.entity_id).filter((i) => i.startsWith("tts.")).sort((a) => (a.includes("google") ? -1 : 1))[0];
  if (!motor) throw new Error("sin voz en Home Assistant");
  const r = await ha("/tts_get_url", { engine_id: motor, message: texto, language: "es", cache: true });
  const ruta = r.path || new URL(r.url).pathname, base = haBase ? haBase.replace(/\/api$/, "") : null;
  const mp3 = await fetchT(base + ruta, { headers: { Authorization: `Bearer ${HA_TOKEN}` } }, 10000);
  if (!mp3.ok) throw new Error(`HTTP ${mp3.status}`);
  const id = crypto.randomUUID().slice(0, 12); audios.set(id, Buffer.from(await mp3.arrayBuffer()));
  while (audios.size > 30) audios.delete(audios.keys().next().value);
  return `/api/voz-audio/${id}`;
}
// resumen de la casa para el asistente (solo lectura)
async function contextoCasa() {
  const L = [], f1 = (x) => (x == null ? "?" : (Math.round(x * 10) / 10).toString().replace(".", ","));
  L.push("Fecha y hora: " + new Date().toLocaleString("es-ES", { timeZone: "Europe/Madrid", dateStyle: "full", timeStyle: "short" }));
  try { const t = await obtenerTiempo(...SITIOS.casa), h = t.dias?.[0] || {};
    L.push(`Tiempo en casa: ${f1(t.ahora?.temp)} °C ahora, máx ${f1(h.max)} / mín ${f1(h.min)}, prob. lluvia hoy ${h.lluvia ?? "?"} %, viento ${f1(t.ahora?.viento)} km/h.`);
    const prox = (t.horas || []).filter((x) => Date.parse(x.hora) > Date.now() - 3600000).slice(0, 12).map((x) => `${x.hora.slice(11, 13)}h ${f1(x.temp)}° ${x.lluvia ?? 0}% ${f1(x.mm)}mm`).join("; ");
    if (prox) L.push("Próximas horas (hora temp prob_lluvia mm): " + prox);
    if (t.dias?.length > 1) L.push("Próximos días: " + t.dias.slice(1, 6).map((d) => `${d.fecha} ${f1(d.min)}–${f1(d.max)}° lluvia ${d.lluvia ?? 0}%`).join("; "));
  } catch {}
  try { const st = await ha("/states"), v = (id) => { const e = st.find((x) => x.entity_id === id); const n = parseFloat(e?.state); return Number.isFinite(n) ? n : null; };
    for (const e of st.filter((x) => /^sensor\..+_odometer$/.test(x.entity_id))) { const b = e.entity_id.slice(7, -9), soc = v(`sensor.${b}_state_of_charge`);
      L.push(soc != null ? `Coche ${b.toUpperCase()} (Mercedes eCitan eléctrica): batería ${f1(soc)} %, autonomía ${f1(v(`sensor.${b}_range_electric`))} km, ${f1(v(`sensor.${b}_odometer`))} km totales.`
        : `Coche ${b.toUpperCase()} (Mercedes GLC): depósito ${f1(v(`sensor.${b}_fuel_level`))} %, autonomía ${f1(v(`sensor.${b}_range_liquid`))} km, media desde siempre ${f1(v(`sensor.${b}_liquid_consumption_reset`))} L/100 km.`); }
    const est = st.find((x) => /^climate\.estufa/.test(x.entity_id)); if (est) L.push(`Estufa de pellets: ${est.state}, temperatura del aire ${est.attributes?.current_temperature ?? "?"} °C.`);
  } catch {}
  try { const a = globalThis.energiaAhora?.(); if (a) L.push("Consumo eléctrico ahora (kW): " + Object.entries(a).filter(([, x]) => x != null).map(([k, x]) => `${k} ${f1(x)}`).join(", ")); } catch {}
  return L.join("\n");
}

// enciende la pantalla de las tablets con Fully Kiosk (integración de Home Assistant) y trae el panel al frente
async function despertarTablets() {
  try {
    const t = await ha("/template", { template: "{{ integration_entities('fully_kiosk') | join(',') }}" });
    const ids = String(t || "").match(/[a-z_]+\.[a-z0-9_]+/g) || [];
    const pant = ids.filter((i) => /^switch\..+_pantalla$/.test(i)), frente = ids.filter((i) => /^button\..+_traer_al_primer_plano$/.test(i));
    if (pant.length) await ha("/services/switch/turn_on", { entity_id: pant });
    if (frente.length) await ha("/services/button/press", { entity_id: frente });
  } catch (e) { log("Tablets:", e.message); }
}

/* ---------------- utilidades HTTP ---------------- */
async function fetchT(url, init = {}, ms = 6000) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...init, signal: ac.signal }); } finally { clearTimeout(t); }
}
async function getJson(url, init, ms) {
  const r = await fetchT(url, init, ms);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ================================================================
   SHELLY — local (Gen1 y Gen2/3/4) y nube (Shelly Cloud)
   ================================================================ */
const shellyGen = new Map(); // ip -> 1|2
async function shellyDetect(ip) {
  if (shellyGen.has(ip)) return shellyGen.get(ip);
  const j = await getJson(`http://${ip}/shelly`, {}, 4000);
  const g = j.gen && j.gen >= 2 ? 2 : 1;
  shellyGen.set(ip, g); return g;
}
const esPersiana = (d) => d.tipo === "persiana";

// ARRANQUE TRAS UN CORTE DE LUZ: cada Shelly con relé tiene que volver solo como debe, sin que nadie toque nada.
//  - congelador y lavadora: SIEMPRE encendidos al volver la luz ("on")
//  - bombas de la piscina y otros enchufes: como estaban antes del corte ("restore_last")
//  - portal (y persianas): APAGADO ("off"), para que un corte nunca abra el portal
// Se revisa al arrancar y cada 6 h (por si se resetea alguno o cambia de IP); solo se cambia lo que no esté bien.
const ARRANQUE_IPS = () => {
  const out = new Map(), e = load("energia_cfg.json", { fuentes: {} }).fuentes || {};
  for (const [id, f] of Object.entries(e)) if (f?.ip && ["congelador", "lavadora", "piscina"].includes(id)) out.set(f.ip, { nombre: id, quiero: id === "piscina" ? "restore_last" : "on", canal: f.canal || 0 });
  for (const d of dispositivos) if (d.marca === "shelly" && d.ip) out.set(d.ip, { nombre: d.nombre, quiero: d.tipo === "portal" || d.tipo === "cancela" || esPersiana(d) ? "off" : d.tipo === "depuradora" ? "restore_last" : (out.get(d.ip)?.quiero || "restore_last"), canal: Number(d.canal || 0), tipo: d.tipo });
  return out;
};
const arranqueEstado = {};
async function asegurarArranque() {
  for (const [ip, q] of ARRANQUE_IPS()) {
    try {
      const g = await shellyDetect(ip);
      if (q.tipo === "persiana") { arranqueEstado[ip] = { ...q, ip, ahora: "persiana (no aplica)" }; continue; }
      if (g >= 2) {
        const c = await getJson(`http://${ip}/rpc/Switch.GetConfig?id=${q.canal}`, {}, 4000);
        let ahora = c.initial_state;
        if (q.tipo === "cancela" && (!c.auto_off || c.auto_off_delay !== 3)) { await getJson(`http://${ip}/rpc/Switch.SetConfig?id=${q.canal}&config=${encodeURIComponent(JSON.stringify({ auto_off: true, auto_off_delay: 3, auto_on: false }))}`, {}, 4000); log(`Cancela (${ip}): apagado automático a los 3 s`); }
        if (ahora !== q.quiero) { await getJson(`http://${ip}/rpc/Switch.SetConfig?id=${q.canal}&config=${encodeURIComponent(JSON.stringify({ initial_state: q.quiero }))}`, {}, 4000); log(`Arranque tras corte: ${q.nombre} (${ip}) ${ahora} → ${q.quiero}`); ahora = q.quiero; }
        arranqueEstado[ip] = { ...q, ip, ahora };
      } else {
        const gen1 = { on: "on", off: "off", restore_last: "last" }[q.quiero];
        const c = await getJson(`http://${ip}/settings/relay/${q.canal}`, {}, 4000);
        let ahora = c.default_state;
        if (ahora !== gen1) { await getJson(`http://${ip}/settings/relay/${q.canal}?default_state=${gen1}`, {}, 4000); log(`Arranque tras corte: ${q.nombre} (${ip}) ${ahora} → ${gen1}`); ahora = gen1; }
        arranqueEstado[ip] = { ...q, ip, ahora };
      }
    } catch (e) { arranqueEstado[ip] = { ...q, ip, error: e.message }; }
  }
}
setTimeout(() => asegurarArranque().catch(() => {}), 90000);
setInterval(() => asegurarArranque().catch(() => {}), 6 * 3600000);

async function shellyLocalEstado(d) {
  const c = Number(d.canal || 0), g = await shellyDetect(d.ip);
  if (g === 2) {
    if (esPersiana(d)) {
      const s = await getJson(`http://${d.ip}/rpc/Cover.GetStatus?id=${c}`);
      return { online: true, posicion: s.current_pos ?? null, movimiento: s.state, potencia: s.apower ?? null };
    }
    const s = await getJson(`http://${d.ip}/rpc/Switch.GetStatus?id=${c}`);
    return { online: true, on: !!s.output, potencia: s.apower ?? null, temperatura: s.temperature?.tC ?? null };
  }
  const s = await getJson(`http://${d.ip}/status`);
  if (esPersiana(d)) {
    const r = (s.rollers || [])[c] || {};
    return { online: true, posicion: r.current_pos ?? null, movimiento: r.state, potencia: r.power ?? null };
  }
  const r = (s.relays || [])[c] || {}, m = (s.meters || s.emeters || [])[c] || {};
  return { online: true, on: !!r.ison, potencia: m.power ?? null };
}
async function shellyLocalAccion(d, a, v) {
  const c = Number(d.canal || 0), g = await shellyDetect(d.ip);
  let url;
  if (g === 2) {
    if (esPersiana(d)) url = a === "posicion" ? `Cover.GoToPosition?id=${c}&pos=${Number(v)}` : `Cover.${{ abrir: "Open", cerrar: "Close", parar: "Stop" }[a]}?id=${c}`;
    else url = a === "alternar" ? `Switch.Toggle?id=${c}` : `Switch.Set?id=${c}&on=${a === "encender"}`;
    url = `http://${d.ip}/rpc/${url}`;
  } else {
    if (esPersiana(d)) url = a === "posicion" ? `roller/${c}?go=to_pos&roller_pos=${Number(v)}` : `roller/${c}?go=${{ abrir: "open", cerrar: "close", parar: "stop" }[a]}`;
    else url = `relay/${c}?turn=${{ encender: "on", apagar: "off", alternar: "toggle" }[a]}`;
    url = `http://${d.ip}/${url}`;
  }
  const r = await fetchT(url); if (!r.ok) throw new Error(`Shelly respondió ${r.status}`);
}

// Nube: la API de Shelly Cloud permite ~1 petición por segundo, así que van en cola.
let cloudCola = Promise.resolve();
function shellyCloud(ruta, params) {
  const run = async () => {
    if (!opts.shelly_cloud_server || !opts.shelly_cloud_key) throw new Error("Falta la clave de Shelly Cloud en la configuración");
    const base = opts.shelly_cloud_server.startsWith("http") ? opts.shelly_cloud_server : `https://${opts.shelly_cloud_server}`;
    const body = new URLSearchParams({ ...params, auth_key: opts.shelly_cloud_key });
    const j = await getJson(`${base.replace(/\/$/, "")}${ruta}`, { method: "POST", body }, 8000);
    await sleep(1100);
    if (!j.isok) throw new Error("Shelly Cloud: " + JSON.stringify(j.errors || j));
    return j.data;
  };
  const p = cloudCola.then(run, run); cloudCola = p.catch(() => {}); return p;
}
const cloudCache = new Map();
async function shellyCloudEstado(d) {
  const hit = cloudCache.get(d.cloudId);
  let ds = hit && Date.now() - hit.t < 15000 ? hit.v : null;
  if (!ds) { const data = await shellyCloud("/device/status", { id: d.cloudId }); ds = data.device_status; cloudCache.set(d.cloudId, { t: Date.now(), v: ds }); }
  const c = Number(d.canal || 0), online = ds.cloud?.connected !== false;
  if (ds[`cover:${c}`]) { const s = ds[`cover:${c}`]; return { online, posicion: s.current_pos ?? null, movimiento: s.state, potencia: s.apower ?? null }; }
  if (ds[`switch:${c}`]) { const s = ds[`switch:${c}`]; return { online, on: !!s.output, potencia: s.apower ?? null }; }
  if (ds.rollers) { const r = ds.rollers[c] || {}; return { online, posicion: r.current_pos ?? null, movimiento: r.state, potencia: r.power ?? null }; }
  const r = (ds.relays || [])[c] || {}, m = (ds.meters || [])[c] || {};
  return { online, on: !!r.ison, potencia: m.power ?? null };
}
async function shellyCloudAccion(d, a, v) {
  const c = String(d.canal || 0); cloudCache.delete(d.cloudId);
  if (esPersiana(d)) {
    if (a === "posicion") return shellyCloud("/device/relay/roller/settings/topos", { id: d.cloudId, channel: c, pos: String(Number(v)) });
    return shellyCloud("/device/relay/roller/control", { id: d.cloudId, channel: c, direction: { abrir: "open", cerrar: "close", parar: "stop" }[a] });
  }
  let turn = { encender: "on", apagar: "off" }[a];
  if (a === "alternar") turn = (await shellyCloudEstado(d)).on ? "off" : "on";
  return shellyCloud("/device/relay/control", { id: d.cloudId, channel: c, turn });
}
async function shellyCloudDescubrir() {
  const data = await shellyCloud("/interface/device/get_all_lists", {});
  return Object.entries(data.devices || {}).map(([id, x]) => ({
    marca: "shelly", conexion: "nube", cloudId: id, nombre: x.name || id, modelo: x.type || "", canal: Number(x.channel || 0),
  }));
}

/* ================================================================
   NUKI — Nuki Web API (oficial, gratis)
   ================================================================ */
const NUKI = "https://api.nuki.io";
const nukiH = () => ({ Authorization: `Bearer ${opts.nuki_token}`, Accept: "application/json", "Content-Type": "application/json" });
const NUKI_ESTADOS = { 0: "Sin calibrar", 1: "Cerrada", 2: "Abriendo…", 3: "Abierta", 4: "Cerrando…", 5: "Pestillo abierto", 6: "Abierta", 7: "Abriendo pestillo…", 254: "Motor bloqueado", 255: "Desconocido" };
let nukiCache = { t: 0, v: [] };
async function nukiLista(force) {
  if (!opts.nuki_token) throw new Error("Falta el token de Nuki en la configuración");
  if (!force && Date.now() - nukiCache.t < 10000) return nukiCache.v;
  const v = await getJson(`${NUKI}/smartlock`, { headers: nukiH() }, 8000);
  nukiCache = { t: Date.now(), v }; return v;
}
// la Nuki a veces se desconecta de su servidor un rato y vuelve sola: solo se marca "sin conexión" si dura 10 minutos
const nukiCaida = new Map();
async function nukiEstado(d) {
  const l = (await nukiLista()).find((x) => String(x.smartlockId) === String(d.nukiId));
  if (!l) return { online: false };
  const s = l.state || {};
  const conectada = l.serverState === undefined || l.serverState === 0; // 4 = sin conexión
  if (conectada) nukiCaida.delete(d.id); else if (!nukiCaida.has(d.id)) { nukiCaida.set(d.id, Date.now()); log(`Nuki: sin conexión con su servidor (estado ${l.serverState})`); }
  return {
    online: conectada || Date.now() - nukiCaida.get(d.id) < 10 * 60000,
    cerrada: s.state === 1, texto: NUKI_ESTADOS[s.state] ?? "—",
    puerta: s.doorState === 2 ? "cerrada" : s.doorState === 3 ? "abierta" : null,
    bateria: s.batteryCharge ?? null, bateriaBaja: !!s.batteryCritical,
  };
}
async function nukiAccion(d, a) {
  const action = { abrir: 1, cerrar: 2, pestillo: 3 }[a];
  if (!action) throw new Error("Acción no válida");
  const r = await fetchT(`${NUKI}/smartlock/${d.nukiId}/action`, { method: "POST", headers: nukiH(), body: JSON.stringify({ action }) }, 10000);
  if (!r.ok && r.status !== 204) throw new Error(`Nuki respondió ${r.status}`);
  nukiCache.t = 0;
}
async function nukiDescubrir() {
  return (await nukiLista(true)).map((x) => ({ marca: "nuki", conexion: "nube", nukiId: String(x.smartlockId), nombre: x.name, tipo: "cerradura" }));
}
// El historial de Nuki entra en "Avisos"
let nukiVisto = load("nuki-visto.json", {});
async function nukiHistorial() {
  for (const d of dispositivos.filter((x) => x.marca === "nuki")) {
    try {
      const logs = await getJson(`${NUKI}/smartlock/${d.nukiId}/log?limit=10`, { headers: nukiH() }, 8000);
      const ult = nukiVisto[d.id] || 0; let max = ult;
      for (const l of logs.reverse()) {
        const t = Date.parse(l.date); if (!(t > ult)) continue; max = Math.max(max, t);
        if (!ult) continue; // primera lectura: no llenar avisos con lo antiguo
        if (/nuki web/i.test(l.name || "")) continue; // ya lo apunta Mi Casa con el nombre de quien lo hizo
        const acc = { 1: "abrió", 2: "cerró", 3: "abrió", 4: "cerró", 5: "cerró" }[l.action] || "usó";
        evento({ tipo: "cerradura", disp: d.id, ubic: d.ubicacion, texto: `${personaDeNuki(l.name)} ${acc} ${conArticulo(d.nombre)}`, ts: t });
      }
      if (max !== ult) { nukiVisto[d.id] = max; save("nuki-visto.json", nukiVisto); }
    } catch (e) { /* sin conexión: se reintenta */ }
  }
}

/* ================================================================
   REOLINK — API local: fotos, movimiento y vídeo en directo (go2rtc)
   ================================================================ */
const rlUser = (d) => d.usuario || opts.reolink_user || "admin";
const rlPass = (d) => d.clave || opts.reolink_password || "";
const rlAuth = (d) => `user=${encodeURIComponent(rlUser(d))}&password=${encodeURIComponent(rlPass(d))}`;
// las Reolink nuevas solo abren HTTPS (443, certificado propio); las viejas, HTTP. Se prueba y se recuerda.
const rlProto = new Map();
function rlPeticion(d, proto, query, body, ms, sinClave = false, token = null) {
  return new Promise((ok, mal) => {
    const mod = proto === "https" ? https : http;
    const aut = token ? `token=${encodeURIComponent(token)}` : sinClave ? "" : rlAuth(d);
    const rq = mod.request(`${proto}://${d.ip}/cgi-bin/api.cgi?${query}${aut ? "&" + aut : ""}`, {
      method: body ? "POST" : "GET", rejectUnauthorized: false, timeout: ms,
      headers: body ? { "Content-Type": "application/json" } : {},
    }, (r) => { const ch = []; r.on("data", (c) => ch.push(c)); r.on("end", () => ok({ status: r.statusCode, ct: String(r.headers["content-type"] || ""), buf: Buffer.concat(ch) })); });
    rq.on("timeout", () => rq.destroy(new Error("sin respuesta"))); rq.on("error", mal);
    if (body) rq.write(JSON.stringify(body)); rq.end();
  });
}
// si la cámara no acepta usuario/clave en la dirección, se pide un token (Login) y se usa ese
const rlToken = new Map();
async function rlLogin(d, proto) {
  const r = await rlPeticion({ ...d, usuario: "", clave: "" }, proto, "cmd=Login", [{ cmd: "Login", param: { User: { Version: "0", userName: rlUser(d), password: rlPass(d) } } }], 6000, true);
  const j = JSON.parse(r.buf.toString() || "null"); const t = j?.[0]?.value?.Token?.name;
  if (!t) throw new Error("Reolink: " + (j?.[0]?.error?.detail || "no deja entrar (¿usuario o contraseña?)"));
  rlToken.set(d.id, { t, hasta: Date.now() + 50 * 60000 }); return t;
}
async function rlPedir(d, query, body, ms = 8000) {
  const tk = rlToken.get(d.id);
  if (tk && tk.hasta > Date.now()) {
    const r = await rlPeticion(d, rlProto.get(d.id) || "https", query, body, ms, false, tk.t);
    if (!(r.ct.includes("json") && /login|token|auth/i.test(r.buf.toString().slice(0, 300)))) return r;
    rlToken.delete(d.id);
  }
  const r = await rlPedirClave(d, query, body, ms);
  if (r.ct.includes("image") || !r.ct.includes("json")) return r;
  const txt = r.buf.toString().slice(0, 300);
  if (/"code"\s*:\s*1|login|token|auth|please/i.test(txt) && !/"code"\s*:\s*0/.test(txt)) {
    const t = await rlLogin(d, rlProto.get(d.id) || "https");
    return rlPeticion(d, rlProto.get(d.id) || "https", query, body, ms, false, t);
  }
  return r;
}
async function rlPedirClave(d, query, body, ms = 8000) {
  const pri = rlProto.get(d.id) || "https";
  try { const r = await rlPeticion(d, pri, query, body, ms); rlProto.set(d.id, pri); return r; }
  catch (e) { const otro = pri === "https" ? "http" : "https"; const r = await rlPeticion(d, otro, query, body, ms); rlProto.set(d.id, otro); return r; }
}
async function reolinkFoto(d) {
  if (d.remoto) throw new Error("Esta cámara solo da vídeo en directo");
  // si la cámara ya está en Home Assistant, la foto se pide allí (no se vuelve a entrar en la cámara: evita bloqueos)
  if (d.haCam && HA_TOKEN) {
    for (const base of haBase ? [haBase] : HA_BASES) {
      try { const r = await fetchT(`${base}/camera_proxy/${d.haCam}`, { headers: { Authorization: `Bearer ${HA_TOKEN}` } }, 10000);
        if (r.ok && (r.headers.get("content-type") || "").includes("image")) return Buffer.from(await r.arrayBuffer()); } catch {}
    }
    throw new Error("Home Assistant no dio la foto de " + d.nombre);
  }
  const r = await rlPedir(d, `cmd=Snap&channel=${Number(d.canal || 0)}&rs=${Date.now()}`);
  if (r.status !== 200 || !r.ct.includes("image")) { const det = r.buf.toString().slice(0, 160).replace(/password[^&,}]*/gi, ""); log("Reolink foto:", r.status, r.ct, det); throw new Error("Reolink no devolvió foto: " + det); }
  return r.buf;
}
async function reolinkMovimiento(d) {
  const r = await rlPedir(d, "cmd=GetMdState", [{ cmd: "GetMdState", action: 0, param: { channel: Number(d.canal || 0) } }], 4000);
  const j = JSON.parse(r.buf.toString() || "null");
  return j?.[0]?.value?.state === 1;
}
const rlMov = new Map();
async function reolinkVigilar() {
  for (const d of dispositivos.filter((x) => x.marca === "reolink" && !x.haCam && !x.remoto)) {
    try {
      const m = await reolinkMovimiento(d), antes = rlMov.get(d.id);
      rlMov.set(d.id, { m, online: true, t: Date.now() });
      if (m && !(antes && antes.m) && !d.sinAvisos) {
        const last = antes?.ultimoAviso || 0;
        if (Date.now() - last > 60000) { evento({ tipo: "movimiento", disp: d.id, ubic: d.ubicacion, texto: `Movimiento en ${d.nombre}` }); rlMov.get(d.id).ultimoAviso = Date.now(); }
        else rlMov.get(d.id).ultimoAviso = last;
      } else if (antes) rlMov.get(d.id).ultimoAviso = antes.ultimoAviso;
    } catch { rlMov.set(d.id, { ...(rlMov.get(d.id) || {}), online: false }); }
  }
}

// go2rtc convierte el vídeo RTSP de las cámaras a algo que el móvil reproduce.
let go2rtc = null;
function go2rtcConfig() {
  const streams = {};
  for (const d of dispositivos.filter((x) => x.marca === "reolink")) {
    if (d.remoto) { streams[d.id] = [`rtsp://127.0.0.1:${PUERTO_CARINO}/carino/sub`]; streams[d.id + "_hd"] = [`rtsp://127.0.0.1:${PUERTO_CARINO}/carino/main`]; continue; }
    const ch = String(Number(d.canal || 0) + 1).padStart(2, "0");
    const cred = `${encodeURIComponent(rlUser(d))}:${encodeURIComponent(rlPass(d))}`;
    streams[d.id] = [`rtsp://${cred}@${d.ip}:554/h264Preview_${ch}_sub`];
    streams[d.id + "_hd"] = [`rtsp://${cred}@${d.ip}:554/h264Preview_${ch}_main`];
  }
  // Ring en directo (go2rtc 1.9.13+ trae fuente Ring); usa el mismo permiso que la app
  if (secretos.ring_token) for (const d of dispositivos.filter((x) => x.marca === "ring")) {
    const c = ring.camaras.get(String(d.ringId)); const devId = c?.data?.device_id;
    if (devId) streams[d.id] = [`ring:?camera_id=${encodeURIComponent(d.ringId)}&device_id=${encodeURIComponent(devId)}&refresh_token=${encodeURIComponent(secretos.ring_token)}`];
  }
  const y = ["api:", '  listen: "127.0.0.1:18984"', '  base_path: "/go2rtc"', "rtsp:", '  listen: ""', "webrtc:", '  listen: ":8555"', "streams:"]; // WebRTC solo en la red de casa (tablet): pasa el vídeo de Ring tal cual, sin rehacerlo
  for (const [k, v] of Object.entries(streams)) y.push(`  ${k}:`, ...v.map((u) => `    - "${u}"`));
  if (!Object.keys(streams).length) y.push("  {}");
  fs.writeFileSync(file("go2rtc.yaml"), y.join("\n").replace("streams:\n  {}", "streams: {}") + "\n");
}
// TIMBRE DE CARIÑO: está en otra casa; lo trae el complemento aparte "Timbre de Cariño" (Neolink) a 127.0.0.1:8561.
// Cuando ese complemento está en marcha se añade solo (una vez). Es tipo "camara" para no mezclarlo con el timbre de Sansa.
const PUERTO_CARINO = 8561;
const puertoAbierto = (port) => new Promise((ok) => { const c = net.connect({ host: "127.0.0.1", port, timeout: 2000 }); const fin = (v) => { c.destroy(); ok(v); }; c.on("connect", () => fin(true)); c.on("timeout", () => fin(false)); c.on("error", () => fin(false)); });
async function carinoVigilar() {
  const hay = await puertoAbierto(PUERTO_CARINO); let d = dispositivos.find((x) => x.remoto);
  if (!d && hay && !secretos.carino_alta) {
    const u = ubicaciones.find((x) => x.id === "carino" || /cari[ñn]o/i.test(x.nombre)); if (!u) return;
    d = { id: "timbrecarino", nombre: "Timbre Cariño", tipo: "camara", marca: "reolink", remoto: true, ubicacion: u.id };
    dispositivos.push(d); save("dispositivos.json", dispositivos); secretos.carino_alta = true; save("secretos.json", secretos);
    log("Timbre de Cariño añadido"); go2rtcArrancar();
  }
  if (d) rlMov.set(d.id, { m: false, online: hay, t: Date.now() });
}
setTimeout(carinoVigilar, 15000); setInterval(carinoVigilar, 60000);
let go2rtcInicio = 0;
function go2rtcArrancar() {
  if (!fs.existsSync(GO2RTC_BIN)) return;
  go2rtcConfig();
  if (go2rtc) { go2rtc.removeAllListeners("exit"); go2rtc.kill(); }
  go2rtc = spawn(GO2RTC_BIN, ["-config", file("go2rtc.yaml")], { stdio: ["ignore", "pipe", "pipe"] });
  // errores de vídeo al registro del complemento (sin claves)
  go2rtc.stdout.on("data", (b) => { for (const l of String(b).split("\n")) if (/ERR|WRN/.test(l)) console.log("vídeo:", l.replace(/refresh_token=[^&\s"]+/g, "refresh_token=***").replace(/:\/\/[^@\s]+@/g, "://***@").slice(0, 300)); });
  go2rtc.stderr.on("data", (b) => { for (const l of String(b).split("\n")) if (/ERR|WRN|error/i.test(l)) console.log("vídeo:", l.replace(/refresh_token=[^&\s"]+/g, "refresh_token=***").replace(/:\/\/[^@\s]+@/g, "://***@").slice(0, 300)); });
  // solo si el vídeo de Ring falla por la clave caducada se reinicia (una vez, no cada x tiempo)
  const claveCaducada = (b) => { const t = String(b); if (/ring/i.test(t) && /401|unauthori[sz]ed|invalid_grant|refresh.?token/i.test(t) && Date.now() - (go2rtcInicio || 0) > 120000) { log("Vídeo: clave de Ring caducada, renuevo la conexión"); setTimeout(go2rtcArrancar, 1000); } };
  go2rtc.stdout.on("data", claveCaducada); go2rtc.stderr.on("data", claveCaducada);
  go2rtcInicio = Date.now();
  go2rtc.on("exit", () => { go2rtc = null; setTimeout(go2rtcArrancar, 5000); });
  log("go2rtc arrancado");
}

/* ================================================================
   RING — librería no oficial ring-client-api (fotos, timbre, movimiento)
   ================================================================ */
let ring = { api: null, camaras: new Map(), estado: "sin conectar", pendiente: null };
async function ringConectar() {
  if (!secretos.ring_token) { ring.estado = "sin conectar"; return; }
  try {
    const { RingApi } = await import("ring-client-api");
    const api = new RingApi({ refreshToken: secretos.ring_token, cameraStatusPollingSeconds: 30, avoidSnapshotBatteryDrain: true });
    // Ring cambia la clave de vez en cuando: se guarda, pero el vídeo NO se reinicia (solo al timbrar)
    api.onRefreshTokenUpdated.subscribe(({ newRefreshToken }) => { secretos.ring_token = newRefreshToken; save("secretos.json", secretos); });
    const cams = await api.getCameras();
    ring.api = api; ring.camaras = new Map(cams.map((c) => [String(c.id), c])); ring.estado = "conectado";
    for (const c of cams) {
      // registro de todo lo que manda Ring (para comprobar que llegan los timbrazos)
      c.onNewNotification?.subscribe((n) => log("Ring aviso:", c.name, n?.android_config?.category || "?"));
      c.onDoorbellPressed.subscribe(() => {
        const d = dispositivos.find((x) => x.marca === "ring" && x.ringId === String(c.id));
        evento({ tipo: "timbre", disp: d?.id, ubic: d?.ubicacion, texto: `🔔 Han llamado al timbre (${d?.nombre || c.name})`, voz: "Están llamando a la puerta" });
        timbreAlMovil(d); despertarTablets();
        // el directo abierto se queda "enganchado" a esta llamada y Ring ya no avisaría de la siguiente:
        // se corta la conexión de vídeo con Ring y la tablet abre una nueva
        clearTimeout(ring.renovar); ring.renovar = setTimeout(() => { log("Timbre: renuevo la conexión de vídeo"); go2rtcArrancar(); }, 5000);
      });
      c.onMotionStarted.subscribe(() => { const d = dispositivos.find((x) => x.marca === "ring" && x.ringId === String(c.id)); evento({ tipo: "movimiento", disp: d?.id, ubic: d?.ubicacion, texto: `Movimiento en ${d?.nombre || c.name}` }); });
    }
    log(`Ring conectado: ${cams.length} cámaras`); go2rtcArrancar();
  } catch (e) { ring.estado = "error: " + e.message; log("Ring:", e.message); }
}
async function ringLoginPaso(email, password, codigo) {
  const { RingRestClient } = await import("ring-client-api/rest-client");
  if (!codigo || !ring.pendiente) ring.pendiente = new RingRestClient({ email, password });
  try {
    const auth = await ring.pendiente.getAuth(codigo || undefined);
    secretos.ring_token = auth.refresh_token; save("secretos.json", secretos); ring.pendiente = null;
    await ringConectar();
    return { ok: true };
  } catch (e) {
    if (ring.pendiente?.using2fa) return { ok: false, pide2fa: true, mensaje: "Escribe el código que te ha llegado por SMS, correo o app de autenticación." };
    ring.pendiente = null; return { ok: false, mensaje: e.message };
  }
}
function ringEstado(d) {
  const c = ring.camaras.get(String(d.ringId));
  if (!c) return { online: false };
  return { online: true, bateria: c.batteryLevel ?? null, timbre: c.isDoorbot };
}
async function ringFoto(d) {
  const c = ring.camaras.get(String(d.ringId)); if (!c) throw new Error("Ring no conectado");
  return c.getSnapshot();
}
/* ---------------- VIGILANTE DEL TIMBRE ----------------
   Si el vídeo del timbre se queda atascado unos minutos, se corta la conexión con Ring y se abre una nueva
   (esto es lo que lo arregló el 31-dic). Si aun así no se recupera, o Ring dice que el timbre está sin
   conexión, aviso al móvil. Y otro aviso cuando vuelve a funcionar. */
const salud = { malDesde: 0, offDesde: 0, avisado: 0, reinicios: 0, ultReinicio: 0 };
function saludVideo(b) {
  const timbre = dispositivos.find((x) => x.tipo === "timbre" && x.marca === "ring");
  if (!timbre) return;
  const esTimbre = b.src === "panel" || b.src === timbre.id;
  if (!esTimbre) return;
  if (b.fase === "ok") { if (salud.avisado) avisoMovil("✅ El timbre vuelve a funcionar", "Ya responde otra vez."); salud.malDesde = 0; salud.reinicios = 0; salud.avisado = 0; }
  else if (b.src === "panel" && /congelado|no-arranca/.test(String(b.fase || "")) && !salud.malDesde) salud.malDesde = Date.now(); // solo cuenta lo que ve la tablet
}
// sin avisos al móvil (Diego no los quiere): solo queda apuntado en el registro
function avisoMovil(title, message) { log("Vigilante del timbre:", title, "-", message); }
setInterval(() => {
  const ahora = Date.now(), timbre = dispositivos.find((x) => x.tipo === "timbre" && x.marca === "ring");
  if (!timbre) return;
  const c = ring.camaras.get(String(timbre.ringId));
  if (ring.estado === "conectado" && c?.isOffline) { if (!salud.offDesde) salud.offDesde = ahora; } else salud.offDesde = 0;
  // vídeo atascado más de 3 min: nueva conexión con Ring (como mucho 3 veces seguidas, cada 3 min)
  if (salud.malDesde && ahora - salud.malDesde > 3 * 60000 && salud.reinicios < 3 && ahora - salud.ultReinicio > 3 * 60000) {
    salud.reinicios++; salud.ultReinicio = ahora; log(`Vigilante: el vídeo del timbre lleva atascado ${Math.round((ahora - salud.malDesde) / 60000)} min, renuevo la conexión con Ring (${salud.reinicios}/3)`); go2rtcArrancar();
  }
  const sinConexion = salud.offDesde && ahora - salud.offDesde > 3 * 60000;
  const atascado = salud.malDesde && ahora - salud.malDesde > 12 * 60000;
  if ((sinConexion || atascado) && (!salud.avisado || ahora - salud.avisado > 3 * 3600e3)) {
    salud.avisado = ahora;
    avisoMovil("⚠️ El timbre no responde", sinConexion ? "Ring dice que el timbre está sin conexión. Mira la app de Ring o quítale la corriente 30 segundos." : "El vídeo del timbre lleva más de 10 minutos atascado y no se arregla solo. Puede que no suene si llaman: mira la app de Ring.");
  }
  if (salud.avisado && !sinConexion && !salud.malDesde && salud.offDesde === 0 && c && !c.isOffline && ahora - salud.avisado > 60000 && salud.ultEstadoOff) { avisoMovil("✅ El timbre vuelve a funcionar", "Ya responde otra vez."); salud.avisado = 0; }
  salud.ultEstadoOff = !!sinConexion;
}, 60000);

/* ---------------- TIMBRE EN EL MÓVIL ----------------
   Al timbrar: aviso de Home Assistant al iPhone con la foto, "Abrir cancela"/"Abrir portal"
   (piden Face ID) y "Ver y hablar", que abre la pantalla del timbre de Mi Casa. */
const timbreTk = new Map(); // llave -> { hasta, disp, persona, foto }
const URL_MOVIL = process.env.URL_MOVIL || "http://100.113.42.90:8099"; // por Tailscale, funciona dentro y fuera de casa
async function timbreAlMovil(d, prueba) {
  try {
    for (const [k, v] of timbreTk) if (v.hasta < Date.now()) timbreTk.delete(k);
    const svcs = await ha("/services");
    const moviles = Object.keys(svcs.find((x) => x.domain === "notify")?.services || {}).filter((n) => /^mobile_app_/.test(n) && !/display|dashboard|tab_|tablet|fully|panel/.test(n));
    if (!moviles.length) { log("Timbre: no hay ningún móvil con la app de Home Assistant"); return []; }
    const tk = crypto.randomBytes(16).toString("hex");
    const quien = moviles.length === 1 ? personas.find((p) => moviles[0].includes(sinTildesL(p))) || null : null;
    const k = { hasta: Date.now() + 15 * 60000, disp: d?.id, persona: quien };
    if (d?.marca === "ring") { k.foto = ringFoto(d); k.foto.catch(() => {}); }
    timbreTk.set(tk, k);
    const sitio = ubicaciones.find((x) => x.id === d?.ubicacion)?.nombre || "casa";
    const hay = (t) => dispositivos.some((x) => x.tipo === t && x.ubicacion === d?.ubicacion);
    const url = `${URL_MOVIL}/timbre.html?t=${tk}`;
    const actions = [];
    if (hay("cancela")) actions.push({ action: `MC_CANCELA_${tk}`, title: "🚪 Abrir cancela", authenticationRequired: true });
    if (hay("portal")) actions.push({ action: `MC_PORTAL_${tk}`, title: "Abrir portal", authenticationRequired: true });
    actions.push({ action: "URI", title: "📹 Ver y hablar", uri: url });
    for (const m of moviles) await ha(`/services/notify/${m}`, {
      title: `🔔 Llaman al timbre de ${sitio}`, message: prueba ? "PRUEBA · Toca para ver quién es, abrir y hablar" : "Toca para ver quién es, abrir y hablar",
      data: { url, image: `${URL_MOVIL}/api/timbre/foto?t=${tk}`, tag: "timbre", group: "timbre", push: { sound: "default", "interruption-level": "time-sensitive" }, actions },
    });
    log(`Timbre: aviso enviado a ${moviles.join(", ")}`);
    return moviles;
  } catch (e) { log("Timbre al móvil:", e.message); return []; }
}
const sinTildesL = (t) => String(t).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
// botones del aviso (Abrir cancela / portal): llegan como evento de Home Assistant
async function alBotonMovil(data) {
  const m = String(data?.action || "").match(/^MC_(CANCELA|PORTAL)_([0-9a-f]{32})$/); if (!m) return;
  const k = timbreTk.get(m[2]);
  if (!k || k.hasta < Date.now()) { log("Timbre: botón de un aviso caducado, no se abre"); return; }
  const ubic = dispositivos.find((x) => x.id === k.disp)?.ubicacion;
  const d = dispositivos.find((x) => x.tipo === m[1].toLowerCase() && x.ubicacion === ubic);
  if (!d) return;
  try { await accion(d, "encender", undefined, k.persona); } catch (e) { log("Timbre: no pude abrir", d.nombre, e.message); }
}
let haWs = null;
function haEventos() {
  if (typeof WebSocket === "undefined" || !HA_TOKEN) { log("Avisos del móvil: sin conexión en directo con Home Assistant"); return; }
  const base = (haBase || HA_BASES[0]).replace(/^http/, "ws").replace(/\/api$/, "/websocket");
  try { haWs = new WebSocket(base); } catch (e) { setTimeout(haEventos, 15000); return; }
  haWs.onmessage = (ev) => { let j; try { j = JSON.parse(ev.data); } catch { return; }
    if (j.type === "auth_required") haWs.send(JSON.stringify({ type: "auth", access_token: HA_TOKEN }));
    else if (j.type === "auth_ok") { haWs.send(JSON.stringify({ id: 1, type: "subscribe_events", event_type: "mobile_app_notification_action" })); log("Avisos del móvil: escuchando los botones"); }
    else if (j.type === "event") alBotonMovil(j.event?.data);
  };
  haWs.onclose = () => { haWs = null; setTimeout(haEventos, 10000); };
  haWs.onerror = () => { try { haWs.close(); } catch {} };
}
function ringDescubrir() {
  return [...ring.camaras.values()].map((c) => ({ marca: "ring", conexion: "nube", ringId: String(c.id), nombre: c.name, tipo: c.isDoorbot ? "timbre" : "camara" }));
}

/* ================================================================
   ESTUFA — por la conexión que ya tiene Home Assistant (Agua IOT / Bronpi)
   Mi Casa solo la usa por dentro; no hace falta abrir Home Assistant.
   ================================================================ */
// el token lo da el Supervisor; con s6 a veces solo está en este fichero
const HA_TOKEN = process.env.SUPERVISOR_TOKEN || process.env.HASSIO_TOKEN || (() => { for (const f of ["/run/s6/container_environment/SUPERVISOR_TOKEN", "/var/run/s6/container_environment/SUPERVISOR_TOKEN"]) { try { return fs.readFileSync(f, "utf8").trim(); } catch {} } return ""; })();
const HA_BASES = process.env.HA_URL ? [process.env.HA_URL] : ["http://supervisor/core/api", "http://172.30.32.2/core/api"];
let haBase = null;
async function ha(ruta, body) {
  if (!HA_TOKEN) throw new Error("Sin acceso a la estufa");
  const prueba = haBase ? [haBase] : HA_BASES;
  let ultimo;
  for (const b of prueba) {
    try {
      const r = await fetchT(b + ruta, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${HA_TOKEN}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }, 8000);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      haBase = b; const tx = await r.text(); try { return JSON.parse(tx); } catch { return tx; }
    } catch (e) { ultimo = e; }
  }
  throw ultimo;
}
const ESTUFA_TXT = { OFF: "Apagada", "STAND-BY": "En espera", START: "Arrancando", "LOAD PELLET": "Cargando pellet", "FLAME LIGHT": "Encendiendo", WORK: "Encendida", "CLEANING FIRE-POT": "Limpiando el brasero", "CLEANING FINAL": "Apagándose" };
const estufaMemo = new Map();
const estufaRecarga = {};
async function estufaEstado(d) {
  const b = d.haBase; // p. ej. "estufa_pellets_sansa"
  const leer = (id) => ha(`/states/${id}`).catch(() => null);
  const [cl, st, aire, humo, niv, al] = await Promise.all([leer(`climate.${b}`), leer(`sensor.${b}_status`), leer(`sensor.${b}_air_temperature`), leer(`sensor.${b}_smoke_temperature`), leer(`number.${b}_power`), leer(`sensor.${b}_alarm`)]);
  if (!cl || cl.state === "unavailable") {
    // tras un corte de luz la integración de la estufa a veces no se recupera sola: se recarga (como mucho cada 30 min)
    const m = estufaRecarga[d.id] ??= { desde: Date.now(), ult: 0 };
    if (Date.now() - m.desde > 10 * 60000 && Date.now() - m.ult > 30 * 60000) { m.ult = Date.now(); log("Estufa: sin conexión hace rato, recargo su integración"); ha("/services/homeassistant/reload_config_entry", { entity_id: `climate.${b}` }).catch((e) => log("Estufa recarga:", e.message)); }
    return { online: false };
  }
  delete estufaRecarga[d.id];
  const fase = st?.state || "";
  const num = (x) => (x && !isNaN(parseFloat(x.state)) ? parseFloat(x.state) : null);
  const cruda = al && al.state && al.state !== "0" && al.state !== "unknown" ? al.state : null;
  // las estufas dan alarmas pasajeras al arrancar: solo cuenta si dura 5 minutos seguidos
  const m = estufaMemo.get(d.id) || {}; estufaMemo.set(d.id, m);
  if (cruda !== m.cruda) { m.cruda = cruda; m.desde = Date.now(); }
  // "AL b" sale en cada apagado normal (mientras limpia): no es una avería
  const normal = cruda && /^AL\s*b$/i.test(cruda) && ["CLEANING FINAL", "OFF", "CLEANING FIRE-POT"].includes(fase);
  const alarma = cruda && !normal && Date.now() - m.desde >= 5 * 60000 ? cruda : null;
  const sinPellets = !!alarma && /^AL\s*6$/i.test(alarma); // AL 6 = se quedó sin pellets (visto el 17-12-2026)
  if (alarma && m.avisada !== alarma) { m.avisada = alarma; evento(sinPellets
    ? { tipo: "estufa", disp: d.id, ubic: d.ubicacion, texto: "🪵 La estufa se ha quedado sin pellets", voz: "La estufa se ha quedado sin pellets." }
    : { tipo: "estufa", disp: d.id, ubic: d.ubicacion, texto: `⚠️ La estufa tiene la alarma ${alarma}`, voz: `Atención. La estufa tiene la alarma ${alarma.replace(/\s+/g, " ").split("").join(" ")}. Revísala, por favor.` }); }
  if (!cruda) m.avisada = null;
  if (fase === "WORK" && m.fase && m.fase !== "WORK" && ["START", "LOAD PELLET", "FLAME LIGHT"].includes(m.fase)) evento({ tipo: "estufa", disp: d.id, ubic: d.ubicacion, texto: "🔥 La estufa ya está encendida" });
  m.fase = fase;
  return { online: true, on: cl.state === "heat", fase, texto: sinPellets ? "Sin pellets" : alarma ? `Alarma ${alarma}` : ESTUFA_TXT[fase] || (cl.state === "heat" ? "Encendida" : "Apagada"), temperatura: num(aire), humos: num(humo), nivel: num(niv), alarma };
}
async function estufaAccion(d, a, v) {
  const b = d.haBase;
  if (a === "nivel") return ha("/services/number/set_value", { entity_id: `number.${b}_power`, value: Math.max(1, Math.min(5, Number(v) || 1)) });
  const on = a === "alternar" ? !estados.get(d.id)?.on : a === "encender";
  return ha(`/services/climate/${on ? "turn_on" : "turn_off"}`, { entity_id: `climate.${b}` });
}
// la primera vez, añadir la estufa sola si Home Assistant ya la tiene
async function estufaAutoAlta() {
  if (!HA_TOKEN) return log("Estufa: sin permiso de Home Assistant");
  if (dispositivos.some((d) => d.marca === "ha")) return;
  try {
    const todos = await ha("/states");
    const cl = todos.find((e) => e.entity_id.startsWith("climate.") && todos.some((x) => x.entity_id === `sensor.${e.entity_id.slice(8)}_smoke_temperature`));
    if (!cl) return log(`Estufa: no encontrada (${todos.length} entidades)`);
    dispositivos.push({ id: crypto.randomUUID().slice(0, 8), nombre: "Estufa", tipo: "estufa", marca: "ha", haBase: cl.entity_id.slice(8), ubicacion: ubicaciones[0]?.id || "casa" });
    save("dispositivos.json", dispositivos); log("Estufa añadida:", cl.entity_id);
  } catch (e) { log("Estufa:", e.message); }
}

/* ================================================================
   Capa común
   ================================================================ */
const estados = new Map(); // id -> {..., t}
async function leerEstado(d) {
  try {
    let s;
    if (d.marca === "shelly") s = d.conexion === "nube" ? await shellyCloudEstado(d) : await shellyLocalEstado(d);
    else if (d.marca === "nuki") s = await nukiEstado(d);
    else if (d.marca === "reolink") { const m = rlMov.get(d.id); s = { online: m ? m.online !== false : true, movimiento: !!m?.m }; }
    else if (d.marca === "ring") s = ringEstado(d);
    else if (d.marca === "ha") s = await estufaEstado(d);
    else s = { online: false };
    estados.set(d.id, { ...s, t: Date.now() });
    if (d.marca === "shelly" && d.conexion !== "nube") { shellyFallos[d.id] = 0; shellyApuntarMac(d); }
    return s;
  } catch (e) {
    const s = { online: false, error: e.message }; estados.set(d.id, { ...s, t: Date.now() });
    if (d.marca === "shelly" && d.conexion !== "nube" && (shellyFallos[d.id] = (shellyFallos[d.id] || 0) + 1) % 20 === 3) shellyRebuscar(d).catch(() => {});
    return s;
  }
}
// Shelly locales: se apunta su MAC; si el router le cambia la IP (p. ej. tras un corte de luz), la busca sola por la red
const shellyFallos = {}, shellyBuscando = new Set();
(function macsConocidas() { // 12-12-2026: tras bajar el general cambiaron de IP
  let c = false;
  for (const d of dispositivos) {
    if (d.marca !== "shelly" || d.conexion === "nube") continue;
    if (d.ip === "192.168.68.50" && !d.mac) { d.mac = "48f6eed34d6c"; d.ip = "192.168.68.51"; c = true; }
    if (d.ip === "192.168.68.56" && !d.mac) { d.mac = "d885ac1f45c0"; d.ip = "192.168.68.54"; c = true; }
  }
  if (c) { save("dispositivos.json", dispositivos); log("Shelly: IPs del portal y las bombas actualizadas"); }
})();
/* ---------------- CÁMARAS REOLINK EN HOME ASSISTANT: seguirlas si cambian de IP ----------------
   Si el router les da otra dirección (pasa tras un corte de luz), Home Assistant se queda buscándolas en la vieja.
   Cada 5 min: si una integración Reolink no carga, se barre la red (puerto 443), se busca su MAC en la tabla ARP
   y se le pone la IP nueva a Home Assistant (reconfigurar solo la IP: usuario y clave se quedan los que tiene). */
// una llamada suelta por el websocket de Home Assistant (para lo que no tiene API REST, como el registro de dispositivos)
function haWsLlamar(msg) {
  return new Promise((ok, mal) => {
    if (typeof WebSocket === "undefined") return mal(new Error("sin WebSocket"));
    const ws = new WebSocket((haBase || HA_BASES[0]).replace(/^http/, "ws").replace(/\/api$/, "/websocket"));
    const t = setTimeout(() => { try { ws.close(); } catch {} mal(new Error("tiempo agotado")); }, 15000);
    ws.onmessage = (ev) => { const j = JSON.parse(ev.data);
      if (j.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: HA_TOKEN }));
      else if (j.type === "auth_ok") ws.send(JSON.stringify({ id: 1, ...msg }));
      else if (j.type === "result") { clearTimeout(t); try { ws.close(); } catch {} j.success ? ok(j.result) : mal(new Error(j.error?.message || "error")); } };
    ws.onerror = () => { clearTimeout(t); mal(new Error("sin conexión")); };
  });
}
let reolinkSiguiendo = false;
const abierto443 = (ip) => new Promise((ok) => { const s = net.connect({ host: ip, port: 443, timeout: 700 }); const fin = (v) => { s.destroy(); ok(v); }; s.on("connect", () => fin(true)); s.on("timeout", () => fin(false)); s.on("error", () => fin(false)); });
function tablaArp() { try { return fs.readFileSync("/proc/net/arp", "utf8").split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length > 3).map((c) => ({ ip: c[0], mac: c[3].toLowerCase() })); } catch { return []; } }
async function reolinkSeguir() {
  if (reolinkSiguiendo || !HA_TOKEN) return; reolinkSiguiendo = true;
  try {
    const ents = (await ha("/config/config_entries/entry")).filter((e) => e.domain === "reolink" && e.state === "setup_retry");
    if (!ents.length) return;
    const devs = await haWsLlamar({ type: "config/device_registry/list" });
    for (const e of ents) {
      const mac = devs.filter((d) => d.config_entries?.includes(e.entry_id)).flatMap((d) => d.connections || []).find((c) => c[0] === "mac")?.[1]?.toLowerCase();
      if (!mac) { log(`Reolink ${e.title}: no sé su MAC, no la puedo seguir`); continue; }
      let ip = tablaArp().find((a) => a.mac === mac)?.ip;
      if (!ip) { // barrido de la red para que la cámara aparezca en la tabla ARP
        const ips = [68, 69, 70, 71].flatMap((k) => Array.from({ length: 254 }, (_, i) => `192.168.${k}.${i + 1}`));
        for (let i = 0; i < ips.length && !ip; i += 128) { await Promise.all(ips.slice(i, i + 128).map(abierto443)); ip = tablaArp().find((a) => a.mac === mac)?.ip; }
      }
      if (!ip) { log(`Reolink ${e.title}: no la encuentro en la red (¿sin corriente o sin wifi?)`); continue; }
      const f = await ha("/config/config_entries/flow", { handler: "reolink", entry_id: e.entry_id, source: "reconfigure", show_advanced_options: false });
      const r = await ha(`/config/config_entries/flow/${f.flow_id}`, { host: ip });
      log(`Reolink ${e.title}: estaba en otra IP, ahora en ${ip} → ${r.reason || r.type}`);
    }
  } catch (er) { log("Reolink seguir:", er.message); }
  finally { reolinkSiguiendo = false; }
}
// lo mismo para la dirección que usa Mi Casa para el vídeo (go2rtc): se apunta la MAC de cada cámara
// y, si deja de contestar en su IP, se busca por la MAC y se corrige sola
const REOLINK_MAC = { "98460f5b26": "44:0f:b4:77:a8:9c" }; // porche (visto en la app de Reolink)
async function reolinkSeguirMiCasa() {
  for (const d of dispositivos.filter((x) => x.marca === "reolink" && x.ip)) {
    if (!d.mac && REOLINK_MAC[d.id]) { d.mac = REOLINK_MAC[d.id]; save("dispositivos.json", dispositivos); }
    if (await abierto443(d.ip)) { if (!d.mac) { const m = tablaArp().find((a) => a.ip === d.ip)?.mac; if (m && m !== "00:00:00:00:00:00") { d.mac = m; save("dispositivos.json", dispositivos); } } continue; }
    if (!d.mac) continue;
    let ip = tablaArp().find((a) => a.mac === d.mac && a.ip !== d.ip)?.ip;
    if (!ip || !(await abierto443(ip))) {
      ip = null; const ips = [68, 69, 70, 71].flatMap((k) => Array.from({ length: 254 }, (_, i) => `192.168.${k}.${i + 1}`));
      for (let i = 0; i < ips.length && !ip; i += 128) { await Promise.all(ips.slice(i, i + 128).map(abierto443)); ip = tablaArp().find((a) => a.mac === d.mac && a.ip !== d.ip)?.ip; }
    }
    if (ip) { log(`Reolink ${d.nombre}: cambió de IP ${d.ip} → ${ip}`); d.ip = ip; save("dispositivos.json", dispositivos); go2rtcArrancar(); }
    else log(`Reolink ${d.nombre}: no contesta y no la encuentro en la red`);
  }
}
setTimeout(() => reolinkSeguir().then(reolinkSeguirMiCasa), 20000); setInterval(() => reolinkSeguir().then(reolinkSeguirMiCasa), 5 * 60000);
async function shellyApuntarMac(d) {
  if (d.mac) return;
  try { const j = await getJson(`http://${d.ip}/shelly`, {}, 3000); if (j.mac) { d.mac = String(j.mac).toLowerCase(); save("dispositivos.json", dispositivos); } } catch {}
}
async function shellyRebuscar(d) {
  if (!d.mac || shellyBuscando.has(d.id)) return; shellyBuscando.add(d.id);
  try {
    const [a, b, c3] = d.ip.split("."), base = Number(c3) & ~3;
    const ips = [0, 1, 2, 3].flatMap((k) => Array.from({ length: 254 }, (_, i) => `${a}.${b}.${base + k}.${i + 1}`));
    for (let i = 0; i < ips.length; i += 64) {
      const lote = await Promise.all(ips.slice(i, i + 64).map((ip) => getJson(`http://${ip}/shelly`, {}, 1500).then((j) => (String(j.mac || "").toLowerCase() === d.mac ? ip : null)).catch(() => null)));
      const ip = lote.find(Boolean);
      if (ip) { log(`Shelly ${d.nombre}: cambió de IP ${d.ip} → ${ip}`); shellyGen.delete(d.ip); d.ip = ip; save("dispositivos.json", dispositivos); shellyFallos[d.id] = 0; return; }
    }
    log(`Shelly ${d.nombre}: no lo encuentro en la red`);
  } finally { shellyBuscando.delete(d.id); }
}
async function refrescarTodo() {
  await Promise.all(dispositivos.filter((d) => d.marca !== "shelly" || d.conexion !== "nube").map(leerEstado));
  for (const d of dispositivos.filter((d) => d.marca === "shelly" && d.conexion === "nube")) await leerEstado(d);
}

function conArticulo(nombre) {
  const n = nombre.charAt(0).toLowerCase() + nombre.slice(1), w = n.split(" ")[0];
  if (/^(puerta|cancela|persiana|luz|estufa|depuradora|cámara|camara|cerradura|bomba|piscina|calefacción)$/.test(w)) return "la " + n;
  if (/^(luces|bombas|persianas|cámaras)$/.test(w)) return "las " + n;
  if (/^(portal|portón|enchufe|timbre|termo|garaje|riego|jacuzzi)$/.test(w)) return "el " + n;
  return n;
}
function textoAccion(quien, d, a, valor) {
  if (a === "nivel") return `${quien || "Alguien"} puso ${conArticulo(d.nombre)} a potencia ${valor}`;
  if (a === "alternar" && d.marca === "ha") a = estados.get(d.id)?.on ? "apagar" : "encender";
  const v = d.tipo === "cancela" ? "abrió" : d.tipo === "portal" ? (valor === "cerrar" ? "cerró" : "abrió") : { abrir: d.tipo === "persiana" ? "subió" : "abrió", cerrar: d.tipo === "persiana" ? "bajó" : "cerró", pestillo: "abrió", encender: "encendió", apagar: "apagó", alternar: "encendió o apagó", parar: "paró", posicion: "movió" }[a] || "usó";
  return `${quien || "Alguien"} ${v} ${conArticulo(d.nombre)}`;
}
// nombre de Nuki → persona (si el nombre contiene solo una de las personas)
function personaDeNuki(nombre) {
  const n = (nombre || "").toLowerCase(), m = personas.filter((p) => n.includes(p.toLowerCase()));
  return m.length === 1 ? m[0] : (nombre || "Alguien");
}
function fraseVoz(d, a, v) {
  const n = conArticulo(d.nombre);
  if (d.tipo === "cerradura") return a === "cerrar" ? `Cerrando ${n}` : `Abriendo ${n}`;
  if (d.tipo === "portal") return v === "cerrar" ? `Cerrando ${n}` : `Abriendo ${n}`;
  if (d.tipo === "cancela") return `Abriendo ${n}`;
  if (d.marca === "ha") return a === "nivel" ? `Estufa a potencia ${v}` : a === "apagar" || (a === "alternar" && estados.get(d.id)?.on) ? "Apagando la estufa" : "Encendiendo la estufa";
  if (a === "encender" || a === "apagar" || a === "alternar") { const on = a === "encender" || (a === "alternar" && !estados.get(d.id)?.on); return `${on ? "Encendiendo" : "Apagando"} ${n}`; }
  return null;
}
async function accion(d, a, v, quien) {
  if (d.tipo === "cancela") { a = "encender"; v = undefined; }
  if (d.marca === "shelly") await (d.conexion === "nube" ? shellyCloudAccion(d, a, v) : shellyLocalAccion(d, a, v));
  else if (d.marca === "nuki") await nukiAccion(d, a);
  else if (d.marca === "ha") await estufaAccion(d, a, v);
  else throw new Error("Este dispositivo no tiene acciones");
  evento({ tipo: d.tipo === "cerradura" ? "cerradura" : "accion", disp: d.id, ubic: d.ubicacion, texto: textoAccion(quien, d, a, v), voz: fraseVoz(d, a, v) });
  if (d.tipo === "cancela" && d.marca === "shelly" && d.conexion !== "nube") setTimeout(() => shellyLocalAccion(d, "apagar").catch(() => {}), 4000);
  setTimeout(() => leerEstado(d), 1500);
}

/* ---------------- sesión con PIN ---------------- */
const intentos = { n: 0, hasta: 0 };
function cookie(req, k) { const m = (req.headers.cookie || "").match(new RegExp(`(?:^|; )${k}=([^;]+)`)); return m ? decodeURIComponent(m[1]) : null; }
function porToken(req) { const h = req.headers.authorization || ""; return h === `Bearer ${secretos.voz_token}`; }
function autenticado(req) { if (!opts.pin) return true; const t = cookie(req, "mc"); return !!(t && sesiones[t] && !(sesiones[t].hasta < Date.now())) || porToken(req); }

/* ---------------- servidor web ---------------- */
const app = express();
app.get("/api/nuki/diagnostico", async (req, res) => {
  try {
    const v = await nukiLista(true);
    res.json(v.map((l) => ({ nombre: l.name, id: l.smartlockId, serverState: l.serverState, adminPinState: l.adminPinState, tipo: l.type, firmware: l.firmwareVersion,
      actualizado: l.updateDate, estado: l.state?.state, bateria: l.state?.batteryCharge, puerta: l.state?.doorState, modo: l.state?.mode })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.disable("x-powered-by");
app.use(express.json({ limit: "200kb" }));
app.use(express.static(path.join(__dirname, "public"), { index: "index.html", maxAge: 0 }));
app.use("/lib/leaflet", express.static(path.join(__dirname, "node_modules/leaflet/dist"), { maxAge: "7d" }));
// "Hey Jarvis": motor de IA en el navegador (onnxruntime-web) y modelos de openWakeWord, servidos desde aquí (nada de internet)
app.use("/lib/ort", express.static(path.join(__dirname, "node_modules/onnxruntime-web/dist"), { maxAge: "7d", setHeaders: (res, f) => { if (f.endsWith(".mjs")) res.setHeader("Content-Type", "text/javascript"); if (f.endsWith(".wasm")) res.setHeader("Content-Type", "application/wasm"); } }));
app.use("/lib/oww", express.static(path.join(__dirname, "node_modules/openwakeword-wasm-browser/models"), { maxAge: "7d" }));

const quienEs = (req) => { const t = cookie(req, "mc"); return (t && sesiones[t]?.persona) || null; };
app.get("/api/sesion", (req, res) => res.json({ ok: autenticado(req), conPin: !!opts.pin, persona: quienEs(req), personas }));
app.post("/api/login", (req, res) => {
  if (Date.now() < intentos.hasta) return res.status(429).json({ error: "Demasiados intentos. Espera unos minutos." });
  if (!opts.pin || String(req.body?.pin || "") === String(opts.pin)) {
    intentos.n = 0; const t = crypto.randomBytes(24).toString("hex");
    sesiones[t] = { creada: Date.now(), ua: (req.headers["user-agent"] || "").slice(0, 120) }; save("sesiones.json", sesiones);
    res.setHeader("Set-Cookie", `mc=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 365}`);
    return res.json({ ok: true });
  }
  if (++intentos.n >= 5) { intentos.hasta = Date.now() + 5 * 60000; intentos.n = 0; }
  res.status(401).json({ error: "PIN incorrecto" });
});
app.post("/api/salir", (req, res) => { const t = cookie(req, "mc"); if (t) { delete sesiones[t]; save("sesiones.json", sesiones); } res.setHeader("Set-Cookie", "mc=; Path=/; Max-Age=0"); res.json({ ok: true }); });

app.get("/api/voz-audio/:id", (req, res) => { const b = audios.get(req.params.id); if (!b) return res.status(404).end(); res.set({ "Content-Type": "audio/mpeg", "Cache-Control": "no-store" }); res.end(b); });
// aviso del timbre en el móvil: el enlace trae una llave de un rato (15 min) que abre una sesión corta
app.post("/api/timbre/entrar", (req, res) => {
  const k = timbreTk.get(String(req.body?.t || ""));
  if (!k || k.hasta < Date.now()) return res.status(401).json({ error: "Este aviso ya caducó. Abre Mi Casa normalmente." });
  const d = dispositivos.find((x) => x.id === k.disp);
  if (!autenticado(req)) {
    const n = crypto.randomBytes(24).toString("hex");
    sesiones[n] = { creada: Date.now(), hasta: Date.now() + 12 * 3600e3, persona: k.persona || null, timbre: true }; save("sesiones.json", sesiones);
    res.setHeader("Set-Cookie", `mc=${n}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${12 * 3600}`);
  }
  res.json({ ok: true, disp: d?.id, ubic: d?.ubicacion });
});
app.get("/api/timbre/foto", async (req, res) => {
  const k = timbreTk.get(String(req.query.t || ""));
  if (!(k && k.hasta > Date.now()) && !autenticado(req)) return res.status(401).end();
  try { const img = await (k?.foto || ringFoto(dispositivos.find((x) => x.id === k?.disp) || dispositivos.find((x) => x.tipo === "timbre")));
    res.setHeader("Content-Type", "image/jpeg"); res.setHeader("Cache-Control", "no-store"); res.end(img); }
  catch (e) { res.status(502).end(); }
});
app.use("/api", (req, res, next) => autenticado(req) ? next() : res.status(401).json({ error: "Entra con tu PIN" }));
/* caras de la familia (fotos guardadas solo aquí, en casa; no van al código) */
const carasDir = path.join(DATA, "caras");
const nomCara = (n) => String(n || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "").slice(0, 30);
app.get("/api/caras", (req, res) => { try { res.json([...new Set(fs.readdirSync(carasDir).filter((f) => /\.(jpg|webp)$/.test(f)).map((f) => f.replace(/\.(jpg|webp)$/, "")))]); } catch { res.json([]); } });
app.get("/api/caras/:n", (req, res) => { const b = path.join(carasDir, nomCara(req.params.n)), w = b + ".webp", j = b + ".jpg"; const f = fs.existsSync(w) ? w : fs.existsSync(j) ? j : null; if (!f) return res.status(404).end(); res.setHeader("Cache-Control", "private, max-age=300"); res.type(f.endsWith(".webp") ? "webp" : "jpg").send(fs.readFileSync(f)); });
app.post("/api/caras/:n", (req, res) => {
  const m = /^data:image\/(jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.foto || "")); const n = nomCara(req.params.n);
  if (!m || !n) return res.status(400).json({ error: "Foto no válida" });
  const buf = Buffer.from(m[2], "base64"); if (buf.length > 150000) return res.status(400).json({ error: "Foto demasiado grande" });
  const ext = m[1] === "webp" ? ".webp" : ".jpg"; fs.mkdirSync(carasDir, { recursive: true });
  for (const e of [".jpg", ".webp"]) { try { fs.unlinkSync(path.join(carasDir, n + e)); } catch {} } // la nueva sustituye a la anterior
  fs.writeFileSync(path.join(carasDir, n + ext), buf); res.json({ ok: true });
});

app.post("/api/yo", (req, res) => {
  const t = cookie(req, "mc"), p = String(req.body?.persona || "").trim().slice(0, 30);
  if (!p) return res.status(400).end();
  if (!personas.includes(p)) { personas.push(p); save("personas.json", personas); }
  if (t && sesiones[t]) { sesiones[t].persona = p; save("sesiones.json", sesiones); }
  else if (!opts.pin) { const n = crypto.randomBytes(24).toString("hex"); sesiones[n] = { creada: Date.now(), persona: p }; save("sesiones.json", sesiones); res.setHeader("Set-Cookie", `mc=${n}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 365}`); }
  res.json({ ok: true, persona: p });
});
app.get("/api/estado", async (req, res) => {
  // devuelve lo último leído; si es viejo, refresca en segundo plano
  const viejo = dispositivos.some((d) => !estados.has(d.id) || Date.now() - estados.get(d.id).t > 8000);
  if (viejo) { const p = refrescarTodo(); if (![...estados.keys()].length) await p; }
  res.json({
    ubicaciones,
    dispositivos: dispositivos.map((d) => ({ ...d, clave: undefined, estado: estados.get(d.id) || null })),
    conexiones: {
      nuki: opts.nuki_token ? "configurado" : "sin token",
      shellyNube: opts.shelly_cloud_key ? "configurado" : "sin clave",
      reolink: opts.reolink_password ? "configurado" : "sin contraseña",
      ring: ring.estado, video: fs.existsSync(GO2RTC_BIN) ? "activo" : "no disponible",
    },
  });
});
app.post("/api/diag", (req, res) => { log("visor:", JSON.stringify(req.body || {}).slice(0, 400)); saludVideo(req.body || {}); res.json({ ok: true }); });
app.get("/api/eventos", (req, res) => res.json(eventos.slice(0, Number(req.query.n || 100))));
// el tiempo (Open-Meteo, gratis y sin clave); por defecto San Sadurniño
const SITIOS = { casa: [43.5326, -8.0566], carino: [43.7406, -7.8676] };
const tiempoCache = {};
async function obtenerTiempo(lat, lon) {
  const k = `${lat},${lon}`, c = tiempoCache[k];
  if (c && Date.now() - c.t < 20 * 60000) return c.d;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m&hourly=temperature_2m,weather_code,precipitation_probability,precipitation,wind_speed_10m,wind_gusts_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant&timezone=Europe%2FMadrid&forecast_days=6`;
    const r = await fetchT(url, {}, 10000);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const d = {
      ahora: { temp: j.current?.temperature_2m, codigo: j.current?.weather_code, viento: j.current?.wind_speed_10m, dirViento: j.current?.wind_direction_10m },
      dias: (j.daily?.time || []).map((f, i) => ({ fecha: f, codigo: j.daily.weather_code?.[i], max: j.daily.temperature_2m_max?.[i], min: j.daily.temperature_2m_min?.[i], lluvia: j.daily.precipitation_probability_max?.[i], sale: j.daily.sunrise?.[i], pone: j.daily.sunset?.[i], viento: j.daily.wind_speed_10m_max?.[i], rachas: j.daily.wind_gusts_10m_max?.[i], dirViento: j.daily.wind_direction_10m_dominant?.[i] })),
      horas: (j.hourly?.time || []).map((h, i) => ({ hora: h, temp: j.hourly.temperature_2m?.[i], codigo: j.hourly.weather_code?.[i], lluvia: j.hourly.precipitation_probability?.[i], mm: j.hourly.precipitation?.[i], viento: j.hourly.wind_speed_10m?.[i], rachas: j.hourly.wind_gusts_10m?.[i] })),
    };
    tiempoCache[k] = { t: Date.now(), d };
    return d;
  } catch (e) { if (c) return c.d; throw e; }
}
// MAREAS de hoy (aprox.): nivel del mar por horas del modelo marino de Open-Meteo; pleamar/bajamar = máximos/mínimos (afinados entre horas)
// casa: playa del Vilar (Ferrol) · Cariño: playa de Fornos — el modelo coge el punto de mar más cercano
const MAREA_PUNTO = { casa: [43.458, -8.292], carino: [43.745, -7.862] };
const mareaCache = {};
async function mareas(sitio) {
  const p = MAREA_PUNTO[sitio]; if (!p) return null;
  const c = mareaCache[sitio]; if (c && Date.now() - c.t < 3 * 3600000) return c.d;
  const r = await fetchT(`https://marine-api.open-meteo.com/v1/marine?latitude=${p[0]}&longitude=${p[1]}&hourly=sea_level_height_msl&timezone=Europe%2FMadrid&forecast_days=2`, {}, 10000);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json(), t = j.hourly?.time || [], v = j.hourly?.sea_level_height_msl || [], out = [];
  for (let i = 1; i < v.length - 1; i++) {
    if (v[i] == null || v[i - 1] == null || v[i + 1] == null) continue;
    const alta = v[i] >= v[i - 1] && v[i] > v[i + 1], baja = v[i] <= v[i - 1] && v[i] < v[i + 1];
    if (!alta && !baja) continue;
    const den = v[i - 1] - 2 * v[i] + v[i + 1], dx = den ? (v[i - 1] - v[i + 1]) / (2 * den) : 0; // parábola por los 3 puntos
    const ts = Date.parse(t[i] + ":00Z") + Math.max(-0.5, Math.min(0.5, dx)) * 3600000; // la hora viene en hora de Madrid
    out.push({ tipo: alta ? "alta" : "baja", hora: new Date(ts).toISOString().slice(0, 16), alt: +(v[i] - den * dx * dx / 4).toFixed(2) });
  }
  const d = { hoy: t[0]?.slice(0, 10), mareas: out };
  mareaCache[sitio] = { t: Date.now(), d }; return d;
}
app.get("/api/arranque", async (req, res) => { if (req.query.revisar) await asegurarArranque().catch(() => {}); res.json(Object.values(arranqueEstado)); });
app.get("/api/tiempo", async (req, res) => {
  const u = ubicaciones.find((x) => x.id === req.query.u) || ubicaciones[0];
  const [lat, lon] = SITIOS[req.query.sitio] || (u?.lat != null ? [u.lat, u.lon] : SITIOS[u?.id] || SITIOS.casa);
  const sitio = req.query.sitio || (u?.id === "carino" ? "carino" : "casa");
  try { const d = await obtenerTiempo(lat, lon); let m = null; try { m = await mareas(sitio); } catch (e) { log("Mareas:", e.message); } res.json({ ...d, lat, lon, mareas: m }); }
  catch (e) { log("Tiempo:", e.message); res.status(502).json({ error: "No hay datos del tiempo ahora" }); }
});

// ALARMA de casa (Ring): con central de alarma usa armar/desarmar; si no, los "Modos" de Ring
async function ringUbicacion(ubic) {
  if (!ring.api) throw new Error("Ring no está conectado");
  const locs = await ring.api.getLocations();
  const cam = dispositivos.find((d) => d.marca === "ring" && d.ubicacion === (ubic || ubicaciones[0]?.id) && ring.camaras.get(d.ringId));
  const locId = cam ? ring.camaras.get(cam.ringId)?.data?.location_id : null;
  return locs.find((l) => l.id === locId) || locs[0];
}
const MODO_TXT = { disarmed: "Desactivada", home: "Activada (dentro de casa)", away: "Activada (fuera de casa)", none: "Desactivada", some: "Activada (dentro de casa)", all: "Activada (fuera de casa)" };
const MODO_MC = { disarmed: "off", none: "off", home: "casa", some: "casa", away: "fuera", all: "fuera" };
app.get("/api/alarma", async (req, res) => {
  try {
    const l = await ringUbicacion(req.query.u);
    if (!l) return res.json({ tipo: null });
    if (l.hasAlarmBaseStation) { const m = await l.getAlarmMode(); return res.json({ tipo: "alarma", activa: m !== "none", modo: m, modoMc: MODO_MC[m] || "off", texto: MODO_TXT[m] || m, sitio: l.name }); }
    if (!(await l.supportsLocationModeSwitching())) return res.json({ tipo: null, sitio: l.name });
    const r = await l.getLocationMode();
    res.json({ tipo: "modos", activa: r.mode !== "disarmed", modo: r.mode, modoMc: MODO_MC[r.mode] || "off", texto: MODO_TXT[r.mode] || r.mode, sitio: l.name, soloLectura: !!r.readOnly });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
// código para DESACTIVAR la alarma (activar no lo pide). Se guarda solo su huella, no el número
const ALARMA_HUELLA = "5ae6dd0371f347441cc77df9c0b5f4373371ac6b345eaa56da9cc82ddde25e4f";
const huellaAlarma = (c) => crypto.createHash("sha256").update("mi-casa-alarma:" + String(c ?? "")).digest("hex");
const intentosAlarma = { fallos: 0, hasta: 0 };
// temperatura y humedad de casa: el Shelly H&T (va a pilas, duerme) a través de Home Assistant
let climaMemo = { t: 0, v: null };
app.get("/api/casa/clima", async (req, res) => {
  try {
    if (Date.now() - climaMemo.t > 30000) {
      const todos = await ha("/states");
      const de = (re) => todos.find((e) => /^sensor\.shelly(htg3|ht)/.test(e.entity_id) && re.test(e.entity_id) && !["unavailable", "unknown"].includes(e.state));
      const t = de(/temperat/), h = de(/humid|humedad/);
      climaMemo = { t: Date.now(), v: { temp: t ? Number(t.state) : null, hum: h ? Number(h.state) : null, cuando: t?.last_updated || h?.last_updated || null } };
    }
    res.json(climaMemo.v);
  } catch (e) { res.status(502).json({ error: e.message }); }
});
// cambia la alarma; pide código si BAJA la protección. Lanza errores con .status
async function cambiarAlarma(req, modo, codigo, conVoz = true) {
  const err = (m, st) => Object.assign(new Error(m), { status: st });
  const l0 = await ringUbicacion(req.body?.u);
  let actual = "off";
  try { actual = l0?.hasAlarmBaseStation ? MODO_MC[await l0.getAlarmMode()] : MODO_MC[(await l0.getLocationMode()).mode]; } catch {}
  const bajaProteccion = modo === "off" || (modo === "casa" && actual === "fuera");
  if (bajaProteccion) {
    if (Date.now() < intentosAlarma.hasta) throw err("Demasiados intentos. Espera unos minutos.", 429);
    if (!crypto.timingSafeEqual(Buffer.from(huellaAlarma(codigo)), Buffer.from(ALARMA_HUELLA))) {
      intentosAlarma.fallos++;
      if (intentosAlarma.fallos >= 5) { intentosAlarma.hasta = Date.now() + 5 * 60000; intentosAlarma.fallos = 0; }
      const quien = quienEs(req) || "Alguien";
      log(`Alarma: código incorrecto (${quien})`);
      evento({ tipo: "alarma", ubic: req.body?.u || ubicaciones[0]?.id, texto: `⚠️ ${quien} puso un código incorrecto en la alarma` });
      throw err("Código incorrecto", 403);
    }
    intentosAlarma.fallos = 0;
  }
  if (actual === modo) return { yaEstaba: true };
  const l = l0;
  if (l.hasAlarmBaseStation) { modo === "fuera" ? await l.armAway() : modo === "casa" ? await l.armHome() : await l.disarm(); }
  else await l.setLocationMode(modo === "fuera" ? "away" : modo === "casa" ? "home" : "disarmed");
  const quien = quienEs(req) || "Alguien";
  const txt = { fuera: "activó la alarma (fuera de casa)", casa: "activó la alarma (dentro de casa)", off: "desactivó la alarma" }[modo];
  const voz = conVoz ? { fuera: "Alarma activada. La casa queda protegida.", casa: "Alarma activada en modo casa. Podéis moveros por dentro.", off: "Alarma desactivada. Bienvenidos a casa." }[modo] : undefined;
  evento({ tipo: "alarma", ubic: req.body?.u || ubicaciones[0]?.id, texto: `${quien} ${txt}`, voz });
  log(`Alarma: ${modo} (${l.name})`);
  return { ok: true };
}
app.post("/api/alarma", async (req, res) => {
  try {
    // modos: "fuera" (todo armado), "casa" (armado estando dentro: no saltan los sensores interiores), "off"
    const modo = ["fuera", "casa", "off"].includes(req.body?.modo) ? req.body.modo : req.body?.activar ? "fuera" : "off";
    await cambiarAlarma(req, modo, req.body?.codigo);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});
// A DORMIR: alarma dentro de casa + cerrar la puerta (si no lo está). BUENOS DÍAS: quitar alarma (con código) + abrir el cerrojo
app.post("/api/escena", async (req, res) => {
  const esc = req.body?.escena; if (!["noche", "dia"].includes(esc)) return res.status(400).json({ error: "Escena no válida" });
  const u = req.body?.u || ubicaciones[0]?.id, quien = quienEs(req) || "Alguien";
  const hecho = [], fallos = [];
  // 1) alarma (si pide código y está mal, no se toca nada más)
  try { const r = await cambiarAlarma(req, esc === "noche" ? "casa" : "off", req.body?.codigo, false); hecho.push(esc === "noche" ? (r.yaEstaba ? "alarma ya estaba puesta" : "alarma puesta (dentro)") : (r.yaEstaba ? "alarma ya estaba quitada" : "alarma quitada")); }
  catch (e) { if (e.status === 403 || e.status === 429) return res.status(e.status).json({ error: e.message }); fallos.push("alarma: " + e.message); }
  // 2) puertas con Nuki de este sitio
  for (const d of dispositivos.filter((x) => x.marca === "nuki" && x.tipo === "cerradura" && (!u || !x.ubicacion || x.ubicacion === u))) {
    let s0 = null;
    try {
      nukiCache.t = 0; const s = await nukiEstado(d); s0 = s;
      // aunque Nuki diga "sin conexión" (le pasa a veces tras un corte aunque la cerradura funcione) se intenta igual
      const avisoNuki = s.online === false ? " (Nuki decía sin conexión)" : "";
      if (esc === "noche") {
        if (s.cerrada) { hecho.push(`${d.nombre} ya estaba cerrada`); continue; }
        if (s.puerta === "abierta") { fallos.push(`${d.nombre} está ABIERTA, ciérrala`); continue; }
        await nukiAccion(d, "cerrar"); hecho.push(`${d.nombre} cerrada${avisoNuki}`);
      } else {
        if (!s.cerrada) { hecho.push(`${d.nombre} ya estaba sin cerrojo`); continue; }
        await nukiAccion(d, "abrir"); hecho.push(`${d.nombre} sin cerrojo${avisoNuki}`);
      }
      setTimeout(() => leerEstado(d), 3000);
    } catch (e) { fallos.push(`${d.nombre}: ${e.message}${s0 && s0.online === false ? " (sin conexión con Nuki)" : ""}`); }
  }
  evento({ tipo: "alarma", ubic: u, texto: `${esc === "noche" ? "🌙" : "☀️"} ${quien}: ${[...hecho, ...fallos.map((f) => "⚠️ " + f)].join(" · ")}`, voz: fallos.length ? "Atención, no se pudo hacer todo" : undefined });
  log(`Escena ${esc}:`, hecho.join(", "), fallos.join(", "));
  res.json({ ok: !fallos.length, hecho, fallos });
});

// el coche (Mercedes eCitan por la conexión MercedesME 2020 de Home Assistant)
const cocheMod = arrancarCoche({ app, ha, haToken: HA_TOKEN, load, save, log, evento, fetchT, obtenerTiempo, casaPorDefecto: SITIOS.casa });
arrancarLuz({ app, coche: cocheMod, dispositivos: () => dispositivos });
arrancarFacturas({ app, load, save, log });
arrancarPiscina({ app, ha, log, load, save });
arrancarIA({ app, opts, log, contexto: contextoCasa, vozHA: vozMp3, load, save, audios });
arrancarEnergia({ app, load, save, log, fetchT, evento });
// diagnóstico: ¿llega la hora por NTP desde casa? (para el reloj de Home Assistant)
app.get("/api/diag/ntp", async (req, res) => {
  const dgram = await import("node:dgram");
  const probar = (host) => new Promise((ok) => {
    const s = dgram.createSocket("udp4"), m = Buffer.alloc(48); m[0] = 0x1b; const t0 = Date.now();
    const fin = (r) => { try { s.close(); } catch {} ok({ host, ...r }); };
    const tm = setTimeout(() => fin({ error: "sin respuesta" }), 3000);
    s.on("message", (b) => { clearTimeout(tm); const seg = b.readUInt32BE(40) - 2208988800; fin({ hora: new Date(seg * 1000).toISOString(), desfaseMin: Math.round((seg * 1000 - (t0 + Date.now()) / 2) / 60000) }); });
    s.on("error", (e) => { clearTimeout(tm); fin({ error: e.message }); });
    s.send(m, 123, host);
  });
  let web = null; try { const r = await fetchT("https://api.open-meteo.com/v1/forecast?latitude=43&longitude=-8&current=temperature_2m", {}, 5000); web = r.headers.get("date"); } catch (e) { web = e.message; }
  res.json({ local: new Date().toISOString(), web, ntp: await Promise.all(["192.168.68.1", "192.168.1.1", "time.cloudflare.com", "pool.ntp.org", "hora.roa.es", "time.google.com"].map(probar)) });
});
app.get("/api/shelly/buscar", async (req, res) => {
  const ref = dispositivos.find((d) => d.marca === "shelly" && d.ip)?.ip || "192.168.71.1", [a, b, c] = ref.split(".");
  const base = Number(c) & ~3, ips = [0, 1, 2, 3].flatMap((k) => Array.from({ length: 254 }, (_, i) => `${a}.${b}.${base + k}.${i + 1}`)), out = [];
  for (let i = 0; i < ips.length; i += 64) out.push(...(await Promise.all(ips.slice(i, i + 64).map((ip) => getJson(`http://${ip}/shelly`, {}, 1500).then((j) => ({ ip, mac: String(j.mac || "").toLowerCase(), modelo: j.model || j.type || null, app: j.app || null, nombre: j.name || null, usado: dispositivos.some((d) => d.ip === ip) })).catch(() => null)))).filter(Boolean));
  res.json(out);
});
app.get("/api/shelly/config", (req, res) => res.json({ dispositivos: dispositivos.filter((d) => d.marca === "shelly").map((d) => ({ nombre: d.nombre, tipo: d.tipo, ip: d.ip, mac: d.mac || null, conexion: d.conexion || null })), energia: globalThis.energiaFuentes?.() }));
arrancarIpFija({ app, log, fetchT, cambiarIP: (vieja, nueva, mac, id) => {
  let c = false;
  for (const d of dispositivos) if (d.marca === "shelly" && d.conexion !== "nube" && (d.mac ? d.mac === mac : d.ip === vieja)) { d.ip = nueva; d.mac = mac; c = true; }
  if (c) save("dispositivos.json", dispositivos); shellyGen.clear(); globalThis.energiaCambiarIP?.(vieja, nueva, id);
} });
arrancarAvisos({ app, load, save, log, evento });
// huella de la pantalla de la tablet: si cambia con una versión nueva, la tablet se recarga sola
const huellaPanel = (() => { try { return crypto.createHash("sha1").update(fs.readFileSync(path.join(__dirname, "public", "panel.html"))).digest("hex").slice(0, 12); } catch { return null; } })();
app.get("/api/panel-version", (req, res) => res.json({ v: huellaPanel }));

// consumos: pellets de la estufa y gasto de los coches
arrancarConsumos({ app, ha, haToken: HA_TOKEN, load, save, log, dispositivos: () => dispositivos, estados });
arrancarSurf({ app, load, save, log });

// avisos al instante (timbre): la tablet se queda escuchando aquí
app.get("/api/en-vivo", (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.write(": hola\n\n"); oyentes.add(res);
  const latido = setInterval(() => { try { res.write(": .\n\n"); } catch {} }, 25000);
  req.on("close", () => { clearInterval(latido); oyentes.delete(res); });
});
// prueba del aviso de timbre sin tener que salir a llamar
app.post("/api/timbre/prueba", (req, res) => {
  const d = dispositivos.find((x) => x.id === req.body?.id) || dispositivos.find((x) => x.tipo === "timbre");
  const ev = { id: crypto.randomUUID(), ts: Date.now(), tipo: "timbre", prueba: true, disp: d?.id, ubic: d?.ubicacion, texto: `🔔 Prueba del timbre (${d?.nombre || "timbre"})` };
  emitir(ev); // no se guarda en Avisos
  if (req.body?.soloMovil) return timbreAlMovil(d, true).then((m) => res.json({ ok: true, moviles: m }));
  hablar("Esto es una prueba. Están llamando a la puerta.", "timbre"); despertarTablets();
  if (req.body?.movil) timbreAlMovil(d, true);
  res.json({ ok: true, pantallas: oyentes.size });
});

app.post("/api/accion", async (req, res) => {
  const d = dispositivos.find((x) => x.id === req.body?.id);
  if (!d) return res.status(404).json({ error: "No existe ese dispositivo" });
  // si sabemos que está sin conexión, decirlo claro en vez de hacer como que funciona
  if (d.marca === "ha" && estados.get(d.id)?.online === false)
    return res.status(409).json({ error: d.tipo === "estufa" ? "La estufa está sin conexión. Enciéndela desde la app de Bronpi o en la propia estufa" : `${d.nombre} está sin conexión` });
  try { await accion(d, req.body.accion, req.body.valor, quienEs(req)); res.json({ ok: true }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// mover la cámara (PTZ) a través de Home Assistant: izquierda/derecha/arriba/abajo hasta "parar"
app.post("/api/ptz/:id", async (req, res) => {
  const d = dispositivos.find((x) => x.id === req.params.id);
  const base = d?.haCam?.match(/^camera\.(.+?)_lente_\d/)?.[1] || d?.haCam?.replace(/^camera\./, "");
  const dir = String(req.body?.dir || "");
  if (!base || !["izquierda", "derecha", "arriba", "abajo", "parar"].includes(dir)) return res.status(400).json({ error: "No se puede mover" });
  try { await ha("/services/button/press", { entity_id: dir === "parar" ? `button.${base}_detener_ptz` : `button.${base}_ptz_${dir}` }); res.json({ ok: true }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/foto/:id", async (req, res) => {
  const d = dispositivos.find((x) => x.id === req.params.id);
  if (!d) return res.status(404).end();
  try {
    const img = d.marca === "reolink" ? await reolinkFoto(d) : d.marca === "ring" ? await ringFoto(d) : null;
    if (!img) return res.status(404).end();
    res.setHeader("Content-Type", "image/jpeg"); res.setHeader("Cache-Control", "no-store"); res.end(img);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get("/api/descubrir", async (req, res) => {
  const out = [], errores = {};
  const ya = (x) => dispositivos.some((d) => (x.nukiId && d.nukiId === x.nukiId) || (x.ringId && d.ringId === x.ringId) || (x.cloudId && d.cloudId === x.cloudId && Number(d.canal || 0) === Number(x.canal || 0)));
  if (opts.nuki_token) try { out.push(...await nukiDescubrir()); } catch (e) { errores.nuki = e.message; }
  if (opts.shelly_cloud_key) try { out.push(...await shellyCloudDescubrir()); } catch (e) { errores.shelly = e.message; }
  out.push(...ringDescubrir());
  res.json({ encontrados: out.filter((x) => !ya(x)), errores });
});
app.post("/api/probar", async (req, res) => {
  const d = { ...req.body, id: "prueba" };
  try {
    if (d.marca === "shelly" && d.conexion !== "nube") { shellyGen.delete(d.ip); const g = await shellyDetect(d.ip); return res.json({ ok: true, texto: `Shelly encontrado (Gen${g === 2 ? "2 o superior" : "1"})` }); }
    if (d.marca === "reolink") { await reolinkFoto(d); return res.json({ ok: true, texto: "Cámara encontrada y contraseña correcta" }); }
    res.json({ ok: true, texto: "OK" });
  } catch (e) { res.json({ ok: false, texto: "No responde: " + e.message }); }
});

const limpiar = (b) => {
  const d = {};
  for (const k of ["nombre", "tipo", "marca", "ubicacion", "conexion", "ip", "canal", "cloudId", "nukiId", "ringId", "usuario", "clave", "icono", "sinAvisos", "haCam"]) if (b[k] !== undefined && b[k] !== "") d[k] = typeof b[k] === "string" ? b[k].trim().slice(0, 120) : b[k];
  if (d.canal !== undefined) d.canal = Number(d.canal) || 0;
  return d;
};
app.post("/api/dispositivos", (req, res) => {
  const d = { id: crypto.randomBytes(5).toString("hex"), ...limpiar(req.body || {}) };
  if (!d.nombre || !d.marca || !d.tipo || !d.ubicacion) return res.status(400).json({ error: "Faltan datos" });
  dispositivos.push(d); save("dispositivos.json", dispositivos);
  if (d.marca === "reolink" || d.marca === "ring") go2rtcArrancar();
  if (d.tipo === "cerradura" || d.tipo === "portal") homekit();
  if (d.tipo === "cancela") setTimeout(() => asegurarArranque().catch(() => {}), 3000);
  leerEstado(d); res.json(d);
});
app.put("/api/dispositivos/:id", (req, res) => {
  const i = dispositivos.findIndex((x) => x.id === req.params.id); if (i < 0) return res.status(404).end();
  dispositivos[i] = { ...dispositivos[i], ...limpiar(req.body || {}) }; save("dispositivos.json", dispositivos);
  if (dispositivos[i].marca === "reolink") go2rtcArrancar();
  homekit();
  leerEstado(dispositivos[i]); res.json(dispositivos[i]);
});
app.delete("/api/dispositivos/:id", (req, res) => {
  const d = dispositivos.find((x) => x.id === req.params.id);
  dispositivos = dispositivos.filter((x) => x.id !== req.params.id); save("dispositivos.json", dispositivos); estados.delete(req.params.id);
  if (d?.marca === "reolink" || d?.marca === "ring") go2rtcArrancar();
  if (d?.tipo === "cerradura" || d?.tipo === "portal") homekit();
  res.json({ ok: true });
});
app.put("/api/ubicaciones", (req, res) => {
  if (!Array.isArray(req.body)) return res.status(400).end();
  ubicaciones = req.body.map((u) => ({ id: String(u.id).slice(0, 30), nombre: String(u.nombre).slice(0, 30), emoji: String(u.emoji || "🏠").slice(0, 4) }));
  save("ubicaciones.json", ubicaciones); res.json(ubicaciones);
});
app.post("/api/ring/login", async (req, res) => {
  const { email, password, codigo } = req.body || {};
  res.json(await ringLoginPaso(email, password, codigo));
});
app.post("/api/ring/salir", (req, res) => { delete secretos.ring_token; save("secretos.json", secretos); ring = { api: null, camaras: new Map(), estado: "sin conectar", pendiente: null }; res.json({ ok: true }); });

/* voz: el atajo "Casa" de Siri manda aquí lo que dices */
async function ejecutarVoz(acciones, quien) {
  const ok = [], mal = [];
  for (const x of acciones) { try { await accion(x.d, x.accion, x.valor ?? null, quien); ok.push(x); } catch { mal.push(x.d.nombre); } }
  return [ok.length ? hecho(ok) : "", mal.length ? `No he podido con ${mal.join(" ni con ")}, no responde` : ""].filter(Boolean).join(". ");
}
const pendientes = new Map(); let ultimoPendiente = null; // código -> {acciones, hasta}
app.post("/api/voz", async (req, res) => {
  let { texto = "", confirmar } = req.body || {};
  const quien = personas.find((p) => p.toLowerCase() === String(req.body?.quien || "").toLowerCase()) || quienEs(req) || personas[0];
  // si contestas "sí" en una segunda orden (atajo sencillo), vale como confirmación
  if (!confirmar && ultimoPendiente && pendientes.has(ultimoPendiente) && texto.trim().split(/\s+/).length <= 3 && esSi(texto)) confirmar = ultimoPendiente;
  try {
    if (confirmar) {
      const p = pendientes.get(confirmar); pendientes.delete(confirmar);
      if (!p || Date.now() > p.hasta) return res.json({ respuesta: "Se ha pasado el tiempo. Vuelve a pedírmelo." });
      if (!esSi(texto)) return res.json({ respuesta: "Vale, no hago nada." });
      return res.json({ respuesta: await ejecutarVoz(p.acciones, p.quien || quien) });
    }
    if (dispositivos.some((d) => !estados.has(d.id))) await refrescarTodo();
    const r = interpretar(texto, dispositivos, estados, ubicaciones);
    log("voz:", JSON.stringify(texto), "→", r.pregunta || r.respuesta);
    // atajos fijos ("Oye Siri, abre el portal"): la propia frase ya es la confirmación
    if (r.pregunta && [true, "true", "si", "sí", "1", "verdadero"].includes(typeof req.body?.directo === "string" ? req.body.directo.trim().toLowerCase() : req.body?.directo)) return res.json({ respuesta: await ejecutarVoz(r.acciones, quien) });
    if (r.pregunta) {
      const c = crypto.randomBytes(6).toString("hex");
      pendientes.set(c, { acciones: r.acciones, hasta: Date.now() + 60000, quien }); ultimoPendiente = c;
      return res.json({ respuesta: r.pregunta, confirmar: c });
    }
    res.json({ respuesta: r.acciones ? await ejecutarVoz(r.acciones, quien) : r.respuesta });
  } catch (e) { res.json({ respuesta: "No he podido hacerlo: " + e.message }); }
});
app.get("/api/siri", (req, res) => {
  if (porToken(req)) return res.status(403).end(); // la llave solo se enseña dentro de la app
  res.json({ token: secretos.voz_token });
});
app.post("/api/siri/nueva", (req, res) => {
  if (porToken(req)) return res.status(403).end();
  secretos.voz_token = crypto.randomBytes(18).toString("base64url"); save("secretos.json", secretos); res.json({ token: secretos.voz_token });
});

/* HomeKit: puerta y portal en la app Casa de Apple (Siri) */
let hkT = null;
function homekit() { clearTimeout(hkT); hkT = setTimeout(() => arrancarHomeKit({ dataDir: DATA, secretos, guardar: () => save("secretos.json", secretos), dispositivos, estados, accion, log }), 1500); }
app.get("/api/homekit", (req, res) => { if (porToken(req)) return res.status(403).end(); res.json(estadoHomeKit()); });

/* vídeo en directo: go2rtc detrás de nuestro PIN */
const proxy = httpProxy.createProxyServer({ target: "http://127.0.0.1:18984", ws: true });
proxy.on("error", (e, req, res) => { try { res.writeHead?.(502); res.end?.("Vídeo no disponible"); } catch {} });
// iPhone/iPad solo aceptan H.265 etiquetado "hvc1"; go2rtc lo marca "hev1" (mismo contenido).
const hvc1 = (b) => { if (b.includes("moov")) for (let i = b.indexOf("hev1"); i >= 0; i = b.indexOf("hev1", i + 4)) b.write("hvc1", i, "latin1"); return b; };
app.get("/go2rtc/api/hls/init.mp4", async (req, res) => {
  if (!autenticado(req)) return res.status(401).end();
  try {
    const r = await fetchT("http://127.0.0.1:18984" + req.originalUrl, {}, 20000);
    if (!r.ok) return res.status(r.status).end();
    res.set({ "Content-Type": "video/mp4", "Cache-Control": "no-cache" }).send(hvc1(Buffer.from(await r.arrayBuffer())));
  } catch { res.status(502).end(); }
});
app.use("/go2rtc", (req, res) => { if (!autenticado(req)) return res.status(401).end(); req.url = req.originalUrl; proxy.web(req, res); });

const server = http.createServer(app);
const alSubir = (req, socket, head) => {
  if (req.url.startsWith("/go2rtc/") && autenticado(req)) proxy.ws(req, socket, head);
  else socket.destroy();
};
server.on("upgrade", alSubir);
// también por https (puerto 8443, certificado propio): el micrófono del navegador solo funciona en https
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
try {
  const k = file("https.key"), c = file("https.crt");
  if (!fs.existsSync(k) || !fs.existsSync(c)) execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", k, "-out", c, "-days", "3650", "-subj", "/CN=mi-casa",
    "-addext", "subjectAltName=IP:192.168.68.67,IP:100.113.42.90,IP:127.0.0.1,DNS:homeassistant.local,DNS:homeassistant"], { stdio: "ignore" });
  const s2 = https.createServer({ key: fs.readFileSync(k), cert: fs.readFileSync(c) }, app);
  s2.on("upgrade", alSubir); s2.on("error", (e) => log("https:", e.message));
  s2.listen(HTTPS_PORT, () => log(`Mi Casa también en https, puerto ${HTTPS_PORT}`));
} catch (e) { log("https no disponible:", e.message); }

server.listen(PORT, () => {
  log(`Mi Casa escuchando en el puerto ${PORT}`);
  if (!opts.pin) log("AVISO: no hay PIN configurado. Ponlo en la pestaña Configuración del complemento.");
  go2rtcArrancar(); ringConectar(); setTimeout(haEventos, 3000); estufaAutoAlta().finally(() => refrescarTodo().finally(() => homekit()));
  setInterval(reolinkVigilar, 5000);
  setInterval(nukiHistorial, 60000); nukiHistorial();
  setInterval(() => refrescarTodo().catch(() => {}), 30000);
});
