// Asistente de IA GRATIS: Google Gemini (nivel gratuito, clave de aistudio.google.com, sin tarjeta)
// + la voz de Home Assistant para leer la respuesta. Nada de pago.
//  /api/ia/hablar  → audio WAV grabado en la tablet: Gemini lo escucha y contesta (una sola llamada)
//  /api/ia/preguntar → pregunta escrita
import express from "express";

const API = "https://generativelanguage.googleapis.com/v1beta";

export function arrancarIA({ app, opts, log, contexto, vozHA, load, save }) {
  const clave = () => String(opts.gemini_key || "").trim();
  const charlas = new Map(); // sesión → { t, msgs:[{role,parts}] }
  let modelo = load ? load("ia_modelo.json", {}).modelo || null : null;

  async function gemini(ruta, body, ms = 45000) {
    const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), ms);
    try {
      const r = await fetch(API + ruta, { method: body ? "POST" : "GET", headers: { "x-goog-api-key": clave(), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: ac.signal });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error(j.error?.message || `HTTP ${r.status}`); e.status = r.status; throw e; }
      return j;
    } finally { clearTimeout(tm); }
  }
  // modelos "Flash" que la cuenta tenga, del más nuevo al más viejo (los nombres cambian a menudo);
  // si uno no entra en el nivel gratis, se prueba el siguiente y se recuerda el que funciona
  let lista = null, listaT = 0;
  async function candidatos() {
    if (lista && Date.now() - listaT < 24 * 3600000) return lista;
    const j = await gemini("/models?pageSize=200");
    const todos = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => m.name.replace(/^models\//, ""))
      .filter((n) => /gemini/.test(n) && /flash/.test(n) && !/tts|image|live|audio|embedding|thinking/.test(n));
    const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
    const pref = (n) => (/preview|exp/.test(n) ? 2 : 0) + (/lite/.test(n) ? 0 : 1); // los "lite" contestan mucho antes: para hablar van mejor
    todos.sort((a, b) => pref(a) - pref(b) || ver(b) - ver(a) || a.length - b.length);
    lista = todos.length ? todos : ["gemini-flash-latest"]; listaT = Date.now();
    return lista;
  }
  async function generar(body) {
    const c = await candidatos(), orden = modelo ? [modelo, ...c.filter((x) => x !== modelo)] : c;
    let ultimo;
    for (const m of orden.slice(0, 3)) {
      try { const t0 = Date.now(); let j; try { j = await gemini(`/models/${m}:generateContent`, body, 20000); } catch (e) { if (e.status === 400 && /thinking/i.test(e.message)) { delete body.generationConfig.thinkingConfig; j = await gemini(`/models/${m}:generateContent`, body, 20000); } else throw e; } log(`IA: ${m} contestó en ${((Date.now() - t0) / 1000).toFixed(1)} s`); if (modelo !== m) { log("IA: modelo", m); try { save?.("ia_modelo.json", { modelo: m }); } catch {} } modelo = m; return j; }
      catch (e) { ultimo = e; log(`IA: ${m} falló (${e.status || e.name}): ${String(e.message).slice(0, 120)}`); const sigue = e.name === "AbortError" || e.status === 404 || e.status >= 500 || (e.status === 429 && /limit: ?0\b|free_tier/i.test(e.message)) || (e.status === 400 && !/API key/i.test(e.message));
        if (!sigue) throw e; if (modelo === m) modelo = null; }
    }
    throw ultimo;
  }

  app.get("/api/ia/estado", (_q, res) => res.json({ listo: !!clave() }));
  app.get("/api/ia/modelos", async (_q, res) => { try { res.json({ usando: modelo, candidatos: await candidatos() }); } catch (e) { res.status(502).json({ error: e.message }); } });

  async function responder(sid, parteUsuario, esAudio, res) {
    if (!clave()) return res.status(400).json({ error: "Falta la clave gratuita de Google Gemini en la configuración de Mi Casa (gemini_key)." });
    for (const [k, v] of charlas) if (Date.now() - v.t > 15 * 60000) charlas.delete(k);
    const ch = charlas.get(sid) || { t: 0, msgs: [] }; ch.t = Date.now(); charlas.set(sid, ch);
    let ctx = ""; try { ctx = await contexto(); } catch {}
    const sistema = `Eres el asistente de voz de la casa de Diego, en la tablet de la cocina (San Sadurniño, Galicia). Hablas español de España, cercano y natural, como ChatGPT en modo voz.
Tu respuesta se va a leer en voz alta: normalmente 1–3 frases; más solo si te lo piden. Sin listas, sin emojis, sin markdown, números escritos de forma que se lean bien.
Si no sabes algo o no está en los datos, dilo claro; no te lo inventes. No puedes encender ni apagar nada: si te lo piden, di que usen los botones del panel.
Lo que pasa ahora en la casa (datos reales del panel):
${ctx}`;
    const body = { systemInstruction: { parts: [{ text: sistema }] }, contents: [...ch.msgs.slice(-12), { role: "user", parts: parteUsuario }],
      generationConfig: { temperature: 0.7, thinkingConfig: { thinkingLevel: "low" }, responseMimeType: "application/json",
        responseSchema: { type: "OBJECT", properties: { oido: { type: "STRING", description: "lo que dijo o escribió Diego, tal cual" }, respuesta: { type: "STRING" } }, required: ["oido", "respuesta"] } } };
    try {
      const j = await generar(body);
      const txt = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
      let o; try { o = JSON.parse(txt); } catch { o = { oido: "", respuesta: txt }; }
      const oido = String(o.oido || "").trim(), resp = String(o.respuesta || "").trim() || "Perdona, no te he entendido.";
      ch.msgs.push({ role: "user", parts: [{ text: oido || "(audio)" }] }, { role: "model", parts: [{ text: JSON.stringify({ oido, respuesta: resp }) }] });
      let audio = null; try { audio = await vozHA(resp); } catch (e) { log("IA voz:", e.message); }
      res.json({ oido: esAudio ? oido : undefined, texto: resp, audio });
    } catch (e) { log("IA:", e.message); res.status(502).json({ error: aviso(e) }); }
  }

  app.post("/api/ia/hablar", express.raw({ type: () => true, limit: "6mb" }), (req, res) => {
    if (!req.body?.length || req.body.length < 4000) return res.status(400).json({ error: "No te oí. Vuelve a probar." });
    responder(String(req.query.sesion || "x").slice(0, 40), [{ inlineData: { mimeType: "audio/wav", data: req.body.toString("base64") } }, { text: "(Mensaje de voz de Diego. Escúchalo y contéstale.)" }], true, res);
  });
  app.post("/api/ia/preguntar", (req, res) => {
    const t = String(req.body?.texto || "").trim().slice(0, 2000);
    if (!t) return res.status(400).json({ error: "No te entendí" });
    responder(String(req.body?.sesion || "x").slice(0, 40), [{ text: t }], false, res);
  });

  function aviso(e) {
    if (e?.status === 400 && /API key/i.test(e.message)) return "La clave de Gemini no es válida. Revísala en la configuración de Mi Casa.";
    if (e?.status === 403) return "Google no deja usar esa clave. Revisa que la creaste en aistudio.google.com.";
    if (e?.status >= 500) return "Los servidores gratis de Google están saturados ahora mismo. Prueba en un rato.";
    if (e?.status === 429) return "Hemos llegado al límite gratis de Google por ahora. Espera un minuto (o hasta mañana si es el límite del día).";
    return "No pude hablar con la IA ahora (" + (e?.message || "error") + ")";
  }
}
