// Consumo por secciones: AHORA (€/h, kW) y ESTE MES (€, kWh). Cada sección se rellena cuando tenga su medidor Shelly.
// Fuente de cada sección: { ip, canal } de un Shelly Gen2/Gen3 (Pro 3EM / EM Gen3 en canales "em1:N", enchufes en "switch:0")
import { precioAhora, precioEn, fijoMes, fijoDia } from "./luz.js";

const SECCIONES = [
  { id: "casa", nombre: "Casa entera", icono: "🏠" },
  { id: "calderas", nombre: "Cuarto de calderas", icono: "🔥" }, // subcuadro: aerotermia, cargador, riego, piscina…
  { id: "aerotermia", nombre: "· Aerotermia", icono: "♨️", dentro: "calderas" },
  { id: "cargador", nombre: "· Cargador", icono: "🔌", dentro: "calderas" },
  { id: "congelador", nombre: "· Congelador", icono: "❄️", dentro: "calderas" }, // enchufe Shelly Plug M (15-12-2026)
  { id: "piscina", nombre: "· Bombas piscina", icono: "🏊", dentro: "calderas" },
  { id: "cocina", nombre: "Lavavajillas y horno", icono: "🍽️" }, // pinza C del Pro 3EM (microondas y frigorífico van por otro circuito)
  { id: "lavadora", nombre: "Lavadora", icono: "🧺" },
  { id: "resto", nombre: "Resto", icono: "💡" }, // casa − lo demás que se mide
];

