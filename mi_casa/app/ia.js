// Asistente de IA GRATIS: Google Gemini (nivel gratuito, clave de aistudio.google.com, sin tarjeta)
// + la voz de Home Assistant para leer la respuesta. Nada de pago.
//  /api/ia/hablar  → audio WAV grabado en la tablet: Gemini lo escucha y contesta (una sola llamada)
//  /api/ia/preguntar → pregunta escrita
import express from "express";
import crypto from "node:crypto";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

const API = "https://generativelanguage.googleapis.com/v1beta";

export function arrancarIA({ app, opts, log, contexto, vozHA, load, save, audios }) {
  // voz natural gratis (voces neuronales de Microsoft Edge, las de "Leer en voz alta"); si falla, la de Home Assistant
  const VOZ = opts.ia_voz || "es-ES-ElviraNeural";
  const xml = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  async function vozNatural(texto) {
    const tts = new MsEdgeTTS({ connectionTimeoutMs: 8000, synthesisTimeoutMs: 20000 });
    try {
      await tts.setMetadata(VOZ, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(xml(texto), { rate: "+5%" });
      const trozos = await new Promise((ok, mal) => { const b = []; audioStream.on("data", (d) => b.push(d)); audioStream.on("close", () => ok(b)); audioStream.on("error", mal); });
      const buf = Buffer.concat(trozos); if (buf.length < 1000) throw new Error("audio vacío");
      const id = crypto.randomUUID().slice(0, 12); audios.set(id, buf); while (audios.size > 30) audios.delete(audios.keys().next().value);
      return `/api/voz-audio/${id}`;
    } finally { try { tts.close(); } catch {} }
  }
  const hablar = async (t) => { try { return await vozNatural(t); } catch (e) { log("IA voz natural:", e.message); return vozHA(t); } };
  const clave = () => String(opts.gemini_key || "").trim();
  const tavily = () => String(opts.tavily_key || "").trim();
  async function buscarWeb(q) {
    const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 15000);
    try {
      const r = await fetch("https://api.tavily.com/search", { method: "POST", signal: ac.signal, headers: { Authorization: `Bearer ${tavily()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: q, search_depth: "basic", max_results: 5, include_answer: true }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.detail?.error || j.error || `HTTP ${r.status}`);
      return { respuesta_breve: j.answer || "", resultados: (j.results || []).map((x) => ({ titulo: x.title, fuente: x.url, texto: String(x.content || "").slice(0, 700) })) };
    } finally { clearTimeout(tm); }
  }
  const charlas = new Map(); // sesión → { t, msgs:[{role,parts}] }
  let sinBusqT = 0, buscaCon = null; // modelo con el que funciona la búsqueda de Google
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
    const sistema = `Eres el asistente de voz de la casa de Diego, en la tablet de la cocina. Eres como ChatGPT en modo voz: contestas CUALQUIER pregunta (cultura general, historia, recetas, cuentas, consejos, lo que sea) con lo que sabes, en español de España, cercano y natural.
Si la pregunta es de algo actual o local (farmacia de guardia, horarios, tiendas o sitios cerca, noticias, resultados, precios, eventos, tráfico), BUSCA en Google antes de contestar y da el dato concreto (nombre, dirección, horario).
"Cerca de casa" o "aquí" = San Sadurniño (A Coruña, comarca de Ferrolterra, Galicia); lo más cerca suele ser San Sadurniño, Narón y Ferrol. Fecha y hora de ahora: ${new Date().toLocaleString("es-ES", { timeZone: "Europe/Madrid", dateStyle: "full", timeStyle: "short" })}.
Tu respuesta se lee en voz alta: directa y corta (1–3 frases salvo que pidan más), sin listas, sin emojis, sin markdown, sin enlaces. Si de verdad no lo sabes ni lo encuentras, dilo en una frase.
No puedes encender ni apagar nada: si te lo piden, di que usen los botones del panel.
${esAudio ? `Te llega un AUDIO. Contesta SIEMPRE con este formato exacto:
OIDO: <lo que dijo Diego, tal cual>
RESPUESTA: <tu respuesta>
` : ""}Datos de la casa ahora mismo (úsalos solo si preguntan por la casa, los coches, el tiempo o la luz):
${ctx}`;
    const base = { systemInstruction: { parts: [{ text: sistema }] }, contents: [...ch.msgs.slice(-12), { role: "user", parts: parteUsuario }],
      generationConfig: { temperature: 0.6, thinkingConfig: { thinkingLevel: "low" } } };
    try {
      // con búsqueda de Google: se prueba en cada modelo (el nivel gratis no la da en todos); si ninguno, sin búsqueda pero avisando
      let j = null;
      const cands = await candidatos(), orden = buscaCon ? [buscaCon, ...cands.filter((x) => x !== buscaCon)] : cands;
      const probarBusq = buscaCon || Date.now() - sinBusqT > 6 * 3600000; // si ningún modelo gratis deja buscar, no se reintenta en 6 h
      for (const m of probarBusq ? orden.slice(0, 6) : []) {
        try { j = await gemini(`/models/${m}:generateContent`, { ...base, tools: [{ google_search: {} }] }, 20000); if (buscaCon !== m) log("IA: busca en Google con", m); buscaCon = m; break; }
        catch (e) { if (e.status === 401) throw e; log(`IA: ${m} sin búsqueda (${e.status || e.name})`); if (buscaCon === m) buscaCon = null; }
      }
      if (!j && probarBusq) sinBusqT = Date.now();
      if (!j && tavily()) {
        // búsqueda gratis con Tavily (1.000 al mes): la IA decide cuándo buscar
        const herr = [{ functionDeclarations: [{ name: "buscar_web", description: "Busca en internet información actual o local (farmacias de guardia, horarios, noticias, resultados, precios, sitios cerca). Devuelve resultados con texto y fuente.",
          parameters: { type: "OBJECT", properties: { consulta: { type: "STRING", description: "lo que hay que buscar, en español, con el sitio si aplica (p. ej. 'farmacia de guardia hoy San Sadurniño Narón')" } }, required: ["consulta"] } }] }];
        const sis = { parts: [{ text: sistema + "\nPara buscar en internet usa la herramienta buscar_web. Usa SOLO lo que diga la búsqueda para datos actuales o locales; si no aparece, dilo. NUNCA inventes nombres, direcciones ni horarios." }] };
        const conts = [...base.contents];
        for (let vuelta = 0; vuelta < 3; vuelta++) {
          const r = await generar({ ...base, systemInstruction: sis, contents: conts, tools: herr });
          const partes = r.candidates?.[0]?.content?.parts || [], llamada = partes.find((x) => x.functionCall);
          if (!llamada || vuelta === 2) { j = r; break; }
          const q = String(llamada.functionCall.args?.consulta || "").slice(0, 300);
          let resultado; try { resultado = await buscarWeb(q); log("IA: busca", JSON.stringify(q)); } catch (e) { resultado = { error: "no se pudo buscar: " + e.message }; log("IA: Tavily", e.message); }
          conts.push({ role: "model", parts: partes }, { role: "user", parts: [{ functionResponse: { name: "buscar_web", response: resultado } }] });
        }
      }
      if (!j) {
        const sinBusq = { ...base, systemInstruction: { parts: [{ text: sistema + "\nAHORA NO PUEDES BUSCAR EN INTERNET. Si te preguntan algo actual o local (farmacia de guardia, horarios, noticias, precios, resultados), di claramente que ahora no puedes consultarlo; NUNCA inventes nombres, direcciones ni horarios." }] } };
        j = await generar(sinBusq);
      }
      const txt = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
      let oido = "", resp = txt;
      const m = txt.match(/OIDO:\s*([\s\S]*?)\s*RESPUESTA:\s*([\s\S]*)/i);
      if (m) { oido = m[1].trim(); resp = m[2].trim(); }
      resp = resp.replace(/\*\*?|#+ |\[(\d+)\]/g, "").trim() || "Perdona, no te he entendido.";
      ch.msgs.push({ role: "user", parts: [{ text: esAudio ? (oido || "(audio)") : parteUsuario[0].text }] }, { role: "model", parts: [{ text: resp }] });
      let audio = null; try { audio = await hablar(resp); } catch (e) { log("IA voz:", e.message); }
      res.json({ oido: esAudio ? oido : undefined, texto: resp, audio });
    } catch (e) { log("IA:", e.message); res.status(502).json({ error: aviso(e) }); }
  }

  app.post("/api/ia/hablar", express.raw({ type: () => true, limit: "6mb" }), (req, res) => {
    if (!req.body?.length || req.body.length < 4000) return res.status(400).json({ error: "No te oí. Vuelve a probar." });
    responder(String(req.query.sesion || "x").slice(0, 40), [{ inlineData: { mimeType: "audio/wav", data: req.body.toString("base64") } }, { text: "(Mensaje de voz de Diego. Escúchalo y contéstale con el formato OIDO / RESPUESTA.)" }], true, res);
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
