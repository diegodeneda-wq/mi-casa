// Asistente de IA (OpenAI): hablas a la tablet y te contesta en voz alta, como ChatGPT.
//  1) /api/ia/oir: el audio grabado en la tablet → texto (GPT Transcribe)
//  2) /api/ia/preguntar: la pregunta + lo que pasa en casa → respuesta con voz (GPT Audio)
//     si la voz de OpenAI fallara, contesta en texto (Chat Latest) y lo lee la voz de Home Assistant.
import crypto from "node:crypto";
import express from "express";

const MOD_OIR = ["gpt-transcribe", "gpt-4o-mini-transcribe"];
const MOD_VOZ = "gpt-audio-1.5";
const MOD_TEXTO = "chat-latest";
const VOZ = "marin";

export function arrancarIA({ app, opts, log, audios, contexto, vozHA }) {
  const clave = () => String(opts.openai_key || "").trim();
  const charlas = new Map(); // sesión → { t, msgs }

  async function openai(ruta, init, ms = 45000) {
    const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), ms);
    try {
      const r = await fetch("https://api.openai.com/v1" + ruta, { ...init, headers: { Authorization: `Bearer ${clave()}`, ...(init.headers || {}) }, signal: ac.signal });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error(j.error?.message || `HTTP ${r.status}`); e.status = r.status; throw e; }
      return j;
    } finally { clearTimeout(tm); }
  }
  const guarda = (buf, tipo = "audio/mpeg") => { const id = crypto.randomUUID().slice(0, 12); audios.set(id, buf); while (audios.size > 30) audios.delete(audios.keys().next().value); return `/api/voz-audio/${id}`; };

  app.get("/api/ia/estado", (_q, res) => res.json({ listo: !!clave() }));

  app.post("/api/ia/oir", express.raw({ type: () => true, limit: "8mb" }), async (req, res) => {
    if (!clave()) return res.status(400).json({ error: "Falta la clave de OpenAI en la configuración de Mi Casa" });
    if (!req.body?.length) return res.status(400).json({ error: "No llegó audio" });
    const tipo = String(req.headers["content-type"] || "audio/webm").split(";")[0];
    const ext = /mp4|m4a|aac/.test(tipo) ? "m4a" : /ogg/.test(tipo) ? "ogg" : /wav/.test(tipo) ? "wav" : "webm";
    let ultimo;
    for (const m of MOD_OIR) {
      try {
        const f = new FormData();
        f.append("file", new Blob([req.body], { type: tipo }), "voz." + ext);
        f.append("model", m); f.append("language", "es");
        const j = await openai("/audio/transcriptions", { method: "POST", body: f });
        return res.json({ texto: String(j.text || "").trim() });
      } catch (e) { ultimo = e; if (e.status === 401 || e.status === 429) break; }
    }
    log("IA oír:", ultimo?.message); res.status(502).json({ error: aviso(ultimo) });
  });

  app.post("/api/ia/preguntar", async (req, res) => {
    if (!clave()) return res.status(400).json({ error: "Falta la clave de OpenAI en la configuración de Mi Casa" });
    const texto = String(req.body?.texto || "").trim().slice(0, 2000), sid = String(req.body?.sesion || "x").slice(0, 40);
    if (!texto) return res.status(400).json({ error: "No te entendí" });
    for (const [k, v] of charlas) if (Date.now() - v.t > 15 * 60000) charlas.delete(k);
    const ch = charlas.get(sid) || { t: 0, msgs: [] }; ch.t = Date.now(); charlas.set(sid, ch);
    let ctx = ""; try { ctx = await contexto(); } catch {}
    const sistema = `Eres el asistente de voz de la casa de Diego, en la tablet de la cocina (San Sadurniño, Galicia). Hablas español de España, cercano y natural, como ChatGPT en modo voz.
Respuestas cortas para escuchar: normalmente 1–3 frases; más solo si te lo piden. Sin listas, sin emojis, sin markdown. Si no sabes algo o no está en los datos, dilo claro; no te lo inventes.
No puedes encender ni apagar nada desde aquí: si te piden eso, di que lo hagan con los botones del panel.
Lo que pasa ahora en la casa (datos reales del panel):
${ctx}`;
    const msgs = [{ role: "system", content: sistema }, ...ch.msgs.slice(-12), { role: "user", content: texto }];
    try {
      const j = await openai("/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: MOD_VOZ, modalities: ["text", "audio"], audio: { voice: VOZ, format: "mp3" }, messages: msgs }) }, 60000);
      const m = j.choices?.[0]?.message || {}, resp = String(m.audio?.transcript || m.content || "").trim();
      const audio = m.audio?.data ? guarda(Buffer.from(m.audio.data, "base64")) : null;
      ch.msgs.push({ role: "user", content: texto }, { role: "assistant", content: resp });
      return res.json({ texto: resp, audio });
    } catch (e) {
      log("IA voz:", e.message);
      if (e.status === 401 || e.status === 429) return res.status(502).json({ error: aviso(e) });
    }
    try { // plan B: texto + voz de Home Assistant
      const j = await openai("/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: MOD_TEXTO, messages: msgs }) });
      const resp = String(j.choices?.[0]?.message?.content || "").trim();
      ch.msgs.push({ role: "user", content: texto }, { role: "assistant", content: resp });
      let audio = null; try { audio = await vozHA(resp); } catch {}
      res.json({ texto: resp, audio });
    } catch (e) { log("IA texto:", e.message); res.status(502).json({ error: aviso(e) }); }
  });

  function aviso(e) {
    if (e?.status === 401) return "La clave de OpenAI no es válida. Revísala en la configuración de Mi Casa.";
    if (e?.status === 429) return "OpenAI dice que no hay saldo o que vamos muy rápido. Mira el saldo de tu cuenta de OpenAI.";
    return "No pude hablar con OpenAI ahora (" + (e?.message || "error") + ")";
  }
}