const POTENCIA_CONTRATADA = 7.3; // kW (factura Octopus nov 2026)
export function arrancarEnergia({ app, load, save, log, fetchT, evento }) {
  const cfg = load("energia_cfg.json", { fuentes: {} }); // fuentes: { aerotermia: { ip: "192.168.68.x", canal: 0 }, ... }
  // Pro 3EM del cuadro principal (12-12-2026): pinza A general, B subcuadro calderas, C cocina
  if (!cfg.pro3em1) { const ip = "192.168.68.64"; Object.assign(cfg.fuentes, { casa: { ip, canal: 0 }, calderas: { ip, canal: 1 }, cocina: { ip, canal: 2 } }); cfg.pro3em1 = true; save("energia_cfg.json", cfg); }
  const mesActual = () => new Date(Date.now() + 3600000).toISOString().slice(0, 7);
  let acum = load("energia_mes.json", {}); // { "2026-12": { casa: { kwh, eur }, ... } }
  const ahora = {}; // id -> kW

  const bruto = {}; // última lectura sin corregir, para diagnóstico
  async function leerShelly(f) {
    const r = await fetchT(`http://${f.ip}/rpc/Shelly.GetStatus`, {}, 4000);
    const j = await r.json(), c = f.canal ?? 0;
    // Pro 3EM monofásico: em1:0..2 · trifásico: em:0 con a_/b_/c_act_power · enchufes: switch:0
    const letra = ["a", "b", "c"][c];
    const w = j[`em1:${c}`]?.act_power ?? (letra ? j["em:0"]?.[`${letra}_act_power`] : null) ?? j[`switch:${c}`]?.apower ?? j[`pm1:${c}`]?.apower;
    if (w == null) throw new Error("sin dato de potencia");
    // pinza puesta al revés: si marca claramente negativo varias veces, se invierte sola y se recuerda
    if (f.pinza !== false && (j[`em1:${c}`] || j["em:0"])) {
      const wc = f.invertir ? -w : w;
      if (wc < -30) f.neg = (f.neg || 0) + 1; else if (wc > 30) f.neg = 0;
      if (f.neg >= 3) { f.invertir = !f.invertir; f.neg = 0; save("energia_cfg.json", cfg); log(`Energía: pinza ${f.ip} canal ${c} al revés, la invierto`); }
    }
    bruto[`${f.ip}:${c}`] = w;
    return Math.max(0, f.invertir ? -w : w) / 1000;
  }
  if (!cfg.fuentes.piscina) { cfg.fuentes.piscina = { ip: "192.168.68.54", canal: 0 }; save("energia_cfg.json", cfg); } // Shelly de las bombas (ya mide)
  // si el router le cambia la IP al Shelly, lo busca solo por la red (por su identificador) y se guarda la nueva
  const fallos = {}; let buscando = false;
  async function idShelly(ip) { const r = await fetchT(`http://${ip}/shelly`, {}, 1500); const j = await r.json(); return j.id || j.mac || null; }
  async function rebuscar(f) {
    if (buscando || !f.id) return; buscando = true;
    try {
      const [a, b] = f.ip.split("."), bases = [0, 1, 2, 3].map((k) => `${a}.${b}.${(Number(f.ip.split(".")[2]) & ~3) + k}`);
      const ips = bases.flatMap((base) => Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`));
      for (let i = 0; i < ips.length; i += 64) {
        const lote = await Promise.all(ips.slice(i, i + 64).map((ip) => idShelly(ip).then((id) => (id === f.id ? ip : null)).catch(() => null)));
        const hallada = lote.find(Boolean);
        if (hallada) { const vieja = f.ip; for (const g of Object.values(cfg.fuentes)) if (g.id ? g.id === f.id : g.ip === vieja) g.ip = hallada; save("energia_cfg.json", cfg); log(`Energía: el medidor cambió de IP ${vieja} → ${hallada}`); return; }
      }
      log("Energía: no encuentro el medidor en la red");
    } finally { buscando = false; }
  }
  async function ciclo() {
    const mes = mesActual(); acum[mes] ??= {};
    const { eurKWh } = precioAhora();
    for (const s of SECCIONES) {
      if (s.id === "resto") continue;
      const f = cfg.fuentes[s.id]; if (!f?.ip) { delete ahora[s.id]; continue; }
      try {
        ahora[s.id] = await leerShelly(f); fallos[f.ip] = 0;
        if (!f.id) { f.id = await idShelly(f.ip).catch(() => null); if (f.id) { for (const g of Object.values(cfg.fuentes)) if (g.ip === f.ip) g.id = f.id; save("energia_cfg.json", cfg); } }
      } catch (e) { ahora[s.id] = null; fallos[f.ip] = (fallos[f.ip] || 0) + 1; if (fallos[f.ip] % 10 === 5) rebuscar(f).catch(() => {}); } // a los 5 fallos y luego cada 10 (si otro medidor estaba buscando, vuelve a probar)
    }
    // resto = casa − secciones de primer nivel (aerotermia y cargador ya van dentro de calderas)
    if (ahora.casa != null) ahora.resto = Math.max(0, ahora.casa - SECCIONES.filter((s) => !s.dentro && s.id !== "casa" && s.id !== "resto").reduce((t, s) => t + (ahora[s.id] ?? 0), 0));
    else delete ahora.resto;
    for (const [id, kw] of Object.entries(ahora)) {
      if (kw == null) continue;
      const a = (acum[mes][id] ??= { kwh: 0, eur: 0 }), kwh = kw / 60; // 1 minuto
      a.kwh += kwh; a.eur += kwh * eurKWh;
    }
    // picos de potencia de la casa (para saber si se puede bajar la potencia contratada)
    if (ahora.casa != null) {
      const hoy = new Date(Date.now() + 3600000).toISOString().slice(0, 10), p = (acum[mes]._picos ??= {});
      if (!p[hoy] || ahora.casa > p[hoy].kw) p[hoy] = { kw: +ahora.casa.toFixed(2), t: Date.now() };
      if (!acum[mes]._pico || ahora.casa > acum[mes]._pico.kw) acum[mes]._pico = { kw: +ahora.casa.toFixed(2), t: Date.now() };
      if (ahora.casa >= POTENCIA_CONTRATADA && Date.now() - (avisoPot || 0) > 60 * 60000) { // solo si se pasa, sin voz, como mucho 1 vez por hora
        avisoPot = Date.now();
        evento?.({ tipo: "energia", texto: `⚡ Estáis usando ${ahora.casa.toFixed(1).replace(".", ",")} kW, por encima de la potencia contratada (${String(POTENCIA_CONTRATADA).replace(".", ",")} kW)` });
      }
    }
    save("energia_mes.json", acum);
    // VIGILAR el «resto» del cuarto de calderas (lo que no mide ningún aparato): minuto a minuto, 14 días
    const subs = SECCIONES.filter((x) => x.dentro === "calderas").map((x) => ahora[x.id]);
    if (ahora.calderas != null && subs.every((v) => v != null)) {
      const rc = Math.max(0, ahora.calderas - subs.reduce((t, v) => t + v, 0));
      RC.push([Math.round(Date.now() / 1000), Math.round(rc * 1000), Math.round(ahora.calderas * 1000), ...subs.map((v) => Math.round(v * 1000))]);
      if (RC.length > 14 * 1440) RC.splice(0, RC.length - 14 * 1440);
      if (++rcN % 10 === 0) save("energia_restocal.json", RC);
    }
  }
  const RC = load("energia_restocal.json", []); let rcN = 0; // [t, resto W, calderas W, aerotermia, cargador, congelador, piscina]
  let avisoPot = 0;
  setInterval(() => ciclo().catch((e) => log("Energía:", e.message)), 60000);
  ciclo().catch(() => {});

  // REGISTRO del Pro 3EM (guarda el consumo minuto a minuto): kWh y picos por hora entre dos momentos
  /* registro minuto a minuto del medidor: da solo ~7 minutos por petición, así que se guarda en memoria (48 h)
     y solo se piden los minutos nuevos */
  const REG = { keys: null, filas: new Map(), ini: 0, fin: 0 }; let regOcupado = Promise.resolve();
  async function regPedir(a, b) { // trae del medidor [a, b) (segundos)
    const f = cfg.fuentes.casa; if (!f?.ip) throw new Error("Sin medidor");
    let ts = a, paginas = 0;
    for (; paginas < 600 && ts < b; paginas++) {
      const r = await fetchT(`http://${f.ip}/rpc/EMData.GetData?id=0&ts=${ts}&end_ts=${b}`, {}, 8000);
      const j = await r.json(); if (j.code) throw new Error(j.message || "error del medidor");
      REG.keys = REG.keys || j.keys; let ultimo = 0;
      for (const x of j.data || []) (x.values || []).forEach((v, i) => { const t = x.ts + i * (x.period || 60); if (t >= b) return; if (t > ultimo) ultimo = t; REG.filas.set(t, v); });
      const sigue = ultimo ? ultimo + 60 : j.next_record_ts && j.next_record_ts > ts ? j.next_record_ts : 0;
      if (!sigue || sigue <= ts) break; ts = sigue;
    }
    return paginas;
  }
  function regAsegurar(desde, hasta) { // pone en cola para no pedir lo mismo dos veces a la vez
    regOcupado = regOcupado.catch(() => {}).then(async () => {
      const limite = Math.floor(Date.now() / 1000) - 48 * 3600;
      for (const t of REG.filas.keys()) if (t < limite) REG.filas.delete(t);
      if (REG.ini && REG.ini < limite) REG.ini = limite;
      if (!REG.fin) { await regPedir(desde, hasta); REG.ini = desde; REG.fin = hasta; return; }
      if (desde < REG.ini) { await regPedir(desde, REG.ini); REG.ini = desde; }
      if (hasta > REG.fin) { await regPedir(Math.max(REG.fin - 120, desde), hasta); REG.fin = hasta; }
    });
    return regOcupado;
  }
  setTimeout(() => { const ah = Math.floor(Date.now() / 1000); regAsegurar(ah - 8 * 3600, ah).catch((e) => log("Energía registro:", e.message)); }, 20000);
  setInterval(() => { if (REG.fin) regAsegurar(REG.ini, Math.floor(Date.now() / 1000)).catch(() => {}); }, 60000);

  app.get("/api/energia/registro", async (req, res) => {
    const f = cfg.fuentes.casa; if (!f?.ip) return res.status(404).json({ error: "Sin medidor" });
    const hasta = Math.floor((Number(req.query.hasta) || Date.now()) / 1000), desde = Math.max(Math.floor((Number(req.query.desde) || (Date.now() - 12 * 3600000)) / 1000), Math.floor(Date.now() / 1000) - 48 * 3600);
    try {
      await regAsegurar(desde, hasta);
      const keys = REG.keys;
      const filas = [...REG.filas].filter(([t]) => t >= desde && t < hasta).sort((x, y) => x[0] - y[0]).map(([t, v]) => ({ t: t * 1000, v }));
      if (!keys) return res.json({ keys: null, horas: [] });
      const k = (n) => keys.indexOf(n);
      const L = { casa: "a", calderas: "b", cocina: "c" };
      const horas = {};
      const periodoS = 60; const minutos = [];
      const eA = k("a_total_act_energy");
      if (req.query.detalle === "min" && eA >= 0) for (const { t, v } of filas) {
        if (t / 1000 < desde || t / 1000 > hasta) continue;
        const kwh = (v[eA] || 0) / 1000, kw = kwh * 3600 / periodoS;
        minutos.push({ t, kw: +kw.toFixed(3), c: +(kwh * precioEn(new Date(t)) * 100).toFixed(4) }); // c = céntimos de ese minuto
      }
      for (const { t, v } of filas) {
        if (t / 1000 < desde || t / 1000 > hasta) continue;
        const h = new Date(t + 3600000).toISOString().slice(0, 13); // hora de España (invierno)
        const o = (horas[h] ??= { hora: h });
        for (const [id, l] of Object.entries(L)) {
          const e = k(`${l}_total_act_energy`), m = k(`${l}_max_act_power`);
          if (e >= 0) o[id + "KWh"] = (o[id + "KWh"] || 0) + (v[e] || 0) / 1000;
          if (m >= 0 && v[m] > (o[id + "Max"] || 0)) { o[id + "Max"] = v[m] / 1000; if (id === "casa") o.casaMaxT = t; }
        }
      }
      const lista = Object.values(horas).sort((a, b) => a.hora.localeCompare(b.hora)).map((o) => Object.fromEntries(Object.entries(o).map(([a, b]) => [a, typeof b === "number" && a !== "casaMaxT" ? +b.toFixed(3) : b])));
      res.json({ keys, registros: filas.length, horas: lista, minutos: req.query.detalle === "min" ? minutos : undefined });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  // qué es el «resto» del cuarto de calderas: nivel de fondo, picos (cuándo, cuánto, cuánto duran) y por horas
  app.get("/api/energia/restocal", (req, res) => {
    const dias = Math.min(14, Number(req.query.dias) || 7), desde = Date.now() / 1000 - dias * 86400, f = RC.filter((r) => r[0] >= desde);
    if (!f.length) return res.json({ minutos: 0 });
    const w = f.map((r) => r[1]).sort((a, b) => a - b), q = (p) => w[Math.min(w.length - 1, Math.floor(p * w.length))];
    const fondo = q(0.1), umbral = fondo + 150, picos = [];
    let cur = null;
    for (const r of f) {
      if (r[1] > umbral) { if (!cur || r[0] - cur.fin > 150) { if (cur) picos.push(cur); cur = { ini: r[0], fin: r[0], max: r[1], suma: 0, n: 0 }; } cur.fin = r[0]; cur.max = Math.max(cur.max, r[1]); cur.suma += r[1]; cur.n++; }
    }
    if (cur) picos.push(cur);
    const horas = Array.from({ length: 24 }, () => ({ s: 0, n: 0 }));
    for (const r of f) { const h = new Date((r[0] + 3600) * 1000).getUTCHours(); horas[h].s += r[1]; horas[h].n++; }
    const kwh = f.reduce((t, r) => t + r[1], 0) / 1000 / 60;
    res.json({ minutos: f.length, dias: +(f.length / 1440).toFixed(1), fondoW: fondo, medianaW: q(0.5), p90W: q(0.9), maxW: w[w.length - 1], kWh: +kwh.toFixed(2), kWhDia: +(kwh / Math.max(1, f.length / 1440)).toFixed(2), kWhFondo: +(fondo * f.length / 60 / 1000).toFixed(2),
      picos: picos.slice(-60).map((p) => ({ ini: p.ini * 1000, min: Math.round((p.fin - p.ini) / 60) + 1, maxW: p.max, mediaW: Math.round(p.suma / p.n) })), nPicos: picos.length,
      porHora: horas.map((h, i) => ({ h: i, W: h.n ? Math.round(h.s / h.n) : null })), ultimos: f.slice(-30) });
  });
  app.get("/api/energia", (req, res) => {
    const { eurKWh, periodo, nombre, color } = precioAhora(), mes = acum[mesActual()] || {};
    const hoy = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
    res.json({
      periodo, nombre, color, eurKWh, potenciaContratada: POTENCIA_CONTRATADA,
      bruto, errores: Object.fromEntries(Object.entries(fallos).filter(([, n]) => n)),
      picoHoy: mes._picos?.[hoy] || null, picoMes: mes._pico || null,
      mesFijo: fijoMes(), fijoDia: fijoDia(),
      secciones: SECCIONES.map((s) => {
        const medida = s.id === "resto" ? !!cfg.fuentes.casa?.ip : !!cfg.fuentes[s.id]?.ip, kw = ahora[s.id];
        return { ...s, pendiente: !medida, sinDato: medida && kw == null, kw: kw ?? null, eurH: kw != null ? +(kw * eurKWh).toFixed(3) : null,
          mesKWh: mes[s.id] ? +mes[s.id].kwh.toFixed(1) : medida ? 0 : null, mesEur: s.id === "casa" && medida ? +((mes.casa?.eur || 0) + fijoMes()).toFixed(2) : mes[s.id] ? +mes[s.id].eur.toFixed(2) : medida ? 0 : null, ...(s.id === "casa" ? { mesEnergia: mes.casa ? +mes.casa.eur.toFixed(2) : 0, mesFijo: fijoMes() } : {}) };
      }),
    });
  });
  // para conectar cada medidor cuando llegue: { id: "aerotermia", ip: "192.168.68.x", canal: 0 }
  // otra parte de Mi Casa cambia la IP de un Shelly (IP fija): se apunta aquí también
  globalThis.energiaFuentes = () => cfg.fuentes;
  globalThis.energiaAhora = () => ({ ...ahora });
  globalThis.energiaCambiarIP = (vieja, nueva, id) => { let c = false; for (const g of Object.values(cfg.fuentes)) if (id && g.id ? g.id === id : g.ip === vieja) { g.ip = nueva; if (id) g.id = id; c = true; } if (c) save("energia_cfg.json", cfg); };
  app.post("/api/energia/fuente", (req, res) => {
    const { id, ip, canal } = req.body || {};
    if (!SECCIONES.some((s) => s.id === id && id !== "resto")) return res.status(400).json({ error: "Sección desconocida" });
    if (ip) cfg.fuentes[id] = { ip: String(ip).trim(), canal: Number(canal) || 0 }; else delete cfg.fuentes[id];
    save("energia_cfg.json", cfg); ciclo().catch(() => {}); res.json({ ok: true });
  });
}
