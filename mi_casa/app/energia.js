// Consumo por secciones: AHORA (€/h, kW) y ESTE MES (€, kWh). Cada sección se rellena cuando tenga su medidor Shelly.
// Fuente de cada sección: { ip, canal } de un Shelly Gen2/Gen3 (Pro 3EM / EM Gen3 en canales "em1:N", enchufes en "switch:0")
import { precioAhora } from "./luz.js";

const SECCIONES = [
  { id: "casa", nombre: "Casa entera", icono: "🏠" },
  { id: "calderas", nombre: "Cuarto de calderas", icono: "🔥" }, // subcuadro: aerotermia, cargador, riego, piscina…
  { id: "aerotermia", nombre: "· Aerotermia", icono: "♨️", dentro: "calderas" },
  { id: "cargador", nombre: "· Cargador", icono: "🔌", dentro: "calderas" },
  { id: "cocina", nombre: "Cocina", icono: "🍳" }, // vitro, horno y lavavajillas
  { id: "lavadora", nombre: "Lavadora", icono: "🧺" },
  { id: "congelador", nombre: "Congelador", icono: "❄️" },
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

  async function leerShelly(f) {
    const r = await fetchT(`http://${f.ip}/rpc/Shelly.GetStatus`, {}, 4000);
    const j = await r.json(), c = f.canal ?? 0;
    // Pro 3EM monofásico: em1:0..2 · trifásico: em:0 con a_/b_/c_act_power · enchufes: switch:0
    const letra = ["a", "b", "c"][c];
    const w = j[`em1:${c}`]?.act_power ?? (letra ? j["em:0"]?.[`${letra}_act_power`] : null) ?? j[`switch:${c}`]?.apower ?? j[`pm1:${c}`]?.apower;
    if (w == null) throw new Error("sin dato de potencia");
    return Math.max(0, w) / 1000;
  }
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
        if (hallada) { const vieja = f.ip; for (const g of Object.values(cfg.fuentes)) if (g.ip === vieja) g.ip = hallada; save("energia_cfg.json", cfg); log(`Energía: el medidor cambió de IP ${vieja} → ${hallada}`); return; }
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
      } catch (e) { ahora[s.id] = null; fallos[f.ip] = (fallos[f.ip] || 0) + 1; if (fallos[f.ip] === 5) rebuscar(f).catch(() => {}); }
    }
    // resto = casa − secciones de primer nivel (aerotermia y cargador ya van dentro de calderas)
    if (ahora.casa != null) ahora.resto = Math.max(0, ahora.casa - ["calderas", "cocina", "lavadora", "congelador"].reduce((t, k) => t + (ahora[k] ?? 0), 0));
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
      if (ahora.casa >= POTENCIA_CONTRATADA * 0.9 && Date.now() - (avisoPot || 0) > 15 * 60000) {
        avisoPot = Date.now();
        evento?.({ tipo: "energia", texto: `⚡ Estáis usando ${ahora.casa.toFixed(1).replace(".", ",")} kW, cerca de la potencia contratada (${String(POTENCIA_CONTRATADA).replace(".", ",")} kW)`, voz: "Cuidado, estáis cerca del máximo de potencia. Apagad algún aparato." });
      }
    }
    save("energia_mes.json", acum);
  }
  let avisoPot = 0;
  setInterval(() => ciclo().catch((e) => log("Energía:", e.message)), 60000);
  ciclo().catch(() => {});

  app.get("/api/energia", (req, res) => {
    const { eurKWh, periodo, nombre, color } = precioAhora(), mes = acum[mesActual()] || {};
    const hoy = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
    res.json({
      periodo, nombre, color, eurKWh, potenciaContratada: POTENCIA_CONTRATADA,
      picoHoy: mes._picos?.[hoy] || null, picoMes: mes._pico || null,
      secciones: SECCIONES.map((s) => {
        const medida = s.id === "resto" ? !!cfg.fuentes.casa?.ip : !!cfg.fuentes[s.id]?.ip, kw = ahora[s.id];
        return { ...s, pendiente: !medida, sinDato: medida && kw == null, kw: kw ?? null, eurH: kw != null ? +(kw * eurKWh).toFixed(3) : null,
          mesKWh: mes[s.id] ? +mes[s.id].kwh.toFixed(1) : medida ? 0 : null, mesEur: mes[s.id] ? +mes[s.id].eur.toFixed(2) : medida ? 0 : null };
      }),
    });
  });
  // para conectar cada medidor cuando llegue: { id: "aerotermia", ip: "192.168.68.x", canal: 0 }
  app.post("/api/energia/fuente", (req, res) => {
    const { id, ip, canal } = req.body || {};
    if (!SECCIONES.some((s) => s.id === id && id !== "resto")) return res.status(400).json({ error: "Sección desconocida" });
    if (ip) cfg.fuentes[id] = { ip: String(ip).trim(), canal: Number(canal) || 0 }; else delete cfg.fuentes[id];
    save("energia_cfg.json", cfg); ciclo().catch(() => {}); res.json({ ok: true });
  });
}
