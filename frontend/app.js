/* VanKare: chat with the clinic_planner coordinator, see its tracts on a map.
 *
 * Talks to the deployed ADK agent over its REST API (DEPLOY.md):
 *   POST /apps/{app}/users/{user}/sessions   create a session
 *   POST /run_sse                            send a message, stream events back
 *   GET  /apps/{app}/users/{user}/sessions/{id}   reload a conversation
 *
 * Everything the map shows comes from the agent's own tool responses in that event stream
 * (pick_stops, score_tracts, tract_profile, find_parking_sites) plus the planner's STOP_IDS line.
 * Tract outlines come from the Census Bureau's TIGERweb (2020 tracts).
 *
 * The nurse picks a county before the first message. The session is created with state
 * {county_fips}, and the agent looks up that county's dataset (agent/clinic_planner/counties.py).
 * counties/<fips>.json holds what the map needs up front: center, bounds, clinics, an example tract
 * (written by scripts/export_counties.py).
 */
(() => {
  "use strict";

  const CFG = Object.assign({}, window.HVP_CONFIG || {}, window.HVP_CONFIG_LOCAL || {});
  const AGENT = (CFG.agentUrl || "").replace(/\/+$/, "");
  const APP = CFG.appName || "clinic_planner";
  const DEFAULT_FIPS = (CFG.county && CFG.county.fips) || "13121";
  // The county of this conversation: counties/<fips>.json. Set by setCounty() before anything renders.
  let C = { fips: DEFAULT_FIPS, name: (CFG.county && CFG.county.name) || "Fulton County, GA",
            center: CFG.county && CFG.county.center, clinics: [], example_tract: "13121010214" };
  const tractRe = () => new RegExp(`\\b(${C.fips}\\d{6})\\b`, "g");

  const AGENT_NAMES = {
    coordinator: "Coordinator",
    clinic_plan_pipeline: "Plan pipeline",
    plan_and_audit: "Plan & audit",
    planner: "Planner",
    auditor: "Equity auditor",
    site_scout: "Site scout",
    communicator: "Flyer writer",
    clinic_plan_assembler: "Clinic plan",
  };
  const TOOL_NAMES = {
    pick_stops: "picking the stops",
    score_tracts: "ranking neighborhoods",
    equity_audit: "checking who the plan reaches",
    record_audit: "recording its verdict",
    find_parking_sites: "looking for places to park",
    tract_profile: "looking up a neighborhood",
    regional_illness_trend: "checking illness trends",
    air_quality_summary: "checking air quality",
    execute_sql_readonly: "querying BigQuery",
    get_table_info: "reading a table schema",
    list_table_ids: "listing tables",
    get_dataset_info: "reading the dataset",
    transfer_to_agent: "handing off",
  };
  // Agents whose text is the answer the nurse reads. Everyone else's goes in "behind the scenes".
  const SPEAKERS = new Set(["coordinator", "clinic_plan_assembler"]);

  const SUGGESTIONS = () => [
    [`Tell me about tract ${C.example_tract}.`, "One neighborhood's numbers"],
    ["Is flu or COVID rising around here?", "Regional emergency-room trends"],
    ["Which clinics that take uninsured patients are open the most hours?", "Ad-hoc data question"],
  ];

  // ------------------------------------------------------------------ state
  const S = {
    userId: null,
    sessionId: null,
    running: false,
    planning: false,
    sitesText: "",
    tracts: {},          // geo_id -> merged numbers from any tool response
    parking: {},         // geo_id -> find_parking_sites response
    names: {},           // geo_id -> "Census Tract 76.04"
    where: {},
    reports: [],         // the nurse's past clinic days (BigQuery field_reports), newest first
    visits: {},          // geo_id -> that tract's reports, newest first
    reportsState: "idle",// idle | loading | ok | error
    tab: "places",       // sidebar tab: places | visits
    trace: [],           // the agents' own log of each planner/auditor round (session state "trace")
    planText: "",        // the latest plan text, in case there is no trace
    all: [],             // every tract in the chosen county (counties/<fips>.tracts.json)
    rank: {},            // geo_id -> 1 = highest van score
    list: { filter: "all", sort: "van_score", q: "", pin: true },           // geo_id -> { zip, city }: what place the tract is in (Census ZCTA + Places)
    run: null,           // current plan run: { proposals: [[ids]], final: [ids], verdict }
    plan: null,          // last plan shown on the map (same shape as run)
    selected: null,
    served: new Set(),
  };

  const $ = (id) => document.getElementById(id);
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
  };

  // ------------------------------------------------------------------ helpers
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (v) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));
  const fmtPct = (v) => (num(v) === null ? "–" : `${num(v).toFixed(1)}%`);
  const fmtInt = (v) => (num(v) === null ? "–" : Math.round(num(v)).toLocaleString());
  const fmtKm = (v) => (num(v) === null ? "–" : `${num(v).toFixed(1)} km`);
  const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] !== undefined) return o[k]; return undefined; };
  const shortId = (g) => g.slice(5);
  // What a nurse reads: "Atlanta (30311)". The census tract number is secondary detail, shown small.
  const tractNo = (g) => {
    const n = String(S.names[g] || shortId(g)).replace(/^Census\s+/i, "").replace(/^Tract\s*/i, "");
    return `Census tract ${n}`;
  };
  const tractLabel = (g) => {
    const w = S.where[g];
    if (!w || (!w.city && !w.zip)) return tractNo(g);
    return w.city && w.zip ? `${w.city} (${w.zip})` : w.city || `ZIP ${w.zip}`;
  };

  function mdToHtml(src) {
    const lines = String(src || "").replace(/\r/g, "").split("\n");
    const out = [];
    let list = null;
    const inline = (t) => esc(t)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
      .replace(tractRe(), (g) => `<button type="button" class="tract-chip" data-geo="${g}">${g}</button>`);
    const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
    for (const raw of lines) {
      const line = raw.trimEnd();
      let m;
      if (!line.trim()) { close(); continue; }
      if ((m = line.match(/^\s*(#{1,4})\s+(.*)$/))) {
        close();
        const lvl = Math.min(4, m[1].length + 1);
        out.push(`<h${lvl}>${inline(m[2])}</h${lvl}>`);
      } else if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
        if (list !== "ul") { close(); out.push("<ul>"); list = "ul"; }
        out.push(`<li>${inline(m[1])}</li>`);
      } else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
        if (list !== "ol") { close(); out.push(`<ol start="${m[1]}">`); list = "ol"; }
        out.push(`<li>${inline(m[2])}</li>`);
      } else {
        close();
        out.push(`<p>${inline(line)}</p>`);
      }
    }
    close();
    return out.join("");
  }

  // ------------------------------------------------------------------ agent API
  async function api(path, opts = {}) {
    const res = await fetch(AGENT + path, {
      ...opts,
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  async function createSession() {
    const res = await api(`/apps/${APP}/users/${encodeURIComponent(S.userId)}/sessions`, {
      method: "POST", body: JSON.stringify({ state: { county_fips: C.fips } }),
    });
    const s = await res.json();
    S.sessionId = s.id;
    store.set("hvp.session", s.id);
    return s;
  }

  async function loadSession(id) {
    const res = await api(`/apps/${APP}/users/${encodeURIComponent(S.userId)}/sessions/${encodeURIComponent(id)}`);
    return res.json();
  }

  async function runStream(text, onEvent) {
    const res = await api("/run_sse", {
      method: "POST",
      headers: { Accept: "text/event-stream" },
      body: JSON.stringify({
        appName: APP, userId: S.userId, sessionId: S.sessionId,
        newMessage: { role: "user", parts: [{ text }] },
        streaming: false,
      }),
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = chunk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
        if (!data) continue;
        let ev;
        try { ev = JSON.parse(data); } catch { continue; }
        if (ev && ev.error) throw new Error(ev.error);
        onEvent(ev);
      }
    }
  }

  // ------------------------------------------------------------------ chat rendering
  const log = $("log");

  function scrollDown() { log.scrollTop = log.scrollHeight; }

  function addUser(text) {
    $("welcome").hidden = true;
    const el = document.createElement("div");
    el.className = "msg user";
    el.textContent = text;
    log.appendChild(el);
    scrollDown();
  }

  // One "turn" = everything the agent produced for one user message.
  function newTurn() {
    $("welcome").hidden = true;
    const wrap = document.createElement("div");
    wrap.className = "turn";
    const details = document.createElement("details");
    details.className = "trace";
    details.hidden = true;
    details.innerHTML = `<summary>Behind the scenes</summary><ol></ol>`;
    log.appendChild(wrap);
    log.appendChild(details);
    return { wrap, details, steps: details.querySelector("ol"), count: 0 };
  }

  function addAgentText(turn, author, text) {
    const el = document.createElement("div");
    el.className = `msg agent${author === "clinic_plan_assembler" ? " plan" : ""}`;
    el.innerHTML = `<div class="who">${esc(AGENT_NAMES[author] || author)}</div><div class="bubble">${mdToHtml(text)}</div>`;
    if (author === "clinic_plan_assembler") el.insertAdjacentHTML("beforeend", `<div class="plan-dl"></div>`);
    turn.wrap.appendChild(el);
    if (author === "clinic_plan_assembler") refreshDownloads();
    scrollDown();
  }

  function addError(turn, text) {
    const el = document.createElement("div");
    el.className = "msg agent error";
    el.innerHTML = `<div class="bubble">${esc(text)}</div>`;
    (turn ? turn.wrap : log).appendChild(el);
    scrollDown();
  }

  function addStep(turn, author, html, longText) {
    turn.details.hidden = false;
    turn.count += 1;
    turn.details.querySelector("summary").textContent = `${turn.label || "Behind the scenes"} · ${turn.count} step${turn.count === 1 ? "" : "s"}`;
    const li = document.createElement("li");
    const body = longText
      ? `<details><summary>${html}</summary><pre>${esc(longText)}</pre></details>`
      : `<span>${html}</span>`;
    li.innerHTML = `<span class="agent ${esc(author)}">${esc(AGENT_NAMES[author] || author)}</span>${body}`;
    turn.steps.appendChild(li);
    if (turn.follow && turn.details.open) turn.details.scrollTop = turn.details.scrollHeight;
  }

  // ------------------------------------------------------------------ event handling
  function handleEvent(ev, turn, live) {
    const author = ev.author || "agent";
    const parts = (ev.content && ev.content.parts) || [];
    const actions = ev.actions || {};
    const delta = pick(actions, "stateDelta", "state_delta") || {};

    if (author === "user") return; // replay: user bubbles are drawn by the caller
    if (ev.partial) return;
    const inv = pick(ev, "invocationId", "invocation_id") || null;

    for (const p of parts) {
      if (p.thought) continue;
      const fc = pick(p, "functionCall", "function_call");
      const fr = pick(p, "functionResponse", "function_response");
      if (fc) {
        const name = fc.name;
        if (name === "transfer_to_agent") {
          const to = fc.args && (fc.args.agent_name || fc.args.agentName);
          addStep(turn, author, `handed off to ${esc(AGENT_NAMES[to] || to)}`);
        } else {
          const what = TOOL_NAMES[name] || name;
          const arg = fc.args && (fc.args.geo_id || (fc.args.stop_geo_ids && fc.args.stop_geo_ids.join(", ")));
          addStep(turn, author, `${esc(what)}${arg ? ` <code>${esc(arg)}</code>` : ""}`);
        }
        if (live) setStatus(`${AGENT_NAMES[author] || author}: ${TOOL_NAMES[name] || name}…`);
      } else if (fr) {
        absorbToolResult(fr.name, fr.response || {}, turn, author, inv);
      } else if (p.text && p.text.trim()) {
        if (SPEAKERS.has(author)) {
          addAgentText(turn, author, p.text);
        } else {
          const first = p.text.trim().split("\n")[0].slice(0, 90);
          addStep(turn, author, esc(first), p.text.trim());
        }
        if (live) setStatus(`${AGENT_NAMES[author] || author} is done; continuing…`);
      }
    }

    if (Array.isArray(delta.trace)) { S.trace = delta.trace; renderDetail(); }
    if (typeof delta.plan === "string") { S.planText = delta.plan; absorbPlanText(delta.plan, inv); }
    // The parking spots and the flyer text, for the printable PDFs (pdf.js).
    if (S.run && typeof delta.sites === "string") { S.run.sites = delta.sites; renderList(); }
    if (S.run && typeof delta.flyer === "string") { S.run.flyer = delta.flyer; renderList(); }
    // Header illustrations from a Gemini image model, saved by the agent as ADK artifacts.
    if (S.run && delta.flyer_art && typeof delta.flyer_art === "object") { S.run.flyerArt = delta.flyer_art; renderList(); }
    if (typeof delta.sites === "string" && delta.sites.trim()) { S.sitesText = delta.sites; renderReport(); }
    if (delta.audit_verdict && S.run && delta.audit_verdict !== "not audited") {
      S.run.verdict = delta.audit_verdict;
      showPlan(S.run);
    }
  }

  // One plan run per invocation (one user message). A second planner round in the same
  // invocation adds a proposal to the same run, so tracts the auditor sent back stay visible.
  function startRun(inv) {
    if (S.run && (inv === undefined || S.run.inv === inv)) return;
    S.run = { inv, proposals: [], final: [], verdict: "pending" };
  }

  function mergeTract(t) {
    if (!t || !t.geo_id) return;
    const g = String(t.geo_id).padStart(11, "0");
    S.tracts[g] = Object.assign({}, S.tracts[g] || {}, t, { geo_id: g });
  }

  function absorbToolResult(name, r, turn, author, inv) {
    const resp = r.result !== undefined && typeof r.result === "object" ? r.result : r;
    if (name === "pick_stops" && Array.isArray(resp.stops)) {
      resp.stops.forEach(mergeTract);
      startRun(inv);
      S.run.proposals.push(resp.stops.map((s) => s.geo_id));
      S.run.final = resp.stops.map((s) => s.geo_id);
      showPlan(S.run);
    } else if (name === "score_tracts" && Array.isArray(resp.tracts)) {
      resp.tracts.forEach(mergeTract);
    } else if (name === "tract_profile" && resp.found && resp.tract) {
      mergeTract(resp.tract);
      selectTract(resp.tract.geo_id, { quiet: true });
    } else if (name === "find_parking_sites" && resp.found && resp.geo_id) {
      S.parking[resp.geo_id] = resp;
      if (S.selected === resp.geo_id) renderDetail();
      renderReport();
    } else if (name === "equity_audit" && Array.isArray(resp.comparison)) {
      const rows = resp.comparison;
      S.audit = { plan: rows.find((r) => r.grp === "plan") || null, county: rows.find((r) => r.grp === "county") || null, vs: resp.vs_previous_plan || null };
      renderDashboard();
    } else if (name === "record_audit" && resp.verdict) {
      const ok = resp.verdict === "approved";
      addStep(turn, author, ok ? `<span class="ok">approved the plan</span>` : `<span class="rej">sent the plan back</span>`);
    }
  }

  function absorbPlanText(text, inv) {
    const m = text.match(/STOP_IDS:\s*([0-9,\s]+)/);
    if (!m) return;
    const ids = m[1].split(/[,\s]+/).filter((x) => /^\d{11}$/.test(x));
    if (!ids.length) return;
    startRun(inv);
    S.run.final = ids;
    if (!S.run.proposals.length || S.run.proposals[S.run.proposals.length - 1].join() !== ids.join()) {
      S.run.proposals.push(ids);
    }
    showPlan(S.run);
  }

  // ------------------------------------------------------------------ printable PDFs
  // Flyers (one per stop, English + Spanish) and an overview of all stops, made in the browser
  // by pdf.js with jsPDF. Stop 1 is the coming Saturday, stop 2 the one after, 9 AM to 5 PM.
  const JSPDF = {
    src: "https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js",
    sri: "sha512-qZvrmS2ekKPF2mSznTQsxqPgnpkI4DNTlrdUmTzrDgektczlKNRRhy5X5AAOnx5S09ydFYWWNSfcEqDTTHgtNA==",
  };
  let jspdfLoading = null;
  function loadJsPDF() {
    if (window.jspdf) return Promise.resolve(window.jspdf.jsPDF);
    if (!jspdfLoading) {
      jspdfLoading = new Promise((ok, fail) => {
        const s = document.createElement("script");
        s.src = JSPDF.src; s.integrity = JSPDF.sri; s.crossOrigin = "anonymous"; s.referrerPolicy = "no-referrer";
        s.onload = () => (window.jspdf ? ok(window.jspdf.jsPDF) : fail(new Error("the PDF library didn't load")));
        s.onerror = () => { jspdfLoading = null; fail(new Error("couldn't load the PDF library")); };
        document.head.appendChild(s);
      });
    }
    return jspdfLoading;
  }

  function planDocData() {
    const plan = S.plan;
    if (!plan || !plan.final.length || !window.HVP_PDF) return null;
    const P = window.HVP_PDF;
    const sites = P.parseSites(plan.sites);
    const dates = P.nextSaturdays(plan.final.length);
    const val = (t, ...ks) => { for (const k of ks) if (num(t[k]) !== null) return num(t[k]); return null; };
    return {
      county: C.name,
      flyer: plan.flyer || "",
      verdict: plan.verdict === "approved" ? "Auditor approved" : plan.verdict === "rejected" ? "Auditor sent it back" : "Not audited yet",
      stops: plan.final.map((g, i) => {
        const t = S.tracts[g] || {}, c = centroidOf(g), site = sites[g] || {};
        return {
          n: i + 1, geo_id: g, date: dates[i], label: tractLabel(g), tractNo: tractNo(g), near: tractLabel(g),
          lat: c ? c.lat : null, lng: c ? c.lng : null,
          pop: val(t, "total_pop"), uninsured: val(t, "pct_uninsured", "pct_uninsured_18_64"),
          noCar: val(t, "pct_no_vehicle"), km: val(t, "km_to_safety_net"),
          site: site.main || null, backup: site.backup || null, kind: site.kind || "",
          outline: outlines[g] ? outlines[g].geometry : null,
        };
      }),
      tracts: S.all.map((t) => ({ lat: num(t.latitude), lng: num(t.longitude), v: num(t.van_score) })),
      clinics: (C.clinics || []).map((c) => ({ lat: num(c.lat), lon: num(c.lon), safety_net: !!c.safety_net })),
    };
  }

  // Load the stops' illustrations (ADK artifacts) as data URLs for jsPDF. A stop without one gets
  // the plain teal header, so an illustrated PDF never fails because of the image model.
  const artCache = {};
  async function loadArt(stops) {
    const names = (S.plan && S.plan.flyerArt) || {};
    await Promise.all(stops.map(async (st) => {
      const name = names[st.geo_id];
      if (!name || !S.sessionId) return;
      if (!artCache[name]) {
        artCache[name] = (async () => {
          const res = await api(`/apps/${APP}/users/${encodeURIComponent(S.userId)}/sessions/${encodeURIComponent(S.sessionId)}/artifacts/${encodeURIComponent(name)}`);
          if (!res.ok) throw new Error(`artifact ${name}: ${res.status}`);
          const part = await res.json();
          const blob = part.inlineData || part.inline_data;
          if (!blob || !blob.data) throw new Error(`artifact ${name} has no image`);
          const mime = blob.mimeType || blob.mime_type || "image/jpeg";
          const b64 = String(blob.data).replace(/-/g, "+").replace(/_/g, "/");
          return { dataUrl: `data:${mime};base64,${b64}`, format: mime.includes("png") ? "PNG" : "JPEG", w: 21, h: 9, alias: name };
        })().catch((e) => { console.warn("illustration failed:", e); delete artCache[name]; return null; });
      }
      st.art = await artCache[name];
    }));
  }

  async function downloadPdf(kind, n, btn) {
    const data = planDocData();
    if (!data) return;
    const illustrated = kind === "illustrated";
    if (illustrated) kind = "flyers";
    const label = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "Making PDF…"; }
    try {
      const jsPDF = await loadJsPDF();
      if (illustrated) await loadArt(n ? data.stops.filter((st) => st.n === n) : data.stops);
      const P = window.HVP_PDF, county = P.slug(C.name), first = P.isoDate(data.stops[0].date);
      if (kind === "overview") P.overview(jsPDF, data).save(`van-stops-${county}-${first}.pdf`);
      else if (n) P.flyers(jsPDF, data, n).save(`flyer-stop-${n}-${P.isoDate(data.stops[n - 1].date)}-${county}${illustrated ? "-illustrated" : ""}.pdf`);
      else P.flyers(jsPDF, data).save(`flyers-${county}-${first}${illustrated ? "-illustrated" : ""}.pdf`);
      if (btn) btn.textContent = label;
    } catch (e) {
      console.warn("PDF failed:", e);
      if (btn) { btn.textContent = "Couldn't make the PDF"; setTimeout(() => { btn.textContent = label; }, 3000); }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  const hasArt = (plan) => !!(plan && plan.flyerArt && Object.keys(plan.flyerArt).length);

  function downloadsHtml(plan) {
    if (!plan || !plan.final.length) return "";
    if (S.running) return `<div class="dl"><span class="dl-hint">Printable PDFs are ready when the plan is finished.</span></div>`;
    return `<div class="dl">
      <div class="dl-row"><span class="dl-label">Overview</span>
        <button type="button" class="btn" data-pdf="overview" title="All stops on one page: map, dates and parking spots">Map of all stops (PDF)</button></div>
      <div class="dl-row"><span class="dl-label">Flyers</span>
        <button type="button" class="btn" data-pdf="flyers" title="One flyer per stop, English and Spanish">All (PDF)</button>
        ${plan.final.map((g, i) => `<button type="button" class="btn num" data-pdf="flyers" data-n="${i + 1}" title="Flyer for stop ${i + 1}: ${esc(tractLabel(g))}">${i + 1}</button>`).join("")}
      </div>${hasArt(plan) ? `
      <div class="dl-row"><span class="dl-label">Illustrated</span>
        <button type="button" class="btn" data-pdf="illustrated" title="Flyers with a header illustration made by a Gemini image model (Nano Banana). Every word is printed by us, not drawn by the model.">All (PDF)</button>
        ${plan.final.map((g, i) => (plan.flyerArt || {})[g] ? `<button type="button" class="btn num" data-pdf="illustrated" data-n="${i + 1}" title="Illustrated flyer for stop ${i + 1}">${i + 1}</button>` : "").join("")}
      </div>` : ""}</div>`;
  }

  function wireDownloads(root) {
    if (!root) return;
    root.querySelectorAll("[data-pdf]").forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); downloadPdf(b.dataset.pdf, Number(b.dataset.n) || 0, b); };
    });
  }

  // Only the latest Clinic Plan in the chat carries the download buttons.
  function refreshDownloads() {
    const els = [...document.querySelectorAll(".plan-dl")];
    els.forEach((el, i) => {
      el.innerHTML = i === els.length - 1 ? downloadsHtml(S.plan) : "";
      wireDownloads(el);
    });
  }

  // ------------------------------------------------------------------ sending
  let statusTimer = null;
  function setStatus(text) {
    if (S.planning) { S.planStatus = text; paintPlanBtn(); return; }
    $("status-text").textContent = text;
  }

  function setRunning(on) {
    S.running = on;
    paintPlanBtn();
    $("send").disabled = on;
    $("status").hidden = !on;
    clearInterval(statusTimer);
    if (on) {
      const t0 = Date.now();
      const tick = () => {
        const s = Math.floor((Date.now() - t0) / 1000);
        $("status-elapsed").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      };
      tick();
      statusTimer = setInterval(tick, 1000);
    }
    renderList();
    refreshDownloads();
    if (S.selected) renderDetail();
  }

  async function send(text) {
    setView("chat");
    text = text.trim();
    if (!text || S.running) return;
    addUser(text);
    const turn = newTurn();
    setRunning(true);
    setStatus("Coordinator is thinking…");
    try {
      if (!S.sessionId) await createSession();
      await runStream(text, (ev) => handleEvent(ev, turn, true));
      if (!turn.wrap.children.length) addError(turn, "The coordinator finished without a reply. Open “Behind the scenes” to see what happened.");
      setConn(true);
    } catch (e) {
      addError(turn, `Couldn't reach the coordinator (${e.message}). Check your connection and try again.`);
      setConn(false, e.message);
    } finally {
      setRunning(false);
    }
  }


  // ------------------------------------------------------------------ plan run (in the background, not in the chat)
  const PLAN_PROMPT = "Plan next month's four Saturday stops.";
  let planT0 = 0, planTick = null;

  function paintPlanBtn() {
    const b = $("plan-btn"); if (!b) return;
    const lab = $("plan-label");
    b.classList.toggle("busy", S.planning);
    b.disabled = S.running;
    const cs = $("county-select"); if (cs) { cs.disabled = S.running; cs.title = S.running ? "Available when the plan finishes" : ""; }
    if (S.planning) {
      const s = Math.floor((Date.now() - planT0) / 1000);
      lab.textContent = `${S.planStatus || "Starting…"}  ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    } else {
      lab.textContent = S.planFailed ? "Couldn't reach the planner. Try again" : (S.plan && S.plan.final.length ? "Plan again" : "Plan the month");
    }
  }

  // The plan runs outside the chat, so its trace (who handed off to whom, the tools they called,
  // the auditor's verdicts) goes in the "See details" panel above the plan button, filling in live.
  function detachedTurn() {
    const wrap = document.createElement("div");
    const details = $("plan-trace");
    details.hidden = true;
    details.querySelector("summary").textContent = "See details";
    const steps = details.querySelector("ol");
    steps.innerHTML = "";
    return { wrap, details, steps, count: 0, label: "See details", follow: true };
  }

  async function runPlan() {
    if (S.running) return;
    S.running = true; S.planning = true; S.planFailed = false; S.planStatus = "Starting…";
    S.plan = null; S.run = null; S.sitesText = ""; S.parking = {}; S.audit = null;
    renderReport(); renderList();
    planT0 = Date.now(); clearInterval(planTick); planTick = setInterval(paintPlanBtn, 1000);
    paintPlanBtn();
    const turn = detachedTurn();
    try {
      if (!S.sessionId) await createSession();
      await runStream(PLAN_PROMPT, (ev) => handleEvent(ev, turn, true));
      setConn(true);
    } catch (e) {
      S.planFailed = true;
      setConn(false, e.message);
    } finally {
      S.running = false; S.planning = false;
      clearInterval(planTick);
      $("send").disabled = false;
      paintPlanBtn();
      renderReport();
      if (!S.planFailed && S.plan && S.plan.final.length) setView("report");
      else renderReport();
    }
  }

  // ------------------------------------------------------------------ report
  const median = (key) => {
    const v = S.all.map((t) => num(t[key])).filter((x) => x !== null).sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : null;
  };

  function sitesLine(g) {
    const l = String(S.sitesText || "").split("\n").find((x) => x.trim().startsWith(g));
    return l ? l.trim().slice(g.length).replace(/^\s*:\s*/, "") : "";
  }

  // The agent's own picks come back as one line per tract; the candidates (with addresses and bus stops) come from
  // the parking tool. Match the names in the line to the candidates so the page never invents a place.
  function pickSites(g) {
    const line = sitesLine(g);
    const cands = (S.parking[g] && S.parking[g].candidates) || [];
    const bi = line.search(/Backup:/i);
    const head = bi >= 0 ? line.slice(0, bi) : line;
    const tail = bi >= 0 ? line.slice(bi) : "";
    const find = (txt) => {
      let best = null, at = 1e9;
      cands.forEach((c) => {
        const i = c.name ? txt.toLowerCase().indexOf(String(c.name).toLowerCase()) : -1;
        if (i >= 0 && i < at) { best = c; at = i; }
      });
      return best;
    };
    let rec = find(head), back = find(tail);
    if (!rec && !line && cands.length) rec = cands[0];
    const out = { rec: null, back: null };
    const bus = (line.match(/bus stop ([\d.]+) km/) || [])[1];
    if (rec) out.rec = { name: rec.name, address: rec.address || "", bus: num(rec.km_to_nearest_transit_stop) !== null ? num(rec.km_to_nearest_transit_stop) : (bus ? Number(bus) : null) };
    else if (line) {
      const m = head.match(/^\s*(.*?),\s*(\d[^()]*?)\s*\(/);
      out.rec = m ? { name: m[1], address: m[2], bus: bus ? Number(bus) : null } : { name: head.split("(")[0].trim(), address: "", bus: bus ? Number(bus) : null };
    }
    if (back) out.back = { name: back.name, address: back.address || "" };
    else if (tail) {
      const m = tail.replace(/^Backup:\s*/i, "").match(/^(.*?),\s*(\d[^.]*?)(?:\.\s|\.$|$)/);
      out.back = m ? { name: m[1], address: m[2] } : { name: tail.replace(/^Backup:\s*/i, "").split(/\.\s*Why:/)[0].trim(), address: "" };
    }
    return out;
  }

  const FOCUS = [
    ["pct_high_bp", "blood pressure", "extra cuff sizes"],
    ["pct_diabetes", "diabetes", "glucometer test strips"],
    ["pct_asthma", "asthma", "peak-flow meters"],
    ["pct_copd", "COPD", "pulse oximeters"],
  ];

  function avgVisitors() {
    const v = S.reports.map((r) => num(r.patients_seen)).filter((x) => x !== null && x > 0);
    return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
  }

  function reportData() {
    if (!S.plan || !S.plan.final.length) return null;
    const visitors = avgVisitors();
    // Same Saturdays as the flyers and the overview PDF: stop 1 is the coming Saturday.
    const sats = window.HVP_PDF ? window.HVP_PDF.nextSaturdays(S.plan.final.length) : [];
    const stops = S.plan.final.map((g, i) => {
      const t = S.tracts[g] || {};
      const { rec, back } = pickSites(g);
      // Why this lane
      const bits = [];
      const nv = num(t.pct_no_vehicle);
      if (nv !== null) bits.push(`${nv >= 45 ? "almost half of" : nv >= 30 ? "many" : "some"} households (${nv.toFixed(1)}%) have no car`.replace(/^almost half of households/, "Almost half of households"));
      const sr = num(t.pct_age_65_plus);
      if (sr !== null) bits.push(`${sr.toFixed(1)}% are seniors (65+)`);
      const km = num(t.km_to_safety_net);
      if (km !== null) bits.push(`the nearest sliding-scale clinic is ${km.toFixed(2)} km away`);
      let why = "";
      if (bits.length) {
        const first = bits[0].charAt(0).toUpperCase() + bits[0].slice(1);
        why = bits.length === 1 ? `${first}.` : `${[first, ...bits.slice(1, -1)].join(", ")}${bits.length > 2 ? "," : ""} and ${bits[bits.length - 1]}.`;
      }
      // Folding-table focus: conditions above the county median
      const conds = FOCUS.map(([k, label, kit]) => ({ label, kit, v: num(t[k]), m: median(k) }))
        .filter((c) => c.v !== null && c.m !== null && c.v > c.m).sort((a, b) => (b.v - b.m) - (a.v - a.m)).slice(0, 2);
      let focus = "";
      if (conds.length) {
        focus = `High modeled ${conds.map((c) => `${c.label} (${c.v.toFixed(1)}%)`).join(" and ")}—pack ${conds.map((c) => c.kit).join(" and ")}${visitors ? ` (~${visitors} visitors)` : ""}.`;
      }
      const street = rec && rec.address ? rec.address.split(",")[0].replace(/^\d+\s*/, "") : "";
      const confirm = `Site permission, Saturday gate hours, sidewalk access, and safe turn-in${street ? ` off ${street}` : ""}.`;
      const date = sats[i] || null;
      const day = date ? date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" }) : `Saturday ${i + 1}`;
      return { n: i + 1, g, date, day, tract: tractLabel(g), title: rec ? rec.name : tractLabel(g), rec, back, why, focus, confirm };
    });
    return { county: C.name, verdict: S.plan.verdict, stops };
  }

  const parkText = (s) => (s.rec ? `${s.rec.address || s.rec.name}${s.rec.bus !== null && s.rec.bus !== undefined ? ` (bus stop ${s.rec.bus} km away)` : ""}` : "");
  const backText = (s) => (s.back ? `${s.back.name}${s.back.address ? `, ${s.back.address}` : ""}` : "");

  function reportText(d) {
    return d.stops.map((s) => [
      `${s.day} · ${s.title} (Tract ${s.g})`, "",
      s.rec ? `Park at: ${parkText(s)}` : "",
      s.back ? `Backup lot: ${backText(s)}` : "",
      s.why ? `Why this lane: ${s.why}` : "",
      s.focus ? `Folding-table focus: ${s.focus}` : "",
      `Confirm before Saturday: ${s.confirm}`,
    ].filter((x, i) => x !== "" || i === 1).join("\n")).join("\n\n");
  }

  // ------------------------------------------------------------------ handouts (the printable PDFs)
  function renderHandouts() {
    const el = $("handouts-body"); if (!el) return;
    const plan = S.plan;
    if (!plan || !plan.final.length) {
      el.innerHTML = `<div class="rp-empty"><div class="rp-empty-ic">${S.planning ? '<span class="spinner"></span>' : "↓"}</div>
        <b>${S.planning ? "Handouts are on the way" : "No handouts yet"}</b>
        <p>${S.planning ? "Printable PDFs are ready when the plan is finished." : "Press <b>Plan the month</b> on the map. The overview map and a flyer for each stop, in English and Spanish, appear here."}</p></div>`;
      return;
    }
    if (S.running) {
      el.innerHTML = `<div class="rp-empty"><div class="rp-empty-ic"><span class="spinner"></span></div><b>Handouts are on the way</b><p>Printable PDFs are ready when the plan is finished.</p></div>`;
      return;
    }
    const d = reportData();
    const title = (i) => (d && d.stops[i] ? d.stops[i].title : tractLabel(plan.final[i]));
    const stopRows = (kind, only) => plan.final.map((g, i) => (only && !only(g) ? "" : `
        <div class="ho-row"><span class="ho-n">${i + 1}</span><span class="ho-name">${esc(title(i))}</span>
          <button type="button" class="btn" data-pdf="${kind}" data-n="${i + 1}">PDF</button></div>`)).join("");
    const art = hasArt(plan);
    el.innerHTML = `<div class="rp-head"><div><h2>Handouts</h2>
        <div class="rp-sub">${esc(C.name)} · print and hand out</div></div></div>
      <section class="ho-card">
        <div class="ho-top"><div><h3>Overview map</h3><p>All stops on one page: map, dates and parking spots.</p></div>
          <button type="button" class="btn primary" data-pdf="overview">Download PDF</button></div>
      </section>
      <section class="ho-card">
        <div class="ho-top"><div><h3>Flyers</h3><p>One per stop, English and Spanish, ready to print.</p></div>
          <button type="button" class="btn primary" data-pdf="flyers">All stops</button></div>
        ${stopRows("flyers")}
      </section>
      ${art ? `<section class="ho-card">
        <div class="ho-top"><div><h3>Illustrated flyers</h3><p>With a header picture made by an image model. Every word is printed by us.</p></div>
          <button type="button" class="btn primary" data-pdf="illustrated">All stops</button></div>
        ${stopRows("illustrated", (g) => (plan.flyerArt || {})[g])}
      </section>` : ""}`;
    wireDownloads(el);
  }

  // ------------------------------------------------------------------ dashboard (accountability)
  // Everything here is computed from data the page already holds: the tract snapshot, the nurse's field
  // reports, and the equity audit the auditor ran on the current plan. Nothing is made up or projected.
  const wmean = (rows, key) => {
    let s = 0, w = 0;
    rows.forEach((t) => { const v = num(t[key]), p = num(t.total_pop); if (v !== null && p) { s += v * p; w += p; } });
    return w ? s / w : null;
  };
  const sum = (rows, key) => rows.reduce((a, t) => a + (num(t[key]) || 0), 0);
  const pctS = (v, d = 1) => (v === null || v === undefined ? "–" : `${Number(v).toFixed(d)}%`);

  let qCache = { all: null, cuts: null };
  function needQuartile(g) {
    if (qCache.all !== S.all) {
      const v = S.all.map((t) => num(t.van_score)).filter((x) => x !== null).sort((a, b) => a - b);
      const at = (p) => v[Math.min(v.length - 1, Math.floor(v.length * p))];
      qCache = { all: S.all, cuts: v.length ? [at(0.25), at(0.5), at(0.75)] : null };
    }
    if (!qCache.cuts) return null;
    const t = S.tracts[g]; const s = t && num(t.van_score);
    if (s === null || s === undefined) return null;
    const [c1, c2, c3] = qCache.cuts;
    return s >= c3 ? 4 : s >= c2 ? 3 : s >= c1 ? 2 : 1;
  }

  // Rows of "this group vs the county", with a parity ratio. scale: the widest value, so bars share one axis.
  function cmpRows(items, aName, bName) {
    const max = Math.max(1, ...items.flatMap((i) => [i.a, i.b].filter((x) => x !== null && x !== undefined)));
    return `<div class="db-legend"><span><i class="k a"></i>${esc(aName)}</span><span><i class="k b"></i>${esc(bName)}</span><span class="db-par">1.0× = same as the county</span></div>` +
      items.map((i) => {
        const r = i.a !== null && i.b ? i.a / i.b : null;
        const cls = r === null ? "" : r >= 1.1 ? "over" : r <= 0.9 ? "under" : "par";
        const w = (v) => (v === null || v === undefined ? 0 : Math.max(1.5, (v / max) * 100));
        return `<div class="db-cmp"><div class="db-cmp-l">${esc(i.label)}</div>
          <div class="db-cmp-bars"><div class="db-bar a" style="width:${w(i.a)}%"><span>${pctS(i.a)}</span></div>
          <div class="db-bar b" style="width:${w(i.b)}%"><span>${pctS(i.b)}</span></div></div>
          <div class="db-ratio ${cls}">${r === null ? "–" : `${r.toFixed(2)}×`}</div></div>`;
      }).join("");
  }

  const monthKey = (d) => String(d || "").slice(0, 7);
  const monthLabel = (k) => { const [y, m] = k.split("-"); return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString(undefined, { month: "short", year: "2-digit" }); };

  // Everything the dashboard shows, computed once from the page's own data.
  function dashData() {
    const county = S.all || [];
    const reports = (S.reports || []).filter((r) => r.visit_date).slice().sort((a, b) => String(a.visit_date).localeCompare(String(b.visit_date)));
    const D = { county, reports, n: reports.length };
    const seen = reports.map((r) => num(r.patients_seen)).filter((x) => x !== null);
    D.withCount = seen.length;
    D.patients = seen.reduce((a, b) => a + b, 0);
    D.avg = seen.length ? D.patients / seen.length : null;
    D.first = D.n ? String(reports[0].visit_date).slice(0, 10) : null;
    D.last = D.n ? String(reports[D.n - 1].visit_date).slice(0, 10) : null;

    D.located = reports.filter((r) => r.geo_id && String(r.geo_id).startsWith(C.fips) && S.tracts[r.geo_id]);
    const visitCount = {}, patientsBy = {};
    D.located.forEach((r) => { visitCount[r.geo_id] = (visitCount[r.geo_id] || 0) + 1; patientsBy[r.geo_id] = (patientsBy[r.geo_id] || 0) + (num(r.patients_seen) || 0); });
    D.visitCount = visitCount; D.patientsBy = patientsBy;
    D.tractIds = Object.keys(visitCount);
    D.visited = D.tractIds.map((g) => S.tracts[g]);
    D.repeat = D.tractIds.filter((g) => visitCount[g] > 1).length;
    D.zips = new Set(D.visited.map((t) => t.zip).filter(Boolean)).size;

    D.q = [0, 0, 0, 0, 0]; D.qp = [0, 0, 0, 0, 0];
    D.located.forEach((r) => { const k = needQuartile(r.geo_id); if (k) { D.q[k] += 1; D.qp[k] += num(r.patients_seen) || 0; } });
    D.locN = D.q[1] + D.q[2] + D.q[3] + D.q[4];
    D.topHalf = D.locN ? ((D.q[3] + D.q[4]) / D.locN) * 100 : null;
    D.topQ = D.locN ? (D.q[4] / D.locN) * 100 : null;
    D.meanNeedCounty = county.length ? sum(county, "van_score") / county.length : null;
    D.meanNeedVisited = D.locN ? D.located.reduce((a, r) => a + (num(S.tracts[r.geo_id].van_score) || 0), 0) / D.located.length : null;

    D.tractsTotal = county.length;
    D.popTotal = sum(county, "total_pop"); D.popReached = sum(D.visited, "total_pop");
    D.uninsTotal = sum(county, "approx_uninsured_people"); D.uninsReached = sum(D.visited, "approx_uninsured_people");
    D.byQ = [0, 1, 2, 3, 4].map(() => ({ total: 0, reached: 0 }));
    county.forEach((t) => { const k = needQuartile(t.geo_id); if (k) { D.byQ[k].total += 1; if (visitCount[t.geo_id]) D.byQ[k].reached += 1; } });
    D.gaps = county.filter((t) => needQuartile(t.geo_id) === 4 && !visitCount[t.geo_id]).sort((a, b) => num(b.van_score) - num(a.van_score)).slice(0, 8);

    const keys = [["pct_uninsured"], ["pct_no_vehicle"], ["pct_age_65_plus"]];
    const ratios = keys.map(([k]) => { const a = wmean(D.visited, k), b = wmean(county, k); return a !== null && b ? a / b : null; }).filter((x) => x !== null);
    D.barrierIndex = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null;

    const m = {}; const seenT = new Set();
    reports.forEach((r) => {
      const k = monthKey(r.visit_date); if (!k) return;
      const row = (m[k] = m[k] || { k, visits: 0, patients: 0, newTracts: 0 });
      row.visits += 1; row.patients += num(r.patients_seen) || 0;
      if (r.geo_id && S.tracts[r.geo_id] && !seenT.has(r.geo_id)) { seenT.add(r.geo_id); row.newTracts += 1; }
    });
    const w = reports.filter((r) => String(r.worked || "").trim());
    D.workedN = w.length; D.workedYes = w.filter((r) => /^y/i.test(r.worked)).length;
    D.workedPartly = w.filter((r) => /^p/i.test(r.worked)).length; D.workedNo = w.filter((r) => /^n/i.test(r.worked)).length;
    D.avoid = reports.filter((r) => r.avoid_site).length;
    const avgOf = (rows) => { const v = rows.map((r) => num(r.patients_seen)).filter((x) => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    D.avgWorked = avgOf(w.filter((r) => /^y/i.test(r.worked))); D.avgNot = avgOf(w.filter((r) => /^n/i.test(r.worked)));
    const sites = {};
    reports.forEach((r) => { const k = String(r.site_name || "").trim(); if (!k) return; const s = (sites[k] = sites[k] || { name: k, visits: 0, patients: 0, last: null, worked: "" }); s.visits += 1; s.patients += num(r.patients_seen) || 0; s.last = r.visit_date; s.worked = r.worked || s.worked; s.avoid = s.avoid || r.avoid_site; });
    D.sites = Object.values(sites).sort((a, b) => b.patients - a.patients);
    D.notes = reports.slice().reverse().filter((r) => String(r.unmet_needs || r.access_problems || "").trim()).slice(0, 6);
    D.months = Object.values(m).sort((a, b) => a.k.localeCompare(b.k));
    let cum = 0, cumP = 0; D.months.forEach((row) => { cum += row.newTracts; cumP += row.patients; row.cumTracts = cum; row.cumPatients = cumP; });
    const L = D.months[D.months.length - 1], P = D.months[D.months.length - 2];
    D.growth = L && P && P.patients > 0 ? ((L.patients - P.patients) / P.patients) * 100 : null;
    D.growthMonths = [P, L];
    return D;
  }

  function dashSummary(D) {
    const out = [];
    if (D.n) {
      out.push(`From ${fmtDate(D.first)} to ${fmtDate(D.last)} the mobile clinic made ${fmtInt(D.n)} visit${D.n === 1 ? "" : "s"} in ${C.name}${D.withCount ? ` and reported ${fmtInt(D.patients)} people served (${D.avg.toFixed(0)} per visit)` : ""}.`);
      if (D.tractIds.length) out.push(`It reached ${fmtInt(D.tractIds.length)} neighborhood${D.tractIds.length === 1 ? "" : "s"}: ${pctS((D.tractIds.length / (D.tractsTotal || 1)) * 100)} of the county's census tracts, home to ${pctS((D.popReached / (D.popTotal || 1)) * 100)} of residents, across ${D.zips} ZIP code${D.zips === 1 ? "" : "s"}.`);
      if (D.topHalf !== null) out.push(`${D.topHalf.toFixed(0)}% of visits were in the highest-need half of neighborhoods and ${D.topQ.toFixed(0)}% in the highest-need quarter (an even spread would be 50% and 25%).`);
      if (D.barrierIndex !== null) out.push(`The neighborhoods visited carry ${D.barrierIndex.toFixed(2)}× the county's average burden of uninsured adults, households without a car and residents aged 65+.`);
      const vv = S.vAudit && (S.vAudit.comparison || []).find((r) => r.grp === "visited"), vc = S.vAudit && (S.vAudit.comparison || []).find((r) => r.grp === "county");
      if (vv && vc && num(vv.pct_black) !== null) out.push(`By neighborhood, the visits reached areas that are ${num(vv.pct_black).toFixed(0)}% Black, ${num(vv.pct_hispanic).toFixed(0)}% Hispanic and ${num(vv.pct_white).toFixed(0)}% White, against ${num(vc.pct_black).toFixed(0)}%, ${num(vc.pct_hispanic).toFixed(0)}% and ${num(vc.pct_white).toFixed(0)}% county-wide.`);
      if (D.workedN) out.push(`${D.workedYes} of ${D.workedN} visits were rated as a spot that worked well${D.avoid ? `, and ${D.avoid} site${D.avoid === 1 ? " was" : "s were"} marked to avoid` : ""}.`);
    } else out.push(`No field reports have been logged for ${C.name} yet, so there is no record of visits to report on.`);
    return out;
  }

  function colChart(rows, valueKey, fmtv) {
    if (!rows.length) return `<p class="db-empty">No dated visits yet.</p>`;
    const max = Math.max(1, ...rows.map((r) => r[valueKey]));
    return `<div class="db-spark">${rows.map((r) => `<div class="db-col" title="${esc(monthLabel(r.k))}: ${fmtv ? fmtv(r[valueKey]) : r[valueKey]}"><div class="db-colv">${fmtv ? fmtv(r[valueKey]) : r[valueKey]}</div><div class="db-colbar" style="height:${Math.max(4, (r[valueKey] / max) * 100)}%"></div><div class="db-colx">${esc(monthLabel(r.k))}</div></div>`).join("")}</div>`;
  }

  function renderDashboard() {
    const el = $("dash-body"); if (!el) return;
    if (document.querySelector(".layout").dataset.view !== "dashboard") return;
    if (S.reportsState === "loading" || S.allState === "loading") {
      el.innerHTML = `<div class="db-loading"><div class="spinner"></div><h3>Loading the program record</h3><p>Reading field reports and neighborhood data\u2026</p>
        <div class="db-skel"><i></i><i></i><i></i><i></i><i></i><i></i></div></div>`;
      return;
    }
    const D = dashData();
    const county = D.county;
    const hasVisits = D.n > 0;
    const dash = "–";

    // ---- the five claims, each with its headline number
    const pillars = [
      { id: "reach", name: "Reaching people", big: hasVisits && D.withCount ? fmtInt(D.patients) : dash, unit: "people served", line: hasVisits ? `${fmtInt(D.n)} visit${D.n === 1 ? "" : "s"} · ${D.avg ? D.avg.toFixed(0) : dash} per visit` : "no visits logged yet" },
      { id: "targeting", name: "Going where need is", big: D.topHalf === null ? dash : pctS(D.topHalf, 0), unit: "of visits in the highest-need half", line: D.topHalf === null ? "" : `${(D.topHalf / 50).toFixed(1)}× an even spread` },
      { id: "equity", name: "Equitable", big: D.barrierIndex === null ? dash : `${D.barrierIndex.toFixed(2)}×`, unit: "county-average burden in neighborhoods visited", line: "uninsured, no car, 65+" },
      { id: "coverage", name: "Covering areas", big: hasVisits && D.tractIds.length ? pctS((D.tractIds.length / (D.tractsTotal || 1)) * 100) : dash, unit: "of the county's neighborhoods", line: D.byQ[4].total ? `${D.byQ[4].reached} of ${D.byQ[4].total} highest-need tracts` : "" },
      { id: "effective", name: "Effective", big: D.workedN ? pctS((D.workedYes / D.workedN) * 100, 0) : dash, unit: "of sites worked well", line: D.workedN ? `${D.workedYes} yes \u00b7 ${D.workedPartly} partly \u00b7 ${D.workedNo} no` : "" },
      { id: "growth", name: "Growing", big: D.months.length ? `${D.months.length}` : dash, unit: `month${D.months.length === 1 ? "" : "s"} with visits`, line: D.months.length ? `${fmtInt(D.tractIds.length)} neighborhoods so far${D.growth !== null ? ` \u00b7 latest month ${D.growth >= 0 ? "+" : ""}${D.growth.toFixed(0)}% people` : ""}` : "" },
    ];
    const pillarHtml = pillars.map((p) => `<a class="db-pill" href="#db-${p.id}" data-jump="db-${p.id}"><div class="db-pn">${esc(p.name)}</div><div class="db-pv">${p.big}</div><div class="db-pu">${esc(p.unit)}</div>${p.line ? `<div class="db-pl">${esc(p.line)}</div>` : ""}</a>`).join("");

    // ---- case summary
    const sentences = dashSummary(D);
    const summaryHtml = `<p>${sentences.map(esc).join(" ")}</p>`;

    // ---- 1 reach
    const topTracts = D.tractIds.slice().sort((a, b) => D.patientsBy[b] - D.patientsBy[a]).slice(0, 8);
    const maxP = Math.max(1, ...topTracts.map((g) => D.patientsBy[g]));
    const reachHtml = hasVisits ? `<div class="db-two"><div class="db-stats">
        <div><b>${fmtInt(D.patients)}</b><span>people served</span></div><div><b>${fmtInt(D.n)}</b><span>visits</span></div>
        <div><b>${fmtInt(D.tractIds.length)}</b><span>neighborhoods</span></div><div><b>${fmtInt(D.zips)}</b><span>ZIP codes</span></div>
        <div><b>${fmtInt(D.repeat)}</b><span>returned to</span></div><div><b>${D.uninsReached ? fmtInt(D.uninsReached) : dash}</b><span>uninsured adults live in these neighborhoods</span></div></div>
      <div><h4>People served by neighborhood</h4>${topTracts.map((g) => `<div class="db-hb" data-geo="${esc(g)}"><span class="db-hbl">${esc(tractLabel(g))}</span><div class="db-hbt"><i style="width:${(D.patientsBy[g] / maxP) * 100}%"></i></div><span class="db-hbv">${fmtInt(D.patientsBy[g])}</span></div>`).join("")}</div></div>` : `<p class="db-empty">Log visits with the field reporter to start the record. ${hasVisits ? "" : "Everything below that depends on visits fills in as reports arrive."}</p>`;

    // ---- 2 targeting
    const qLabels = { 4: "Highest need", 3: "High", 2: "Moderate", 1: "Lowest need" };
    const qMax = Math.max(25, ...[1, 2, 3, 4].map((k) => (D.locN ? (D.q[k] / D.locN) * 100 : 0)));
    const targetingHtml = D.locN ? [4, 3, 2, 1].map((k) => {
      const share = (D.q[k] / D.locN) * 100;
      return `<div class="db-need"><div class="db-need-l">${qLabels[k]}</div>
        <div class="db-need-track"><div class="db-need-fill" style="width:${(share / qMax) * 100}%"></div><i class="db-need-par" style="left:${(25 / qMax) * 100}%"></i></div>
        <div class="db-need-v">${share.toFixed(0)}%<small>${fmtInt(D.q[k])} visits · ${fmtInt(D.qp[k])} people</small></div></div>`;
    }).join("")
      : `<p class="db-empty">Appears once field reports with a known neighborhood are logged.</p>`;

    // ---- 3 equity (tabs: race & ethnicity, barriers to care, health burden)
    const pairs = (list) => list.map(([label, k]) => ({ label, a: wmean(D.visited, k), b: wmean(county, k) }));
    const barriers = pairs([["Uninsured adults 18–64", "pct_uninsured"], ["Households with no car", "pct_no_vehicle"], ["Aged 65 or older", "pct_age_65_plus"], ["Limited English", "pct_limited_english"], ["Homes with no internet", "pct_no_internet"]]);
    const burden = pairs([["Diabetes", "pct_diabetes"], ["High blood pressure", "pct_high_bp"], ["Asthma", "pct_asthma"], ["COPD", "pct_copd"], ["Trouble walking or climbing stairs", "pct_mobility_difficulty"]]);
    const V = S.vAudit, vv = V && (V.comparison || []).find((r) => r.grp === "visited"), vc = V && (V.comparison || []).find((r) => r.grp === "county");
    const raceKeys = [["Black residents", "pct_black", "black_pop"], ["Hispanic residents", "pct_hispanic", "hispanic_pop"], ["White residents", "pct_white", "white_pop"], ["Asian residents", "pct_asian", "asian_pop"]];
    // share of people served, if each person's neighborhood mix applied (an estimate, labeled as one)
    const served = (key) => { let s = 0, w = 0; ((V && V.per_tract) || []).forEach((t) => { const pop = num(t.total_pop), v = num(t[key]), p = num(t.patients); if (pop && v !== null && p) { s += (v / pop) * 100 * p; w += p; } }); return w ? s / w : null; };
    let raceHtml;
    if (vv && vc) {
      const byNb = raceKeys.map(([label, k]) => ({ label, a: num(vv[k]), b: num(vc[k]) }));
      const byServed = V.people_served ? raceKeys.map(([label, k, pk]) => ({ label, a: served(pk), b: num(vc[k]) })) : [];
      raceHtml = `<div class="db-two"><div><h4>By neighborhood</h4>${cmpRows(byNb, "Neighborhoods visited", `All of ${C.name}`)}</div>
        <div><h4>Weighted by people served</h4>${byServed.length ? cmpRows(byServed, "People served (estimated)", `All of ${C.name}`) : `<p class="db-empty">No patient counts yet.</p>`}</div></div>`;
    } else if (S.vAuditState === "loading") raceHtml = "";
    else if (S.vAuditState === "empty") raceHtml = `<p class="db-empty">No field reports are tied to a neighborhood yet.</p>`;
    else if (S.vAuditState === "unavailable") raceHtml = `<p class="db-empty">Race and ethnicity data for this county could not be loaded.</p>`;
    else raceHtml = `<p class="db-empty">Appears once field reports are logged.</p>`;
    const eqTabs = [["race", "Race & ethnicity", raceHtml],
      ["barriers", "Barriers to care", D.visited.length ? `${cmpRows(barriers, "Neighborhoods visited", `All of ${C.name}`)}` : `<p class="db-empty">Appears once field reports are logged.</p>`],
      ["burden", "Health burden", D.visited.length ? `${cmpRows(burden, "Neighborhoods visited", `All of ${C.name}`)}` : `<p class="db-empty">Appears once field reports are logged.</p>`]];
    const eqTab = S.dashEq || "race";
    const equityHtml = `<div class="db-tabs" role="tablist">${eqTabs.map(([id, label]) => `<button type="button" role="tab" class="${id === eqTab ? "on" : ""}" data-eq="${id}">${label}</button>`).join("")}</div>
      ${eqTabs.map(([id, , html]) => `<div class="db-tabpane" data-pane="${id}"${id === eqTab ? "" : " hidden"}>${html}</div>`).join("")}`;

    // ---- 4 coverage
    const covBars = [4, 3, 2, 1].map((k) => { const b = D.byQ[k]; const p = b.total ? (b.reached / b.total) * 100 : 0;
      return `<div class="db-need"><div class="db-need-l">${qLabels[k]}</div><div class="db-need-track"><div class="db-need-fill" style="width:${Math.max(p, p ? 2 : 0)}%"></div></div><div class="db-need-v">${p.toFixed(0)}%<small>${b.reached} of ${fmtInt(b.total)} tracts</small></div></div>`; }).join("");
    const coverageHtml = `<h4>Share of neighborhoods reached, by need</h4>${covBars}`;

    // ---- 5 growth
    const growthHtml = D.months.length ? `<div class="db-two"><div><h4>People served per month</h4>${colChart(D.months, "patients", fmtInt)}</div>
      <div><h4>Neighborhoods reached, cumulative</h4>${colChart(D.months, "cumTracts", fmtInt)}</div></div>`
      : `<p class="db-empty">No dated visits yet.</p>`;

    // ---- effectiveness
    const chip = (w) => { const s = String(w || "").toLowerCase(); return s.startsWith("y") ? `<span class="vchip ok">Worked</span>` : s.startsWith("n") ? `<span class="vchip bad">Did not work</span>` : s ? `<span class="vchip mid">Partly</span>` : ""; };
    const effHtml = D.n ? `<div class="db-two"><div class="db-stats">
        <div><b>${D.workedN ? pctS((D.workedYes / D.workedN) * 100, 0) : dash}</b><span>of rated visits worked well</span></div>
        <div><b>${D.avgWorked !== null ? D.avgWorked.toFixed(0) : dash}</b><span>people per visit where it worked</span></div>
        <div><b>${D.avgNot !== null ? D.avgNot.toFixed(0) : dash}</b><span>people per visit where it did not</span></div>
        <div><b>${fmtInt(D.avoid)}</b><span>sites marked to avoid</span></div>
        <div><b>${fmtInt(D.sites.length)}</b><span>different sites used</span></div>
        <div><b>${fmtInt(D.workedN)}</b><span>visits rated</span></div></div>
      <div><h4>Sites by people served</h4>${D.sites.slice(0, 7).map((s) => `<div class="db-site"><span class="db-sn">${esc(s.name)}</span><span>${chip(s.worked)}${s.avoid ? '<span class="vchip bad">Avoid</span>' : ""}</span><span class="db-sv2">${fmtInt(s.patients)}</span></div>`).join("")}</div></div>` : `<p class="db-empty">Appears once field reports are logged.</p>`;
    const notesHtml = D.notes.length ? `<div class="db-notes">${D.notes.map((r) => `<div class="db-quote"><div class="db-qh">${esc(fmtDate(r.visit_date))} \u00b7 ${esc(r.site_name || "")}</div>${r.unmet_needs ? `<p><b>Unmet need.</b> ${esc(r.unmet_needs)}</p>` : ""}${r.access_problems ? `<p><b>Access problem.</b> ${esc(r.access_problems)}</p>` : ""}</div>`).join("")}</div>` : `<p class="db-empty">No notes on unmet needs or access problems yet.</p>`;

    // ---- what we could not tell you
    const limits = [
      `People served is self-reported by the nurse in field reports (${fmtInt(D.withCount)} of ${fmtInt(D.n)} visits include a count). The van does not record who attends or their demographics.`,
      `${fmtInt(D.located.length)} of ${fmtInt(D.n)} visits are tied to a neighborhood. Equity and coverage figures use only those.`,
      "Neighborhood figures are census-tract estimates: health rates are CDC modeled estimates, race and income are ACS 2016–2020 samples with margins of error, and distances are straight-line to federally recognized sites.",
      "Race and ethnicity describe the neighborhoods visited (and, weighted by people served, an estimate of attendees). The van does not record anyone's race, and Hispanic is an ethnicity that overlaps the race groups.",
      "These numbers show where the van went and who lives there. They do not show health outcomes, and with no comparison group they cannot show that visits caused improvements.",
      ...(C.notes || []),
    ];

    el.innerHTML = `<div class="db-head"><div><h2>Program dashboard</h2></div>
        <div class="db-actions"><button type="button" class="btn ghost" id="db-copy">Copy summary</button><button type="button" class="btn ghost" id="db-print">Print</button></div></div>
      <section class="db-summary"><h3>The case in brief</h3>${summaryHtml}</section>
      <nav class="db-pills">${pillarHtml}</nav>
      <nav class="db-nav" id="db-nav">${[["db-impact", "Impact"], ["db-fairness", "Fairness"], ["db-ops", "Operations"], ["db-limits", "Limits"]].map(([id, l]) => `<a href="#${id}" data-jump="${id}">${l}</a>`).join("")}</nav>
      <div class="db-group" id="db-impact"><h2 class="db-gh">Impact</h2>
        <div class="db-pair">
          <section class="db-sec" id="db-reach"><div class="db-sh"><span>1</span><h3>Reaching people</h3></div>${reachHtml}</section>
          <section class="db-sec" id="db-growth"><div class="db-sh"><span>2</span><h3>Growth</h3></div>${growthHtml}</section>
        </div></div>
      <div class="db-group" id="db-fairness"><h2 class="db-gh">Fairness</h2>
        <div class="db-pair">
          <section class="db-sec" id="db-targeting"><div class="db-sh"><span>3</span><h3>Going where the need is</h3></div>${targetingHtml}</section>
          <section class="db-sec" id="db-coverage"><div class="db-sh"><span>4</span><h3>Covering the county</h3></div>${coverageHtml}</section>
        </div>
        <section class="db-sec" id="db-equity"><div class="db-sh"><span>5</span><h3>Equity: who lives where the van went</h3></div>${equityHtml}</section></div>
      <div class="db-group" id="db-ops"><h2 class="db-gh">Operations</h2>
        <div class="db-pair">
          <section class="db-sec" id="db-effective"><div class="db-sh"><span>6</span><h3>Effectiveness</h3></div>${effHtml}</section>
          <section class="db-sec"><div class="db-sh"><span>\u201c</span><h3>From the field</h3></div>${notesHtml}</section>
        </div></div>
      <section class="db-sec db-limits" id="db-limits"><div class="db-sh"><span>!</span><h3>What we could not tell you</h3></div><ul>${limits.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></section>`;
    $("db-print").onclick = () => window.print();
    el.querySelectorAll("[data-eq]").forEach((b) => { b.onclick = () => { S.dashEq = b.dataset.eq;
      el.querySelectorAll("[data-eq]").forEach((x) => x.classList.toggle("on", x === b));
      el.querySelectorAll("[data-pane]").forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.eq; }); }; });
    $("db-copy").onclick = async (e) => {
      const b = e.currentTarget;
      try { await navigator.clipboard.writeText(dashSummary(D).join(" ")); b.textContent = "Copied"; } catch { b.textContent = "Couldn't copy"; }
      setTimeout(() => { b.textContent = "Copy summary"; }, 1500);
    };
    el.querySelectorAll("[data-jump]").forEach((a) => { a.onclick = (e) => { e.preventDefault(); const t = document.getElementById(a.dataset.jump); if (t) t.scrollIntoView({ behavior: "smooth", block: "start" }); }; });
    el.querySelectorAll("[data-geo]").forEach((n) => { n.onclick = () => { setView("none"); selectTract(n.dataset.geo); }; });
  }

  // Race and ethnicity of the neighborhoods the van visited, from public ACS counts saved next to the page
  // (counties/<fips>.race.json, scripts/export_race.py). Used only to report the outcome, never to plan.
  async function loadVisitedAudit() {
    const fips = C.fips;
    const located = (S.reports || []).filter((r) => r.geo_id && String(r.geo_id).startsWith(fips));
    if (!located.length) { S.vAudit = null; S.vAuditState = "idle"; renderDashboard(); return; }
    try {
      if (!S.raceFor || S.raceFor.fips !== fips) {
        const r = await fetch(`counties/${encodeURIComponent(fips)}.race.json`, { cache: "no-cache" });
        if (!r.ok) throw new Error(r.status);
        S.raceFor = { fips, data: await r.json() };
      }
      if (fips !== C.fips) return;
      const race = S.raceFor.data, per = {};
      located.forEach((r) => { const t = per[r.geo_id] || (per[r.geo_id] = { geo_id: r.geo_id, visits: 0, patients: 0 }); t.visits++; t.patients += num(r.patients_seen) || 0; });
      const per_tract = Object.values(per).filter((t) => race[t.geo_id]).map((t) => { const [tot, w, b, h, a] = race[t.geo_id];
        return { ...t, total_pop: tot, white_pop: w, black_pop: b, hispanic_pop: h, asian_pop: a }; });
      if (!per_tract.length) { S.vAudit = null; S.vAuditState = "empty"; renderDashboard(); return; }
      const share = (rows, i) => { const s = rows.reduce((x, r) => x + r[i], 0), t = rows.reduce((x, r) => x + r[0], 0); return t ? 100 * s / t : null; };
      const row = (grp, rows) => ({ grp, pct_white: share(rows, 1), pct_black: share(rows, 2), pct_hispanic: share(rows, 3), pct_asian: share(rows, 4) });
      const vis = per_tract.map((t) => [t.total_pop, t.white_pop, t.black_pop, t.hispanic_pop, t.asian_pop]);
      S.vAudit = { found: true, tracts_visited: per_tract.length, visits: per_tract.reduce((x, t) => x + t.visits, 0),
        people_served: per_tract.reduce((x, t) => x + t.patients, 0), per_tract,
        comparison: [row("visited", vis), row("county", Object.values(race))] };
      S.vAuditState = "ok";
    } catch (e) {
      console.warn("Race data failed:", e);
      S.vAuditState = "unavailable";
    }
    renderDashboard();
  }

  function renderReport() {
    renderHandouts();
    renderDashboard();
    const el = $("report-body"); if (!el) return;
    const d = reportData();
    const dot = $("report-dot"); if (dot) dot.hidden = !d || document.querySelector(".layout").dataset.view === "report";
    if (!d) {
      el.innerHTML = `<div class="rp-empty"><div class="rp-empty-ic">${S.planning ? '<span class="spinner"></span>' : "☰"}</div>
        <b>${S.planning ? "Building the plan…" : "No report yet"}</b>
        <p>${S.planning ? "The planner, the equity auditor and the site scout are working. The stops appear here as they are chosen." : "Press <b>Plan the month</b> at the bottom of the map. The Saturday plan, with a parking spot and a packing list for each stop, shows up here."}</p></div>`;
      return;
    }
    const v = d.verdict === "approved" ? `<span class="rp-v ok">Equity audit approved</span>`
      : d.verdict === "rejected" ? `<span class="rp-v bad">Auditor has not approved</span>` : `<span class="rp-v">Audit pending</span>`;
    const row = (label, html) => (html ? `<div class="rp-row"><dt>${label}</dt><dd>${html}</dd></div>` : "");
    const cards = d.stops.map((s) => `
      <article class="rp-card" data-geo="${esc(s.g)}" tabindex="0">
        <div class="rp-top">${s.date
          ? `<span class="rp-n rp-date" title="${esc(s.day)}"><small>${esc(s.date.toLocaleDateString("en-US", { month: "short" }).toUpperCase())}</small>${s.date.getDate()}</span>`
          : `<span class="rp-n">${s.n}</span>`}
          <div class="rp-id"><div class="rp-eyebrow">${esc(s.day)}</div><h3>${esc(s.title)}</h3>
            <div class="rp-tract">Tract ${esc(s.g)} · ${esc(s.tract)}</div></div></div>
        <dl class="rp-rows">
          ${row("Park at", s.rec ? `${esc(s.rec.address || s.rec.name)}${s.rec.bus !== null && s.rec.bus !== undefined ? `<small>Bus stop ${esc(String(s.rec.bus))} km away</small>` : ""}` : `<span class="rp-wait">${S.planning ? "Finding a spot…" : "No parking spot found"}</span>`)}
          ${row("Backup lot", s.back ? esc(backText(s)) : "")}
          ${row("Why this lane", esc(s.why))}
          ${row("Folding-table focus", esc(s.focus))}
          ${row("Confirm before Saturday", esc(s.confirm))}
        </dl>
      </article>`).join("");
    el.innerHTML = `<div class="rp-head"><div><h2>Saturday plan</h2>
        <div class="rp-sub">${esc(d.county)} · ${d.stops.length} stop${d.stops.length === 1 ? "" : "s"} ${v}</div></div>
        <button type="button" class="btn ghost" id="rp-copy">Copy</button></div>${cards}
      <p class="rp-foot">Health rates are CDC modeled estimates. Parking comes from Google Places: confirm each site and get the owner's permission before booking.</p>`;
    $("rp-copy").onclick = async (e) => {
      const b = e.currentTarget;
      try { await navigator.clipboard.writeText(reportText(d)); b.textContent = "Copied"; } catch { b.textContent = "Couldn't copy"; }
      setTimeout(() => { b.textContent = "Copy"; }, 1500);
    };
    el.querySelectorAll(".rp-card").forEach((c) => {
      const go = () => selectTract(c.dataset.geo);
      c.onclick = go; c.onkeydown = (e) => { if (e.key === "Enter") go(); };
    });
  }

  function setConn(ok, why) {
    const c = $("conn");
    c.classList.toggle("ok", !!ok);
    c.classList.toggle("err", !ok);
    c.querySelector(".label").textContent = ok ? "Coordinator online" : "Coordinator unreachable";
    c.title = why || "Connection to the coordinator";
  }

  // ------------------------------------------------------------------ plan strip
  function planStatus(id, plan) {
    if (!plan) return null;
    const i = plan.final.indexOf(id);
    if (i >= 0) return { kind: "stop", n: i + 1 };
    const all = new Set(plan.proposals.flat());
    if (all.has(id)) return { kind: "rejected" };
    return null;
  }

  function showPlan(run) {
    S.plan = run;
    renderReport();
    const rejected = [...new Set(run.proposals.flat())].filter((g) => !run.final.includes(g));
    renderList();
    M.drawPlan();
    M.drawOutlines();
    // Fetch outlines (and official tract names) once per tract, then redraw with them. Tracts
    // already fetched are skipped, so the redraw cannot loop.
    const missing = [...run.final, ...rejected].filter((g) => outlines[g] === undefined);
    if (missing.length) Promise.all(missing.map(fetchTract)).then(() => { if (S.plan === run) showPlan(run); });
    [...run.final, ...rejected].forEach(fetchWhere);
  }

  // ------------------------------------------------------------------ tract outlines (TIGERweb)
  const outlines = {}; // geo_id -> GeoJSON Feature | null
  const pending = {};

  function fetchTract(g) {
    if (outlines[g] !== undefined) return Promise.resolve(outlines[g]);
    if (pending[g]) return pending[g];
    const q = new URLSearchParams({ where: `GEOID='${g}'`, outFields: "GEOID,NAME,INTPTLAT,INTPTLON", outSR: "4326", f: "geojson" });
    pending[g] = fetch(`${CFG.tractService}/query?${q}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((fc) => {
        const f = fc && fc.features && fc.features[0];
        outlines[g] = f || null;
        if (f && f.properties && f.properties.NAME) S.names[g] = f.properties.NAME;
        if (f) fetchWhere(g);
        return outlines[g];
      })
      .catch(() => { outlines[g] = null; return null; })
      .finally(() => { delete pending[g]; });
    return pending[g];
  }

  // Which ZIP and city is this tract in? Asked of the Census Bureau at the tract's internal point
  // (no key needed), then the labels are redrawn. A tract can cross ZIP boundaries; this is the
  // ZIP of its center, so it names the place rather than defining it.
  const whereAsked = {};
  function fetchWhere(g) {
    if (S.where[g]) return Promise.resolve();
    if (!whereAsked[g]) whereAsked[g] = lookupWhere(g).finally(() => { if (!S.where[g]) delete whereAsked[g]; });
    return whereAsked[g];
  }
  async function lookupWhere(g) {
    const c = centroidOf(g);
    if (!c) return;
    const ask = async (url, field) => {
      const q = new URLSearchParams({
        geometry: `${c.lng},${c.lat}`, geometryType: "esriGeometryPoint", inSR: "4326",
        spatialRel: "esriSpatialRelIntersects", outFields: "BASENAME,NAME", returnGeometry: "false", f: "json",
      });
      try {
        const r = await fetch(`${url}/query?${q}`);
        const d = r.ok ? await r.json() : null;
        const a = d && d.features && d.features[0] && d.features[0].attributes;
        return a ? a[field] : null;
      } catch (e) { return null; }
    };
    const [zip, city, cdp] = await Promise.all([
      ask(CFG.zipService, "BASENAME"), ask(CFG.placeService, "BASENAME"), ask(CFG.cdpService, "BASENAME"),
    ]);
    if (!zip && !city && !cdp) return;
    S.where[g] = { zip: zip || "", city: city || cdp || "" };
    if (S.plan) showPlan(S.plan);
    if (S.selected === g) renderDetail();
    renderServing();
  }

  // Every tract in the county, loaded once (about 200 KB), so the map shows the whole county with the
  // plan's stops and the tracts the auditor sent back coloured in. Also fills outlines and names.
  let countyLoad = null, countyLoadFips = null;
  function loadCounty() {
    if (countyLoad && countyLoadFips === C.fips) return countyLoad;
    countyLoadFips = C.fips;
    const q = new URLSearchParams({
      where: `STATE='${C.fips.slice(0, 2)}' AND COUNTY='${C.fips.slice(2)}'`,
      outFields: "GEOID,NAME,INTPTLAT,INTPTLON", outSR: "4326", maxAllowableOffset: "0.0003",
      geometryPrecision: "5", f: "geojson",
    });
    countyLoad = fetch(`${CFG.tractService}/query?${q}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((fc) => {
        const feats = (fc && fc.features) || [];
        feats.forEach((f) => { outlines[f.properties.GEOID] = f; S.names[f.properties.GEOID] = f.properties.NAME; });
        return feats.length ? fc : null;
      })
      .catch(() => null);
    return countyLoad;
  }

  async function tractAt(lat, lng) {
    const q = new URLSearchParams({
      geometry: `${lng},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326",
      spatialRel: "esriSpatialRelIntersects", outFields: "GEOID,NAME,INTPTLAT,INTPTLON", outSR: "4326", f: "geojson",
    });
    const r = await fetch(`${CFG.tractService}/query?${q}`);
    const fc = r.ok ? await r.json() : null;
    const f = fc && fc.features && fc.features[0];
    if (!f) return null;
    const g = f.properties.GEOID;
    outlines[g] = f;
    S.names[g] = f.properties.NAME;
    return g;
  }

  // ------------------------------------------------------------------ selection + detail panel
  async function selectTract(g, opts = {}) {
    g = String(g).padStart(11, "0");
    S.selected = g;
    renderDetail();
    renderListSelection(g);
    await fetchTract(g);
    fetchWhere(g);
    renderDetail();
    M.focusTract(g, opts);
  }

  function centroidOf(g) {
    const t = S.tracts[g];
    if (t && num(t.latitude) !== null) return { lat: num(t.latitude), lng: num(t.longitude) };
    const f = outlines[g];
    if (!f) return null;
    const ip = f.properties || {};
    if (num(ip.INTPTLAT) !== null && num(ip.INTPTLON) !== null) return { lat: num(ip.INTPTLAT), lng: num(ip.INTPTLON) };
    const pts = [];
    const walk = (c) => (typeof c[0] === "number" ? pts.push(c) : c.forEach(walk));
    walk(f.geometry.coordinates);
    if (!pts.length) return null;
    const lng = pts.reduce((a, p) => a + p[0], 0) / pts.length;
    const lat = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    return { lat, lng };
  }

  // Grouped for a reader who is not a data person: who lives here, their health, getting to care.
  const GROUPS = [
    ["Who lives here", [
      ["total_pop", "people live here", fmtInt],
      ["pct_age_65_plus", "aged 65 or older", fmtPct],
      ["pct_limited_english", "limited English", fmtPct],
      ["pct_no_internet", "homes with no internet", fmtPct],
    ]],
    ["Health (CDC modeled estimates)", [
      ["pct_uninsured", "adults 18–64 uninsured", fmtPct],
      ["pct_checkup", "had a checkup last year", fmtPct],
      ["pct_diabetes", "have diabetes", fmtPct],
      ["pct_high_bp", "have high blood pressure", fmtPct],
      ["pct_copd", "have COPD", fmtPct],
      ["pct_asthma", "have asthma", fmtPct],
    ]],
    ["Getting to care", [
      ["pct_no_vehicle", "homes with no car", fmtPct],
      ["km_to_safety_net", "to a clinic that takes uninsured patients", fmtKm],
      ["km_to_any_care", "to any federal care site", fmtKm],
      ["pct_mobility_difficulty", "trouble walking or climbing stairs", fmtPct],
    ]],
  ];
  const fmt2 = (v) => (num(v) === null ? "–" : num(v).toFixed(2));

  function renderDetail() {
    const g = S.selected;
    const panel = $("detail");
    if (!g) { panel.hidden = true; return; }
    panel.hidden = false;
    const t = S.tracts[g] || {};
    const inCounty = g.startsWith(C.fips);
    const st = planStatus(g, S.plan);
    const served = S.served.has(g);
    const badges = [];
    if (!inCounty) badges.push(`<span class="badge out">Outside ${esc(C.name)}</span>`);
    if (st && st.kind === "stop") badges.push(`<span class="badge stop">Stop ${st.n} in the plan</span>`);
    if (st && st.kind === "rejected") badges.push(`<span class="badge rejected">Dropped after the audit</span>`);
    if (served) badges.push(`<span class="badge serve">✓ You chose to serve this tract</span>`);

    const hasData = num(t.van_score) !== null;
    let metrics;
    if (hasData) {
      const total = S.all.length;
      const score = `<div class="scorecard">
          <div class="big">${fmt2(t.van_score)}</div>
          <div class="what"><b>Need for the van</b> · ranked ${S.rank[g] || "–"} of ${total} neighborhoods<br>
            <small>Need ${fmt2(t.need_score)} · Barriers to care ${fmt2(t.barrier_score)} (each 0–1, higher means more need)</small></div>
        </div>`;
      const groups = GROUPS.map(([title, items], i) => {
        const cells = items.filter(([k]) => num(t[k]) !== null).map(([k, l, f]) => {
          let v = f(t[k]);
          if (k === "pct_uninsured" && num(t.approx_uninsured_people) !== null) v += ` <small>(~${fmtInt(t.approx_uninsured_people)} people)</small>`;
          return `<div class="metric"><div class="v">${v}</div><div class="l">${esc(l)}</div></div>`;
        }).join("");
        return cells ? `<details class="grpd"${i === 0 ? " open" : ""}><summary>${esc(title)}</summary><div class="metrics">${cells}</div></details>` : "";
      }).join("");
      metrics = `${score}${groups}
        <details class="grpd"><summary>About these numbers</summary><p class="scale">Census tract scale. Health rates are CDC modeled estimates, not counts, and uninsured covers adults 18–64 only. Distances are straight-line to federally recognized sites, so the real nearest clinic may be closer. Scores rank this tract against the rest of the county.</p></details>`;
    } else {
      metrics = `<p class="empty-note">${inCounty ? "No data for this tract." : "This conversation covers " + esc(C.name) + ". Start a new conversation to pick another county."}</p>`;
    }

    const pk = S.parking[g];
    let parking = "";
    if (pk && pk.candidates && pk.candidates.length) {
      parking = `<h4>Parking candidates near the center</h4><ul class="park-list">${pk.candidates.slice(0, 5).map((c, i) => `
        <li><button type="button" data-park="${i}">
          ${i === 0 ? '<div class="top">TOP RANKED</div>' : ""}
          <b>${esc(c.name)}</b><br>${esc(c.address || "")}<br>
          ${esc(String(c.kind || "").replace(/_/g, " "))} · ${fmtKm(c.km_from_tract_center)} from center${num(c.km_to_nearest_transit_stop) !== null ? ` · bus stop ${fmtKm(c.km_to_nearest_transit_stop)}` : ""}
        </button></li>`).join("")}</ul>
        <p class="scale">Ranked by the site scout's search (kind of place, walking distance, nearest bus stop). Its pick and backup are in the Clinic Plan above. ${esc(pk.check_on_the_ground || "")} Place data: Google Maps.</p>`;
    }

    const center = centroidOf(g);
    const mapsLink = center ? `https://www.google.com/maps/search/?api=1&query=${center.lat.toFixed(5)},${center.lng.toFixed(5)}` : null;

    $("detail-body").innerHTML = `
      <h3>${esc(tractLabel(g))}</h3>
      <div class="geo">${esc(tractNo(g))} · ID ${esc(g)}</div>
      ${badges.length ? `<div class="badges">${badges.join("")}</div>` : ""}
      ${visitsFor(g)}
      ${metrics}
      ${parking}
      <div class="actions">
        ${inCounty ? `<button type="button" class="btn serve${served ? " on" : ""}" id="serve-btn">${served ? "✓ Serving this tract" : "Serve this tract"}</button>` : ""}
        ${st && st.kind === "stop" && !S.running ? `<button type="button" class="btn" data-pdf="flyers" data-n="${st.n}" title="English and Spanish, ready to print">Flyer for stop ${st.n} (PDF)</button>` : ""}
        ${st && st.kind === "stop" && !S.running && S.plan && (S.plan.flyerArt || {})[g] ? `<button type="button" class="btn" data-pdf="illustrated" data-n="${st.n}" title="With a header illustration made by a Gemini image model">Illustrated flyer (PDF)</button>` : ""}
        ${inCounty ? `<button type="button" class="btn" id="ask-btn">Ask the coordinator</button>` : ""}
        ${mapsLink ? `<a class="btn" href="${mapsLink}" target="_blank" rel="noopener">Open in Google Maps</a>` : ""}
      </div>`;

    const sb = $("serve-btn");
    if (sb) sb.onclick = () => toggleServe(g);
    wireDownloads($("detail-body"));
    const ab = $("ask-btn");
    if (ab) ab.onclick = () => send(`Tell me about tract ${g}. Why would or wouldn't the van go there?`);
    $("detail-body").querySelectorAll("[data-park]").forEach((b) => {
      b.onclick = () => M.focusParking(g, Number(b.dataset.park));
    });
  }

  function toggleServe(g) {
    if (S.served.has(g)) S.served.delete(g); else S.served.add(g);
    store.set("hvp.served", JSON.stringify([...S.served]));
    renderServing();
    renderDetail();
    if (S.plan) showPlan(S.plan);
    M.drawOutlines();
  }

  function renderServing() {
    const el = $("serving-summary");
    const n = S.served.size;
    el.hidden = !n;
    el.textContent = n === 1 ? `Serving: ${tractLabel([...S.served][0])}` : `Serving ${n} tracts`;
    el.title = [...S.served].join(", ");
    renderList();
  }

  // ------------------------------------------------------------------ all tracts: data, colours, sidebar
  // Low to high need: light blue to deep blue. Orange is kept for the plan's stops.
  function needColor(v) {
    const stops = [[0, [186, 230, 253]], [0.5, [96, 165, 250]], [1, [30, 64, 175]]];
    const x = Math.max(0, Math.min(1, num(v) === null ? 0 : num(v)));
    const i = x < 0.5 ? 0 : 1;
    const [x0, c0] = stops[i], [x1, c1] = stops[i + 1];
    const f = (x - x0) / (x1 - x0);
    return `rgb(${c0.map((c, k) => Math.round(c + (c1[k] - c) * f)).join(",")})`;
  }

  function hideSplash() {
    const s = document.getElementById("splash"); if (!s) return;
    s.classList.add("gone"); setTimeout(() => s.remove(), 500);
  }
  setTimeout(hideSplash, 10000);

  async function loadTracts() {
    const fips = C.fips;
    S.all = []; S.rank = {}; S.allState = "loading";
    renderList();
    let all = null;
    try {
      // counties/<fips>.tracts.json: every tract in the chosen county (fetch_tracts.py).
      // no-cache: revalidate, so a redeploy with new data is picked up straight away.
      const r = await fetch(`counties/${encodeURIComponent(fips)}.tracts.json`, { cache: "no-cache" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      all = (await r.json()).tracts || [];
    } catch (e) { all = null; }
    if (fips !== C.fips) return;  // the nurse picked another county meanwhile
    S.allState = all ? "ok" : "error";
    S.all = all || [];
    S.all.forEach((t) => {
      S.tracts[t.geo_id] = Object.assign({}, t, S.tracts[t.geo_id] || {});
      if (t.name) S.names[t.geo_id] = t.name;
      if (t.zip || t.city) S.where[t.geo_id] = { zip: t.zip || "", city: t.city || "" };
    });
    [...S.all].sort((a, b) => b.van_score - a.van_score).forEach((t, i) => { S.rank[t.geo_id] = i + 1; });
    renderList();
    if (S.selected) renderDetail();
    M.drawOutlines();
    M.drawVisits();
    renderDashboard();
    hideSplash();
  }

  // ------------------------------------------------------------------ past visits (field_reports)
  // Where the van has already been, from the BigQuery table the field_reporter agent writes to: one
  // row per clinic day, counts and places only. The browser cannot reach BigQuery, so this asks the
  // coordinator (which has the BigQuery tool) to run one read-only query in a throwaway session
  // and reads the rows out of the tool's reply, the same way the page already reads plan results.
  const fmtDate = (d) => {
    const x = new Date(`${String(d).slice(0, 10)}T12:00:00`);
    return isNaN(x) ? String(d || "") : x.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  };
  const fmtDay = (d) => {
    const x = new Date(`${String(d).slice(0, 10)}T12:00:00`);
    return isNaN(x) ? String(d || "") : x.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };

  function indexVisits() {
    S.visits = {};
    S.reports.forEach((r) => { if (r.geo_id) (S.visits[r.geo_id] = S.visits[r.geo_id] || []).push(r); });
  }

  async function loadReports() {
    if (!S.userId) return;
    const fips = C.fips;
    S.reportsState = "loading";
    renderVisits();
    try {
      const sres = await api(`/apps/${APP}/users/${encodeURIComponent(S.userId)}/sessions`, {
        method: "POST", body: JSON.stringify({ state: { county_fips: fips } }),
      });
      const sess = await sres.json();
      const msg = "Run this exact SQL once with execute_sql_readonly, against the field_reports table in this county's "
        + "dataset, then reply with only the word done: SELECT * FROM field_reports ORDER BY visit_date DESC, created_at DESC LIMIT 200";
      const r = await api("/run", {
        method: "POST",
        body: JSON.stringify({ appName: APP, userId: S.userId, sessionId: sess.id, newMessage: { role: "user", parts: [{ text: msg }] } }),
      });
      const events = await r.json();
      let result = null;
      for (const ev of events) {
        for (const p of (ev.content && ev.content.parts) || []) {
          const fr = p.functionResponse;
          if (fr && fr.name === "execute_sql_readonly") {
            const resp = fr.response || {};
            result = resp.structuredContent || (resp.content && resp.content[0] && JSON.parse(resp.content[0].text)) || null;
          }
        }
      }
      if (fips !== C.fips) return;
      const fields = result && result.schema ? result.schema.fields.map((f) => f.name) : [];
      const rows = ((result && result.rows) || []).map((row) => {
        const rec = {};
        fields.forEach((name, i) => { rec[name] = row.f[i].v; });
        rec.patients_seen = num(rec.patients_seen);
        rec.created_at = num(rec.created_at);
        rec.avoid_site = String(rec.avoid_site).toLowerCase() === "true";
        return rec;
      });
      rows.sort((a, b) => String(b.visit_date).localeCompare(String(a.visit_date)) || (b.created_at || 0) - (a.created_at || 0));
      S.reports = rows;
      indexVisits();
      loadVisitedAudit();
      S.reportsState = "ok";
    } catch (e) {
      if (fips !== C.fips) return;
      S.reportsState = "error";
    }
    renderVisits();
    renderList();
    if (S.selected) renderDetail();
    M.drawVisits();
  }

  const workedChip = (r) => {
    const w = String(r.worked || "").toLowerCase();
    if (!w) return "";
    const cls = w.startsWith("y") ? "ok" : w.startsWith("n") ? "bad" : "mid";
    const txt = w.startsWith("y") ? "Worked well" : w.startsWith("n") ? "Did not work" : `Worked: ${esc(r.worked)}`;
    return `<span class="vchip ${cls}">${txt}</span>`;
  };

  function visitNotes(r) {
    const rows = [["Access problems", r.access_problems], ["Where people came from", r.where_people_came_from],
      ["Unmet needs", r.unmet_needs], ["Nurse suggested instead", r.suggested_alternative]]
      .filter(([, v]) => v && String(v).trim());
    return rows.length ? `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` : "";
  }

  function renderVisits() {
    renderDashboard();
    const el = $("tl-visits");
    if (!el) return;
    $("visit-count").textContent = S.reports.length ? `(${S.reports.length})` : "";
    if (S.reportsState === "loading") { el.innerHTML = `<div class="tl-empty">Loading past visits…</div>`; return; }
    if (S.reportsState === "error") {
      el.innerHTML = `<div class="tl-empty">Couldn't load past visits. <button type="button" class="btn" id="visits-retry">Try again</button></div>`;
      $("visits-retry").onclick = loadReports;
      return;
    }
    const q = S.list.q.trim().toLowerCase();
    const rows = S.reports.filter((r) => !q || [r.site_name, r.summary, r.access_problems, r.unmet_needs, r.geo_id, r.geo_id && tractLabel(r.geo_id)]
      .join(" ").toLowerCase().includes(q));
    if (!rows.length) {
      el.innerHTML = `<div class="tl-empty">${S.reports.length ? "No past visits match."
        : "No field reports yet. After a clinic day, tell the coordinator how it went and the visit will show up here."}</div>`;
      return;
    }
    el.innerHTML = `<ul class="visit-list">${rows.map((r) => {
      const g = r.geo_id;
      const approx = /approx/i.test(r.geo_id_source || "");
      return `<li><button type="button" class="visit" ${g ? `data-geo="${g}"` : "disabled"}>
        <div class="v1"><b>${esc(fmtDate(r.visit_date))}</b><span>${workedChip(r)}${r.avoid_site ? '<span class="vchip bad">Avoid this site</span>' : ""}</span></div>
        <div class="vsite">${esc(r.site_name || "Unnamed site")}</div>
        <div class="vwhere">${g ? esc(tractLabel(g)) + (S.tracts[g] ? "" : "") : "Location unknown"}${approx ? " (approximate)" : ""}${r.patients_seen !== null ? ` · ${fmtInt(r.patients_seen)} patients seen` : ""}</div>
        ${r.summary ? `<p class="vsum">${esc(r.summary)}</p>` : ""}${visitNotes(r)}
      </button></li>`;
    }).join("")}</ul>`;
  }

  // For one tract's panel: what happened the last times the van was here.
  function visitsFor(g) {
    const v = S.visits[g];
    if (!v || !v.length) return "";
    const items = v.slice(0, 3).map((r) => `<div class="pastvisit">
        <div class="v1"><b>${esc(fmtDate(r.visit_date))}</b><span>${workedChip(r)}${r.avoid_site ? '<span class="vchip bad">Avoid this site</span>' : ""}</span></div>
        <div class="vsite">${esc(r.site_name || "")}${r.patients_seen !== null ? ` · ${fmtInt(r.patients_seen)} patients seen` : ""}</div>
        ${r.summary ? `<p class="vsum">${esc(r.summary)}</p>` : ""}${visitNotes(r)}</div>`).join("");
    return `<h4 class="grp">Past visits here (${v.length})</h4>${items}${v.length > 3 ? `<p class="scale">${v.length - 3} older visit${v.length - 3 === 1 ? "" : "s"} are under Past visits.</p>` : ""}`;
  }

  // Clicking the open item again minimizes its panel; "none" leaves just the rail and the map.
  function setView(v, toggle) {
    const lay = document.querySelector(".layout");
    if (toggle && lay.dataset.view === v) v = "none";
    lay.dataset.view = v;
    { const dot = $("report-dot"); if (dot && v === "report") dot.hidden = true; }
    if (v === "dashboard") renderDashboard();
    if (v !== "none" && document.body.classList.contains("rail-collapsed")) { document.body.classList.remove("rail-collapsed"); store.set("hvp.rail", "0"); }
    document.querySelectorAll("#rail [data-view]").forEach((b) => { const on = b.dataset.view === v; b.classList.toggle("on", on); b.setAttribute("aria-current", on ? "page" : "false"); });
    if (v === "places" || v === "visits") setTab(v);
    if (S.map || window.google) setTimeout(() => window.google && M.map && google.maps.event.trigger(M.map, "resize"), 60);
  }

  function setTab(tab) {
    S.tab = tab;
    $("tractlist").dataset.tab = tab;
    document.querySelector(".tl-title h2").textContent = tab === "visits" ? "Past visits" : "All neighborhoods";
    $("tl-search").placeholder = tab === "visits" ? "Search past visits…" : "Search by place, ZIP or tract…";
    if (tab === "visits") renderVisits(); else renderList();
  }

  function listItems() {
    const L = S.list, q = L.q.trim().toLowerCase();
    let rows = S.all.filter((t) => {
      const st = planStatus(t.geo_id, S.plan);
      if (L.filter === "plan" && !(st && st.kind === "stop")) return false;
      if (L.filter === "rejected" && !(st && st.kind === "rejected")) return false;
      if (L.filter === "served" && !S.served.has(t.geo_id)) return false;
      if (!q) return true;
      const hay = `${tractLabel(t.geo_id)} ${tractNo(t.geo_id)} ${t.zip || ""} ${t.city || ""} ${t.geo_id}`.toLowerCase();
      return q.split(/\s+/).every((w) => hay.includes(w));
    });
    if (L.sort === "place") {
      const key = (t) => `${t.city || "~"} ${t.zip || ""} ${String(t.name || "").padStart(24, "0")}`;
      rows.sort((a, b) => key(a).localeCompare(key(b), undefined, { numeric: true }));
    } else {
      rows.sort((a, b) => (num(b[L.sort]) ?? -1) - (num(a[L.sort]) ?? -1));
    }
    // Tracts the nurse has picked go to the top: the plan's stops in stop order, then the ones the
    // auditor sent back, then the ones she is serving. Within the rest, the chosen sort applies.
    if (L.pin) {
      const rank = (t) => {
        const st = planStatus(t.geo_id, S.plan);
        if (st && st.kind === "stop") return st.n;
        if (st && st.kind === "rejected") return 100;
        return S.served.has(t.geo_id) ? 200 : 1000;
      };
      rows = rows.map((t, i) => [t, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
    }
    return rows;
  }

  function renderList() {
    const ul = $("tl-rows");
    if (!ul) return;
    // The plan summary at the top of the sidebar.
    const plan = S.plan, sum = $("tl-plan");
    if (plan && plan.final.length) {
      const v = plan.verdict === "approved" ? ["approved", "Auditor approved"]
        : plan.verdict === "rejected" ? ["rejected", "Auditor sent it back"] : ["pending", "Waiting for the auditor"];
      sum.innerHTML = `Plan: <b>${plan.final.length} stop${plan.final.length === 1 ? "" : "s"}</b><span class="verdict ${v[0]}">${v[1]}</span>`;
    } else {
      sum.textContent = "No plan yet. Ask the coordinator to plan the month, or pick any neighborhood below.";
    }
    const rows = listItems();
    $("tl-count").textContent = rows.length === S.all.length ? `${rows.length} tracts` : `${rows.length} of ${S.all.length}`;
    if (!rows.length) {
      ul.innerHTML = S.all.length ? `<li class="tl-empty">No neighborhoods match.</li>`
        : S.allState === "error"
          ? `<li class="tl-empty">Couldn't load the neighborhood list. <button type="button" class="btn ghost" id="tl-retry">Try again</button></li>`
          : `<li class="tl-empty">Loading neighborhoods…</li>`;
      const retry = $("tl-retry");
      if (retry) retry.onclick = () => loadTracts();
      return;
    }
    ul.innerHTML = rows.map((t) => {
      const g = t.geo_id, st = planStatus(g, plan);
      const pin = st && st.kind === "stop" ? `<span class="pin" title="Stop ${st.n} in the plan">${st.n}</span>`
        : st && st.kind === "rejected" ? `<span class="pin rej" title="Sent back by the auditor">✕</span>`
        : S.served.has(g) ? `<span class="pin srv" title="You're serving this tract">✓</span>` : "";
      const pct = Math.round((num(t.van_score) || 0) * 100);
      return `<li><button type="button" class="tl-row${S.selected === g ? " sel" : ""}" data-geo="${g}">
        <div class="r1">${pin}<span class="nm">${esc(tractLabel(g))}</span><span class="sc" title="Need for the van, 0 to 1">${fmt2(t.van_score)}</span></div>
        <div class="r2">${esc(tractNo(g))} · ${fmtInt(t.total_pop)} people · #${S.rank[g]} of ${S.all.length}</div>
        <div class="r3">${fmtPct(t.pct_uninsured)} uninsured · ${fmtPct(t.pct_no_vehicle)} no car · ${fmtKm(t.km_to_safety_net)} to clinic</div>
        ${(S.visits[g] || []).length ? `<div class="r4${S.visits[g].some((r) => r.avoid_site) ? " warn" : ""}">Visited ${S.visits[g].length}× · last ${esc(fmtDay(S.visits[g][0].visit_date))}${S.visits[g].some((r) => r.avoid_site) ? " · ⚠ avoid a site here" : ""}</div>` : ""}
        <div class="bar"><i style="width:${pct}%;background:${needColor(t.van_score)}"></i></div>
      </button></li>`;
    }).join("");
  }

  function renderListSelection(g) {
    document.querySelectorAll(".tl-row").forEach((el) => el.classList.toggle("sel", el.dataset.geo === g));
    const el = g && document.querySelector(`.tl-row[data-geo="${g}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  }

  // ------------------------------------------------------------------ map
  const M = {
    map: null, ready: false, markers: [], parkMarkers: [], clinicMarkers: [], info: null,
    AdvancedMarker: null, clinics: [],

    // Width on the left of the map hidden under the rail and the open panel (the map runs beneath them).
    coveredLeft() {
      if (window.innerWidth <= 860) return 0;
      const cols = getComputedStyle(document.querySelector(".layout")).gridTemplateColumns.split(" ").map(parseFloat);
      return (cols[0] || 0) + (cols[1] || 0);
    },

    async init() {
      if (!CFG.mapsApiKey) {
        this.fallback(`<h3>Add a Google Maps API key</h3>
          <p>The chat works without it. To see the map, create <code>frontend/config.local.js</code> with:</p>
          <p><code>window.HVP_CONFIG_LOCAL = { mapsApiKey: "AIza…" };</code></p>
          <p>The key needs the Maps JavaScript API enabled. Restrict it to your site's address.</p>`);
        return;
      }
      try {
        await loadMapsScript(CFG.mapsApiKey);
        const { Map } = await google.maps.importLibrary("maps");
        const { AdvancedMarkerElement } = await google.maps.importLibrary("marker");
        this.AdvancedMarker = AdvancedMarkerElement;
        const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
        const opts = {
          center: C.center, zoom: CFG.county.zoom || 10, mapId: CFG.mapId || "DEMO_MAP_ID",
          streetViewControl: false, mapTypeControl: false, fullscreenControl: true, clickableIcons: false,
          gestureHandling: "greedy",
        };
        if (google.maps.ColorScheme) opts.colorScheme = dark ? google.maps.ColorScheme.DARK : google.maps.ColorScheme.LIGHT;
        this.map = new Map($("map"), opts);
        this.info = new google.maps.InfoWindow();
        this.map.data.setStyle((f) => this.styleFor(f));
        this.map.data.addListener("click", (e) => selectTract(e.feature.getProperty("GEOID")));
        this.map.data.addListener("mouseover", (e) => this.hoverTip(e, true));
        this.map.data.addListener("mousemove", (e) => this.moveTip(e));
        this.map.data.addListener("mouseout", (e) => this.hoverTip(e, false));
        this.map.addListener("click", async (e) => {
          this.info.close();
          const g = await tractAt(e.latLng.lat(), e.latLng.lng()).catch(() => null);
          if (g) selectTract(g, { keepZoom: true });
        });
        this.ready = true;
        if (!S.plan && !S.selected) this.fitCounty();
        this.drawClinics();
        this.drawVisits();
        if (S.plan) this.drawPlan();
        this.drawOutlines();
        if (S.selected) this.focusTract(S.selected, {});
      } catch (e) {
        this.fallback(`<h3>The map couldn't load</h3><p>${esc(e.message)}</p>
          <p>Check that the key in <code>config.local.js</code> has the Maps JavaScript API enabled and allows this address.</p>`);
      }
    },

    fallback(html) {
      const el = $("map-fallback");
      el.innerHTML = `<div class="card">${html}</div>`;
      el.hidden = false;
      $("legend").hidden = true;
    },

    // A new county: its clinics, and the map moved to it.
    showCounty() {
      this.clinics = C.clinics || [];
      if (!this.ready) return;
      Object.values(this.feat).forEach((f) => f && this.map.data.remove(f));
      this.feat = {};
      this.drawn = new Set();
      this.drawClinics();
      this.drawOutlines();
      this.drawVisits();
      this.fitCounty();
    },

    fitCounty() {
      const b = C.bounds;
      if (!b) { if (C.center) this.map.setCenter(C.center); return; }
      this.map.fitBounds({ south: b.s, north: b.n, west: b.w, east: b.e }, { top: 24, bottom: 24, right: 24, left: this.coveredLeft() + 24 });
    },

    marker(pos, el, title, z) {
      return new this.AdvancedMarker({ map: this.map, position: pos, content: el, title, zIndex: z, gmpClickable: true });
    },

    // A small marker on every tract the van has already visited (red if a site there was marked to avoid).
    visitMarkers: [],
    drawVisits() {
      if (!this.ready) return;
      this.visitMarkers.forEach((m) => (m.map = null));
      this.visitMarkers = [];
      if (!$("toggle-visits").checked) return;
      Object.keys(S.visits).forEach((g) => {
        const c = centroidOf(g);
        if (!c) return;
        const v = S.visits[g];
        const bad = v.some((r) => r.avoid_site);
        const el = document.createElement("div");
        el.className = `mk-visit${bad ? " bad" : ""}`;
        el.textContent = bad ? "!" : v.length > 1 ? String(v.length) : "✓";
        const m = this.marker(c, el, `${tractLabel(g)}: visited ${v.length}×, last ${fmtDay(v[0].visit_date)}`, 6);
        m.addListener("click", () => selectTract(g));
        this.visitMarkers.push(m);
      });
    },

    drawClinics() {
      if (!this.ready) return;
      this.clinicMarkers.forEach((m) => (m.map = null));
      this.clinicMarkers = [];
      const show = $("toggle-clinics").checked;
      if (!show) return;
      for (const c of this.clinics) {
        if (num(c.lat) === null) continue;
        const el = document.createElement("div");
        el.className = `mk-clinic${c.safety_net ? "" : " hosp"}`;
        const m = this.marker({ lat: c.lat, lng: c.lon }, el, c.name, 1);
        m.addListener("click", () => {
          this.info.setContent(`<div class="iw"><b>${esc(c.name)}</b><br><span class="muted">${esc(c.site_kind)}${c.safety_net ? " · takes uninsured patients" : ""}${c.hours_per_week ? ` · ${c.hours_per_week} h/week` : ""}</span></div>`);
          this.info.open({ map: this.map, anchor: m });
        });
        this.clinicMarkers.push(m);
      }
    },

    drawPlan() {
      if (!this.ready || !S.plan) return;
      this.markers.forEach((m) => (m.map = null));
      this.markers = [];
      const plan = S.plan;
      const rejected = [...new Set(plan.proposals.flat())].filter((g) => !plan.final.includes(g));
      const bounds = new google.maps.LatLngBounds();
      plan.final.forEach((g, i) => {
        const c = centroidOf(g);
        if (!c) return;
        const el = document.createElement("div");
        el.className = `mk-stop${S.selected === g ? " sel" : ""}${S.served.has(g) ? " served" : ""}`;
        el.innerHTML = `<span>${i + 1}</span>`;
        const m = this.marker(c, el, `Stop ${i + 1}: ${tractLabel(g)}`, 10);
        m.addListener("click", () => selectTract(g));
        this.markers.push(m);
        bounds.extend(c);
      });
      rejected.forEach((g) => {
        const c = centroidOf(g);
        if (!c) return;
        const el = document.createElement("div");
        el.className = "mk-rej";
        el.textContent = "✕";
        const m = this.marker(c, el, `${tractLabel(g)}: dropped after the audit`, 5);
        m.addListener("click", () => selectTract(g));
        this.markers.push(m);
        bounds.extend(c);
      });
      if (!S.selected && !bounds.isEmpty()) this.map.fitBounds(bounds, { top: 50, bottom: 50, left: this.coveredLeft() + 40, right: 40 });
    },

    // The whole county is drawn once as faint outlines; the plan's stops, the tracts the auditor sent
    // back, and the nurse's own picks are coloured in by styleFor.
    drawn: new Set(),
    feat: {},
    drawOutlines() {
      if (!this.ready) return;
      const add = (f) => {
        const g = f.properties.GEOID;
        if (this.drawn.has(g)) return;
        this.drawn.add(g);
        this.feat[g] = this.map.data.addGeoJson(f)[0];
      };
      const restyle = () => {
        [...(S.plan ? S.plan.final : []), ...S.served, S.selected].forEach((g) => g && outlines[g] && add(outlines[g]));
        this.map.data.setStyle((f) => this.styleFor(f));
      };
      loadCounty().then((fc) => { if (fc) fc.features.forEach(add); restyle(); });
      restyle();
    },

    styleFor(f) {
      const g = f.getProperty("GEOID");
      const css = getComputedStyle(document.documentElement);
      const col = (v) => css.getPropertyValue(v).trim();
      const st = planStatus(g, S.plan);
      // Every tract is shaded by need for the van (light = lower, deep blue = higher). The plan's stops,
      // the tracts the auditor sent back and the nurse's own picks are marked by their outline.
      const v = S.tracts[g] ? num(S.tracts[g].van_score) : null;
      let o = v === null
        ? { fillColor: col("--ink-2"), fillOpacity: 0.05, strokeColor: col("--ink-2"), strokeOpacity: 0.7, strokeWeight: 1, zIndex: 0 }
        : { fillColor: needColor(v), fillOpacity: 0.1 + 0.5 * v, strokeColor: col("--ink-2"), strokeOpacity: 0.35, strokeWeight: 0.7, zIndex: 0 };
      const keep = (c, w, z) => Object.assign(o, { strokeColor: c, strokeOpacity: 1, strokeWeight: w, zIndex: z });
      if (S.served.has(g)) keep(col("--serve"), 3, 2);
      if (st && st.kind === "rejected") keep(col("--rejected"), 3, 2);
      if (st && st.kind === "stop") { keep(col("--stop"), 3.5, 3); o.fillOpacity = Math.max(o.fillOpacity, 0.4); }
      if (g === S.selected) { o.strokeColor = col("--brand"); o.strokeOpacity = 1; o.strokeWeight = 4.5; o.zIndex = 4; o.fillOpacity = Math.max(o.fillOpacity, 0.3); }
      return o;
    },

    // Pointing at a row in the sidebar outlines that tract on the map.
    listHover(g, on) {
      if (!this.ready) return;
      this.map.data.revertStyle();
      const f = on && g ? this.feat[g] : null;
      if (f) this.map.data.overrideStyle(f, { strokeColor: getComputedStyle(document.documentElement).getPropertyValue("--ink").trim(), strokeOpacity: 1, strokeWeight: 4, zIndex: 5 });
    },

    // Hover a tract to read its name without clicking.
    hoverTip(e, on) {
      const tip = $("hover-tip");
      const g = e.feature.getProperty("GEOID");
      if (!on) { this.map.data.revertStyle(); tip.hidden = true; this.hovered = null; return; }
      this.hovered = g;
      this.map.data.revertStyle();
      this.map.data.overrideStyle(e.feature, { strokeWeight: 3, strokeOpacity: 1, fillOpacity: Math.max(0.18, this.styleFor(e.feature).fillOpacity) });
      const paint = () => {
        if (this.hovered !== g) return;
        const st = planStatus(g, S.plan);
        const tag = st && st.kind === "stop" ? `Stop ${st.n} in the plan` : st && st.kind === "rejected" ? "Sent back by the auditor" : "";
        const t = S.tracts[g];
        const score = t && num(t.van_score) !== null ? `<br><small>Need ${fmt2(t.van_score)} · #${S.rank[g]} of ${S.all.length}</small>` : "";
        tip.innerHTML = `<b>${esc(tractLabel(g))}</b>${S.where[g] ? `<br><small>${esc(tractNo(g))}</small>` : ""}${score}${tag ? `<br><small>${esc(tag)}</small>` : ""}`;
        tip.hidden = false;
      };
      paint();
      fetchWhere(g).then(paint);
    },
    moveTip(e) {
      const tip = $("hover-tip"), de = e.domEvent;
      if (!de || tip.hidden) return;
      const r = $("map").getBoundingClientRect();
      tip.style.left = `${de.clientX - r.left + 14}px`;
      tip.style.top = `${de.clientY - r.top + 14}px`;
    },

    focusTract(g, opts) {
      if (!this.ready) return;
      this.drawOutlines();
      this.drawPlan();
      this.drawParking(g);
      const f = outlines[g];
      if (f) {
        const b = new google.maps.LatLngBounds();
        const walk = (c) => (typeof c[0] === "number" ? b.extend({ lat: c[1], lng: c[0] }) : c.forEach(walk));
        walk(f.geometry.coordinates);
        (S.parking[g] && S.parking[g].candidates || []).slice(0, 5).forEach((c) => b.extend({ lat: c.latitude, lng: c.longitude }));
        if (!(opts && opts.keepZoom)) {
          const wide = window.innerWidth > 860;
          this.map.fitBounds(b, { top: 40, bottom: 40, left: wide ? this.coveredLeft() + 30 : 30, right: 40 });
        }
      } else {
        const c = centroidOf(g);
        if (c) { this.map.panTo(c); this.map.setZoom(14); }
      }
    },

    drawParking(g) {
      if (!this.ready) return;
      this.parkMarkers.forEach((m) => (m.map = null));
      this.parkMarkers = [];
      const pk = S.parking[g];
      if (!pk || !pk.candidates) return;
      pk.candidates.slice(0, 5).forEach((c, i) => {
        const el = document.createElement("div");
        el.className = `mk-park${i === 0 ? " top" : ""}`;
        el.textContent = "P";
        const m = this.marker({ lat: c.latitude, lng: c.longitude }, el, c.name, 20 - i);
        m.addListener("click", () => this.openParking(c, m));
        this.parkMarkers.push(m);
      });
    },

    openParking(c, m) {
      const dir = `https://www.google.com/maps/dir/?api=1&destination=${c.latitude},${c.longitude}`;
      this.info.setContent(`<div class="iw"><b>${esc(c.name)}</b><br>${esc(c.address || "")}<br>
        <span class="muted">${esc(String(c.kind || "").replace(/_/g, " "))} · ${fmtKm(c.km_from_tract_center)} from the neighborhood center${num(c.km_to_nearest_transit_stop) !== null ? ` · bus stop ${fmtKm(c.km_to_nearest_transit_stop)}` : ""}</span><br>
        <a href="${dir}" target="_blank" rel="noopener">Directions</a></div>`);
      this.info.open({ map: this.map, anchor: m });
    },

    focusParking(g, i) {
      if (!this.ready) return;
      const c = S.parking[g] && S.parking[g].candidates[i];
      const m = this.parkMarkers[i];
      if (!c || !m) return;
      this.map.panTo({ lat: c.latitude, lng: c.longitude });
      if (this.map.getZoom() < 15) this.map.setZoom(15);
      this.openParking(c, m);
    },
  };

  function loadMapsScript(key) {
    return new Promise((resolve, reject) => {
      if (window.google && window.google.maps && window.google.maps.importLibrary) return resolve();
      window.__hvpMapsReady = () => resolve();
      window.gm_authFailure = () => M.fallback(`<h3>Google rejected the Maps API key</h3>
        <p>Check that the Maps JavaScript API is enabled for the key and that its referrer restrictions allow <code>${esc(location.origin)}</code>.</p>`);
      const s = document.createElement("script");
      s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&loading=async&libraries=marker&callback=__hvpMapsReady`;
      s.async = true;
      s.onerror = () => reject(new Error("Could not load the Google Maps script."));
      document.head.appendChild(s);
    });
  }

  // ------------------------------------------------------------------ boot
  async function restore(id) {
    const s = await loadSession(id);
    S.sessionId = s.id;
    await setCounty((s.state && s.state.county_fips) || DEFAULT_FIPS);
    let turn = null;
    for (const ev of s.events || []) {
      if (ev.author === "user") {
        const text = ((ev.content && ev.content.parts) || []).map((p) => p.text || "").join("").trim();
        if (text) addUser(text);
        turn = newTurn();
        continue;
      }
      if (!turn) turn = newTurn();
      handleEvent(ev, turn, false);
    }
    const st = s.state || {};
    if (Array.isArray(st.trace)) S.trace = st.trace;
    if (typeof st.plan === "string") { S.planText = st.plan; absorbPlanText(st.plan); }
    if (typeof st.sites === "string") S.sitesText = st.sites;
    if (S.run && st.audit_verdict && st.audit_verdict !== "not audited") { S.run.verdict = st.audit_verdict; showPlan(S.run); }
    if (S.run && typeof st.sites === "string") S.run.sites = st.sites;
    if (S.run && typeof st.flyer === "string") S.run.flyer = st.flyer;
    renderList();
    refreshDownloads();
  }

  function resetChat() {
    store.del("hvp.session");
    location.reload();
  }

  // ------------------------------------------------------------------ county
  let COUNTY_LIST = [];

  async function setCounty(fips) {
    if (C.fips === fips && C.loaded) return;
    try {
      const r = await fetch(`counties/${encodeURIComponent(fips)}.json`, { cache: "no-cache" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      C = Object.assign(await r.json(), { loaded: true });
    } catch (e) {
      if (fips !== DEFAULT_FIPS) return setCounty(DEFAULT_FIPS);
      C.loaded = true;
    }
    store.set("hvp.county", C.fips);
    $("county-name").textContent = `${C.name} · mobile clinic outreach`;
    renderSuggestions();
    renderCountyPicker();
    S.reports = []; S.visits = {}; S.reportsState = "idle";
    // The list first: it doesn't need the map, so a map error must not leave it empty.
    loadTracts();
    try { M.showCounty(); } catch (e) { console.warn("Map couldn't switch county:", e); }
    loadReports();
  }

  function renderSuggestions() {
    const sug = $("suggestions");
    sug.innerHTML = "";
    for (const [q, hint] of SUGGESTIONS()) {
      const b = document.createElement("button");
      b.type = "button";
      b.innerHTML = `${esc(q)}<small>${esc(hint)}</small>`;
      b.onclick = () => send(q);
      sug.appendChild(b);
    }
  }

  function renderCountyPicker() {
    const sel = $("county-select");
    if (!COUNTY_LIST.length) { $("county-wrap").hidden = true; return; }
    $("county-wrap").hidden = false;
    sel.innerHTML = COUNTY_LIST.map((c) => `<option value="${esc(c.fips)}"${c.fips === C.fips ? " selected" : ""}>${esc(c.name)}</option>`).join("");
    sel.value = C.fips;
  }

  async function chooseCounty(fips) {
    if (S.running || fips === C.fips) return;
    // The county is fixed when the session is created; this conversation is still empty, so
    // start the session over for the new county on the first message.
    S.sessionId = null;
    store.del("hvp.session");
    S.selected = null;
    renderDetail();
    await setCounty(fips);
  }

  async function boot() {
    try { S.served = new Set(JSON.parse(store.get("hvp.served") || "[]")); } catch { S.served = new Set(); }
    renderServing();

    S.userId = store.get("hvp.user");
    if (!S.userId) {
      S.userId = `nurse-${Math.random().toString(36).slice(2, 10)}`;
      store.set("hvp.user", S.userId);
    }

    let pendingCounty = null;
    const cc = $("county-confirm");
    const closeConfirm = () => { pendingCounty = null; cc.hidden = true; $("county-select").value = C.fips; };
    const switchTo = (fips) => { store.set("hvp.county", fips); store.del("hvp.session"); location.reload(); };
    $("county-select").addEventListener("change", (e) => {
      const fips = e.target.value;
      if (S.running) { e.target.value = C.fips; return; }
      // A conversation or plan belongs to one county: switching starts fresh, so ask first.
      if (S.sessionId || S.plan) {
        pendingCounty = fips;
        const name = (COUNTY_LIST.find((c) => c.fips === fips) || {}).name || "that county";
        $("county-confirm-text").textContent = `Switch to ${name}? This clears the current ${S.plan ? "plan, report and chat" : "chat"}.`;
        cc.hidden = false;
        return;
      }
      chooseCounty(fips);
    });
    $("county-confirm-yes").onclick = () => { if (pendingCounty) switchTo(pendingCounty); };
    $("county-confirm-no").onclick = closeConfirm;


    const input = $("input");
    const grow = () => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; };
    input.addEventListener("input", grow);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composer").requestSubmit(); }
    });
    $("composer").addEventListener("submit", (e) => {
      e.preventDefault();
      const v = input.value;
      if (!v.trim() || S.running) return;
      input.value = "";
      grow();
      send(v);
    });
    $("new-chat").onclick = resetChat;
    $("detail-close").onclick = () => { S.selected = null; renderDetail(); renderListSelection(null); M.drawOutlines(); M.drawPlan(); M.drawParking(null); };
    $("tl-search").addEventListener("input", (e) => { S.list.q = e.target.value; if (S.tab === "visits") renderVisits(); else renderList(); });
    $("rail").addEventListener("click", (e) => { const b = e.target.closest("[data-view]"); if (b) { if (document.body.classList.contains("rail-collapsed")) { setRail(false); setView(b.dataset.view); } else setView(b.dataset.view, true); } });
    $("plan-btn").onclick = () => runPlan();
    const setRail = (c) => {
      document.body.classList.toggle("rail-collapsed", c);
      store.set("hvp.rail", c ? "1" : "0");
      if (c) setView("none");
      setTimeout(() => window.google && M.map && google.maps.event.trigger(M.map, "resize"), 260);
    };
    $("rail-toggle").onclick = () => setRail(!document.body.classList.contains("rail-collapsed"));
    $("rail-open").onclick = () => setRail(false);
    document.body.classList.toggle("rail-collapsed", store.get("hvp.rail") === "1");
    setView("none");
    renderReport(); paintPlanBtn();
    $("toggle-visits").onchange = () => M.drawVisits();
    $("tl-pin").onchange = (e) => { S.list.pin = e.target.checked; renderList(); };
    $("tl-sort").onchange = (e) => { S.list.sort = e.target.value; renderList(); };
    $("tl-chips").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-f]");
      if (!b) return;
      S.list.filter = b.dataset.f;
      document.querySelectorAll("#tl-chips button").forEach((x) => x.classList.toggle("on", x === b));
      renderList();
    });
    $("tl-rows").addEventListener("mouseover", (e) => { const r = e.target.closest(".tl-row"); M.listHover(r ? r.dataset.geo : null, !!r); });
    $("tl-rows").addEventListener("mouseleave", () => M.listHover(null, false));
    $("toggle-clinics").onchange = () => M.drawClinics();
    document.addEventListener("click", (e) => {
      const chip = e.target.closest("[data-geo]");
      if (chip) selectTract(chip.dataset.geo);
    });

    try {
      const r = await fetch("counties/index.json");
      if (r.ok) COUNTY_LIST = await r.json();
    } catch { /* single-county fallback */ }

    // The session is created on the first message, with the county chosen by then.
    const saved = store.get("hvp.session");
    let restored = false;
    if (saved) {
      try { await restore(saved); restored = true; setConn(true); } catch (e) {
        if (e.status === 404) { store.del("hvp.session"); S.sessionId = null; }
      }
    }
    if (!restored) {
      // Show the county right away; check the coordinator in the background.
      api("/list-apps").then(() => setConn(true), (e) => setConn(false, e.message));
      await setCounty(store.get("hvp.county") || DEFAULT_FIPS);
    }
    M.init();
  }

  boot();
})();
