// Piscina — lee lo que da la integración "Fluidra Pool" de Home Assistant (clorador salino):
// temperatura del agua, pH, sal y ORP. Si la integración aún no está, responde { instalado:false }.
export function arrancarPiscina({ app, ha, log }) {
  let memo = null, memoT = 0;
  const num = (s) => { const v = parseFloat(s?.state); return Number.isFinite(v) ? v : null; };

  async function leer() {
    const t = await ha("/template", { template: "{{ integration_entities('fluidra_pool') | join(',') }}" });
    const ids = String(t || "").match(/[a-z_]+\.[a-z0-9_]+/g) || [];
    if (!ids.length) return { instalado: false };
    const est = (await Promise.all(ids.filter((i) => i.startsWith("sensor.")).map((i) => ha(`/states/${i}`).catch(() => null)))).filter(Boolean);
    const u = (s) => String(s.attributes?.unit_of_measurement || "");
    const dc = (s) => String(s.attributes?.device_class || "");
    const malo = (s) => ["unavailable", "unknown", ""].includes(s.state);
    const elige = (f) => est.filter((s) => !malo(s)).find(f) || est.find(f);
    const ph = elige((s) => dc(s) === "ph" || u(s) === "pH" || /_ph($|_)/.test(s.entity_id));
    const sal = elige((s) => /salin|salt|_sal($|_)/.test(s.entity_id) && !/valid|status|estado/.test(s.entity_id));
    const orp = elige((s) => /orp|redox/.test(s.entity_id) || u(s) === "mV");
    const temps = est.filter((s) => dc(s) === "temperature" || /°C|°F/.test(u(s)));
    const agua = temps.filter((s) => !/air|aire|outdoor|exterior|set|target|consigna/.test(s.entity_id));
    const temp = agua.find((s) => /water|agua|pool|piscina/.test(s.entity_id) && !malo(s)) || agua.find((s) => !malo(s)) || agua[0];
    const r = (s) => s ? { valor: num(s), unidad: u(s), id: s.entity_id, fecha: s.last_updated } : null;
    return { instalado: true, temp: r(temp), ph: r(ph), sal: r(sal), orp: r(orp), sensores: est.map((s) => s.entity_id) };
  }

  app.get("/api/piscina", async (_q, res) => {
    if (memo && Date.now() - memoT < 60000) return res.json(memo);
    try { memo = await leer(); memoT = Date.now(); res.json(memo); }
    catch (e) { log?.("piscina: " + e.message); res.json({ instalado: false, error: e.message }); }
  });
}
