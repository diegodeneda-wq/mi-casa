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

export function arrancarEnergia({ app, load, save, log, fetchT }) {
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
  async function ciclo() {
    const mes = mesActual(); acum[mes] ??= {};
    const { eurKWh } = precioAhora();
    for (const s of SECCIONES) {
      if (s.id === "resto") continue;
      const f = cfg.fuentes[s.id]; if (!f?.ip) { delete ahora[s.id]; continue; }
      try { ahora[s.id] = await leerShelly(f); } catch (e) { ahora[s.id] = null; }
    }
    // resto = casa − secciones de primer nivel (aerotermia y cargador ya van dentro de calderas)
    if (ahora.casa != null) ahora.resto = Math.max(0, ahora.casa - ["calderas", "cocina", "lavadora", "congelador"].reduce((t, k) => t + (ahora[k] ?? 0), 0));
    else delete ahora.resto;
    for (const [id, kw] of Object.entries(ahora)) {
      if (kw == null) continue;
      const a = (acum[mes][id] ??= { kwh: 0, eur: 0 }), kwh = kw / 60; // 1 minuto
      a.kwh += kwh; a.eur += kwh * eurKWh;
    }
    save("energia_mes.json", acum);
  }
  setInterval(() => ciclo().catch((e) => log("Energía:", e.message)), 60000);
  ciclo().catch(() => {});

  app.get("/api/energia", (req, res) => {
    const { eurKWh, periodo, nombre, color } = precioAhora(), mes = acum[mesActual()] || {};
    res.json({
      periodo, nombre, color, eurKWh,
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
