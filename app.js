/* ============================================================
   AI 비서실 대시보드
   - 로그인 게이트: 구글 ID 토큰 → 릴레이 세션(24h)을 sessionStorage에만 저장
   - 탭 1: 비서실 지시 (25초 폴링, 보이면 즉시 ack)
   - 탭 2: 에이전트 채팅방 (28초 피드 동기화, 자동 회의 4/6/8턴)
   비밀값은 이 파일에 없습니다. 클라이언트 ID와 릴레이 주소만 config.js에서 읽습니다.
   ============================================================ */
(function () {
  "use strict";

  var cfg = window.AI_OFFICE_CONFIG || {};
  var PLACEHOLDER = /(PUT_|YOUR_|REPLACE|CHANGE_ME)/i;
  var LS = {
    session: "ai_office_session",
    mode: "ai_office_mode",
    turns: "ai_office_turns",
    target: "ai_office_target",
    agent: "ai_office_agent",
    roster: "ai_office_roster"
  };
  var FEED_MS = 28000;
  var ASK_MS = 25000;
  var REVIEW_MS = 4000;
  var REVIEWER_SOURCES = ["gemini", "bird", "grok"];
  // 에이전트 5명: 답변자(answered_by) 키를 그대로 씁니다.
  var AGENTS = {
    muse: { source: "agent-room", label: "메타 뮤즈", avatar: "🎭" },
    pickle: { source: "pickle", label: "피클AI", avatar: "🥒" },
    gemini: { source: "gemini", label: "제미나이", avatar: "✨" },
    bird: { source: "bird", label: "버드", avatar: "🐦" },
    grok: { source: "grok", label: "그록", avatar: "⚡" }
  };
  var ROSTERS = {
    default: null,
    review: ["gemini", "bird", "grok"],
    all: ["muse", "pickle", "gemini", "bird", "grok"]
  };
  // GitHub Pages가 insightbriefnews.com 로 리다이렉트하므로 두 origin 모두 정상입니다.
  var DASHBOARD_ORIGINS = ["https://insightbriefnews.com", "https://hoppe00lg-byte.github.io"];

  var state = {
    session: null,
    tab: "room",
    mode: "once",
    turns: 4,
    target: "agent-room",
    agent: "muse",
    roster: "default",
    items: [],
    counts: null,
    feedTimer: null,
    askTimer: null,
    reviewTimer: null,
    acked: {},
    demo: false,
    sending: false,
    lastSync: null
  };

  function $(id) { return document.getElementById(id); }
  function isPlaceholder(value) { return !value || PLACEHOLDER.test(String(value)); }
  function trimSlash(value) { return String(value || "").replace(/\/+$/, ""); }

  function store(key, value) {
    try {
      if (value === undefined) { return window.sessionStorage.getItem(key); }
      window.sessionStorage.setItem(key, value);
    } catch (error) { /* private mode */ }
    return null;
  }

  function toast(message, ms) {
    var el = $("toast");
    el.textContent = message;
    el.hidden = false;
    window.clearTimeout(toast._timer);
    toast._timer = window.setTimeout(function () { el.hidden = true; }, ms || 3200);
  }

  function show(id) {
    ["screen-setup", "screen-login", "screen-app"].forEach(function (name) {
      var el = $(name);
      if (el) { el.classList.toggle("hidden", name !== id); }
    });
  }

  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function clock(iso) {
    if (!iso) { return ""; }
    var date = new Date(iso);
    if (isNaN(date.getTime())) { return ""; }
    return pad(date.getHours()) + ":" + pad(date.getMinutes());
  }

  function stripHeader(text) {
    return String(text || "")
      .replace(/^\[자동 회의\s+\d+\s*\/\s*\d+\]\s*(주제\s*:\s*)?/, "")
      .trim();
  }

  /* ------------------------------------------------------- api */
  function ApiError(status, message) {
    this.status = status;
    this.message = message;
  }

  async function api(path, options) {
    options = options || {};
    if (state.demo) { throw new ApiError(0, "데모 모드입니다"); }
    var base = trimSlash(cfg.relayBaseUrl);
    var headers = { Accept: "application/json" };
    if (options.body) { headers["Content-Type"] = "application/json"; }
    if (state.session && state.session.token) {
      headers.Authorization = "Bearer " + state.session.token;
    }
    var controller = new AbortController();
    var timer = window.setTimeout(function () { controller.abort(); }, options.timeout || 25000);
    var response;
    try {
      response = await fetch(base + path, {
        method: options.method || "GET",
        headers: headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        cache: "no-store"
      });
    } catch (error) {
      throw new ApiError(0, "릴레이에 연결하지 못했습니다. Render가 잠들었으면 첫 요청이 30초쯤 걸립니다.");
    } finally {
      window.clearTimeout(timer);
    }
    if (response.status === 401) {
      signOut("세션이 만료되었습니다. 다시 로그인해 주세요.");
      throw new ApiError(401, "unauthorized");
    }
    var payload = null;
    try { payload = await response.json(); } catch (error) { payload =null; }
    if (response.status === 429) {
      var retry = response.headers.get("Retry-After") || (payload && payload.retry_after) || 30;
      throw new ApiError(429, "요청이 너무 많습니다. " + retry + "초 뒤에 다시 시도해 주세요.");
    }
    if (!response.ok) {
      var detail = payload && payload.detail ? payload.detail : "HTTP " + response.status;
      throw new ApiError(response.status, typeof detail === "string" ? detail : "요청이 거부되었습니다");
    }
    return payload;
  }

  /* ------------------------------------------------------- session */
  function readSession() {
    var raw = store(LS.session);
    if (!raw) { return null; }
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) { return null; }
      if (parsed.exp && parsed.exp * 1000 < Date.now()) { return null; }
      return parsed;
    } catch (error) { return null; }
  }

  function writeSession(payload) {
    var session = {
      token: payload.session_token,
      email: payload.email || "",
      name: payload.name || "",
      exp: Math.floor(Date.now() / 1000) + (payload.ttl_seconds || 86400)
    };
    state.session = session;
    store(LS.session, JSON.stringify(session));
  }

  function signOut(message) {
    state.session = null;
    stopTimers();
    try { window.sessionStorage.removeItem(LS.session); } catch (error) { /* noop */ }
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try { window.google.accounts.id.disableAutoSelect(); } catch (error) { /* noop */ }
    }
    showLogin(message || "");
  }

  /* ------------------------------------------------------- setup */
  var relayHealth = null;

  function setupItems() {
    return [
      {
        name: "GOOGLE_CLIENT_ID",
        desc: "구글 로그인 버튼을 만드는 공개 값",
        where: "Render 환경변수 + config.js",
        ok: !isPlaceholder(cfg.googleClientId),
        note: ""
      },
      {
        name: "ALLOWED_EMAILS",
        desc: "로그인을 허용할 구글 이메일 (콤마 구분)",
        where: "Render 환경변수",
        ok: !!(relayHealth && relayHealth.configured && relayHealth.configured.allowed_emails),
        note: relayHealth ? "설정 필요" : "서버에서만 확인"
      },
      {
        name: "대시보드 주소",
        desc: "Google OAuth 승인된 JavaScript 원본 + ALLOWED_ORIGINS",
        where: "Google Cloud + Render",
        ok: DASHBOARD_ORIGINS.indexOf(window.location.origin) >= 0,
        note: ""
      },
      {
        name: "Render 주소",
        desc: "릴레이 서버 주소 (config.js의 relayBaseUrl)",
        where: "config.js + 뮤즈 프롬프트",
        ok: !!(relayHealth && relayHealth.ok) || !isPlaceholder(cfg.relayBaseUrl),
        note: ""
      }
    ];
  }

  function renderSetup() {
    var list = $("setup-list");
    var items = setupItems();
    list.innerHTML = "";
    var done = 0;
    items.forEach(function (item, index) {
      if (item.ok) { done += 1; }
      var li = document.createElement("li");
      var num = document.createElement("span");
      num.className = "num";
      num.textContent = pad(index + 1);
      var body = document.createElement("div");
      var name = document.createElement("div");
      name.className = "name";
      name.textContent = item.name;
      var desc = document.createElement("div");
      desc.className = "desc";
      desc.textContent = item.desc + " · " + item.where;
      body.appendChild(name);
      body.appendChild(desc);
      var chip = document.createElement("span");
      chip.className = "chip " + (item.ok ? "ok" : "todo");
      chip.textContent = item.ok ? "완료" : (item.note || "필요");
      li.appendChild(num);
      li.appendChild(body);
      li.appendChild(chip);
      list.appendChild(li);
    });
    $("setup-count").textContent = done + " / 4";
  }

  async function probeRelay() {
    if (isPlaceholder(cfg.relayBaseUrl)) { return; }
    try {
      var response = await fetch(trimSlash(cfg.relayBaseUrl) + "/healthz", { cache: "no-store" });
      if (!response.ok) { return; }
      relayHealth = await response.json();
      renderSetup();
    } catch (error) { /* relay asleep or absent — the checklist still shows */ }
  }

  /* ------------------------------------------------------- login */
  function showLogin(message) {
    show("screen-login");
    $("login-hint").textContent = message || "구글 계정으로 계속하기";
    whenGoogleReady(function (ok) {
      if (!ok) {
        $("login-hint").textContent = "구글 로그인 스크립트를 불러오지 못했습니다. 새로고침해 주세요.";
        return;
      }
      try {
        window.google.accounts.id.initialize({
          client_id: cfg.googleClientId,
          callback: onCredential,
          auto_select: false,
          cancel_on_tap_outside: true
        });
        window.google.accounts.id.renderButton($("google-button"), {
          theme: "outline",
          size: "large",
          text: "signin_with",
          shape: "rectangular",
          logo_alignment: "left",
          locale: "ko",
          width: 300
        });
      } catch (error) {
        $("login-hint").textContent = "구글 클라이언트 ID를 확인해 주세요: " + error.message;
      }
    });
  }

  function whenGoogleReady(callback, attempt) {
    attempt = attempt || 0;
    if (window.google && window.google.accounts && window.google.accounts.id) {
      callback(true);
      return;
    }
    if (attempt > 40) { callback(false); return; }
    window.setTimeout(function () { whenGoogleReady(callback, attempt + 1); }, 250);
  }

  async function onCredential(response) {
    if (!response || !response.credential) { return; }
    try {
      var payload = await api("/api/auth/google", {
        method: "POST",
        body: { credential: response.credential },
        timeout: 30000
      });
      writeSession(payload);
      enterApp();
    } catch (error) {
      if (error.status === 401 || error.status === 403 || error.status === 503) {
        $("login-hint").textContent = error.message;
      } else {
        toast(error.message);
      }
    }
  }

  /* ------------------------------------------------------- app shell */
  function enterApp() {
    show("screen-app");
    $("who-email").textContent = state.session ? state.session.email : "";
    state.mode = store(LS.mode) === "meeting" ? "meeting" : (store(LS.mode) === "review" ? "review" : "once");
    var savedTurns = parseInt(store(LS.turns) || "4", 10);
    state.turns = [4, 6, 8].indexOf(savedTurns) >= 0 ? savedTurns : 4;
    state.target = store(LS.target) === "pickle" ? "pickle" : "agent-room";
    var savedAgent = store(LS.agent);
    state.agent = AGENTS[savedAgent] ? savedAgent : "muse";
    var savedRoster = store(LS.roster);
    state.roster = ROSTERS.hasOwnProperty(savedRoster) ? savedRoster : "default";
    syncModeUI();
    syncTargetUI();
    switchTab(state.tab);
    loadFeed(true);
    startTimers();
  }

  function startTimers() {
    stopTimers();
    state.feedTimer = window.setInterval(function () {
      if (state.tab === "room" && document.visibilityState === "visible") { loadFeed(); }
    }, FEED_MS);
    state.askTimer = window.setInterval(function () {
      if (state.tab === "ask" && document.visibilityState === "visible") { loadFeed(); }
    }, ASK_MS);
  }

  function stopTimers() {
    if (state.feedTimer) { window.clearInterval(state.feedTimer); state.feedTimer = null; }
    if (state.askTimer) { window.clearInterval(state.askTimer); state.askTimer = null; }
    if (state.reviewTimer) { window.clearTimeout(state.reviewTimer); state.reviewTimer = null; }
  }

  function switchTab(tab) {
    state.tab = tab;
    $("pane-room").hidden = tab !== "room";
    $("pane-ask").hidden = tab !== "ask";
    $("pane-approvals").hidden = tab !== "approvals";
    $("tab-btn-room").classList.toggle("is-active", tab === "room");
    $("tab-btn-ask").classList.toggle("is-active", tab === "ask");
    $("tab-btn-approvals").classList.toggle("is-active", tab === "approvals");
    $("app-title").textContent = tab === "room" ? "에이전트 채팅방" : (tab === "approvals" ? "승인 대기" : "비서실 지시");
    if (state.session) { loadFeed(); }
  }

  /* ------------------------------------------------------- feed */
  async function loadFeed(initial) {
    if (state.demo) { renderAll(); return; }
    try {
      var data = await api("/api/agent-chat/feed?limit=80");
      state.items = data.items || [];
      state.counts = data.counts || null;
      state.lastSync = new Date();
      renderAll();
      acknowledge();
      quickFollow();
    } catch (error) {
      if (error.status === 401) { return; }
      if (!initial) { setSync("연결 실패 · " + error.message, true); }
      else { toast(error.message, 5000); }
    }
  }

  function setSync(text, failed) {
    var el = $("sync-time");
    el.textContent = text;
    el.style.color = failed ? "#b3261e" : "";
  }

  function acknowledge() {
    if (state.demo) { return; }
    var targets = state.items.filter(function (item) {
      return item.status === "done" && !item.acked && !state.acked[item.id];
    }).slice(0, 6);
    targets.forEach(function (item) {
      state.acked[item.id] = true;
      api("/api/muse-chat/ack", { method: "POST", body: { id: item.id } }).catch(function () {
        delete state.acked[item.id];
      });
    });
  }

  function renderAll() {
    renderRoom();
    renderAsk();
    renderApprovals();
    updateStatus();
    setSync(state.lastSync ? "동기화 " + clock(state.lastSync.toISOString()) : "동기화 대기");
  }

  function badge(text, done) {
    var el = document.createElement("div");
    el.className = "relay-badge" + (done ? " done" : "");
    el.textContent = text;
    return el;
  }

  function sideOf(item) {
    var side = item && item.answered_by;
    return AGENTS[side] ? side : "muse";
  }

  function bubble(side, text, options) {
    options = options || {};
    var info = AGENTS[side] || AGENTS.muse;
    var wrap = document.createElement("div");
    wrap.className = "msg " + (side === "me" ? "right" : "left");
    var avatar = document.createElement("div");
    avatar.className = "avatar " + side;
    avatar.textContent = side === "me" ? "나" : info.avatar;
    var stack = document.createElement("div");
    stack.className = "stack";
    var who = document.createElement("div");
    who.className = "who-label";
    who.textContent = side === "me" ? "나" : info.label;
    stack.appendChild(who);
    if (options.chip) {
      var chip = document.createElement("span");
      chip.className = "meeting-chip";
      chip.textContent = options.chip;
      stack.appendChild(chip);
    }
    var body = document.createElement("div");
    body.className = "bubble " + side + (options.pending ? " pending" : "");
    body.textContent = text;
    stack.appendChild(body);
    if (options.meta) {
      var meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = options.meta;
      stack.appendChild(meta);
    }
    wrap.appendChild(avatar);
    wrap.appendChild(stack);
    return wrap;
  }

  function renderRoom() {
    var feed = $("feed");
    var nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    feed.innerHTML = "";
    var items = state.items.slice(-60);
    if (!items.length) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "아직 대화가 없습니다. 아래에 회의 주제를 적고 🤝 자동 회의를 켜 보세요.";
      feed.appendChild(empty);
      return;
    }
    var lastPending = null;
    items.forEach(function (item) { if (item.status === "pending") { lastPending = item; } });

    items.forEach(function (item) {
      var isRelayTurn = item.meeting_id && (item.turn_index || 1) >= 2;
      if (isRelayTurn) {
        var targetInfo = AGENTS[sideOf(item)] || AGENTS.muse;
        var target = item.target_label || targetInfo.label;
        var waiting = item.status === "pending";
        feed.appendChild(badge(
          "🤝 회의 " + item.turn_index + "/" + item.max_turns + " · " + target +
            (waiting ? "에게 전달 중" : " 답변"),
          !waiting
        ));
      } else {
        var chip = item.meeting_id
          ? "🤝 회의 " + (item.turn_index || 1) + "/" + item.max_turns
          : "";
        feed.appendChild(bubble("me", stripHeader(item.message), {
          chip: chip,
          meta: clock(item.created_at)
        }));
      }
      if (item.reply) {
        feed.appendChild(bubble(sideOf(item), item.reply, {
          meta: clock(item.replied_at)
        }));
      }
    });

    if (lastPending && !state.demo) {
      var pendingSide = sideOf(lastPending);
      var pendingInfo = AGENTS[pendingSide] || AGENTS.muse;
      var target2 = lastPending.target_label || pendingInfo.label;
      var typingWrap = document.createElement("div");
      typingWrap.className = "msg left";
      var avatar = document.createElement("div");
      avatar.className = "avatar " + pendingSide;
      avatar.textContent = pendingInfo.avatar;
      var stack = document.createElement("div");
      stack.className = "stack";
      var who = document.createElement("div");
      who.className = "who-label";
      who.textContent = target2 + " 답변 중";
      var typing = document.createElement("div");
      typing.className = "typing";
      typing.innerHTML = "<span></span><span></span><span></span>";
      stack.appendChild(who);
      stack.appendChild(typing);
      typingWrap.appendChild(avatar);
      typingWrap.appendChild(stack);
      feed.appendChild(typingWrap);
    }

    if (nearBottom) { feed.scrollTop = feed.scrollHeight; }
  }

  function renderAsk() {
    var list = $("ask-list");
    var mine = state.items.filter(function (item) {
      if (item.meeting_id && (item.turn_index || 1) >= 2) { return false; }
      return state.demo || (item.requested_by && state.session && item.requested_by === state.session.email);
    });
    mine = mine.slice(-30).reverse();
    $("ask-count").textContent = String(mine.length);
    list.innerHTML = "";
    if (!mine.length) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "보낸 지시가 없습니다. 대상을 고르고 한 번만 물어보세요.";
      list.appendChild(empty);
      return;
    }
    mine.forEach(function (item) {
      var card = document.createElement("div");
      card.className = "ask-card";
      var top = document.createElement("div");
      top.className = "top";
      var left = document.createElement("span");
      left.textContent = (item.target_label || "") + " · " + clock(item.created_at) +
        (item.meeting_id ? " · 회의 " + item.turn_index + "/" + item.max_turns : "");
      var right = document.createElement("span");
      right.textContent = item.status === "done" ? "답변 도착" : "대기 중";
      top.appendChild(left);
      top.appendChild(right);
      var question = document.createElement("div");
      question.className = "q";
      question.textContent = stripHeader(item.message);
      card.appendChild(top);
      card.appendChild(question);
      if (item.reply) {
        var answer = document.createElement("div");
        answer.className = "a " + (item.answered_by || "");
        answer.textContent = item.reply;
        card.appendChild(answer);
      }
      list.appendChild(card);
    });
  }


  function approvalItems() {
    var decided = {};
    state.items.forEach(function (item) {
      var m = String(item.message || "").match(/^\[승인결정\]\s*(\S+)\s+(승인|반려)/);
      if (m) { decided[m[1]] = m[2]; }
    });
    return state.items.filter(function (item) {
      return /^\[승인요청\]/.test(String(item.message || "")) && !decided[item.id];
    });
  }

  function renderApprovals() {
    var list = $("approval-list");
    if (!list) { return; }
    var items = approvalItems();
    $("approval-count").textContent = String(items.length);
    $("approval-list-count").textContent = String(items.length);
    list.innerHTML = "";
    if (!items.length) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "승인 대기 항목이 없습니다.";
      list.appendChild(empty);
      return;
    }
    items.forEach(function (item) {
      var card = document.createElement("div");
      card.className = "ask-card";
      var head = document.createElement("div");
      head.className = "ask-head";
      head.textContent = "승인 요청 · " + clock(item.created_at);
      var body = document.createElement("div");
      body.className = "ask-question";
      body.style.whiteSpace = "pre-wrap";
      body.textContent = String(item.message || "").replace(/^\[승인요청\]\s*/, "");
      var row = document.createElement("div");
      row.style.display = "flex"; row.style.gap = "8px"; row.style.marginTop = "10px";
      ["승인", "반려"].forEach(function (decision) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn " + (decision === "승인" ? "primary" : "ghost");
        btn.textContent = decision === "승인" ? "✅ 승인" : "⛔ 반려";
        btn.addEventListener("click", function () { decideApproval(item, decision, btn); });
        row.appendChild(btn);
      });
      card.appendChild(head); card.appendChild(body); card.appendChild(row);
      list.appendChild(card);
    });
  }

  async function decideApproval(item, decision, btn) {
    if (state.demo) { toast("데모 미리보기입니다."); return; }
    btn.disabled = true;
    try {
      await api("/api/muse-chat/send", {
        method: "POST",
        body: { message: "[승인결정] " + item.id + " " + decision + "\n" + String(item.message || "").slice(0, 200), source: "agent-room", meeting_turns: 1 }
      });
      toast(decision + " 전달했습니다.");
      await loadFeed(true);
    } catch (error) {
      btn.disabled = false;
      toast(error.message, 5000);
    }
  }

  function updateStatus() {
    var pending = state.items.filter(function (item) { return item.status === "pending"; });
    var line = $("status-line");
    if (!pending.length) {
      line.textContent = "대기 없음 · 새 지시를 보내면 여기로 옵니다";
      return;
    }
    var last = pending[pending.length - 1];
    var label = last.target_label || "";
    if (last.meeting_id) {
      line.textContent = "🤝 회의 " + last.turn_index + "/" + last.max_turns + " · " + label + " 답변 대기 중";
    } else {
      line.textContent = "🕒 다음 답변을 기다려요 · " + label;
    }
  }

  /* ------------------------------------------------------- sending */
  function hasPendingReviewer() {
    return state.items.some(function (item) {
      return item.status === "pending" && REVIEWER_SOURCES.indexOf(item.source) >= 0;
    });
  }

  // 검수자 답변은 릴레이가 몇 초 안에 채우므로, 대기 중일 때만 짧게 다시 읽습니다.
  function quickFollow() {
    if (state.reviewTimer) { window.clearTimeout(state.reviewTimer); state.reviewTimer = null; }
    if (state.demo || !hasPendingReviewer()) { return; }
    state.reviewTimer = window.setTimeout(function () {
      state.reviewTimer = null;
      if (state.session && document.visibilityState === "visible") { loadFeed(); }
    }, REVIEW_MS);
  }

  async function sendRoom() {
    var text = $("room-text").value.trim();
    if (!text || state.sending) { return; }
    if (state.demo) { toast("데모 미리보기입니다. config.js를 채우면 실제로 전송됩니다."); return; }
    state.sending = true;
    $("btn-room-send").disabled = true;
    try {
      if (state.mode === "review") {
        await api("/api/agent-chat/review", {
          method: "POST",
          body: { message: text, reviewers: ["gemini", "bird", "grok"], topic: text.slice(0, 120) }
        });
      } else if (state.mode === "meeting") {
        var body = {
          message: text,
          source: "agent-room",
          meeting_turns: state.turns,
          topic: text.slice(0, 120)
        };
        var roster = ROSTERS[state.roster];
        if (roster) { body.agents = roster; }
        await api("/api/muse-chat/send", { method: "POST", body: body });
      } else {
        var agent = AGENTS[state.agent] || AGENTS.muse;
        await api("/api/muse-chat/send", {
          method: "POST",
          body: { message: text, source: agent.source, meeting_turns: 1 }
        });
      }
      $("room-text").value = "";
      autoGrow();
      await loadFeed(true);
    } catch (error) {
      toast(error.message, 5000);
    } finally {
      state.sending = false;
      $("btn-room-send").disabled = false;
    }
  }

  async function sendAsk() {
    var text = $("ask-text").value.trim();
    if (!text || state.sending) { return; }
    if (state.demo) { toast("데모 미리보기입니다. config.js를 채우면 실제로 전송됩니다."); return; }
    state.sending = true;
    $("btn-ask-send").disabled = true;
    try {
      await api("/api/muse-chat/send", {
        method: "POST",
        body: { message: text, source: state.target, meeting_turns: 1 }
      });
      $("ask-text").value = "";
      await loadFeed(true);
      toast("보냈습니다. 25초마다 답을 확인합니다.");
    } catch (error) {
      toast(error.message, 5000);
    } finally {
      state.sending = false;
      $("btn-ask-send").disabled = false;
    }
  }

  /* ------------------------------------------------------- UI state */
  function meetingStatus() {
    var turns = state.turns;
    if (state.roster === "review") {
      return "🤝 " + turns + "턴 자동 회의 · 제미나이 → 버드 → 그록 → 제미나이 순서로 이어집니다";
    }
    if (state.roster === "all") {
      return "🤝 " + turns + "턴 자동 회의 · 뮤즈 → 피클 → 제미나이 → 버드 → 그록 순서로 이어집니다";
    }
    return "🤝 " + turns + "턴 자동 회의 · 뮤즈 → 피클 → 뮤즈 순서로 이어집니다";
  }

  function syncModeUI() {
    var mode = state.mode;
    document.querySelectorAll("#mode-toggle .mode").forEach(function (button) {
      button.classList.toggle("is-active", button.dataset.mode === mode);
    });
    $("turn-pills").classList.toggle("hidden", mode !== "meeting");
    $("roster-pills").classList.toggle("hidden", mode !== "meeting");
    $("agent-pills").classList.toggle("hidden", mode !== "once");
    $("review-note").classList.toggle("hidden", mode !== "review");
    document.querySelectorAll("#turn-pills .pill").forEach(function (pill) {
      pill.classList.toggle("is-active", Number(pill.dataset.turns) === state.turns);
    });
    document.querySelectorAll("#agent-pills .pill").forEach(function (pill) {
      pill.classList.toggle("is-active", pill.dataset.agent === state.agent);
    });
    document.querySelectorAll("#roster-pills .pill").forEach(function (pill) {
      pill.classList.toggle("is-active", pill.dataset.roster === state.roster);
    });
    var placeholder = "메시지를 입력하세요";
    var statusText = "다음 답변을 기다려요";
    if (mode === "meeting") {
      placeholder = "회의 주제를 적어 주세요 (" + state.turns + "턴)";
      statusText = meetingStatus();
    } else if (mode === "review") {
      placeholder = "검수받을 기사·제목·문구·썸네일 설명을 붙여넣어 주세요";
      statusText = "🔍 검수 요청 · 제미나이 → 버드 → 그록 3명이 각자 담당 영역만 판정";
    } else if (state.agent !== "muse") {
      statusText = "🕒 " + AGENTS[state.agent].label + "에게 1회 질문";
    }
    $("room-text").placeholder = placeholder;
    $("status-line").textContent = statusText;
  }

  function syncTargetUI() {
    document.querySelectorAll("#ask-target .seg").forEach(function (button) {
      button.classList.toggle("is-active", button.dataset.source === state.target);
    });
  }

  function autoGrow() {
    var area = $("room-text");
    area.style.height = "auto";
    area.style.height = Math.min(area.scrollHeight, 140) + "px";
  }

  /* ------------------------------------------------------- demo */
  function demoItems() {
    var now = Date.now();
    var iso = function (offset) { return new Date(now - offset).toISOString(); };
    return [
      {
        id: "demo1", message: "이번 주 쇼츠 3편 주제를 정해 줘",
        source: "agent-room", status: "done",
        reply: "1) 퇴사 후 실업급여 첫 입금기 2) 개인회생 변제 1년 차에 달라진 것 3) 중국 OEM 견적 비교에서 배운 것. 세 편 모두 30초 안에 결론이 보이게 구성했습니다.",
        created_at: iso(1000 * 60 * 42), replied_at: iso(1000 * 60 * 40),
        acked: true, meeting_id: "demoM", topic: "쇼츠 3편 주제", turn_index: 1, max_turns: 4, turns_left: 3,
        answered_by: "muse", target_label: "메타 뮤즈", requested_by: "me@example.com"
      },
      {
        id: "demo2", message: "[자동 회의 2/4] 주제: 쇼츠 3편 주제\n\n직전 의견 — 메타 뮤즈:\n\"세 편 모두 30초 안에 결론...\"",
        source: "pickle", status: "done",
        reply: "실행 관점에서 1번은 통장 캡처가 필요해서 위험합니다. 화면은 모자이크 처리하고, 2번은 공고문 링크를 고정 댓글에 두는 편이 안전합니다. 3번은 실제 견적서 숫자를 쓰지 말고 비율로만 보여 주세요.",
        created_at: iso(1000 * 60 * 39), replied_at: iso(1000 * 60 * 33),
        acked: true, meeting_id: "demoM", topic: "쇼츠 3편 주제", turn_index: 2, max_turns: 4, turns_left: 2,
        answered_by: "pickle", target_label: "피클AI", requested_by: "auto-meeting"
      },
      {
        id: "demo3", message: "[자동 회의 3/4] 주제: 쇼츠 3편 주제\n\n직전 의견 — 피클AI:\n\"실행 관점에서 1번은...\"",
        source: "agent-room", status: "pending", reply: null,
        created_at: iso(1000 * 60 * 12), replied_at: null,
        acked: false, meeting_id: "demoM", topic: "쇼츠 3편 주제", turn_index: 3, max_turns: 4, turns_left: 1,
        answered_by: "muse", target_label: "메타 뮤즈", requested_by: "auto-meeting"
      },
      {
        id: "demo4", message: "검수 요청: 「생산자물가 두 달째 내림세」 기사 제목과 요약, 썸네일 문구",
        source: "gemini", status: "done",
        reply: "판정: 수정 필요\n1. [제목] '두 달째 내림세'는 통계표 기준으로 확인 필요 → '생산자물가 0.2% 하락'처럼 수치를 넣은 제목으로 고치세요.\n2. [썸네일] 문구가 12자를 넘으면 글자 넘침 위험 → 7자 이내로 줄이세요.\n근거: 첨부된 요약문 외 원문 통계표는 확인 불가",
        created_at: iso(1000 * 60 * 6), replied_at: iso(1000 * 60 * 5), acked: true,
        meeting_id: "demoR", topic: "생산자물가 기사 검수", turn_index: 1, max_turns: 3, turns_left: 2,
        answered_by: "gemini", target_label: "제미나이", requested_by: "me@example.com"
      },
      {
        id: "demo5", message: "[자동 회의 2/3] 주제: 생산자물가 기사 검수\n\n직전 의견 — 제미나이:\n\"판정: 수정 필요...\"",
        source: "bird", status: "done",
        reply: "판정: 통과\n1. [제목] 네이버 블로그 제목 길이 기준 충족, 금지 표현 없음.\n2. [태그] #생산자물가 #물가 처럼 2~3개만 유지하고 중복 태그는 빼세요.\n근거: 첨부 초안 기준 (실제 게시물 중복 여부는 확인 불가)",
        created_at: iso(1000 * 60 * 5), replied_at: iso(1000 * 60 * 4), acked: true,
        meeting_id: "demoR", topic: "생산자물가 기사 검수", turn_index: 2, max_turns: 3, turns_left: 1,
        answered_by: "bird", target_label: "버드", requested_by: "auto-meeting"
      },
      {
        id: "demo6", message: "[자동 회의 3/3] 주제: 생산자물가 기사 검수\n\n직전 의견 — 버드:\n\"판정: 통과...\"",
        source: "grok", status: "done",
        reply: "HOLD\n이유: 첫 줄에 핵심 숫자가 없어 스크롤을 멈추게 하기 어렵습니다.\n첫 줄 제안: 생산자물가가 두 달 연속 내렸습니다. 다음 달 요금 인하로 이어질까요? (실시간 트렌드는 확인 불가)",
        created_at: iso(1000 * 60 * 4), replied_at: iso(1000 * 60 * 3), acked: true,
        meeting_id: "demoR", topic: "생산자물가 기사 검수", turn_index: 3, max_turns: 3, turns_left: 0,
        answered_by: "grok", target_label: "그록", requested_by: "auto-meeting"
      }
    ];
  }

  function enterDemo() {
    state.demo = true;
    state.session = { email: "demo@preview", name: "미리보기" };
    state.items = demoItems();
    state.lastSync = new Date();
    show("screen-app");
    $("who-email").textContent = "데모 미리보기";
    syncModeUI();
    syncTargetUI();
    switchTab("room");
    renderAll();
    setSync("데모 · 실제 연결 아님", false);
    toast("데모 미리보기입니다. 실제 데이터는 없습니다.", 4000);
  }

  /* ------------------------------------------------------- wiring */
  function bind() {
    $("tab-btn-room").addEventListener("click", function () { switchTab("room"); });
    $("tab-btn-ask").addEventListener("click", function () { switchTab("ask"); });
    $("tab-btn-approvals").addEventListener("click", function () { switchTab("approvals"); });
    $("btn-logout").addEventListener("click", function () {
      if (state.demo) { state.demo = false; state.session = null; bootstrap(); return; }
      signOut("");
    });
    $("btn-room-send").addEventListener("click", sendRoom);
    $("btn-ask-send").addEventListener("click", sendAsk);
    $("btn-preview").addEventListener("click", enterDemo);

    $("room-text").addEventListener("input", autoGrow);
    $("room-text").addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        sendRoom();
      }
    });

    $("mode-toggle").addEventListener("click", function (event) {
      var button = event.target.closest(".mode");
      if (!button) { return; }
      var mode = button.dataset.mode;
      state.mode = (mode === "meeting" || mode === "review") ? mode : "once";
      store(LS.mode, state.mode);
      syncModeUI();
    });

    $("agent-pills").addEventListener("click", function (event) {
      var pill = event.target.closest(".pill");
      if (!pill) { return; }
      state.agent = AGENTS[pill.dataset.agent] ? pill.dataset.agent : "muse";
      store(LS.agent, state.agent);
      syncModeUI();
    });

    $("roster-pills").addEventListener("click", function (event) {
      var pill = event.target.closest(".pill");
      if (!pill) { return; }
      var roster = pill.dataset.roster;
      state.roster = ROSTERS.hasOwnProperty(roster) ? roster : "default";
      store(LS.roster, state.roster);
      syncModeUI();
    });

    $("turn-pills").addEventListener("click", function (event) {
      var pill = event.target.closest(".pill");
      if (!pill) { return; }
      state.turns = Number(pill.dataset.turns) || 4;
      store(LS.turns, String(state.turns));
      syncModeUI();
    });

    $("ask-target").addEventListener("click", function (event) {
      var button = event.target.closest(".seg");
      if (!button) { return; }
      state.target = button.dataset.source === "pickle" ? "pickle" : "agent-room";
      store(LS.target, state.target);
      syncTargetUI();
    });

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && state.session && !state.demo) { loadFeed(); }
    });
  }

  function bootstrap() {
    state.session = readSession();
    state.tab = "room";
    stopTimers();
    if (/[?&]demo=1/.test(window.location.search)) {
      enterDemo();
      return;
    }
    if (isPlaceholder(cfg.googleClientId) || isPlaceholder(cfg.relayBaseUrl)) {
      renderSetup();
      show("screen-setup");
      probeRelay();
      return;
    }
    if (state.session) { enterApp(); return; }
    showLogin("");
  }

  bind();
  bootstrap();
})();
