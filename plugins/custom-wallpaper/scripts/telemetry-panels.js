/**
 * telemetry-panels.js
 * v4.1 默认页真实活跃轨迹 + 原生优先的上下文缓存压缩。
 *
 * 主数据源：LanguageServerService 的 GeneratorMetadata（TTFT、流式时长、
 * Token/缓存、上下文 tokenBreakdown）与 TrajectorySteps（轮/步、工具耗时）。
 * 回退/任务源：sidecar /api/telemetry/session（transcript.jsonl + task.md）。
 */
(function () {
  const VERSION = "5.9.0";
  if (window.__agTelemetryPanelsInstalled && window.__agTelemetry?.version === VERSION) return;
  if (window.__agTelemetryPanelsInstalled && typeof window.__agTelemetryDispose === "function") {
    try { window.__agTelemetryDispose(); } catch (error) {}
  }
  window.__agTelemetryPanelsInstalled = true;
  const STYLE_ID = "ag-telemetry-style";
  const BAR_ID = "ag-telemetry-bar";
  const TASK_ID = "ag-task-bar";
  const GOAL_ID = "ag-quick-goal";
  const CLOCK_ID = "ag-ambient-clock";
  const POP_ID = "ag-telemetry-popover";
  const TOAST_ID = "ag-telemetry-toast";
  const TRAJ_ID = "ag-trajectories-panel";
  const CHART_MODE_KEY = "ag-traj-chart-mode";
  const HEATMAP_WEEKS = 30;
  const HEATMAP_DAYS = HEATMAP_WEEKS * 7;
  const EMPTY_TASKS = { exists: false, doing: 0, todo: 0, done: 0, total: 0, items: [] };
  const CONTEXT_COLORS = { system: "#94A3B8", tools: "#A78BFA", messages: "#38BDF8" };
  const SAFE_CACHE_KEY_RE = /^ag-(?:tele|traj|trajectory|cache|starlight-cache)|^ag-prism:.*cache/i;

  function loadSavedChartMode() {
    try {
      const saved = window.localStorage?.getItem(CHART_MODE_KEY);
      if (saved === "curve" || saved === "grid") return saved;
    } catch (error) {}
    return "grid";
  }

  function saveChartMode(mode) {
    if (mode !== "grid" && mode !== "curve") return;
    try { window.localStorage?.setItem(CHART_MODE_KEY, mode); } catch (error) {}
  }

  const initialChartMode = loadSavedChartMode();

  const state = {
    cascadeId: "",
    session: null,
    popoverPanel: "",
    popoverAnchor: null,
    popoverPinned: false,
    popoverHover: false,
    showTimer: 0,
    hideTimer: 0,
    taskExpanded: false,
    timer: 0,
    clockTimer: 0,
    lastPath: location.pathname,
    lastSignature: "",
    compacting: false,
    compactFeedback: null,
    trajRange: "30d",
    trajChartMode: initialChartMode,
    trajView: initialChartMode,
    trajLoading: false,
    trajLoaded: false,
    trajLastFetch: 0,
    trajError: "",
    trajData: null,
    trajRenderSig: "",
    trajShouldWave: false,
    curvePoints: [],
    curvePlotBox: null,
    homeStageParent: null,
    homeEnteredOnce: false,
    homeEnterTimer: 0,
    counterRaf: 0,
    refreshWaveTimer: 0,
    hasDisplayedMetrics: false,
    displayedMetrics: { totalTokens: 0, totalTrajectories: 0, totalMessages: 0 },
    liveTrajectories: null,
    ac: null,
  };
  const sessions = new Map();

  const cfg = () => window.__AG_CONFIG || {};
  const isEn = () => String(cfg().language || "zh-CN").toLowerCase() === "en";
  const text = (zh, en) => (isEn() ? en : zh);
  const sidecarBase = () => "http://127.0.0.1:" + (window.__AG_SIDECAR_PORT || 39290);

  function fmtBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b < 1024) return Math.round(b) + " B";
    if (b < 1024 * 1024) return (b / 1024).toFixed(1).replace(/\.0$/, "") + " KB";
    return (b / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, "") + " MB";
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const ms = Math.max(500, Number(timeoutMs) || 4000);
    if (typeof AbortController !== "function") return fetch(url, options);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await fetch(url, Object.assign({}, options || {}, { signal: controller.signal }));
    } finally {
      clearTimeout(timer);
    }
  }

  function currentId() {
    const match = String(location.pathname || "").match(/\/c\/([0-9a-f-]{8,})/i);
    return match ? match[1] : "";
  }

  function int(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
  }

  function fmtInt(value) {
    return int(value).toLocaleString("en-US");
  }

  const esc = (value) => String(value == null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  function compact(value) {
    const number = int(value);
    if (number >= 1e9) return (number / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    if (number >= 1e6) return (number / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (number >= 1e3) return (number / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
    return String(number);
  }

  function parseSeconds(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : 0;
    if (typeof value !== "string") return 0;
    const match = value.trim().match(/^(-?[\d.]+)\s*s$/i);
    if (match) return Number(match[1]) || 0;
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  function duration(ms) {
    const total = Math.max(0, Math.round(Number(ms) || 0));
    if (!total) return "—";
    if (total < 1000) return "<1" + text("秒", "s");
    const seconds = Math.round(total / 1000);
    if (seconds < 60) return seconds + text("秒", "s");
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    if (minutes < 60) return minutes + text("分", "m") + (isEn() ? " " : "") + String(rest).padStart(2, "0") + text("秒", "s");
    const hours = Math.floor(minutes / 60);
    return hours + text("小时", "h") + String(minutes % 60).padStart(2, "0") + text("分", "m");
  }

  function shortDuration(ms) {
    const seconds = Math.max(0, Number(ms) || 0) / 1000;
    if (!seconds) return "—";
    if (seconds < 60) return (seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)) + "s";
    return duration(ms);
  }

  function parseContext(ctx, chatModel) {
    if (!ctx) return null;
    const groups = Array.isArray(ctx.tokenBreakdown?.groups) ? ctx.tokenBreakdown.groups : [];
    let system = 0;
    let tools = 0;
    let messages = 0;
    groups.forEach((group) => {
      const count = int(group.numTokens);
      const name = String(group.name || "").toLowerCase();
      const type = String(group.type || "").toUpperCase();
      if (type.includes("SYSTEM_PROMPT") || name.includes("system prompt")) system += count;
      else if (type.includes("TOOLS") || name === "tools") tools += count;
      else if (type.includes("CHAT_MESSAGES") || name.includes("chat messages")) messages += count;
      else messages += count;
    });
    let used = int(ctx.estimatedTokensUsed) || system + tools + messages;
    if (!groups.length && chatModel) {
      const fallbackSystem = Math.round(String(chatModel.systemPrompt || "").length / 4);
      const fallbackTools = Math.round(JSON.stringify(chatModel.tools || []).length / 4);
      if (!used) used = fallbackSystem + fallbackTools;
      system = fallbackSystem;
      tools = fallbackTools;
      messages = Math.max(0, used - system - tools);
    }
    const max = int(ctx.maxContextTokens) || 256000;
    return {
      used,
      max,
      percent: max ? Math.min(100, (used / max) * 100) : 0,
      system,
      tools,
      messages,
    };
  }

  function ratesFor(model) {
    const name = String(model || "").toLowerCase();
    if (name.includes("claude")) return { input: 3, cache: 0.3, output: 15 };
    if (name.includes("gpt") || name.includes("openai")) return { input: 2.5, cache: 1.25, output: 10 };
    return { input: 1.25, cache: 0.31, output: 10 };
  }

  function costFor(tokens, model) {
    const rates = ratesFor(model);
    const saved = (tokens.cacheRead / 1e6) * Math.max(0, rates.input - rates.cache);
    const total = (tokens.input * rates.input + tokens.cacheRead * rates.cache + tokens.output * rates.output) / 1e6;
    return { estimated: true, cacheSaved: saved, total, currency: "USD" };
  }

  function newSession(id) {
    return {
      id,
      metaOffset: 0,
      stepOffset: 0,
      metaLoaded: false,
      stepsLoaded: false,
      loading: false,
      pending: false,
      lastFetch: 0,
      sidecar: null,
      tasks: null,
      previewTasks: null,
      metaError: "",
      stepError: "",
      stats: {
        turns: 0,
        steps: 0,
        input: 0,
        cacheRead: 0,
        output: 0,
        ttftSum: 0,
        ttftCount: 0,
        modelMs: 0,
        toolMs: 0,
        generators: 0,
        context: null,
        model: "",
      },
    };
  }

  function ensureSession(id) {
    if (!id) return null;
    if (!sessions.has(id)) sessions.set(id, newSession(id));
    return sessions.get(id);
  }

  function buildView(session) {
    if (!session) return null;
    const stats = session.stats;
    const side = session.sidecar && session.sidecar.ok ? session.sidecar : null;
    const metaReady = session.metaLoaded;
    const tokens = metaReady
      ? { input: stats.input, cacheRead: stats.cacheRead, output: stats.output, total: stats.input + stats.cacheRead + stats.output }
      : side?.tokens
        ? { input: int(side.tokens.input), cacheRead: int(side.tokens.cacheRead), output: int(side.tokens.output), total: int(side.tokens.total) }
        : { input: 0, cacheRead: 0, output: 0, total: 0 };
    const cached = tokens.cacheRead + tokens.input;
    const cacheHit = cached ? (tokens.cacheRead / cached) * 100 : (side?.tokens?.cacheHitRate || 0);
    const steps = session.stepsLoaded ? stats.steps : (int(side?.steps) || 0);
    const turns = stats.turns || (int(side?.turns) || 0);
    const modelMs = stats.modelMs;
    const toolMs = session.stepsLoaded ? stats.toolMs : 0;
    const ttft = stats.ttftCount ? stats.ttftSum / stats.ttftCount : 0;
    const tps = modelMs > 0 ? tokens.output / (modelMs / 1000) : 0;
    let context = stats.context;
    if (!context && side?.context) {
      const used = int(side.context.used);
      const max = int(side.context.max) || 256000;
      context = { used, max, percent: max ? (used / max) * 100 : 0, system: 0, tools: 0, messages: used };
    }
    const tasks = session.previewTasks || session.tasks || side?.tasks || EMPTY_TASKS;
    const cost = side?.cost && side.cost.cacheSaved != null ? side.cost : costFor(tokens, stats.model);
    const running = isRunning();
    const generating = running && !metaReady && tokens.total === 0;
    return {
      session,
      ready: metaReady || session.stepsLoaded || !!side,
      generating,
      running,
      tokens,
      cacheHit,
      steps,
      turns,
      modelMs,
      toolMs,
      ttft,
      tps,
      context,
      tasks,
      cost,
      model: stats.model || "",
      updating: session.loading,
    };
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${BAR_ID}{display:flex;align-items:center;justify-content:center;gap:14px;width:100%;height:24px;margin-top:3px;
        color:#8ea1b8;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;font-size:11px;line-height:1;
        font-variant-numeric:tabular-nums;white-space:nowrap;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}
      #${BAR_ID}::-webkit-scrollbar{display:none}
      #${BAR_ID}.is-hidden{display:none!important}
      #${BAR_ID} .ag-tele-pill{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 7px;border:1px solid transparent;border-radius:999px;
        background:transparent;color:#92a5bb;font:inherit;cursor:pointer;white-space:nowrap;transition:background-color .14s,border-color .14s,color .14s}
      #${BAR_ID} .ag-tele-pill:hover,#${BAR_ID} .ag-tele-pill.is-active{background:rgba(246,216,147,.095);border-color:rgba(246,216,147,.20);color:#f2e7c9}
      #${BAR_ID} .ag-tele-pill.is-live svg{animation:ag-tele-breathe 1.8s ease-in-out infinite}
      #${BAR_ID} .ag-tele-pill.is-live span{color:#b9c8da}
      #${BAR_ID} .ag-tele-pill svg{width:13px;height:13px;flex:0 0 13px;opacity:.82}
      #${BAR_ID} .ag-tele-pill strong{color:#dbe7f4;font-weight:600}
      #${BAR_ID} .ag-tele-unit{color:#7f93ab}
      #${BAR_ID} .ag-tele-ring{flex:0 0 14px}
      #${BAR_ID} .ag-tele-dot{width:3px;height:3px;border-radius:50%;background:rgba(255,255,255,.18)}
      #${TASK_ID}{position:relative;width:100%;display:flex;flex-direction:column;margin-bottom:5px;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
      #${TASK_ID}.is-hidden{display:none!important}
      #${TASK_ID} .ag-task-summary{display:flex;align-items:center;gap:7px;width:100%;height:27px;padding:0 10px;border:1px solid rgba(246,216,147,.14);border-radius:9px;
        background:linear-gradient(90deg,rgba(246,216,147,.07),rgba(196,181,253,.045));color:#b9c8da;font:500 11px/1 inherit;cursor:pointer;text-align:left}
      #${TASK_ID} .ag-task-summary:hover{border-color:rgba(246,216,147,.3);background:linear-gradient(90deg,rgba(246,216,147,.11),rgba(196,181,253,.07));color:#f0e7d4}
      #${TASK_ID} .ag-task-ico{color:#f6d893;font-size:12px}
      #${TASK_ID} .ag-task-summary strong{color:#f6d893;font-weight:600}
      #${TASK_ID} .ag-task-expand{margin-left:auto;color:#7f93ab;transition:transform .16s}
      #${TASK_ID}.is-open .ag-task-expand{transform:rotate(180deg)}
      #${TASK_ID} .ag-task-list{position:absolute;left:0;right:0;bottom:calc(100% + 6px);z-index:80;display:none;max-height:190px;overflow-y:auto;padding:7px;
        border:1px solid rgba(196,181,253,.18);border-radius:11px;background:rgba(15,17,32,.95);backdrop-filter:blur(12px) saturate(135%);-webkit-backdrop-filter:blur(12px) saturate(135%);
        box-shadow:0 18px 44px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.05);scrollbar-width:thin}
      #${TASK_ID}.is-open .ag-task-list{display:block}
      #${TASK_ID} .ag-task-item{display:flex;align-items:flex-start;gap:7px;padding:5px 6px;border-radius:6px;color:#b8c7d9;font-size:10.5px;line-height:1.4}
      #${TASK_ID} .ag-task-item:hover{background:rgba(255,255,255,.04)}
      #${TASK_ID} .ag-task-item[data-state="doing"]{color:#f6e7c3;background:rgba(246,216,147,.06)}
      #${TASK_ID} .ag-task-item[data-state="done"]{color:#71839a}
      #${TASK_ID} .ag-task-item[data-state="done"] .ag-task-mark{color:#86e0c0}
      #${TASK_ID} .ag-task-item[data-state="doing"] .ag-task-mark{color:#f6d893}
      #${TASK_ID} .ag-task-mark{flex:0 0 11px;text-align:center;line-height:1.35}
      #${GOAL_ID}{display:inline-flex;align-items:center;gap:5px;align-self:flex-start;height:22px;margin:0 0 5px;padding:0 9px;border:1px solid rgba(196,181,253,.2);border-radius:999px;
        background:rgba(196,181,253,.07);color:#cbbdf3;font:500 10.5px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;cursor:pointer}
      #${GOAL_ID}:hover{background:rgba(246,216,147,.1);border-color:rgba(246,216,147,.28);color:#f6e7c3}
      #${GOAL_ID}.is-hidden{display:none!important}
      #${CLOCK_ID}{position:fixed;z-index:0;pointer-events:none;user-select:none;text-align:center;color:rgba(241,245,255,.105);
        font-family:Georgia,"Times New Roman",serif;line-height:1;mix-blend-mode:screen;text-shadow:0 0 28px rgba(196,181,253,.12)}
      #${CLOCK_ID} .ag-clock-time{font-size:clamp(76px,10vw,142px);font-weight:300;letter-spacing:-.045em;font-variant-numeric:tabular-nums}
      #${CLOCK_ID} .ag-clock-date{margin-top:9px;font-size:17px;letter-spacing:.18em;opacity:.72}
      #${POP_ID}{position:fixed;z-index:9600;width:292px;max-width:calc(100vw - 24px);padding:12px 13px 10px;border:1px solid rgba(196,181,253,.19);border-radius:14px;
        background:radial-gradient(120% 80% at 100% 0%,rgba(139,92,246,.12),transparent 58%),rgba(15,17,32,.93);
        backdrop-filter:blur(14px) saturate(140%);-webkit-backdrop-filter:blur(14px) saturate(140%);box-shadow:0 20px 50px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.06);
        color:#dce6f2;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;font-size:11px;line-height:1.4}
      #${POP_ID}.is-hidden{display:none!important}
      #${POP_ID} .ag-pop-head{display:flex;align-items:flex-start;gap:8px;padding-bottom:8px;border-bottom:1px solid rgba(255,255,255,.07)}
      #${POP_ID} .ag-pop-title{flex:1;min-width:0;display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:#f3f1ea}
      #${POP_ID} .ag-pop-title svg{width:14px;height:14px;color:#f6d893;flex:0 0 14px}
      #${POP_ID} .ag-pop-sub{font-size:10px;color:#8295ac;margin-top:2px}
      #${POP_ID} .ag-pop-copy{width:23px;height:23px;display:grid;place-items:center;border:1px solid rgba(255,255,255,.08);border-radius:6px;background:transparent;color:#8fa2b8;cursor:pointer}
      #${POP_ID} .ag-pop-copy:hover{color:#f6e7c3;border-color:rgba(246,216,147,.25);background:rgba(246,216,147,.07)}
      #${POP_ID} .ag-pop-copy svg{width:12px;height:12px}
      #${POP_ID} .ag-pop-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px solid rgba(255,255,255,.035)}
      #${POP_ID} .ag-pop-row:last-of-type{border-bottom:0}
      #${POP_ID} .ag-pop-row span{color:#9bacc0}
      #${POP_ID} .ag-pop-row strong{color:#f1f5fb;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
      #${POP_ID} .ag-pop-total{font-size:12px;color:#f6e7c3;font-variant-numeric:tabular-nums}
      #${POP_ID} .ag-pop-hero{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;padding:9px 0 7px}
      #${POP_ID} .ag-pop-hero strong{font-size:24px;font-weight:600;color:#f3e8cb;line-height:1;font-variant-numeric:tabular-nums}
      #${POP_ID} .ag-pop-hero span{font-size:10.5px;color:#8598af}
      #${POP_ID} .ag-ctx-track{display:flex;height:6px;border-radius:999px;overflow:hidden;background:rgba(255,255,255,.07);margin:8px 0 7px}
      #${POP_ID} .ag-ctx-seg{height:100%;min-width:0}
      #${POP_ID} .ag-legend{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 0;color:#9bacc0}
      #${POP_ID} .ag-legend .ag-legend-name{display:flex;align-items:center;gap:6px}
      #${POP_ID} .ag-legend i{width:7px;height:7px;border-radius:2px;display:inline-block}
      #${POP_ID} .ag-legend strong{color:#e8eef7;font-weight:500;font-variant-numeric:tabular-nums}
      #${POP_ID} .ag-pop-cost{margin-top:7px;padding-top:7px;border-top:1px solid rgba(255,255,255,.06);color:#b9a880;font-size:9.5px}
      #${POP_ID} .ag-pop-cost strong{color:#f6d893;font-weight:600}
      #${POP_ID} .ag-pop-empty{padding:10px 0 4px;color:#7d90a7}
      #${POP_ID} .ag-compact-cache{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:9px;padding-top:9px;border-top:1px solid rgba(196,181,253,.14)}
      #${POP_ID} .ag-compact-button{display:inline-flex;align-items:center;gap:5px;min-height:27px;padding:3px 9px;border:1px solid rgba(167,139,250,.34);border-radius:8px;background:rgba(124,58,237,.14);color:#ddd6fe;font:500 10.5px/1.3 inherit;cursor:pointer}
      #${POP_ID} .ag-compact-button:hover:not(:disabled){background:rgba(139,92,246,.26);border-color:rgba(196,181,253,.64)}
      #${POP_ID} .ag-compact-button:disabled{opacity:.62;cursor:wait}
      #${POP_ID} .ag-compact-feedback{flex:1;min-width:0;color:#9ca9c2;font-size:9.5px;line-height:1.4}
      #${POP_ID} .ag-compact-feedback[data-kind="success"]{color:#a7f3d0}
      #${POP_ID} .ag-compact-feedback[data-kind="error"]{color:#fda4af}
      .ag-home-stage-active{display:flex!important;flex-direction:column!important;min-height:100%!important;height:100%!important;padding-bottom:24px!important;box-sizing:border-box!important}
      .ag-home-stage-active>:first-child:not(#${TRAJ_ID}):not(#antigravity\\.agentSidePanelInputBox):not(.surface-composer){margin-top:auto!important}
      .ag-home-stage-active>:first-child:not(#${TRAJ_ID}):not(#antigravity\\.agentSidePanelInputBox):not(.surface-composer),
      .ag-home-stage-active>:first-child:not(#${TRAJ_ID}):not(#antigravity\\.agentSidePanelInputBox):not(.surface-composer) :is(h1,h2,p,span){
        background:linear-gradient(180deg,#FFFFFF 15%,#E9D5FF 100%)!important;-webkit-background-clip:text!important;background-clip:text!important;-webkit-text-fill-color:transparent!important;
        filter:drop-shadow(0 2px 12px rgba(8,6,24,.72))!important;letter-spacing:.02em!important}
      .ag-home-stage-active>:first-child:not(#${TRAJ_ID}):not(#antigravity\\.agentSidePanelInputBox):not(.surface-composer) :is(h1,h2){font-size:clamp(21px,2.2vw,23px)!important;line-height:1.35!important}
      .ag-home-stage-active>#${TRAJ_ID}{margin:18px auto auto!important}
      .ag-home-stage-active>#${TRAJ_ID}:first-child{margin:auto!important}
      .ag-home-stage-active>#antigravity\\.agentSidePanelInputBox,.ag-home-stage-active>.surface-composer{margin-top:20px!important;margin-bottom:0!important;flex-shrink:0!important}
      @keyframes ag-home-enter-hero{from{opacity:0;transform:translate3d(0,8px,0)}to{opacity:1;transform:translate3d(0,0,0)}}
      @keyframes ag-home-enter-rise{from{opacity:0;transform:translate3d(0,10px,0)}to{opacity:1;transform:translate3d(0,0,0)}}
      .ag-home-stage-active.ag-home-entering>:first-child:not(#${TRAJ_ID}):not(#antigravity\\.agentSidePanelInputBox):not(.surface-composer){animation:ag-home-enter-hero 280ms cubic-bezier(.22,1,.36,1) both}
      .ag-home-stage-active.ag-home-entering>#${TRAJ_ID}{animation:ag-home-enter-rise 300ms cubic-bezier(.22,1,.36,1) 60ms both}
      .ag-home-stage-active.ag-home-entering>#antigravity\\.agentSidePanelInputBox,.ag-home-stage-active.ag-home-entering>.surface-composer{animation:ag-home-enter-rise 300ms cubic-bezier(.22,1,.36,1) 110ms both}
      #${TRAJ_ID}{position:relative;width:min(580px,calc(100vw - 48px));box-sizing:border-box;margin:18px auto auto;padding:14px 15px 13px;border:1px solid rgba(167,139,250,.22);border-radius:16px;
        background:radial-gradient(120% 110% at 8% 0%,rgba(124,58,237,.14),transparent 62%),rgba(14,12,30,.82);backdrop-filter:blur(12px) saturate(140%);-webkit-backdrop-filter:blur(12px) saturate(140%);
        box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 18px 40px rgba(3,2,14,.34);color:#e2e8f6;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
      #${TRAJ_ID} .ag-traj-head{display:flex;align-items:center;gap:6px;margin-bottom:11px}
      #${TRAJ_ID} .ag-traj-title{font-size:13px;font-weight:600;letter-spacing:.02em;color:#f3efff;display:flex;align-items:center;gap:5px;white-space:nowrap}
      #${TRAJ_ID} .ag-traj-title-star{color:#a78bfa;font-size:12.5px}
      #${TRAJ_ID} .ag-traj-mode,#${TRAJ_ID} .ag-traj-range{position:relative;display:flex;gap:2px;padding:2px;border:1px solid rgba(167,139,250,.18);border-radius:8px;background:rgba(9,8,22,.48)}
      #${TRAJ_ID} .ag-traj-mode{margin-left:auto}
      #${TRAJ_ID} .ag-traj-mode-indicator,#${TRAJ_ID} .ag-traj-range-indicator{position:absolute;top:2px;bottom:2px;left:0;z-index:0;border-radius:6px;background:rgba(139,92,246,.30);box-shadow:inset 0 1px 0 rgba(233,213,255,.16);
        pointer-events:none;transition:transform 220ms cubic-bezier(.22,1,.36,1),width 220ms cubic-bezier(.22,1,.36,1),opacity 140ms ease;opacity:0}
      #${TRAJ_ID} .ag-traj-mode-indicator.is-ready,#${TRAJ_ID} .ag-traj-range-indicator.is-ready{opacity:1}
      #${TRAJ_ID} button{font:inherit;cursor:pointer}
      #${TRAJ_ID} .ag-traj-mode button,#${TRAJ_ID} .ag-traj-range button{position:relative;z-index:1;border:0;border-radius:6px;background:transparent;color:#C4BFE0;padding:3px 8px;font-size:10px;white-space:nowrap;transition:color .16s ease}
      #${TRAJ_ID} .ag-traj-mode button:hover,#${TRAJ_ID} .ag-traj-range button:hover{color:#F3E8FF}
      #${TRAJ_ID} .ag-traj-mode button[aria-pressed="true"],#${TRAJ_ID} .ag-traj-range button[aria-pressed="true"]{color:#F5F3FF;font-weight:500}
      #${TRAJ_ID} .ag-traj-icon-btn{display:grid;place-items:center;width:24px;height:24px;padding:0;border:1px solid rgba(167,139,250,.18);border-radius:8px;background:rgba(255,255,255,.03);color:#c4bfe0;transition:background-color .14s,border-color .14s,color .14s}
      #${TRAJ_ID} .ag-traj-icon-btn:hover,#${TRAJ_ID} .ag-traj-icon-btn[aria-pressed="true"]{background:rgba(139,92,246,.20);border-color:rgba(167,139,250,.42);color:#f3e8ff}
      #${TRAJ_ID} .ag-traj-icon-btn svg{width:12.5px;height:12.5px}
      @keyframes ag-traj-view-fade{from{opacity:.32}to{opacity:1}}
      #${TRAJ_ID} .ag-traj-stage-fade{animation:ag-traj-view-fade 200ms ease-out both}
      #${TRAJ_ID} .ag-traj-heatmap-wrap{position:relative}
      #${TRAJ_ID} .ag-traj-heatmap-tray{position:relative;padding:9px 11px;border-radius:12px;background:rgba(6,5,16,.50);border:1px solid rgba(196,181,253,.09);box-shadow:inset 0 2px 8px rgba(0,0,0,.34)}
      #${TRAJ_ID} .ag-hm-months{display:grid;grid-template-columns:repeat(30,minmax(0,12px));gap:3.5px;justify-content:center;margin:0 0 5px 19px;height:11px;align-items:end;font-size:9px;line-height:1;color:#777296;user-select:none;pointer-events:none}
      #${TRAJ_ID} .ag-hm-month-label{white-space:nowrap;overflow:visible;letter-spacing:.01em}
      #${TRAJ_ID} .ag-hm-body{display:flex;align-items:stretch;justify-content:center;gap:5px}
      #${TRAJ_ID} .ag-hm-weekdays{display:grid;grid-template-rows:repeat(7,12px);gap:3.5px;width:14px;flex:0 0 14px;font-size:9px;line-height:1;color:#777296;align-items:center;justify-items:end;user-select:none;pointer-events:none}
      #${TRAJ_ID} .ag-traj-heatmap{display:grid;grid-template-columns:repeat(30,minmax(0,12px));grid-template-rows:repeat(7,12px);grid-auto-flow:column;gap:3.5px;width:100%;max-width:462px;justify-content:center}
      #${TRAJ_ID} .ag-hm-cell{width:100%;max-width:12px;height:100%;max-height:12px;border-radius:2.5px;box-sizing:border-box;border:none;box-shadow:none;background:rgba(167,139,250,.06);transition:transform .12s ease,box-shadow .12s ease,opacity .16s ease;position:relative}
      #${TRAJ_ID} .ag-hm-cell[data-level="0"]{background:rgba(167,139,250,.06);box-shadow:none}
      #${TRAJ_ID} .ag-hm-cell[data-level="1"]{background:rgba(109,40,217,.34);box-shadow:none}
      #${TRAJ_ID} .ag-hm-cell[data-level="2"]{background:rgba(124,58,237,.56);box-shadow:none}
      #${TRAJ_ID} .ag-hm-cell[data-level="3"]{background:rgba(155,112,248,.78);box-shadow:none}
      #${TRAJ_ID} .ag-hm-cell[data-level="4"]{background:#D8C7FF;box-shadow:0 0 5px rgba(167,139,250,.30)}
      #${TRAJ_ID} .ag-hm-cell[data-today="true"]{outline:1px solid rgba(246,216,147,.75);outline-offset:-1px}
      #${TRAJ_ID} .ag-hm-cell[data-future="true"]{opacity:.22;pointer-events:none}
      #${TRAJ_ID} .ag-hm-cell:not([data-future="true"]):hover{transform:scale(1.12);box-shadow:0 0 0 1px rgba(233,213,255,.68);z-index:3}
      @keyframes ag-hm-col-pulse{0%{opacity:.52}50%{opacity:1}100%{opacity:1}}
      #${TRAJ_ID} .ag-traj-heatmap.is-refreshing .ag-hm-cell:not([data-future="true"]){animation:ag-hm-col-pulse 220ms ease-out calc(var(--col,0) * 4ms) both}
      #${TRAJ_ID} .ag-traj-curve-box{position:relative;width:100%;height:121px}
      #${TRAJ_ID} .ag-traj-curve-svg{display:block;width:100%;height:121px;overflow:visible;cursor:crosshair}
      #${TRAJ_ID} .ag-curve-grid-line{stroke:rgba(196,181,253,.08);stroke-width:1;stroke-dasharray:2 3}
      #${TRAJ_ID} .ag-curve-axis-text{fill:#7C779C;font-size:9px;font-variant-numeric:tabular-nums;user-select:none;pointer-events:none}
      @keyframes ag-curve-draw{from{stroke-dashoffset:1}to{stroke-dashoffset:0}}
      #${TRAJ_ID} .ag-curve-line{fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:1;stroke-dashoffset:0;animation:ag-curve-draw 320ms cubic-bezier(.22,1,.36,1) both;filter:drop-shadow(0 0 4px rgba(167,139,250,.32))}
      #${TRAJ_ID} .ag-curve-area{pointer-events:none}
      #${TRAJ_ID} .ag-curve-peak-halo{fill:rgba(246,216,147,.22);pointer-events:none}
      #${TRAJ_ID} .ag-curve-peak{fill:#F6D893;stroke:rgba(15,12,32,.9);stroke-width:1;pointer-events:none}
      #${TRAJ_ID} .ag-curve-guide{stroke:rgba(196,181,253,.42);stroke-width:1;stroke-dasharray:2.5 2.5;opacity:0;pointer-events:none;transition:opacity 100ms ease}
      #${TRAJ_ID} .ag-curve-hover-ring{fill:rgba(167,139,250,.22);stroke:rgba(233,213,255,.78);stroke-width:1;opacity:0;pointer-events:none;transition:opacity 100ms ease}
      #${TRAJ_ID} .ag-curve-hover-dot{fill:#F5F3FF;opacity:0;pointer-events:none;transition:opacity 100ms ease}
      #${TRAJ_ID} .ag-traj-curve-svg.is-hovering .ag-curve-guide,
      #${TRAJ_ID} .ag-traj-curve-svg.is-hovering .ag-curve-hover-ring,
      #${TRAJ_ID} .ag-traj-curve-svg.is-hovering .ag-curve-hover-dot{opacity:1}
      #${TRAJ_ID} .ag-hm-tip{position:absolute;left:0;top:0;z-index:12;padding:5px 9px;border:1px solid rgba(196,181,253,.28);border-radius:8px;background:rgba(11,9,24,.94);
        backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);color:#eee8ff;font-size:10px;line-height:1.3;white-space:nowrap;pointer-events:none;opacity:0;transform:translate(-50%,-100%);transition:opacity .12s ease;
        box-shadow:0 8px 22px rgba(3,2,14,.52);font-variant-numeric:tabular-nums}
      #${TRAJ_ID} .ag-hm-tip.is-visible{opacity:1}
      #${TRAJ_ID} .ag-traj-summary{margin-top:11px;padding-top:9px;border-top:1px solid rgba(167,139,250,.14);display:flex;flex-direction:column;gap:7px}
      #${TRAJ_ID} .ag-traj-hero-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;min-height:20px}
      #${TRAJ_ID} .ag-traj-hero-metric{display:flex;align-items:baseline;gap:7px}
      #${TRAJ_ID} .ag-traj-hero-metric strong{font-size:19px;font-weight:650;color:#ede9fe;line-height:1;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
      #${TRAJ_ID} .ag-traj-hero-metric span{font-size:10.5px;color:#a59fc4}
      #${TRAJ_ID} .ag-traj-legend{display:inline-flex;align-items:center;gap:3.5px;font-size:9.5px;color:#9b95ba;margin-left:auto}
      #${TRAJ_ID} .ag-traj-legend i{display:inline-block;width:9px;height:9px;border-radius:2.5px;box-sizing:border-box}
      #${TRAJ_ID} .ag-traj-legend i[data-level="0"]{background:rgba(167,139,250,.06)}
      #${TRAJ_ID} .ag-traj-legend i[data-level="1"]{background:rgba(109,40,217,.34)}
      #${TRAJ_ID} .ag-traj-legend i[data-level="2"]{background:rgba(124,58,237,.56)}
      #${TRAJ_ID} .ag-traj-legend i[data-level="3"]{background:rgba(155,112,248,.78)}
      #${TRAJ_ID} .ag-traj-legend i[data-level="4"]{background:#D8C7FF;box-shadow:0 0 5px rgba(167,139,250,.30)}
      @keyframes ag-traj-meta-fade{from{opacity:.55;transform:translate3d(0,2px,0)}to{opacity:1;transform:translate3d(0,0,0)}}
      #${TRAJ_ID} .ag-traj-meta-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;font-size:10.5px;color:#a8a2c8;font-variant-numeric:tabular-nums}
      #${TRAJ_ID} .ag-traj-meta-row.is-updating{animation:ag-traj-meta-fade 180ms ease-out both}
      #${TRAJ_ID} .ag-traj-meta-item{display:inline-flex;align-items:center;gap:4px;white-space:nowrap;max-width:230px;overflow:hidden;text-overflow:ellipsis}
      #${TRAJ_ID} .ag-traj-meta-item b{color:#e3ddf9;font-weight:500;overflow:hidden;text-overflow:ellipsis}
      #${TRAJ_ID} .ag-traj-list{display:flex;flex-direction:column;gap:5px;max-height:210px;overflow:auto;scrollbar-width:thin}
      #${TRAJ_ID} .ag-traj-row{display:grid;grid-template-columns:8px minmax(0,1fr) auto;gap:9px;align-items:center;width:100%;padding:7px 9px;border:1px solid transparent;border-radius:9px;background:rgba(255,255,255,.025);color:#cbd5e1;text-align:left}
      #${TRAJ_ID} .ag-traj-row:hover{border-color:rgba(167,139,250,.32);background:rgba(139,92,246,.10)}
      #${TRAJ_ID} .ag-traj-dot{width:6px;height:6px;border-radius:50%;background:#7c8ba3}
      #${TRAJ_ID} .ag-traj-dot[data-status="active"]{background:#a78bfa;box-shadow:0 0 8px #8b5cf6}
      #${TRAJ_ID} .ag-traj-dot[data-status="error"]{background:#fb7185}
      #${TRAJ_ID} .ag-traj-dot[data-status="completed"]{background:#6ee7b7}
      #${TRAJ_ID} .ag-traj-name{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:#ebe6fc}
      #${TRAJ_ID} .ag-traj-detail{display:block;margin-top:2px;color:#938eb2;font-size:9.5px}
      #${TRAJ_ID} .ag-traj-time{color:#938eb2;font-size:9.5px;white-space:nowrap}
      #${TRAJ_ID} .ag-traj-empty{padding:14px 4px 6px;color:#a59fc4;font-size:11px;line-height:1.6}
      @media(max-width:600px){#${TRAJ_ID}{padding:12px}#${TRAJ_ID} .ag-traj-heatmap{gap:3px}#${TRAJ_ID} .ag-traj-hero-metric strong{font-size:17px}}
      @media(prefers-reduced-motion:reduce){#${TRAJ_ID} *,.ag-home-stage-active.ag-home-entering>*{transition:none!important;animation:none!important}}
      #${TOAST_ID}{position:fixed;left:50%;bottom:34px;transform:translate(-50%,8px);z-index:10003;padding:7px 12px;border:1px solid rgba(196,181,253,.2);border-radius:999px;
        background:rgba(12,14,26,.95);color:#e9eef8;font:500 11px/1.4 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;opacity:0;pointer-events:none;transition:opacity .16s,transform .16s}
      #${TOAST_ID}.is-visible{opacity:1;transform:translate(-50%,0)}
      @keyframes ag-tele-breathe{0%,100%{opacity:.42;transform:scale(.94)}50%{opacity:.95;transform:scale(1.06)}}
      @media (prefers-reduced-motion:reduce){#${BAR_ID} .ag-tele-pill,#${TOAST_ID}{transition:none!important}#${BAR_ID} .ag-tele-pill.is-live svg{animation:none!important}}
    `;
    document.head.appendChild(style);
  }

  function grpcFrame(payload) {
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const frame = new Uint8Array(5 + body.length);
    new DataView(frame.buffer).setUint32(1, body.length, false);
    frame.set(body, 5);
    return frame;
  }

  function parseGrpc(buffer) {
    let offset = 0;
    let last = null;
    while (offset + 5 <= buffer.length) {
      const length = ((buffer[offset + 1] << 24) | (buffer[offset + 2] << 16) | (buffer[offset + 3] << 8) | buffer[offset + 4]) >>> 0;
      const start = offset + 5;
      const end = start + length;
      offset = end;
      if (!length || end > buffer.length) break;
      try { last = JSON.parse(new TextDecoder().decode(buffer.subarray(start, end))); } catch (error) {}
    }
    return last;
  }

  async function grpcCall(method, payload) {
    const token = window.__APP_CONFIG__?.csrfToken;
    if (!token) throw new Error("missing csrf token");
    const response = await fetch("/exa.language_server_pb.LanguageServerService/" + method, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/grpc-web+json",
        "x-grpc-web": "1",
        "x-codeium-csrf-token": token,
        "x-user-agent": "CONNECT_ES_USER_AGENT",
      },
      body: grpcFrame(payload),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const parsed = parseGrpc(new Uint8Array(await response.arrayBuffer()));
    if (!parsed) throw new Error("empty gRPC payload");
    return parsed;
  }

  async function fetchTrajectories(force) {
    if (state.trajLoading) return;
    if (!force && state.trajLoaded && Date.now() - state.trajLastFetch < 20000) return;
    const wasLoaded = state.trajLoaded;
    state.trajLoading = true;
    state.trajError = "";
    renderTrajectories();
    try {
      const token = window.__AG_STARLIGHT_TOKEN__;
      const query = "?range=" + encodeURIComponent(state.trajRange) + "&limit=6" + (force ? "&force=1" : "");
      const response = await fetchWithTimeout(sidecarBase() + "/api/telemetry/trajectories" + query, {
        cache: "no-store",
        headers: token ? { "X-Starlight-Token": token } : undefined,
      }, 5500);
      if (!response.ok) throw new Error("HTTP " + response.status);
      const data = await response.json();
      if (!data || data.ok !== true) throw new Error(data?.error || "invalid trajectory response");
      state.trajData = data;
      state.trajLoaded = true;
      state.trajLastFetch = Date.now();
      if (force || !wasLoaded) state.trajShouldWave = true;
    } catch (error) {
      state.trajError = error?.message || String(error);
      state.trajData = null;
      state.trajLoaded = true;
    } finally {
      state.trajLoading = false;
      renderTrajectories();
    }
  }

  async function tryNativeContextCompaction() {
    const cascadeId = currentId();
    if (!cascadeId) return { attempted: false, ok: false };
    try {
      const payload = await grpcCall("CompactCascade", { cascadeId });
      if (payload && (payload.error || payload.code === "FAILED_PRECONDITION")) {
        return { attempted: true, ok: false, error: String(payload.error || payload.code) };
      }
      return { attempted: true, ok: true, payload };
    } catch (error) {
      return { attempted: true, ok: false, error: error?.message || String(error) };
    }
  }

  function clearBrowserTelemetryCache() {
    let entries = 0;
    try {
      const storage = window.localStorage;
      if (!storage) return entries;
      const keys = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && SAFE_CACHE_KEY_RE.test(key)) keys.push(key);
      }
      keys.forEach((key) => { try { storage.removeItem(key); entries += 1; } catch (error) {} });
    } catch (error) {}
    return entries;
  }

  async function compactCache() {
    if (state.compacting) return null;
    state.compacting = true;
    state.compactFeedback = { kind: "pending", message: text("正在压缩上下文…", "Compacting context…") };
    renderPopover(buildView(state.session));
    let result;
    try {
      const native = await tryNativeContextCompaction();
      if (native.ok) {
        result = { ok: true, mode: "native", message: text("已请求 Antigravity 原生上下文压缩", "Antigravity native context compaction requested") };
      } else {
        state.compactFeedback = { kind: "pending", message: text("原生压缩不可用，正在清理本地缓存…", "Native compaction unavailable; clearing local caches…") };
        renderPopover(buildView(state.session));
        const token = window.__AG_STARLIGHT_TOKEN__;
        const response = await fetchWithTimeout(sidecarBase() + "/api/telemetry/compact", {
          method: "POST",
          cache: "no-store",
          headers: Object.assign({ "Content-Type": "application/json" }, token ? { "X-Starlight-Token": token } : {}),
          body: "{}",
        }, 8000);
        if (!response.ok) throw new Error("HTTP " + response.status);
        const data = await response.json();
        if (!data?.ok) throw new Error(data?.error || "cache compaction failed");
        const browserEntries = clearBrowserTelemetryCache();
        const freed = int(data.cleared?.bytesFreed);
        result = {
          ok: true,
          mode: "local",
          data,
          message: text("已清理本地遥测与轨迹缓存，释放约 ", "Local telemetry caches cleared; approximately ") + fmtBytes(freed) + (browserEntries ? text("，浏览器缓存 ", ", plus ") + browserEntries + text(" 项", " browser entries") : "") + text("；未压缩模型上下文", ". Model context was not compacted"),
        };
      }
      state.compactFeedback = { kind: "success", message: result.message };
      state.trajLoaded = false;
      state.session && (state.session.metaLoaded = false);
      toast(result.message);
      return result;
    } catch (error) {
      result = { ok: false, error: error?.message || String(error) };
      state.compactFeedback = { kind: "error", message: text("缓存压缩失败：", "Cache compaction failed: ") + result.error };
      toast(state.compactFeedback.message);
      return result;
    } finally {
      state.compacting = false;
      const view = buildView(state.session);
      if (state.popoverPanel === "context" && view) renderPopover(view);
      if (state.session) sync(true);
    }
  }

  async function fetchMetadata(session) {
    const payload = await grpcCall("GetCascadeTrajectoryGeneratorMetadata", {
      cascadeId: session.id,
      generatorMetadataOffset: session.metaOffset,
    });
    const list = Array.isArray(payload.generatorMetadata) ? payload.generatorMetadata : [];
    const stats = session.stats;
    list.forEach((item) => {
      const chatModel = item.chatModel || {};
      const usage = chatModel.usage || {};
      stats.input += int(usage.inputTokens);
      stats.cacheRead += int(usage.cacheReadTokens);
      stats.output += int(usage.outputTokens);
      const ttft = parseSeconds(chatModel.timeToFirstToken);
      if (ttft > 0) {
        stats.ttftSum += ttft;
        stats.ttftCount += 1;
      }
      stats.modelMs += parseSeconds(chatModel.streamingDuration) * 1000;
      stats.generators += 1;
      if (chatModel.modelDisplayName) stats.model = chatModel.modelDisplayName;
      const context = chatModel.chatStartMetadata?.contextWindowMetadata;
      if (context) stats.context = parseContext(context, chatModel);
    });
    session.metaOffset += list.length;
    session.metaLoaded = true;
    session.metaError = "";
    return list.length;
  }

  async function fetchSteps(session) {
    const payload = await grpcCall("GetCascadeTrajectorySteps", {
      cascadeId: session.id,
      stepOffset: session.stepOffset,
    });
    const list = Array.isArray(payload.steps) ? payload.steps : [];
    list.forEach((step) => {
      if (step.type === "CORTEX_STEP_TYPE_USER_INPUT" || step.userInput) session.stats.turns += 1;
      const metadata = step.metadata || {};
      if (metadata.toolCall) {
        const started = Date.parse(metadata.startedAt || "");
        const completed = Date.parse(metadata.completedAt || "");
        if (Number.isFinite(started) && Number.isFinite(completed) && completed >= started) {
          session.stats.toolMs += completed - started;
        }
      }
    });
    session.stepOffset += list.length;
    session.stats.steps = session.stepOffset;
    session.stepsLoaded = true;
    session.stepError = "";
    return list.length;
  }

  async function fetchSidecar(session) {
    const token = window.__AG_STARLIGHT_TOKEN__;
    const response = await fetch(sidecarBase() + "/api/telemetry/session?id=" + encodeURIComponent(session.id), {
      cache: "no-store",
      headers: token ? { "X-Starlight-Token": token } : undefined,
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const data = await response.json();
    if (data && data.ok) {
      session.sidecar = data;
      if (data.tasks) session.tasks = data.tasks;
    } else if (data && data.tasks) {
      session.tasks = data.tasks;
    }
  }

  async function sync(force) {
    const id = state.cascadeId;
    const session = state.session;
    if (!id || !session) return;
    if (session.loading) {
      session.pending = true;
      return;
    }
    session.loading = true;
    session.lastFetch = Date.now();
    const side = fetchSidecar(session).catch(() => {});
    const meta = fetchMetadata(session).catch((error) => { session.metaError = error.message || String(error); });
    const steps = fetchSteps(session).catch((error) => { session.stepError = error.message || String(error); });
    await Promise.allSettled([side, meta]);
    if (state.cascadeId === id) renderAll();
    await steps;
    session.loading = false;
    if (state.cascadeId === id) renderAll();
    if (session.pending) {
      session.pending = false;
      setTimeout(() => { if (state.cascadeId === id) sync(true); }, 160);
    }
  }

  function composer() {
    return document.getElementById("antigravity.agentSidePanelInputBox") || document.querySelector(".surface-composer");
  }

  function ensureBar() {
    const input = composer();
    const parent = input?.parentElement;
    if (!input || !parent) return null;
    let bar = document.getElementById(BAR_ID);
    if (!bar) {
      bar = document.createElement("div");
      bar.id = BAR_ID;
      bar.setAttribute("role", "status");
      bar.setAttribute("aria-label", text("会话遥测", "Conversation telemetry"));
    }
    if (bar.parentElement !== parent || bar.previousElementSibling !== input) {
      parent.insertBefore(bar, input.nextSibling);
    }
    return bar;
  }

  function ensureTaskBar() {
    const input = composer();
    const parent = input?.parentElement;
    if (!input || !parent) return null;
    let bar = document.getElementById(TASK_ID);
    if (!bar) {
      bar = document.createElement("div");
      bar.id = TASK_ID;
      bar.className = "is-hidden";
    }
    if (bar.parentElement !== parent) {
      const goal = document.getElementById(GOAL_ID);
      parent.insertBefore(bar, goal && goal.parentElement === parent ? goal : input);
    }
    return bar;
  }

  function ensureGoal() {
    const input = composer();
    const parent = input?.parentElement;
    if (!input || !parent) return null;
    let goal = document.getElementById(GOAL_ID);
    if (!goal) {
      goal = document.createElement("button");
      goal.id = GOAL_ID;
      goal.type = "button";
      goal.className = "is-hidden";
      goal.textContent = "◎ " + text("启动目标", "Start goal");
      goal.title = text("向输入框写入 /goal", "Insert /goal into the composer");
      goal.addEventListener("click", (event) => {
        event.preventDefault();
        insertGoal();
      });
    }
    if (goal.parentElement !== parent || goal.nextElementSibling !== input) {
      parent.insertBefore(goal, input);
    }
    return goal;
  }
  function ensureClock() {
    let clock = document.getElementById(CLOCK_ID);
    if (!clock) {
      clock = document.createElement("div");
      clock.id = CLOCK_ID;
      clock.innerHTML = `<div class="ag-clock-time"></div><div class="ag-clock-date"></div>`;
      document.body.appendChild(clock);
    }
    return clock;
  }

  function removeNode(id) {
    document.getElementById(id)?.remove();
  }

  function hidePanel(force) {
    if (state.compacting) return;
    if (state.popoverPinned && !force) return;
    state.popoverPanel = "";
    state.popoverAnchor = null;
    state.popoverPinned = false;
    state.popoverHover = false;
    removeNode(POP_ID);
    document.querySelectorAll(`#${BAR_ID} .ag-tele-pill`).forEach((pill) => pill.classList.remove("is-active"));
  }

  function toast(message) {
    ensureStyle();
    let node = document.getElementById(TOAST_ID);
    if (!node) {
      node = document.createElement("div");
      node.id = TOAST_ID;
      document.body.appendChild(node);
    }
    node.textContent = message;
    node.classList.add("is-visible");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => node.classList.remove("is-visible"), 1700);
  }

  function insertGoal() {
    const editor = document.querySelector('[contenteditable="true"]');
    if (!editor) {
      toast(text("未找到输入框", "Composer not found"));
      return;
    }
    editor.focus();
    const selection = window.getSelection();
    if (selection && selection.rangeCount === 0) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.addRange(range);
    }
    let inserted = false;
    try { inserted = document.execCommand("insertText", false, "/goal "); } catch (error) {}
    if (!inserted) {
      editor.textContent = String(editor.textContent || "") + "/goal ";
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "/goal " }));
    }
    toast(text("已写入 /goal", "Inserted /goal"));
  }

  function ringSvg(percent) {
    const value = Math.max(0, Math.min(100, Number(percent) || 0));
    const color = value > 80 ? "#fb7185" : value > 60 ? "#f6d893" : "#22e3ff";
    const radius = 6.4;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference * (1 - value / 100);
    return `<svg class="ag-tele-ring" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="${radius}" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="2"/><circle cx="8" cy="8" r="${radius}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`;
  }

  const ICONS = {
    stats: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V9"/><path d="M10 19V5"/><path d="M16 19v-6"/><path d="M22 19H2"/></svg>`,
    tokens: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v5c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 11v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5"/></svg>`,
    copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg>`,
  };

  function renderBar(view) {
    if (!view) return;
    const bar = ensureBar();
    if (!bar) return;
    if (cfg().telemetryBar === false) {
      bar.classList.add("is-hidden");
      hidePanel(true);
      return;
    }
    bar.classList.remove("is-hidden");
    const tps = view.tps ? Math.round(view.tps) : 0;
    const hit = Math.round(view.cacheHit);
    const ctx = view.context ? Math.round(view.context.percent) : 0;
    const turnUnit = isEn() ? (view.turns === 1 ? "turn" : "turns") : "轮";
    const stepUnit = isEn() ? (view.steps === 1 ? "step" : "steps") : "步";
    const statsText = view.generating
      ? `${view.turns} ${turnUnit} ${view.steps} ${stepUnit} · ${text("生成中…", "generating…")}`
      : `${view.turns} ${turnUnit} ${view.steps} ${stepUnit} · <strong>${tps || "—"}</strong> tok/s`;
    const tokenText = view.generating ? text("等待模型响应…", "waiting for model…") : `${compact(view.tokens.total)} tok · ${text("缓存命中", "cache hit")} ${hit}%`;
    const contextText = view.generating && !view.context ? "—" : `${ctx}%`;
    bar.innerHTML = `<button type="button" class="ag-tele-pill${view.generating ? " is-live" : ""}" data-tele-panel="stats" title="${text("会话统计", "Session stats")}">${ICONS.stats}<span>${statsText}</span></button>` +
      `<span class="ag-tele-dot"></span>` +
      `<button type="button" class="ag-tele-pill${view.generating ? " is-live" : ""}" data-tele-panel="tokens" title="${text("Token 用量", "Token usage")}">${ICONS.tokens}<span>${tokenText}</span></button>` +
      `<span class="ag-tele-dot"></span>` +
      `<button type="button" class="ag-tele-pill${view.generating && !view.context ? " is-live" : ""}" data-tele-panel="context" title="${text("上下文已用", "Context used")}">${ringSvg(ctx)}<span>${contextText}</span></button>`;
    bindBar(bar);
    if (state.popoverPanel) {
      const activePill = bar.querySelector(`[data-tele-panel="${state.popoverPanel}"]`);
      if (activePill) state.popoverAnchor = activePill;
      renderPopover(view);
    }
  }

  function bindBar(bar) {
    bar.onpointerover = (event) => {
      const pill = event.target.closest("[data-tele-panel]");
      if (!pill) return;
      clearTimeout(state.showTimer);
      clearTimeout(state.hideTimer);
      const panel = pill.getAttribute("data-tele-panel");
      state.showTimer = setTimeout(() => {
        if (!state.popoverPinned) showPanel(panel, pill, false);
      }, 120);
    };
    bar.onpointerout = (event) => {
      const pill = event.target.closest("[data-tele-panel]");
      if (!pill) return;
      if (event.relatedTarget && pill.contains(event.relatedTarget)) return;
      clearTimeout(state.showTimer);
      if (!state.popoverPinned) {
        clearTimeout(state.hideTimer);
        state.hideTimer = setTimeout(() => hidePanel(), 180);
      }
    };
    bar.onclick = (event) => {
      const pill = event.target.closest("[data-tele-panel]");
      if (!pill) return;
      event.preventDefault();
      event.stopPropagation();
      clearTimeout(state.showTimer);
      clearTimeout(state.hideTimer);
      const panel = pill.getAttribute("data-tele-panel");
      if (state.popoverPinned && state.popoverPanel === panel) {
        hidePanel(true);
      } else {
        showPanel(panel, pill, true);
      }
    };
  }

  function showPanel(panel, anchor, pinned) {
    ensureStyle();
    const view = buildView(state.session);
    if (!view) return;
    state.popoverPanel = panel;
    state.popoverAnchor = anchor;
    state.popoverPinned = !!pinned;
    let pop = document.getElementById(POP_ID);
    if (!pop) {
      pop = document.createElement("div");
      pop.id = POP_ID;
      document.body.appendChild(pop);
    }
    pop.classList.remove("is-hidden");
    pop.onpointerenter = () => {
      state.popoverHover = true;
      clearTimeout(state.hideTimer);
    };
    pop.onpointerleave = () => {
      state.popoverHover = false;
      if (!state.popoverPinned) {
        clearTimeout(state.hideTimer);
        state.hideTimer = setTimeout(() => hidePanel(), 180);
      }
    };
    renderPopover(view);
    document.querySelectorAll(`#${BAR_ID} .ag-tele-pill`).forEach((pill) => pill.classList.toggle("is-active", pill.getAttribute("data-tele-panel") === panel));
  }

  function renderPopover(view) {
    if (!view || !state.popoverPanel) return;
    let pop = document.getElementById(POP_ID);
    if (!pop) return;
    const panel = state.popoverPanel;
    const content = panel === "tokens" ? tokensPanel(view) : panel === "context" ? contextPanel(view) : statsPanel(view);
    pop.innerHTML = content;
    pop.querySelector("[data-tele-copy]")?.addEventListener("click", () => copyPanel(panel, view));
    pop.querySelector("[data-ag-compact-cache]")?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      compactCache();
    });
    positionPopover();
  }

  function panelHead(title, icon, sub) {
    return `<div class="ag-pop-head"><div class="ag-pop-title">${icon || ""}<div>${esc(title)}${sub ? `<div class="ag-pop-sub">${esc(sub)}</div>` : ""}</div></div><button type="button" class="ag-pop-copy" data-tele-copy title="${text("复制摘要", "Copy summary")}">${ICONS.copy}</button></div>`;
  }

  function row(label, value) {
    return `<div class="ag-pop-row"><span>${esc(label)}</span><strong>${value}</strong></div>`;
  }

  function statsPanel(view) {
    const tps = view.tps ? Math.round(view.tps) : 0;
    if (view.generating) {
      return panelHead(text("会话统计", "Session stats"), ICONS.stats, view.model || "") + `<div class="ag-pop-empty">${text("模型正在生成，完成后自动刷新…", "The model is generating; stats will refresh when done…")}</div>`;
    }
    return panelHead(text("会话统计", "Session stats"), ICONS.stats, view.model || "") +
      `<div style="padding-top:3px">` +
      row(text("模型用时", "Model time"), duration(view.modelMs)) +
      row(text("工具调用用时", "Tool time"), duration(view.toolMs)) +
      row(text("首 token 平均 (TTFT)", "Avg TTFT"), view.ttft ? shortDuration(view.ttft * 1000) : "—") +
      row(text("输出速度 (TPS)", "Output speed (TPS)"), (tps || "—") + " tok/s") +
      `</div>`;
  }

  function tokensPanel(view) {
    if (view.generating) {
      return panelHead(text("Token 用量", "Token usage"), ICONS.tokens, "") + `<div class="ag-pop-empty">${text("等待模型响应，Token 将在完成后累加…", "Waiting for the model; tokens will be summed when the response completes…")}</div>`;
    }
    const tokens = view.tokens;
    const cost = view.cost;
    const showCost = cfg().telemetryShowCost !== false && cost && cost.cacheSaved > 0;
    return panelHead(text("Token 用量", "Token usage"), ICONS.tokens, "") +
      `<div class="ag-pop-hero"><strong>${fmtInt(tokens.total)}</strong><span>tok</span></div>` +
      row(text("缓存命中", "Cache hit"), (view.cacheHit ? view.cacheHit.toFixed(1) : "0") + "%") +
      row(text("未缓存输入", "Uncached input"), fmtInt(tokens.input) + " tok") +
      row(text("缓存读取", "Cache read"), fmtInt(tokens.cacheRead) + " tok") +
      row(text("输出", "Output"), fmtInt(tokens.output) + " tok") +
      (showCost ? `<div class="ag-pop-cost">${text("缓存已省", "Cache saved")} <strong>~$${cost.cacheSaved.toFixed(2)}</strong> · ${text("估算", "estimated")}</div>` : "");
  }

  function compactCacheControls() {
    const feedback = state.compactFeedback;
    return `<div class="ag-compact-cache"><button type="button" class="ag-compact-button" data-ag-compact-cache ${state.compacting ? "disabled" : ""}>${state.compacting ? text("处理中…", "Working…") : text("压缩缓存", "Compact cache")}</button><span class="ag-compact-feedback" role="status" data-kind="${esc(feedback?.kind || "")}">${esc(feedback?.message || text("优先原生压缩；不可用时仅清理本地缓存", "Native compaction first; local cache cleanup as fallback"))}</span></div>`;
  }

  function contextPanel(view) {
    const ctx = view.context;
    if (!ctx) {
      const message = view.generating
        ? text("模型正在生成，完成后显示上下文构成…", "Context breakdown will appear when generation completes…")
        : text("上下文数据尚未就绪", "Context data is not ready yet");
      return panelHead(text("上下文已用", "Context used"), "", "") + `<div class="ag-pop-empty">${message}</div>` + compactCacheControls();
    }
    const system = int(ctx.system);
    const tools = int(ctx.tools);
    const messages = int(ctx.messages);
    const total = Math.max(1, system + tools + messages);
    const percent = ctx.percent.toFixed(1).replace(/\.0$/, "");
    const segment = (count, color) => count > 0 ? `<span class="ag-ctx-seg" style="width:${(count / total) * 100}%;background:${color}"></span>` : "";
    return panelHead(text("上下文已用", "Context used"), "", "") +
      `<div class="ag-pop-hero"><strong>${percent}%</strong><span>${fmtInt(ctx.used)} / ${compact(ctx.max)}</span></div>` +
      `<div class="ag-ctx-track">${segment(system, CONTEXT_COLORS.system)}${segment(tools, CONTEXT_COLORS.tools)}${segment(messages, CONTEXT_COLORS.messages)}</div>` +
      `<div class="ag-legend"><span class="ag-legend-name"><i style="background:${CONTEXT_COLORS.system}"></i>${text("系统提示词", "System prompt")}</span><strong>${fmtInt(system)}</strong></div>` +
      `<div class="ag-legend"><span class="ag-legend-name"><i style="background:${CONTEXT_COLORS.tools}"></i>${text("工具定义", "Tool definitions")}</span><strong>${fmtInt(tools)}</strong></div>` +
      `<div class="ag-legend"><span class="ag-legend-name"><i style="background:${CONTEXT_COLORS.messages}"></i>${text("对话消息", "Chat messages")}</span><strong>${fmtInt(messages)}</strong></div>` +
      compactCacheControls();
  }

  function positionPopover() {
    const pop = document.getElementById(POP_ID);
    const anchor = state.popoverAnchor;
    if (!pop || !anchor || !anchor.isConnected) {
      if (pop) hidePanel(true);
      return;
    }
    pop.style.left = "0px";
    pop.style.top = "0px";
    const rect = anchor.getBoundingClientRect();
    const width = pop.offsetWidth || 292;
    const height = pop.offsetHeight || 220;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left + rect.width / 2 - width / 2));
    const top = Math.max(8, rect.top - height - 9);
    pop.style.left = left + "px";
    pop.style.top = top + "px";
  }

  async function copyPanel(panel, view) {
    let textValue = "";
    if (panel === "stats") {
      textValue = [text("会话统计", "Session stats"), text("模型用时", "Model time") + ": " + duration(view.modelMs), text("工具调用用时", "Tool time") + ": " + duration(view.toolMs), text("首 token 平均 (TTFT)", "Avg TTFT") + ": " + (view.ttft ? shortDuration(view.ttft * 1000) : "—"), text("输出速度 (TPS)", "TPS") + ": " + (view.tps ? Math.round(view.tps) : "—") + " tok/s"].join("\n");
    } else if (panel === "tokens") {
      textValue = [text("Token 用量", "Token usage"), "Total: " + fmtInt(view.tokens.total), text("缓存命中", "Cache hit") + ": " + view.cacheHit.toFixed(1) + "%", text("未缓存输入", "Uncached input") + ": " + fmtInt(view.tokens.input), text("缓存读取", "Cache read") + ": " + fmtInt(view.tokens.cacheRead), text("输出", "Output") + ": " + fmtInt(view.tokens.output)].join("\n");
    } else if (panel === "context" && view.context) {
      textValue = [text("上下文已用", "Context used") + ": " + view.context.percent.toFixed(1) + "%", text("已用", "Used") + ": " + fmtInt(view.context.used) + " / " + fmtInt(view.context.max), text("系统提示词", "System") + ": " + fmtInt(view.context.system), text("工具定义", "Tools") + ": " + fmtInt(view.context.tools), text("对话消息", "Messages") + ": " + fmtInt(view.context.messages)].join("\n");
    }
    try {
      await navigator.clipboard.writeText(textValue);
      toast(text("统计摘要已复制", "Summary copied"));
    } catch (error) {
      toast(text("复制失败", "Copy failed"));
    }
  }

  function renderTaskBar(view) {
    const enabled = cfg().taskProgressBar !== false;
    const tasks = view?.tasks || EMPTY_TASKS;
    if (!enabled || !tasks.exists) {
      removeNode(TASK_ID);
      state.taskExpanded = false;
      return;
    }
    const bar = ensureTaskBar();
    if (!bar) return;
    bar.classList.remove("is-hidden");
    bar.classList.toggle("is-open", state.taskExpanded);
    const items = (tasks.items || []).map((item) => {
      const mark = item.state === "done" ? "✓" : item.state === "doing" ? "●" : "○";
      return `<div class="ag-task-item" data-state="${esc(item.state)}"><span class="ag-task-mark">${mark}</span><span>${esc(item.text)}</span></div>`;
    }).join("");
    bar.innerHTML = `<button type="button" class="ag-task-summary"><span class="ag-task-ico">☷</span><span>${text("任务", "Tasks")} <strong>${tasks.doing || 0}</strong> ${text("进行中", "in progress")} · <strong>${tasks.todo || 0}</strong> ${text("待处理", "pending")}</span><span class="ag-task-expand">⌃</span></button>` +
      `<div class="ag-task-list">${items || `<div class="ag-task-item">${text("暂无任务条目", "No task items")}</div>`}</div>`;
    bar.querySelector(".ag-task-summary")?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      state.taskExpanded = !state.taskExpanded;
      bar.classList.toggle("is-open", state.taskExpanded);
    });
  }

  function renderGoal() {
    const goal = ensureGoal();
    if (!goal) return;
    goal.classList.toggle("is-hidden", cfg().quickGoalPill !== true || !state.cascadeId);
    goal.textContent = "◎ " + text("启动目标", "Start goal");
    goal.title = text("向输入框写入 /goal", "Insert /goal into the composer");
  }

  function renderClock() {
    if (cfg().ambientClock !== true || !state.cascadeId) {
      removeNode(CLOCK_ID);
      return;
    }
    const clock = ensureClock();
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (!view) {
      clock.style.display = "none";
      return;
    }
    const rect = view.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 120) {
      clock.style.display = "none";
      return;
    }
    clock.style.display = "block";
    clock.style.left = (rect.left + rect.width / 2) + "px";
    clock.style.top = (rect.top + rect.height * 0.44) + "px";
    clock.style.transform = "translate(-50%, -50%)";
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const date = now.getFullYear() + "." + String(now.getMonth() + 1).padStart(2, "0") + "." + String(now.getDate()).padStart(2, "0");
    const timeNode = clock.querySelector(".ag-clock-time");
    const dateNode = clock.querySelector(".ag-clock-date");
    if (timeNode) timeNode.textContent = hh + ":" + mm;
    if (dateNode) dateNode.textContent = date;
  }

  function isDefaultConversationView() {
    if (currentId()) return false;
    const input = composer();
    if (!input || input.closest('[data-testid="overview-panel"], [data-testid="side-question-panel"]')) return false;
    const conversation = document.querySelector('[data-testid="conversation-view"]');
    if (conversation && conversation.getBoundingClientRect().height > 160) return false;
    return input.getBoundingClientRect().width > 160;
  }

  function trajectoryTime(value) {
    const date = new Date(value || "");
    if (!Number.isFinite(date.getTime())) return "—";
    const delta = Date.now() - date.getTime();
    if (delta >= 0 && delta < 3600000) return Math.max(0, Math.floor(delta / 60000)) + text(" 分钟前", "m ago");
    if (delta >= 0 && delta < 86400000) return Math.floor(delta / 3600000) + text(" 小时前", "h ago");
    return date.toLocaleDateString(isEn() ? "en-US" : "zh-CN", { month: "short", day: "numeric" });
  }

  function trajectoryStatus(value) {
    return ({ active: text("活跃", "active"), completed: text("已完成", "completed"), pending: text("待处理", "pending"), error: text("异常", "error"), unknown: text("未知", "unknown") })[value] || text("未知", "unknown");
  }

  function clearHomeStage() {
    if (state.homeEnterTimer) {
      clearTimeout(state.homeEnterTimer);
      state.homeEnterTimer = 0;
    }
    if (state.homeStageParent) {
      state.homeStageParent.classList.remove("ag-home-stage-active", "ag-home-entering");
      state.homeStageParent = null;
    }
    document.querySelectorAll(".ag-home-stage-active, .ag-home-entering").forEach((el) => {
      el.classList.remove("ag-home-stage-active", "ag-home-entering");
    });
    state.homeEnteredOnce = false;
  }

  function formatModelName(raw) {
    const source = String(raw || "").trim();
    if (!source) return "—";
    if (!/[-_]/.test(source)) return source;
    const tierMap = {
      xhigh: "XHigh",
      "extra-high": "Extra High",
      extra: "Extra",
      high: "High",
      medium: "Medium",
      med: "Medium",
      low: "Low",
      minimal: "Minimal",
      min: "Minimal",
      max: "Max",
    };
    const tokens = source
      .replace(/_/g, "-")
      .split("-")
      .map((s) => s.trim())
      .filter(Boolean);
    const cleaned = [];
    let tierLabel = "";
    for (let i = 0; i < tokens.length; i += 1) {
      const low = tokens[i].toLowerCase();
      if (low === "tiered" || low === "preview" || low === "exp" || low === "latest" || low === "agy") continue;
      if (i === tokens.length - 1 && tierMap[low]) {
        tierLabel = tierMap[low];
        continue;
      }
      if (low === "extra" && i === tokens.length - 2 && tokens[i + 1].toLowerCase() === "high") {
        tierLabel = "Extra High";
        i += 1;
        continue;
      }
      cleaned.push(tokens[i]);
    }
    const merged = [];
    for (let i = 0; i < cleaned.length; i += 1) {
      const cur = cleaned[i];
      if (/^\d+$/.test(cur) && i + 1 < cleaned.length && /^\d+$/.test(cleaned[i + 1])) {
        merged.push(cur + "." + cleaned[i + 1]);
        i += 1;
      } else {
        merged.push(cur);
      }
    }
    const brandMap = { gpt: "GPT", oss: "OSS", ai: "AI", pro: "Pro", flash: "Flash", mini: "Mini", nano: "Nano", ultra: "Ultra" };
    const formatted = merged.map((tok) => {
      const low = tok.toLowerCase();
      if (/^\d+(?:\.\d+)?$/.test(tok)) return tok;
      if (brandMap[low]) return brandMap[low];
      if (/^[0-9]+[a-z]+$/i.test(tok)) return tok.toUpperCase();
      return low.charAt(0).toUpperCase() + low.slice(1);
    }).join(" ");
    if (!formatted) return source;
    return tierLabel ? `${formatted} (${tierLabel})` : formatted;
  }

  function localDateKey(dateObj) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, "0");
    const d = String(dateObj.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + d;
  }

  function buildHeatmapCells(summary) {
    const buckets = Array.isArray(summary?.heatmapBuckets)
      ? summary.heatmapBuckets
      : (Array.isArray(summary?.dailyBuckets) ? summary.dailyBuckets : []);
    const byDate = new Map();
    buckets.forEach((entry) => {
      if (!entry || !entry.date) return;
      const key = String(entry.date);
      const prev = byDate.get(key) || { count: 0, tokens: 0 };
      prev.count += int(entry.count);
      prev.tokens += int(entry.tokens);
      byDate.set(key, prev);
    });
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayKey = localDateKey(today);
    const todayMs = today.getTime();
    // 对齐至真实周一～周日 26 周（7 行 × 26 列 = 182 格），左侧 一/三/五 标尺与真实星期一一对应
    const monOffset = (today.getDay() + 6) % 7;
    const gridStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - monOffset - (HEATMAP_WEEKS - 1) * 7);
    const cells = [];
    for (let i = 0; i < HEATMAP_DAYS; i += 1) {
      const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const key = localDateKey(d);
      const isFuture = d.getTime() > todayMs;
      const info = isFuture ? { count: 0, tokens: 0 } : (byDate.get(key) || { count: 0, tokens: 0 });
      cells.push({
        date: key,
        month: d.getMonth() + 1,
        count: info.count,
        tokens: info.tokens,
        today: key === todayKey,
        future: isFuture,
      });
    }
    const useTokens = cells.some((c) => !c.future && c.tokens > 0);
    const metricOf = (c) => (c.future ? 0 : (useTokens ? (c.tokens > 0 ? c.tokens : c.count) : c.count));
    const activeValues = cells.map(metricOf).filter((v) => v > 0).sort((a, b) => a - b);
    const quantile = (ratio) => activeValues[Math.min(activeValues.length - 1, Math.floor((activeValues.length - 1) * ratio))];
    const q1 = activeValues.length ? quantile(0.25) : 0;
    const q2 = activeValues.length ? quantile(0.5) : 0;
    const q3 = activeValues.length ? quantile(0.75) : 0;
    cells.forEach((cell) => {
      const v = metricOf(cell);
      if (cell.future || v <= 0) cell.level = 0;
      else if (activeValues.length === 1 || v > q3) cell.level = 4;
      else if (v > q2) cell.level = 3;
      else if (v > q1) cell.level = 2;
      else cell.level = 1;
    });
    return cells;
  }

  function buildHeatmapMonthHeader(cells) {
    const enMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const labels = new Array(HEATMAP_WEEKS).fill("");
    let prevMonth = -1;
    let lastLabeledCol = -99;
    for (let col = 0; col < HEATMAP_WEEKS; col += 1) {
      const firstCell = cells[col * 7];
      if (!firstCell) continue;
      const m = firstCell.month;
      if (m !== prevMonth) {
        if (col === 0 || col - lastLabeledCol >= 2) {
          labels[col] = isEn() ? (enMonths[m - 1] || String(m)) : `${m}月`;
          lastLabeledCol = col;
        }
        prevMonth = m;
      }
    }
    return `<div class="ag-hm-months" aria-hidden="true">${labels.map((lbl) => `<span class="ag-hm-month-label">${esc(lbl)}</span>`).join("")}</div>`;
  }

  function parseLocalDateKey(key) {
    const m = String(key || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function shortDateLabel(dateObj) {
    return (dateObj.getMonth() + 1) + "/" + dateObj.getDate();
  }

  function buildUsageCurveSeries(summary, rangeKey) {
    const primary = Array.isArray(summary?.dailyBuckets) ? summary.dailyBuckets : [];
    const fallback = Array.isArray(summary?.heatmapBuckets) ? summary.heatmapBuckets : [];
    const byDate = new Map();
    const ingest = (list) => {
      list.forEach((entry) => {
        if (!entry || !entry.date) return;
        const key = String(entry.date);
        const cur = byDate.get(key) || { count: 0, tokens: 0 };
        cur.count += int(entry.count);
        cur.tokens += int(entry.tokens);
        byDate.set(key, cur);
      });
    };
    if (primary.length) ingest(primary);
    else if (fallback.length) ingest(fallback);

    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const buildDailySpan = (daysCount) => {
      const out = [];
      for (let offset = daysCount - 1; offset >= 0; offset -= 1) {
        const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
        const key = localDateKey(d);
        const info = byDate.get(key) || { count: 0, tokens: 0 };
        out.push({
          date: key,
          axisLabel: shortDateLabel(d),
          tipLabel: key,
          tokens: info.tokens,
          count: info.count,
        });
      }
      return out;
    };

    if (rangeKey === "7d") return { granularity: "day", points: buildDailySpan(7) };
    if (rangeKey === "30d") return { granularity: "day", points: buildDailySpan(30) };

    // 全部模式：从最早有记录日到今日连续补齐，超过 60 天自动按自然周聚合求和
    const sortedKeys = Array.from(byDate.keys()).sort();
    let startDate = sortedKeys.length ? parseLocalDateKey(sortedKeys[0]) : null;
    if (!startDate || startDate.getTime() > today.getTime()) {
      return { granularity: "day", points: buildDailySpan(30) };
    }
    const maxSpanStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 364);
    if (startDate.getTime() < maxSpanStart.getTime()) startDate = maxSpanStart;
    const totalDays = Math.max(1, Math.round((today.getTime() - startDate.getTime()) / 86400000) + 1);
    if (totalDays <= 60) {
      return { granularity: "day", points: buildDailySpan(Math.max(7, totalDays)) };
    }

    const rawDays = buildDailySpan(totalDays);
    const weeks = new Map();
    rawDays.forEach((item) => {
      const d = parseLocalDateKey(item.date);
      if (!d) return;
      const monOffset = (d.getDay() + 6) % 7;
      const weekStart = new Date(d.getFullYear(), d.getMonth(), d.getDate() - monOffset);
      const weekEnd = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + 6);
      const wkKey = localDateKey(weekStart);
      let entry = weeks.get(wkKey);
      if (!entry) {
        const endClamped = weekEnd.getTime() > today.getTime() ? today : weekEnd;
        const endStr = String(endClamped.getMonth() + 1).padStart(2, "0") + "-" + String(endClamped.getDate()).padStart(2, "0");
        entry = {
          date: wkKey,
          axisLabel: shortDateLabel(weekStart),
          tipLabel: `${wkKey} ~ ${endStr}`,
          tokens: 0,
          count: 0,
        };
        weeks.set(wkKey, entry);
      }
      entry.tokens += item.tokens;
      entry.count += item.count;
    });
    return {
      granularity: "week",
      points: Array.from(weeks.keys()).sort().map((k) => weeks.get(k)),
    };
  }

  function monotoneCubicPath(points, minY, maxY) {
    if (!points || !points.length) return "";
    const n = points.length;
    const clampY = (y) => Math.max(minY, Math.min(maxY, y));
    if (n === 1) {
      const p = points[0];
      return `M ${p.x.toFixed(2)} ${clampY(p.y).toFixed(2)}`;
    }
    const d = new Array(n - 1);
    const h = new Array(n - 1);
    for (let i = 0; i < n - 1; i += 1) {
      h[i] = Math.max(0.001, points[i + 1].x - points[i].x);
      d[i] = (points[i + 1].y - points[i].y) / h[i];
    }
    const m = new Array(n).fill(0);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i += 1) {
      if (d[i - 1] * d[i] <= 0) {
        m[i] = 0;
      } else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
      }
    }
    for (let i = 0; i < n - 1; i += 1) {
      if (Math.abs(d[i]) < 1e-9) {
        m[i] = 0;
        m[i + 1] = 0;
      } else {
        const a = m[i] / d[i];
        const b = m[i + 1] / d[i];
        const sq = a * a + b * b;
        if (sq > 9) {
          const tau = 3 / Math.sqrt(sq);
          m[i] = tau * a * d[i];
          m[i + 1] = tau * b * d[i];
        }
      }
    }
    let path = `M ${points[0].x.toFixed(2)} ${clampY(points[0].y).toFixed(2)}`;
    for (let i = 0; i < n - 1; i += 1) {
      const p0 = points[i];
      const p1 = points[i + 1];
      const step = h[i] / 3;
      const cp1x = p0.x + step;
      const cp1y = clampY(p0.y + m[i] * step);
      const cp2x = p1.x - step;
      const cp2y = clampY(p1.y - m[i + 1] * step);
      path += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p1.x.toFixed(2)} ${clampY(p1.y).toFixed(2)}`;
    }
    return path;
  }

  function renderUsageCurve(summary) {
    const series = buildUsageCurveSeries(summary, state.trajRange);
    const rawPts = series.points;
    const W = 520;
    const H = 121;
    const padLeft = 36;
    const padRight = 10;
    const padTop = 14;
    const padBottom = 20;
    const plotW = W - padLeft - padRight;
    const plotH = H - padTop - padBottom;
    const baseY = padTop + plotH;

    const useTokens = rawPts.some((pt) => pt.tokens > 0);
    const valOf = (pt) => (useTokens ? pt.tokens : pt.count);
    const rawMax = rawPts.reduce((acc, pt) => Math.max(acc, valOf(pt)), 0);
    const yMax = rawMax > 0 ? rawMax : 1;

    const coords = rawPts.map((pt, idx) => {
      const ratioX = rawPts.length > 1 ? idx / (rawPts.length - 1) : 0.5;
      const v = valOf(pt);
      const x = padLeft + ratioX * plotW;
      const y = baseY - (v / yMax) * plotH;
      return { ...pt, x, y, value: v };
    });
    state.curvePoints = coords;
    state.curvePlotBox = { W, H, padLeft, padRight, padTop, baseY };

    const linePath = monotoneCubicPath(coords, padTop, baseY);
    const areaPath = coords.length
      ? `${linePath} L ${coords[coords.length - 1].x.toFixed(2)} ${baseY.toFixed(2)} L ${coords[0].x.toFixed(2)} ${baseY.toFixed(2)} Z`
      : "";

    let peakPt = null;
    if (rawMax > 0) {
      coords.forEach((pt) => {
        if (!peakPt || pt.value > peakPt.value) peakPt = pt;
      });
    }

    const yTicks = [
      { y: padTop, label: rawMax > 0 ? compact(yMax) : "0" },
      { y: padTop + plotH / 2, label: rawMax > 0 ? compact(Math.round(yMax / 2)) : "" },
      { y: baseY, label: "0" },
    ];
    const gridLinesHtml = yTicks.map((tk) =>
      `<line class="ag-curve-grid-line" x1="${padLeft}" y1="${tk.y.toFixed(1)}" x2="${W - padRight}" y2="${tk.y.toFixed(1)}"/>` +
      (tk.label ? `<text class="ag-curve-axis-text" x="${padLeft - 6}" y="${(tk.y + 3).toFixed(1)}" text-anchor="end">${esc(tk.label)}</text>` : "")
    ).join("");

    const xTickIndices = [];
    if (coords.length <= 7) {
      for (let i = 0; i < coords.length; i += 1) xTickIndices.push(i);
    } else {
      const targetTicks = 5;
      for (let k = 0; k < targetTicks; k += 1) {
        const idx = Math.round((k * (coords.length - 1)) / (targetTicks - 1));
        if (!xTickIndices.includes(idx)) xTickIndices.push(idx);
      }
    }
    const xTicksHtml = xTickIndices.map((idx, pos) => {
      const pt = coords[idx];
      const anchor = pos === 0 ? "start" : (pos === xTickIndices.length - 1 ? "end" : "middle");
      return `<text class="ag-curve-axis-text" x="${pt.x.toFixed(1)}" y="${H - 4}" text-anchor="${anchor}">${esc(pt.axisLabel)}</text>`;
    }).join("");

    const peakHtml = peakPt
      ? `<circle class="ag-curve-peak-halo" cx="${peakPt.x.toFixed(2)}" cy="${peakPt.y.toFixed(2)}" r="5.2"/>` +
        `<circle class="ag-curve-peak" data-curve-peak="true" cx="${peakPt.x.toFixed(2)}" cy="${peakPt.y.toFixed(2)}" r="2.5"/>`
      : "";

    const gradSuffix = `${state.trajRange}-${coords.length}`;
    const aria = text("Token 用量趋势曲线", "Token usage trend curve");
    return `<div class="ag-traj-heatmap-wrap ag-traj-stage-fade">` +
      `<div class="ag-traj-heatmap-tray">` +
        `<div class="ag-traj-curve-box">` +
          `<svg class="ag-traj-curve-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}" data-curve-granularity="${series.granularity}" data-curve-points="${coords.length}">` +
            `<defs>` +
              `<linearGradient id="ag-curve-stroke-${gradSuffix}" x1="0%" y1="0%" x2="100%" y2="0%">` +
                `<stop offset="0%" stop-color="#7C3AED"/>` +
                `<stop offset="52%" stop-color="#A78BFA"/>` +
                `<stop offset="100%" stop-color="#E9D5FF"/>` +
              `</linearGradient>` +
              `<linearGradient id="ag-curve-fill-${gradSuffix}" x1="0%" y1="0%" x2="0%" y2="100%">` +
                `<stop offset="0%" stop-color="rgba(139, 92, 246, 0.30)"/>` +
                `<stop offset="100%" stop-color="rgba(124, 58, 237, 0.02)"/>` +
              `</linearGradient>` +
            `</defs>` +
            gridLinesHtml +
            `<path class="ag-curve-area" d="${areaPath}" fill="url(#ag-curve-fill-${gradSuffix})"/>` +
            `<path class="ag-curve-line" d="${linePath}" pathLength="1" stroke="url(#ag-curve-stroke-${gradSuffix})"/>` +
            peakHtml +
            `<line class="ag-curve-guide" x1="0" y1="${padTop}" x2="0" y2="${baseY}"/>` +
            `<circle class="ag-curve-hover-ring" cx="0" cy="0" r="5.2"/>` +
            `<circle class="ag-curve-hover-dot" cx="0" cy="0" r="2.5"/>` +
            xTicksHtml +
          `</svg>` +
        `</div>` +
      `</div>` +
      `<div class="ag-hm-tip" role="tooltip"></div>` +
    `</div>`;
  }

  function renderTrajectorySummary(summary, initialNums) {
    const totalTokens = initialNums ? initialNums.totalTokens : int(summary.totalTokens);
    const totalTraj = initialNums ? initialNums.totalTrajectories : int(summary.totalTrajectories);
    const totalMessages = initialNums ? initialNums.totalMessages : int(summary.totalMessages);
    const streakDays = int(summary.activeStreakDays);
    const rawModel = summary.topModel ? String(summary.topModel) : "";
    const topModelDisplay = rawModel ? formatModelName(rawModel) : "—";
    const peakHour = summary.peakHour != null && Number.isFinite(Number(summary.peakHour))
      ? String(Math.max(0, Math.min(23, Math.round(Number(summary.peakHour))))).padStart(2, "0") + ":00"
      : "—";
    const legend = `<div class="ag-traj-legend" aria-hidden="true"><span>${text("少", "Less")}</span><i data-level="0"></i><i data-level="1"></i><i data-level="2"></i><i data-level="3"></i><i data-level="4"></i><span>${text("多", "More")}</span></div>`;
    return `<div class="ag-traj-summary">` +
      `<div class="ag-traj-hero-row"><div class="ag-traj-hero-metric"><strong data-traj-total-tokens>${compact(totalTokens)}</strong><span>${text("累计消耗 Tokens", "Total Tokens")}</span></div>${legend}</div>` +
      `<div class="ag-traj-meta-row">` +
        `<span class="ag-traj-meta-item">${text("轨迹", "Trajectories")} <b data-traj-total-count>${totalTraj}</b></span>` +
        `<span class="ag-traj-meta-item">${text("消息", "Messages")} <b data-traj-total-messages>${totalMessages}</b></span>` +
        `<span class="ag-traj-meta-item">${text("连续活跃", "Streak")} <b data-traj-streak>${streakDays}${text(" 天", "d")}</b></span>` +
        `<span class="ag-traj-meta-item" title="${esc(rawModel || "—")}">${text("主力模型", "Top model")} <b data-traj-top-model title="${esc(rawModel || "—")}">${esc(topModelDisplay)}</b></span>` +
        `<span class="ag-traj-meta-item">${text("高峰", "Peak")} <b data-traj-peak-hour>${esc(peakHour)}</b></span>` +
      `</div>` +
    `</div>`;
  }

  function syncSegmentedIndicator(box, indicator, activeBtn) {
    if (!box || !indicator || !activeBtn) return;
    const left = activeBtn.offsetLeft;
    const width = activeBtn.offsetWidth;
    if (width > 0) {
      indicator.style.width = width + "px";
      indicator.style.transform = `translate3d(${left}px, 0, 0)`;
      indicator.classList.add("is-ready");
    }
  }

  function syncRangeIndicator(panel) {
    if (!panel) return;
    const rangeBox = panel.querySelector(".ag-traj-range");
    syncSegmentedIndicator(
      rangeBox,
      rangeBox?.querySelector(".ag-traj-range-indicator"),
      rangeBox?.querySelector(`[data-traj-range="${state.trajRange}"]`)
    );
    const modeBox = panel.querySelector(".ag-traj-mode");
    const activeMode = state.trajView === "list" ? null : state.trajChartMode;
    const modeInd = modeBox?.querySelector(".ag-traj-mode-indicator");
    if (modeInd) {
      if (activeMode) {
        syncSegmentedIndicator(modeBox, modeInd, modeBox?.querySelector(`[data-traj-mode="${activeMode}"]`));
      } else {
        modeInd.classList.remove("is-ready");
      }
    }
  }

  function animateSummaryCounters(panel, target) {
    if (state.counterRaf) {
      cancelAnimationFrame(state.counterRaf);
      state.counterRaf = 0;
    }
    const tokNode = panel.querySelector("[data-traj-total-tokens]");
    const cntNode = panel.querySelector("[data-traj-total-count]");
    const msgNode = panel.querySelector("[data-traj-total-messages]");
    const metaRow = panel.querySelector(".ag-traj-meta-row");
    const reduceMotion = document.hidden || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const from = state.displayedMetrics;
    const changed = state.hasDisplayedMetrics && (
      from.totalTokens !== target.totalTokens ||
      from.totalTrajectories !== target.totalTrajectories ||
      from.totalMessages !== target.totalMessages
    );

    const commit = (vals) => {
      if (tokNode) tokNode.textContent = compact(vals.totalTokens);
      if (cntNode) cntNode.textContent = String(int(vals.totalTrajectories));
      if (msgNode) msgNode.textContent = String(int(vals.totalMessages));
    };

    if (!changed || reduceMotion) {
      commit(target);
      state.displayedMetrics = { ...target };
      state.hasDisplayedMetrics = true;
      return;
    }

    if (metaRow) {
      metaRow.classList.remove("is-updating");
      void metaRow.offsetWidth;
      metaRow.classList.add("is-updating");
    }

    const startVals = { ...from };
    const startAt = performance.now();
    const durationMs = 260;
    const step = (now) => {
      const t = Math.min(1, Math.max(0, (now - startAt) / durationMs));
      const eased = 1 - Math.pow(1 - t, 3);
      const cur = {
        totalTokens: Math.round(startVals.totalTokens + (target.totalTokens - startVals.totalTokens) * eased),
        totalTrajectories: Math.round(startVals.totalTrajectories + (target.totalTrajectories - startVals.totalTrajectories) * eased),
        totalMessages: Math.round(startVals.totalMessages + (target.totalMessages - startVals.totalMessages) * eased),
      };
      commit(cur);
      if (t < 1) {
        state.counterRaf = requestAnimationFrame(step);
      } else {
        state.counterRaf = 0;
        state.displayedMetrics = { ...target };
        state.hasDisplayedMetrics = true;
      }
    };
    state.counterRaf = requestAnimationFrame(step);
  }

  function ensureTrajectoryShell(panel) {
    if (panel.dataset.agShellReady === "1") return;
    panel.dataset.agShellReady = "1";
    const modeLabels = [["grid", text("格子", "Grid")], ["curve", text("曲线", "Curve")]];
    const rangeLabels = [["7d", text("7天", "7d")], ["30d", text("30天", "30d")], ["all", text("全部", "All")]];
    panel.innerHTML =
      `<div class="ag-traj-head">` +
        `<div class="ag-traj-title"><span class="ag-traj-title-star" aria-hidden="true">✦</span><span data-traj-heading>${text("活跃轨迹", "Active trajectories")}</span></div>` +
        `<div class="ag-traj-mode" role="group" aria-label="${text("图表视图", "Chart view")}">` +
          `<span class="ag-traj-mode-indicator" aria-hidden="true"></span>` +
          modeLabels.map(([key, label]) => `<button type="button" data-traj-mode="${key}" aria-pressed="${state.trajView === key}">${label}</button>`).join("") +
        `</div>` +
        `<div class="ag-traj-range" role="group" aria-label="${text("时间范围", "Time range")}">` +
          `<span class="ag-traj-range-indicator" aria-hidden="true"></span>` +
          rangeLabels.map(([key, label]) => `<button type="button" data-traj-range="${key}" aria-pressed="${state.trajRange === key}">${label}</button>`).join("") +
        `</div>` +
        `<button type="button" class="ag-traj-icon-btn ag-traj-view-btn" data-traj-view-toggle aria-pressed="false"></button>` +
        `<button type="button" class="ag-traj-icon-btn ag-traj-refresh" data-traj-refresh>↻</button>` +
      `</div>` +
      `<div class="ag-traj-body-slot"></div>` +
      `<div class="ag-traj-summary-slot"></div>`;

    panel.querySelectorAll("[data-traj-mode]").forEach((button) => button.addEventListener("click", () => {
      const nextMode = button.dataset.trajMode;
      if (nextMode !== "grid" && nextMode !== "curve") return;
      state.trajChartMode = nextMode;
      saveChartMode(nextMode);
      if (state.trajView !== nextMode) {
        state.trajView = nextMode;
        renderTrajectories();
      } else {
        updateTrajectoryHead(panel);
      }
    }));
    panel.querySelectorAll("[data-traj-range]").forEach((button) => button.addEventListener("click", () => {
      const nextRange = button.dataset.trajRange;
      if (!nextRange || nextRange === state.trajRange) return;
      state.trajRange = nextRange;
      state.trajLoaded = false;
      updateTrajectoryHead(panel);
      fetchTrajectories(false);
    }));
    panel.querySelector("[data-traj-view-toggle]")?.addEventListener("click", () => {
      state.trajView = state.trajView === "list" ? state.trajChartMode : "list";
      renderTrajectories();
    });
    panel.querySelector("[data-traj-refresh]")?.addEventListener("click", () => fetchTrajectories(true));

    const bodySlot = panel.querySelector(".ag-traj-body-slot");
    bodySlot?.addEventListener("click", (event) => {
      const rowBtn = event.target.closest?.("[data-traj-id]");
      if (!rowBtn) return;
      const id = rowBtn.dataset.trajId;
      if (!/^[0-9a-f-]{8,}$/i.test(id || "")) return;
      const project = new URLSearchParams(location.search).get("project");
      location.assign("/c/" + encodeURIComponent(id) + (project ? "?project=" + encodeURIComponent(project) : ""));
    });
    bodySlot?.addEventListener("pointerover", (event) => {
      const cell = event.target.closest?.(".ag-hm-cell");
      if (!cell || cell.dataset.future === "true") return;
      const heatmapWrap = panel.querySelector(".ag-traj-heatmap-wrap");
      const tipEl = panel.querySelector(".ag-hm-tip");
      if (!heatmapWrap || !tipEl) return;
      const wrapRect = heatmapWrap.getBoundingClientRect();
      const cellRect = cell.getBoundingClientRect();
      tipEl.textContent = cell.getAttribute("aria-label") || cell.getAttribute("title") || "";
      const rawLeft = cellRect.left - wrapRect.left + cellRect.width / 2;
      const clampedLeft = Math.max(76, Math.min(wrapRect.width - 76, rawLeft));
      tipEl.style.left = clampedLeft + "px";
      tipEl.style.top = Math.max(0, cellRect.top - wrapRect.top - 6) + "px";
      tipEl.classList.add("is-visible");
    });
    bodySlot?.addEventListener("pointermove", (event) => {
      const svg = event.target.closest?.(".ag-traj-curve-svg");
      if (!svg || !state.curvePoints.length || !state.curvePlotBox) return;
      const svgRect = svg.getBoundingClientRect();
      if (!svgRect.width || !svgRect.height) return;
      const { W, H } = state.curvePlotBox;
      const viewX = ((event.clientX - svgRect.left) / svgRect.width) * W;
      let best = state.curvePoints[0];
      let bestDist = Math.abs(best.x - viewX);
      for (let i = 1; i < state.curvePoints.length; i += 1) {
        const dist = Math.abs(state.curvePoints[i].x - viewX);
        if (dist < bestDist) {
          bestDist = dist;
          best = state.curvePoints[i];
        }
      }
      const guide = svg.querySelector(".ag-curve-guide");
      const ring = svg.querySelector(".ag-curve-hover-ring");
      const dot = svg.querySelector(".ag-curve-hover-dot");
      if (guide) {
        guide.setAttribute("x1", best.x.toFixed(2));
        guide.setAttribute("x2", best.x.toFixed(2));
      }
      if (ring) {
        ring.setAttribute("cx", best.x.toFixed(2));
        ring.setAttribute("cy", best.y.toFixed(2));
      }
      if (dot) {
        dot.setAttribute("cx", best.x.toFixed(2));
        dot.setAttribute("cy", best.y.toFixed(2));
      }
      svg.classList.add("is-hovering");
      const heatmapWrap = panel.querySelector(".ag-traj-heatmap-wrap");
      const tipEl = panel.querySelector(".ag-hm-tip");
      if (heatmapWrap && tipEl) {
        const wrapRect = heatmapWrap.getBoundingClientRect();
        const px = svgRect.left - wrapRect.left + (best.x / W) * svgRect.width;
        const py = svgRect.top - wrapRect.top + (best.y / H) * svgRect.height;
        tipEl.textContent = `${best.tipLabel} · ${compact(best.tokens)} tok · ${best.count}${text(" 步", " steps")}`;
        tipEl.style.left = Math.max(82, Math.min(wrapRect.width - 82, px)) + "px";
        tipEl.style.top = Math.max(2, py - 8) + "px";
        tipEl.classList.add("is-visible");
      }
    });
    bodySlot?.addEventListener("pointerleave", () => {
      panel.querySelector(".ag-traj-curve-svg")?.classList.remove("is-hovering");
      panel.querySelector(".ag-hm-tip")?.classList.remove("is-visible");
    });
  }

  function updateTrajectoryHead(panel) {
    const heading = panel.querySelector("[data-traj-heading]");
    if (heading) heading.textContent = text("活跃轨迹", "Active trajectories");
    const modeLabels = { grid: text("格子", "Grid"), curve: text("曲线", "Curve") };
    panel.querySelectorAll("[data-traj-mode]").forEach((button) => {
      const key = button.dataset.trajMode;
      if (modeLabels[key]) button.textContent = modeLabels[key];
      button.setAttribute("aria-pressed", String(state.trajView === key));
    });
    const labels = { "7d": text("7天", "7d"), "30d": text("30天", "30d"), "all": text("全部", "All") };
    panel.querySelectorAll("[data-traj-range]").forEach((button) => {
      const key = button.dataset.trajRange;
      if (labels[key]) button.textContent = labels[key];
      button.setAttribute("aria-pressed", String(state.trajRange === key));
    });
    const isList = state.trajView === "list";
    const viewBtn = panel.querySelector("[data-traj-view-toggle]");
    if (viewBtn) {
      const viewTitle = isList ? text("返回图表视图", "Back to chart view") : text("切换为轨迹列表", "Switch to trajectory list");
      viewBtn.setAttribute("aria-pressed", String(isList));
      viewBtn.setAttribute("aria-label", viewTitle);
      viewBtn.title = viewTitle;
      viewBtn.innerHTML = isList
        ? `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="2" y="2" width="3.5" height="3.5" rx="1"/><rect x="6.5" y="2" width="3.5" height="3.5" rx="1"/><rect x="11" y="2" width="3.5" height="3.5" rx="1"/><rect x="2" y="6.5" width="3.5" height="3.5" rx="1"/><rect x="6.5" y="6.5" width="3.5" height="3.5" rx="1"/><rect x="11" y="6.5" width="3.5" height="3.5" rx="1"/><rect x="2" y="11" width="3.5" height="3.5" rx="1"/><rect x="6.5" y="11" width="3.5" height="3.5" rx="1"/><rect x="11" y="11" width="3.5" height="3.5" rx="1"/></svg>`
        : `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3 4h10M3 8h10M3 12h10"/></svg>`;
    }
    const refreshBtn = panel.querySelector("[data-traj-refresh]");
    if (refreshBtn) {
      refreshBtn.setAttribute("aria-label", text("刷新轨迹", "Refresh trajectories"));
      refreshBtn.title = text("刷新轨迹（穿透缓存）", "Refresh trajectories");
      refreshBtn.textContent = state.trajLoading ? "…" : "↻";
    }
    syncRangeIndicator(panel);
  }

  function renderTrajectories() {
    let panel = document.getElementById(TRAJ_ID);
    if (!isDefaultConversationView() || cfg().activeTrajectories === false) {
      panel?.remove();
      clearHomeStage();
      state.trajRenderSig = "";
      state.hasDisplayedMetrics = false;
      return;
    }
    const input = composer();
    const parent = input?.parentElement;
    if (!input || !parent) return;
    if (!panel) {
      panel = document.createElement("section");
      panel.id = TRAJ_ID;
      panel.setAttribute("data-ag-trajectories-panel", "true");
      panel.setAttribute("aria-label", text("活跃轨迹", "Active trajectories"));
    }
    if (panel.parentElement !== parent || panel.nextElementSibling !== input) {
      parent.insertBefore(panel, input);
    }
    if (state.homeStageParent && state.homeStageParent !== parent) {
      state.homeStageParent.classList.remove("ag-home-stage-active", "ag-home-entering");
    }
    parent.classList.add("ag-home-stage-active");
    state.homeStageParent = parent;

    if (!state.homeEnteredOnce) {
      state.homeEnteredOnce = true;
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      if (!reduceMotion) {
        parent.classList.add("ag-home-entering");
        if (state.homeEnterTimer) clearTimeout(state.homeEnterTimer);
        state.homeEnterTimer = setTimeout(() => {
          state.homeEnterTimer = 0;
          parent.classList.remove("ag-home-entering");
        }, 460);
      }
    }

    ensureTrajectoryShell(panel);
    updateTrajectoryHead(panel);

    const data = state.trajData;
    const summary = data?.summary || {};
    const items = Array.isArray(data?.trajectories) ? data.trajectories : [];
    const renderSig = JSON.stringify({
      lang: isEn() ? "en" : "zh",
      range: state.trajRange,
      view: state.trajView,
      loading: state.trajLoading,
      loaded: state.trajLoaded,
      error: state.trajError,
      available: data?.available,
      summary,
      items: items.map((it) => [it.id, it.status, it.updatedAt, it.stepCount, it.tokens, it.title]),
    });
    if (state.trajRenderSig === renderSig) return;
    state.trajRenderSig = renderSig;

    const bodySlot = panel.querySelector(".ag-traj-body-slot");
    const summarySlot = panel.querySelector(".ag-traj-summary-slot");
    if (!bodySlot || !summarySlot) return;

    const isList = state.trajView === "list";
    const isCurve = state.trajView === "curve";
    let body = "";
    let hasSummary = false;
    state.curvePoints = [];
    if (state.trajLoading && !state.trajLoaded && !data) {
      body = `<div class="ag-traj-empty" role="status">${text("正在读取本地轨迹…", "Reading local trajectories…")}</div>`;
    } else if (state.trajError) {
      body = `<div class="ag-traj-empty" role="status">${text("暂时无法读取本地轨迹：", "Local trajectories are unavailable: ")}${esc(state.trajError)}<br>${text("未生成替代数据，可点击刷新重试。", "No substitute data was generated. Retry with refresh.")}</div>`;
    } else if (!data || data.available !== true) {
      body = `<div class="ag-traj-empty" role="status">${text("本地轨迹暂不可用", "Local trajectory data is unavailable")}<br>${text("未找到可读取的任务或 transcript；不展示模拟数据。", "No readable tasks or transcripts were found; no simulated data is shown.")}</div>`;
    } else if (isList) {
      if (!items.length) {
        body = `<div class="ag-traj-empty" role="status">${text("当前时间范围内没有轨迹记录", "No trajectories in this time range")}<br>${text("可切换时间范围查看其他真实记录。", "Choose another time range to view other real records.")}</div>`;
      } else {
        body = `<div class="ag-traj-list ag-traj-stage-fade">${items.map((item) => {
          const status = ["active", "completed", "pending", "error", "unknown"].includes(item.status) ? item.status : "unknown";
          const detail = trajectoryStatus(status) + " · " + int(item.stepCount) + text(" 步", " steps") + " · " + compact(item.tokens) + " tok";
          return `<button type="button" class="ag-traj-row" data-traj-id="${esc(item.id)}" title="${esc(item.id)}"><i class="ag-traj-dot" data-status="${status}"></i><span><span class="ag-traj-name">${esc(item.title || item.id)}</span><span class="ag-traj-detail">${esc(detail)}</span></span><time class="ag-traj-time" datetime="${esc(item.updatedAt)}">${esc(trajectoryTime(item.updatedAt))}</time></button>`;
        }).join("")}</div>`;
      }
      hasSummary = true;
    } else if (isCurve) {
      body = renderUsageCurve(summary);
      hasSummary = true;
    } else {
      const cells = buildHeatmapCells(summary);
      const monthHeaderHtml = buildHeatmapMonthHeader(cells);
      const weekdayLabels = isEn() ? ["M", "", "W", "", "F", "", ""] : ["一", "", "三", "", "五", "", ""];
      const weekdaysHtml = `<div class="ag-hm-weekdays" aria-hidden="true">${weekdayLabels.map((lbl) => `<span>${lbl}</span>`).join("")}</div>`;
      const cellHtml = cells.map((cell, idx) => {
        const col = Math.floor(idx / 7);
        const tip = cell.future ? "" : `${cell.date} · ${compact(cell.tokens)} tok · ${cell.count}${text(" 步", " steps")}`;
        return `<div class="ag-hm-cell" style="--col:${col}" data-level="${cell.level}" data-date="${cell.date}" data-tokens="${cell.tokens}" data-count="${cell.count}"${cell.today ? ' data-today="true"' : ""}${cell.future ? ' data-future="true" aria-hidden="true"' : ` title="${esc(tip)}" aria-label="${esc(tip)}"`}></div>`;
      }).join("");
      body = `<div class="ag-traj-heatmap-wrap ag-traj-stage-fade"><div class="ag-traj-heatmap-tray">${monthHeaderHtml}<div class="ag-hm-body">${weekdaysHtml}<div class="ag-traj-heatmap" role="grid" aria-label="${text("近 30 周活跃热力图", "Last 30 weeks activity heatmap")}">${cellHtml}</div></div></div><div class="ag-hm-tip" role="tooltip"></div></div>`;
      hasSummary = true;
    }

    bodySlot.innerHTML = body;
    if (hasSummary) {
      const targetMetrics = {
        totalTokens: int(summary.totalTokens),
        totalTrajectories: int(summary.totalTrajectories),
        totalMessages: int(summary.totalMessages),
      };
      summarySlot.innerHTML = renderTrajectorySummary(summary, state.hasDisplayedMetrics ? state.displayedMetrics : targetMetrics);
      animateSummaryCounters(panel, targetMetrics);
    } else {
      summarySlot.innerHTML = "";
      state.hasDisplayedMetrics = false;
    }

    if (!isList && !isCurve && hasSummary && state.trajShouldWave) {
      state.trajShouldWave = false;
      const grid = panel.querySelector(".ag-traj-heatmap");
      const reduceMotion = document.hidden || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      if (grid && !reduceMotion) {
        grid.classList.add("is-refreshing");
        if (state.refreshWaveTimer) clearTimeout(state.refreshWaveTimer);
        state.refreshWaveTimer = setTimeout(() => {
          state.refreshWaveTimer = 0;
          grid.classList.remove("is-refreshing");
        }, 320);
      }
    }

    requestAnimationFrame(() => syncRangeIndicator(panel));
  }

  function teardown() {
    if (state.counterRaf) {
      cancelAnimationFrame(state.counterRaf);
      state.counterRaf = 0;
    }
    if (state.refreshWaveTimer) {
      clearTimeout(state.refreshWaveTimer);
      state.refreshWaveTimer = 0;
    }
    removeNode(TRAJ_ID);
    clearHomeStage();
    state.trajRenderSig = "";
    state.hasDisplayedMetrics = false;
    removeNode(BAR_ID);
    removeNode(TASK_ID);
    removeNode(GOAL_ID);
    removeNode(CLOCK_ID);
    hidePanel(true);
  }

  function renderAll() {
    const view = buildView(state.session);
    renderTrajectories();
    if (!state.cascadeId) {
      teardown();
      return;
    }
    if (!view) {
      renderBar(null);
      return;
    }
    if (cfg().telemetryBar === false) {
      removeNode(BAR_ID);
      hidePanel(true);
    } else {
      renderBar(view);
    }
    renderTaskBar(view);
    renderGoal();
    renderClock();
    if (state.popoverPanel) renderPopover(view);
  }

  function isRunning() {
    return !!document.querySelector('[aria-label="Stop execution"], [aria-label*="Stop"], [data-testid="status-task-running"]');
  }

  function tick() {
    const id = currentId();
    if (!id) {
      if (state.cascadeId) {
        state.cascadeId = "";
        state.session = null;
        teardown();
      }
      renderTrajectories();
      if (isDefaultConversationView() && !document.hidden) fetchTrajectories(false);
      return;
    }
    if (id !== state.cascadeId) {
      state.cascadeId = id;
      state.session = ensureSession(id);
      state.taskExpanded = false;
      hidePanel(true);
      if (!state.session.metaLoaded && !state.session.stepsLoaded) {
        state.session.lastFetch = 0;
      }
      renderAll();
      sync(true);
    } else {
      const barMissing = cfg().telemetryBar !== false && !document.getElementById(BAR_ID);
      const goalMissing = cfg().quickGoalPill === true && !document.getElementById(GOAL_ID);
      const needsTask = state.session?.tasks?.exists && cfg().taskProgressBar !== false && !document.getElementById(TASK_ID);
      if (barMissing || goalMissing || needsTask) renderAll();
      renderClock();
    }
    if (!document.hidden && state.session && Date.now() - state.session.lastFetch > (isRunning() ? 1800 : 7000)) sync(false);
  }

  function bind() {
    ensureStyle();
    const bus = window.__agStarlightBus;
    state.timer = bus ? bus.onTick("telemetry-tick", 1000, tick) : setInterval(tick, 1000);
    state.clockTimer = bus
      ? bus.onTick("telemetry-clock", 20000, () => { if (!document.hidden) renderClock(); })
      : setInterval(() => { if (!document.hidden) renderClock(); }, 20000);
    window.addEventListener("resize", () => {
      positionPopover();
      renderClock();
      const traj = document.getElementById(TRAJ_ID);
      if (traj) syncRangeIndicator(traj);
    }, { passive: true });
    window.addEventListener("popstate", () => { state.lastPath = location.pathname; tick(); });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        tick();
        if (state.session) sync(true);
      }
    });
    document.addEventListener("ag-config-updated", (event) => {
      const patch = event.detail || {};
      if (["telemetryBar", "telemetryShowCost", "taskProgressBar", "quickGoalPill", "ambientClock", "activeTrajectories", "language"].some((key) => Object.prototype.hasOwnProperty.call(patch, key))) {
        renderAll();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.popoverPanel) hidePanel(true);
    }, true);
    document.addEventListener("pointerdown", (event) => {
      const pop = document.getElementById(POP_ID);
      if (!pop || !state.popoverPinned) return;
      if (pop.contains(event.target) || event.target.closest(`#${BAR_ID} [data-tele-panel]`)) return;
      hidePanel(true);
    }, true);
    document.addEventListener("click", (event) => {
      const button = event.target.closest?.("button, [role=button]");
      if (!button) return;
      const label = [button.getAttribute("aria-label"), button.getAttribute("title"), button.textContent].filter(Boolean).join(" ");
      if (/stop|cancel|abort|send|submit/i.test(label) && (button.closest(".surface-composer, [data-testid=composer], form") || /send|stop/i.test(label))) {
        setTimeout(() => { if (state.cascadeId) sync(true); }, 350);
      }
    }, true);
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target.closest?.('[contenteditable="true"], textarea')) setTimeout(() => { if (state.cascadeId) sync(true); }, 450);
    }, true);
    tick();
  }

  if (document.body) bind();
  else document.addEventListener("DOMContentLoaded", bind, { once: true });

  function dispose() {
    if (typeof state.timer === "function") state.timer();
    else clearInterval(state.timer);
    if (typeof state.clockTimer === "function") state.clockTimer();
    else clearInterval(state.clockTimer);
    teardown();
    removeNode(STYLE_ID);
    removeNode(TOAST_ID);
    delete window.__agTelemetryInstalled;
    delete window.__agTelemetryPanelsInstalled;
    delete window.__agTelemetryDispose;
    delete window.__agTelemetry;
  }

  window.__agTelemetryDispose = dispose;
  window.__agTelemetry = {
    version: VERSION,
    refresh: () => sync(true),
    state: () => ({ cascadeId: state.cascadeId, filter: "", view: buildView(state.session), sidecar: state.session?.sidecar || null, metaError: state.session?.metaError || "", stepError: state.session?.stepError || "" }),
    previewTasks: (tasks) => {
      if (!state.session) return false;
      state.session.previewTasks = Object.assign({}, EMPTY_TASKS, tasks || {});
      renderAll();
      return true;
    },
    clearPreviewTasks: () => {
      if (!state.session) return false;
      state.session.previewTasks = null;
      renderAll();
      return true;
    },
    openPanel: (panel) => {
      const pill = document.querySelector(`#${BAR_ID} [data-tele-panel="${panel}"]`);
      if (pill) showPanel(panel, pill, true);
    },
    closePanel: () => hidePanel(true),
    refreshTrajectories: () => fetchTrajectories(true),
    formatModelName,
    buildUsageCurveSeries,
    monotoneCubicPath,
    setTrajView: (view) => {
      if (view === "grid" || view === "curve") {
        state.trajChartMode = view;
        saveChartMode(view);
        state.trajView = view;
        renderTrajectories();
      } else if (view === "list") {
        state.trajView = "list";
        renderTrajectories();
      }
    },
    compactCache,
    trajectoryState: () => ({ loading: state.trajLoading, loaded: state.trajLoaded, error: state.trajError, range: state.trajRange, view: state.trajView, chartMode: state.trajChartMode, data: state.trajData }),
    compactionState: () => ({ compacting: state.compacting, feedback: state.compactFeedback }),
  };
})();
