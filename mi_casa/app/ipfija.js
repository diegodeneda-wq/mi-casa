// IP fija en los Shelly (sin tocar el router): tras un corte de luz el Deco reparte IPs nuevas;
// con IP fija cada Shelly vuelve siempre a la misma. Se eligen IPs altas de la red (192.168.71.2xx), lejos de las que reparte el router.
export function arrancarIpFija({ app, log, fetchT, cambiarIP }) {
  const RED = { base: "192.168.68", mascara: "255.255.252.0", puerta: "192.168.68.1", dns: "192.168.68.1" };
  const json = async (url, ms = 2500) => { const r = await fetchT(url, {}, ms); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
  const rpc = (ip, m, p) => json(`http://${ip}/rpc/${m}${p ? "?" + Object.entries(p).map(([k, v]) => `${k}=${encodeURIComponent(typeof v === "string" ? v : JSON.stringify(v))}`).join("&") : ""}`, 5000);
  const espera = (ms) => new Promise((r) => setTimeout(r, ms));

  async function escanear() {
    const [a, b, c] = RED.base.split("."), ips = [];
    for (let k = 0; k < 4; k++) for (let i = 1; i < 255; i++) ips.push(`${a}.${b}.${+c + k}.${i}`);
    const halla = [];
    for (let i = 0; i < ips.length; i += 64) {
      const lote = await Promise.all(ips.slice(i, i + 64).map((ip) => json(`http://${ip}/shelly`, 1500).then((j) => ({ ip, j })).catch(() => null)));
      for (const x of lote) if (x && (x.j.mac || x.j.id)) halla.push(x);
    }
    const out = [];
    for (const { ip, j } of halla) {
      const gen = j.gen >= 2 ? j.gen : 1, o = { ip, mac: String(j.mac || "").toLowerCase(), gen, modelo: j.model || j.type || j.app, nombre: j.name || null, id: j.id || null };
      if (gen >= 2) {
        try { const s = await rpc(ip, "Shelly.GetStatus"); o.via = s.eth?.ip === ip ? "eth" : "wifi"; o.dormido = false; } catch { o.via = "?"; }
        try { const w = await rpc(ip, "WiFi.GetConfig"); o.modo = w.sta?.ipv4mode; } catch {}
      } else {
        try { const s = await json(`http://${ip}/settings`); o.modo = s.wifi_sta?.ipv4_method; o.via = "wifi"; } catch {}
      }
      out.push(o);
    }
    return out.sort((x, y) => x.ip.localeCompare(y.ip, undefined, { numeric: true }));
  }

  app.get("/api/shelly/red", async (req, res) => { try { res.json(await escanear()); } catch (e) { res.status(500).json({ error: e.message }); } });

  // plan: [{ ip, nueva }] — solo Gen2/3/4 (los Gen1 se avisan y no se tocan)
  app.post("/api/shelly/fijar", async (req, res) => {
    const plan = Array.isArray(req.body?.plan) ? req.body.plan : [], hecho = [];
    for (const p of plan) {
      const r = { ip: p.ip, nueva: p.nueva };
      try {
        if (!/^192\.168\.(6[89]|7[01])\.\d{1,3}$/.test(p.nueva)) throw new Error("IP no válida");
        const info = await json(`http://${p.ip}/shelly`), mac = String(info.mac || "").toLowerCase();
        try { await json(`http://${p.nueva}/shelly`, 1500); if (p.nueva !== p.ip) throw new Error("esa IP ya la usa otro aparato"); } catch (e) { if (/otro aparato/.test(e.message)) throw e; }
        if (!(info.gen >= 2)) throw new Error("Shelly Gen1: no lo toco");
        const s = await rpc(p.ip, "Shelly.GetStatus"), eth = s.eth?.ip === p.ip;
        const ipv4 = { ipv4mode: "static", ip: p.nueva, netmask: RED.mascara, gw: RED.puerta, nameserver: RED.dns };
        const out = eth ? await rpc(p.ip, "Eth.SetConfig", { config: ipv4 }) : await rpc(p.ip, "WiFi.SetConfig", { config: { sta: ipv4 } });
        if (out?.restart_required) await rpc(p.ip, "Shelly.Reboot").catch(() => {});
        let ok = false;
        for (let k = 0; k < 20 && !ok; k++) { await espera(3000); try { const j = await json(`http://${p.nueva}/shelly`, 2000); ok = String(j.mac || "").toLowerCase() === mac; } catch {} }
        if (!ok) throw new Error("no responde en la IP nueva");
        cambiarIP(p.ip, p.nueva, mac, info.id); r.ok = true; log(`IP fija: Shelly ${mac} ${p.ip} → ${p.nueva}`);
      } catch (e) { r.error = e.message; log(`IP fija: ${p.ip} → ${p.nueva} falló: ${e.message}`); }
      hecho.push(r);
    }
    res.json(hecho);
  });
}
