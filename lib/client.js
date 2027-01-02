window.__ModuleLoader__.load({ id: "dsh-next-suggestion", factory: (require) => { var module = { exports: {} }; var exports = module.exports;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/client/index.tsx
var index_exports = {};
__export(index_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(index_exports);
var import_react = require("react");

// lib/shared.js
var PLUGIN_NAME = "dsh-next-suggestion";
var INSIGHT_KIND = "insight";
var base = "/_plugins/" + PLUGIN_NAME;
var SUGGESTION_PATH = base + "/suggestion";
var SETTINGS_PATH = base + "/settings";
var SESSION_PARAM = "session";
function sessionURL(endpoint, sessionId = "") {
  return sessionId ? endpoint + "?" + SESSION_PARAM + "=" + encodeURIComponent(sessionId) : endpoint;
}
var CANCEL_HEADER = "x-dsh-cancel-suggestion";
var SESSION_AUTO_HEADER = "x-dsh-session-auto-send";
var SESSION_HOURS_HEADER = "x-dsh-session-follow-hours";
var SESSION_ON = "on";
var SESSION_OFF = "off";
var SESSION_INHERIT = "inherit";
var POLL_MS = 1200;
var MINUTE_MS = 6e4;
var HOUR_MS = 60 * MINUTE_MS;
var RETRY_TEXT = "\u7EE7\u7EED";
var DEFAULT_AUTO_FOLLOW_HOURS = 24;
var MIN_AUTO_FOLLOW_HOURS = 1;
var MAX_AUTO_FOLLOW_HOURS = 720;
function parseSessionHours(raw) {
  const hours = Number(raw);
  if (typeof raw === "string" && String(hours) === raw && Number.isInteger(hours) && hours >= MIN_AUTO_FOLLOW_HOURS && hours <= MAX_AUTO_FOLLOW_HOURS) return hours;
}
var DEFAULT_AUTO_ANSWER_MINUTES = 3;
var MIN_AUTO_ANSWER_MINUTES = 1;
var MAX_AUTO_ANSWER_MINUTES = 1440;
var RETRY_MINUTES = { key: "modelRetryMinutes", min: 1, max: 1440, initial: 2 };
var RETRY_COUNT = { key: "modelRetryCount", min: 5, max: MAX_AUTO_FOLLOW_HOURS * 60, initial: 5 };
function retryValue(field, value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= field.min && number <= field.max ? number : field.initial;
}

// src/client/status.js
function followClockTime(ms) {
  if (!Number.isFinite(ms)) return "--:--";
  const minutes = Math.max(0, Math.ceil(ms / MINUTE_MS));
  return [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, "0")).join(":");
}
function remainingTime(ms) {
  if (ms <= 0) return "\u5DF2\u5230\u671F";
  if (ms < MINUTE_MS) return "\u8FD8\u5269\u4E0D\u5230 1 \u5206\u949F";
  const minutes = Math.ceil(ms / MINUTE_MS);
  if (minutes < 60) return `\u8FD8\u5269 ${minutes} \u5206\u949F`;
  return `\u8FD8\u5269 ${Math.floor(minutes / 60)} \u5C0F\u65F6 ${String(minutes % 60).padStart(2, "0")} \u5206\u949F`;
}
var stages = {
  main: "\u4E3B\u4F1A\u8BDD\u6267\u884C\u4E2D",
  queued: "\u51C6\u5907\u751F\u6210\u5EFA\u8BAE",
  "waiting-main": "\u7B49\u5F85\u4E3B\u4F1A\u8BDD\u7A7A\u95F2",
  "waiting-children": "\u7B49\u5F85\u5B50\u4EFB\u52A1\u7ED3\u675F",
  context: "\u6B63\u5728\u8BFB\u53D6\u4F1A\u8BDD\u8BB0\u5F55",
  intent: "\u6B63\u5728\u68B3\u7406\u5386\u53F2\u8981\u6C42",
  classify: "\u6B63\u5728\u786E\u8BA4\u9879\u76EE\u76EE\u6807",
  code: "\u6B63\u5728\u8BFB\u53D6\u4EE3\u7801\u6539\u52A8",
  plan: "\u6B63\u5728\u751F\u6210\u5EFA\u8BAE",
  "code-review": "\u6B63\u5728\u68C0\u67E5\u4EE3\u7801\u6539\u52A8",
  select: "\u6B63\u5728\u6311\u9009\u8DDF\u8FDB\u95EE\u9898",
  review: "\u6B63\u5728\u590D\u6838\u5EFA\u8BAE",
  reason: "\u6B63\u5728\u6838\u5B9E\u590D\u6838\u610F\u89C1",
  rewrite: "\u6B63\u5728\u91CD\u5199\u5EFA\u8BAE",
  synthesize: "\u6B63\u5728\u7EFC\u5408\u591A\u4E2A\u7248\u672C",
  "final-review": "\u6B63\u5728\u7EC8\u5BA1\u5EFA\u8BAE",
  finalize: "\u6B63\u5728\u6574\u7406\u5224\u65AD\u7ED3\u679C"
};
var reasons = {
  "user-stop": "\u5DF2\u6309\u8981\u6C42\u505C\u6B62",
  "turn-stopped": "\u4F1A\u8BDD\u5DF2\u505C\u6B62",
  "no-project": "\u5F53\u524D\u6CA1\u6709\u9879\u76EE\u4EFB\u52A1",
  "native-active": "\u539F\u751F\u76EE\u6807\u4ECD\u5728\u63A8\u8FDB",
  "native-paused": "\u539F\u751F\u76EE\u6807\u5DF2\u6682\u505C",
  "retry-exhausted": "\u91CD\u8BD5\u6B21\u6570\u5DF2\u7528\u5B8C",
  "retry-expired": "\u81EA\u52A8\u8DDF\u8FDB\u5DF2\u5230\u671F",
  "retry-cancelled": "\u5DF2\u53D6\u6D88\u91CD\u8BD5"
};
var emptyKinds = { complete: "\u4EFB\u52A1\u5DF2\u5B8C\u6210", blocked: "\u5176\u4F59\u5DE5\u4F5C\u9700\u8981\u4EBA\u5DE5\u5904\u7406", native: "\u7531\u539F\u751F\u76EE\u6807\u63A5\u7BA1", idle: "" };
var noSuggestion = "\u65E0\u4E0B\u4E00\u6B65\u63D0\u793A";
function elapsed(start, now) {
  const seconds = Math.floor((now - start) / 1e3);
  if (!Number.isFinite(start) || !(seconds > 0)) return;
  const minutes = Math.floor(seconds / 60);
  const parts = [];
  if (minutes) parts.push(minutes + " \u5206");
  if (seconds % 60 || !minutes) parts.push(seconds % 60 + " \u79D2");
  return "\u5DF2\u7528 " + parts.join(" ");
}
function suggestionStatus(snapshot, disconnected = false, dismissed = false) {
  const { enabled, status, stage, followupStartedAt, now, modelAttempt, kind, reason } = snapshot;
  if (!enabled) return;
  if (disconnected) return { error: true, label: "\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6\u5EFA\u8BAE\u72B6\u6001\uFF0C\u6B63\u5728\u91CD\u8FDE" };
  if (status === "thinking") {
    const label = stages[stage] ?? stages.plan;
    return {
      active: true,
      title: stage === "main" ? label + "\uFF0C\u7ED3\u675F\u540E\u518D\u5224\u65AD\u4E0B\u4E00\u6B65" : void 0,
      label: modelAttempt > 1 ? label + " \xB7 \u7B2C " + modelAttempt + " \u6B21\u5C1D\u8BD5" : label,
      elapsed: elapsed(followupStartedAt, now)
    };
  }
  if (status === "error") return { error: true, label: "\u5EFA\u8BAE\u751F\u6210\u5931\u8D25" };
  if (status === "idle" && reason === "turn-error") return { error: true, label: "\u4F1A\u8BDD\u51FA\u9519\uFF0C\u672A\u751F\u6210\u5EFA\u8BAE" };
  const stopped = status === "idle" && reason === "turn-stopped";
  if (status === "idle" && !stopped || status === "ready" && dismissed) return { label: "\u7B49\u5F85\u4E0B\u4E00\u8F6E" };
  if (status !== "empty" && !stopped) return;
  if (reason === "retry-sent") return { label: "\u5DF2\u63D0\u4EA4\u91CD\u8BD5" };
  const { lastDecision, seq } = snapshot;
  if (status === "empty" && lastDecision?.seq === seq && Number.isFinite(lastDecision?.sentAfterMs)) {
    return { label: "\u5DF2\u63D0\u4EA4\u5EFA\u8BAE" };
  }
  const detail = reasons[reason] ?? emptyKinds[kind];
  return { label: detail ? noSuggestion + " \xB7 " + detail : noSuggestion };
}

// src/client/index.tsx
var import_jsx_runtime = require("react/jsx-runtime");
var AUTO_ANSWER_SCAN_MS = 500;
var SETTINGS_REFRESH_MS = 3e3;
var SESSION_REQUEST_TIMEOUT_MS = 1e4;
var SESSION_AUTO_CLASS = "dns-session-auto";
var SESSION_TIME_CLASS = "dns-session-time";
var COMPOSER_SELECTOR = "[data-composer-card][data-composer-session]";
var FOLLOW_INFO_ID = PLUGIN_NAME + "-follow-info";
var EMPTY_SNAPSHOT = {
  seq: 0,
  status: "loading",
  text: "",
  updatedAt: 0,
  createdAt: 0,
  deadline: 0,
  now: 0,
  enabled: true,
  sessionAutoSend: false,
  sessionAutoWritable: false,
  autoFollowHours: DEFAULT_AUTO_FOLLOW_HOURS,
  autoSendPending: false
};
var KIND_LABELS = {
  retry: "\u6A21\u578B\u91CD\u8BD5",
  [INSIGHT_KIND]: "\u503C\u5F97\u6838\u5B9E",
  focus: "\u5DF2\u6838\u5BF9\u539F\u8BDD",
  nudge: "\u8DDF\u8FDB\u8FDB\u5EA6",
  independent: "\u63A8\u8FDB\u72EC\u7ACB\u4E8B\u9879",
  confirm: "\u5B8C\u6210\u786E\u8BA4",
  review: "\u6838\u5BF9\u9879\u76EE\u76EE\u6807",
  deliveryError: "\u7EED\u53D1\u5931\u8D25"
};
function GhostPlaceholder({ matched }) {
  const text = matched?.text ?? "";
  if (text === "") return null;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-ghost", "data-next-suggestion-ghost": "", children: text });
}
function createSessionFeeds() {
  const sessions = /* @__PURE__ */ new Map();
  function open(id) {
    const url = sessionURL(SUGGESTION_PATH, id);
    const listeners = /* @__PURE__ */ new Set();
    let state = { id, snapshot: EMPTY_SNAPSHOT };
    let timer;
    let revision = 0;
    function publish(update) {
      state = { ...state, ...update };
      for (const notify of listeners) notify(state);
    }
    function release() {
      if (listeners.size || state.saving) return;
      revision++;
      clearTimeout(timer);
      sessions.delete(id);
    }
    async function refresh() {
      const ticket = ++revision;
      try {
        const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS) });
        if (!response.ok) throw new Error("read failed");
        const snapshot = await response.json();
        if (ticket === revision) publish({ snapshot, disconnected: false });
      } catch {
        if (ticket === revision) publish({ snapshot: { ...state.snapshot, sessionAutoWritable: false }, disconnected: true });
      } finally {
        if (ticket === revision && listeners.size) timer = setTimeout(refresh, POLL_MS);
      }
    }
    async function save(header, value) {
      if (state.saving || !state.snapshot.sessionAutoWritable) return false;
      revision++;
      clearTimeout(timer);
      publish({ saving: true, error: void 0 });
      try {
        const response = await fetch(url, {
          method: "POST",
          keepalive: true,
          signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
          headers: { [header]: value }
        });
        if (!response.ok) throw new Error("write failed");
        if (header === SESSION_AUTO_HEADER) {
          publish({ snapshot: { ...state.snapshot, sessionAutoSend: value === SESSION_ON, autoSendPending: false } });
        }
        return true;
      } catch {
        publish({ error: "\u4F1A\u8BDD\u8BBE\u7F6E\u672A\u80FD\u786E\u8BA4\u4FDD\u5B58\uFF0C\u8BF7\u91CD\u8BD5" });
        return false;
      } finally {
        publish({ saving: false });
        if (listeners.size) void refresh();
        else release();
      }
    }
    function subscribe(listener) {
      listeners.add(listener);
      listener(state);
      if (listeners.size === 1 && !state.saving) void refresh();
      return () => {
        listeners.delete(listener);
        release();
      };
    }
    return { subscribe, save };
  }
  return {
    subscribe(id, listener) {
      const feed = sessions.get(id) ?? open(id);
      sessions.set(id, feed);
      return feed.subscribe(listener);
    },
    setAutoSend(id, checked) {
      return sessions.get(id)?.save(SESSION_AUTO_HEADER, checked ? SESSION_ON : SESSION_OFF);
    },
    setHours(id, hours) {
      return sessions.get(id)?.save(SESSION_HOURS_HEADER, hours === null ? SESSION_INHERIT : String(hours));
    }
  };
}
function useSessionFeed({ feeds, sessionId }) {
  const [state, setState] = (0, import_react.useState)();
  (0, import_react.useEffect)(() => feeds.subscribe(sessionId, setState), [feeds, sessionId]);
  return state?.id === sessionId ? state : { id: sessionId, snapshot: EMPTY_SNAPSHOT };
}
function SessionAutoSend(props) {
  const { snapshot, saving } = useSessionFeed(props);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { className: SESSION_AUTO_CLASS, title: "\u81EA\u52A8\u53D1\u9001\u5EFA\u8BAE", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "input",
      {
        type: "checkbox",
        checked: snapshot.sessionAutoSend === true,
        disabled: !snapshot.enabled || !snapshot.sessionAutoWritable || saving,
        "aria-label": "\u6B64\u4F1A\u8BDD\u81EA\u52A8\u53D1\u9001",
        "aria-busy": saving,
        onChange: (event) => {
          void props.feeds.setAutoSend(props.sessionId, event.target.checked);
        }
      }
    ),
    "\u81EA\u52A8\u53D1\u9001"
  ] });
}
function SessionClock({ sessionId, feeds }) {
  const { snapshot, saving, error, disconnected } = useSessionFeed({ sessionId, feeds });
  const { sessionFollowHours, autoFollowHours, sessionAutoSend, deadline, now, sessionAutoWritable } = snapshot;
  const [draft, setDraft] = (0, import_react.useState)(null);
  const button = (0, import_react.useRef)(null);
  const panel = (0, import_react.useId)();
  if (!snapshot.enabled || sessionFollowHours === void 0) return null;
  const open = draft !== null;
  const hours = sessionFollowHours ?? autoFollowHours;
  const value = parseSessionHours(draft);
  const disabled = saving || !sessionAutoWritable || disconnected;
  const ticking = !disconnected && deadline > 0 && sessionAutoSend;
  const remaining = ticking ? deadline - now : void 0;
  const timing = disconnected ? "\u6B63\u5728\u91CD\u8FDE" : !sessionAutoSend ? "\u81EA\u52A8\u53D1\u9001\u5DF2\u5173\u95ED" : remaining === void 0 ? "\u6B63\u5728\u8BFB\u53D6\u65F6\u9650" : remainingTime(remaining) + "\uFF0C" + localTime.format(deadline) + " \u5230\u671F";
  const close = () => {
    setDraft(null);
    button.current?.focus();
  };
  async function save(next) {
    if (!disabled && await feeds.setHours(sessionId, next)) close();
  }
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: SESSION_TIME_CLASS, onKeyDown: (event) => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (event.key === "Enter") event.stopPropagation();
  }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
      "button",
      {
        type: "button",
        className: "dns-time-toggle",
        ref: button,
        "aria-expanded": open,
        "aria-controls": open ? panel : void 0,
        title: `\u8DDF\u8FDB\u65F6\u9650 ${hours} \u5C0F\u65F6\uFF0C${timing}\uFF0C\u70B9\u51FB\u8BBE\u7F6E`,
        "aria-label": `\u8BBE\u7F6E\u6B64\u4F1A\u8BDD\u7684\u8DDF\u8FDB\u65F6\u957F\uFF0C${timing}`,
        onClick: () => open ? close() : setDraft(String(hours)),
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { role: ticking ? "timer" : void 0, children: followClockTime(remaining) }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-time-arrow", "aria-hidden": "true" })
        ]
      }
    ),
    open && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-time-editor", id: panel, role: "group", "aria-label": "\u6B64\u4F1A\u8BDD\u8DDF\u8FDB\u65F6\u9650", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-time-actions", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [
          "\u6B64\u4F1A\u8BDD",
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "input",
            {
              className: "dns-number",
              type: "number",
              min: MIN_AUTO_FOLLOW_HOURS,
              max: MAX_AUTO_FOLLOW_HOURS,
              step: 1,
              value: draft,
              disabled,
              "aria-label": "\u6B64\u4F1A\u8BDD\u8DDF\u8FDB\u65F6\u957F\uFF08\u5C0F\u65F6\uFF09",
              "aria-invalid": value === void 0,
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (value !== void 0) void save(value);
                }
              }
            }
          ),
          "\u5C0F\u65F6"
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "button",
          {
            type: "button",
            disabled: disabled || value === void 0,
            onClick: () => {
              if (value !== void 0) void save(value);
            },
            children: "\u4FDD\u5B58"
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
          "button",
          {
            type: "button",
            disabled: disabled || sessionFollowHours === null,
            onClick: () => {
              void save(null);
            },
            children: [
              "\u6062\u590D\u5168\u5C40\uFF08",
              autoFollowHours,
              " \u5C0F\u65F6\uFF09"
            ]
          }
        )
      ] }),
      value === void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { role: "alert", children: [
        "\u8BF7\u8F93\u5165 ",
        MIN_AUTO_FOLLOW_HOURS,
        "\u2013",
        MAX_AUTO_FOLLOW_HOURS,
        " \u7684\u6574\u6570"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
        sessionFollowHours === null ? "\u8DDF\u968F\u5168\u5C40" : "\u5355\u72EC\u8BBE\u7F6E",
        " \xB7 ",
        timing
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { children: "\u91CD\u65B0\u52FE\u9009\u81EA\u52A8\u53D1\u9001\u6216\u624B\u52A8\u505C\u6B62\u4F1A\u8BDD\u540E\u91CD\u65B0\u8BA1\u65F6\u3002\u4FEE\u6539\u65F6\u957F\u4E0D\u6539\u53D8\u8BA1\u65F6\u8D77\u70B9\u3002" })
    ] }),
    error && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { role: "alert", children: error })
  ] });
}
function SessionDock(props) {
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-session-dock", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(SessionClock, { sessionId: props.sessionId, feeds: props.feeds }, props.sessionId),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(SuggestionBar, { ...props })
  ] });
}
function SuggestionBar({ sessionId, feeds, inputActions, useInput, ghost }) {
  const { snapshot, disconnected } = useSessionFeed({ feeds, sessionId });
  const [dismissedSeq, setDismissedSeq] = (0, import_react.useState)(-1);
  const [cancelError, setCancelError] = (0, import_react.useState)(false);
  const readDraft = useInput ?? ((selector) => selector(void 0));
  const draft = readDraft((state) => state?.draft ?? "");
  const hasAttachments = readDraft((state) => (state?.attachmentIds?.length ?? 0) > 0);
  const editing = draft.trim() !== "" || hasAttachments;
  const currentSession = (0, import_react.useRef)(sessionId);
  const cancelled = (0, import_react.useRef)(-1);
  const [owner, setOwner] = (0, import_react.useState)(sessionId);
  (0, import_react.useEffect)(() => {
    currentSession.current = sessionId;
    setOwner(sessionId);
    setDismissedSeq(-1);
    setCancelError(false);
    cancelled.current = -1;
  }, [sessionId]);
  const enabled = owner === sessionId && snapshot.enabled;
  const ready = snapshot.status === "ready" && snapshot.text.trim() !== "";
  const visible = ready && enabled && dismissedSeq !== snapshot.seq;
  const pending = visible && snapshot.autoSendPending;
  const inlineEligible = visible && !editing && !disconnected;
  const showBar = visible && editing;
  const retrying = pending && snapshot.retryAt !== void 0;
  const label = [KIND_LABELS[snapshot.kind ?? ""], retrying ? `\u7B2C ${snapshot.retryAttempt}/${snapshot.retryLimit} \u6B21` : snapshot.counts].filter(Boolean).join(" \xB7 ") || "\u540E\u7EED\u5EFA\u8BAE";
  const timeLeft = (snapshot.retryAt ?? 0) - snapshot.now;
  const sendHint = retrying ? timeLeft > 0 ? remainingTime(timeLeft) : "\u7B49\u5F85\u4F1A\u8BDD\u7A7A\u95F2" : "\u5373\u5C06\u81EA\u52A8\u53D1\u9001";
  function cancelSend() {
    const seq = snapshot.seq;
    if (!pending || cancelled.current === seq) return;
    cancelled.current = seq;
    void fetch(sessionURL(SUGGESTION_PATH, sessionId), {
      method: "POST",
      headers: { [CANCEL_HEADER]: String(seq) },
      keepalive: true
    }).then((res) => {
      if (!res.ok) throw new Error("cancel failed");
      if (currentSession.current === sessionId) setCancelError(false);
    }).catch(() => {
      if (currentSession.current !== sessionId || cancelled.current !== seq) return;
      cancelled.current = -1;
      setCancelError(true);
    });
  }
  (0, import_react.useEffect)(() => {
    if (editing) cancelSend();
  }, [editing, pending, snapshot]);
  (0, import_react.useEffect)(() => {
    if (ghost === void 0) return;
    ghost.set(sessionId, inlineEligible ? snapshot.text : null);
  }, [ghost, sessionId, inlineEligible, snapshot.text]);
  (0, import_react.useEffect)(() => {
    if (ghost === void 0) return;
    return () => {
      ghost.set(sessionId, null);
    };
  }, [ghost, sessionId]);
  (0, import_react.useEffect)(() => {
    if (!inlineEligible || inputActions === void 0) return;
    const onKeyDown = (event) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const active = document.activeElement;
      if (active?.closest("." + SESSION_AUTO_CLASS + ", ." + SESSION_TIME_CLASS)) return;
      const card = active instanceof Element ? active.closest(COMPOSER_SELECTOR) : null;
      if (!(card instanceof HTMLElement) || card.dataset.composerSession !== sessionId) return;
      if (event.key === "Tab" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        cancelSend();
        try {
          inputActions.setDraft(snapshot.text);
        } catch {
          return;
        }
        setDismissedSeq(snapshot.seq);
      } else if (event.key === "Escape" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        cancelSend();
        setDismissedSeq(snapshot.seq);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [inlineEligible, inputActions, sessionId, snapshot.text, snapshot.seq, pending]);
  if (!enabled) return null;
  if (cancelError && snapshot.autoSendPending) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-bar", role: "alert", children: "\u672A\u80FD\u64A4\u9500\u81EA\u52A8\u53D1\u9001\uFF0C\u8BF7\u68C0\u67E5\u8FDE\u63A5\u3002" });
  const indicator = suggestionStatus(snapshot, disconnected, dismissedSeq === snapshot.seq);
  if (indicator) {
    return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-hint dns-status", title: indicator.title, "data-next-suggestion": sessionId, "data-error": indicator.error || void 0, children: [
      indicator.active && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-spinner", "aria-hidden": "true" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { role: "status", children: indicator.label }),
      indicator.elapsed && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { role: "timer", children: indicator.elapsed })
    ] });
  }
  if (inlineEligible) {
    return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-hint", "data-next-suggestion": sessionId, children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dns-hint-text", children: [
      label,
      " \xB7 ",
      pending ? `${sendHint}\uFF0CEsc \u53D6\u6D88` : "Tab \u91C7\u7EB3\uFF0CEsc \u5FFD\u7565"
    ] }) });
  }
  if (!showBar) return null;
  function accept() {
    cancelSend();
    const text = snapshot.text;
    try {
      inputActions?.setDraft(text);
    } catch {
      void navigator.clipboard?.writeText(text).catch(() => void 0);
    }
    setDismissedSeq(snapshot.seq);
  }
  function skip() {
    cancelSend();
    setDismissedSeq(snapshot.seq);
  }
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-bar", "data-next-suggestion": sessionId, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-bar-label", title: label, children: KIND_LABELS[snapshot.kind ?? ""] ?? "\u540E\u7EED\u5EFA\u8BAE" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-bar-text", children: snapshot.text }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "dns-bar-accept", onClick: accept, children: "\u91C7\u7EB3\u586B\u5165" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "dns-bar-skip", onClick: skip, children: "\u8DF3\u8FC7" })
  ] });
}
function SettingsRow({ title, description, checked, disabled, onChange }) {
  const control = /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": checked,
      "aria-label": title,
      disabled,
      className: `dns-switch${checked ? " dns-switch-on" : ""}`,
      onClick: () => onChange(!checked),
      children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-switch-thumb" })
    }
  );
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-row", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-copy", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-title", children: title }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-desc", children: description })
    ] }),
    control
  ] });
}
var localTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", hour12: false });
function FollowClock({ subscribe }) {
  const [clock, setClock] = (0, import_react.useState)();
  (0, import_react.useEffect)(() => subscribe(setClock), [subscribe]);
  if (clock === void 0) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-desc", children: "\u6B63\u5728\u8BFB\u53D6\u8DDF\u8FDB\u65F6\u9650\u2026" });
  if (!clock) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-desc", children: "\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6\u8DDF\u8FDB\u65F6\u9650\uFF0C\u6B63\u5728\u91CD\u8BD5\u3002" });
  const { autoSendSince, sessionDeadline, now } = clock;
  if (sessionDeadline === void 0 || autoSendSince === void 0) return null;
  if (!sessionDeadline) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-desc", children: "\u5F53\u524D\u4F1A\u8BDD\u672A\u5F00\u542F\u81EA\u52A8\u53D1\u9001\u3002" });
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-clock", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
      "\u5F53\u524D\u4F1A\u8BDD \xB7 ",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { role: "timer", children: remainingTime(sessionDeadline - now) })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
      localTime.format(autoSendSince),
      " \u5F00\u59CB \xB7 ",
      localTime.format(sessionDeadline),
      " \u5230\u671F"
    ] })
  ] });
}
function RetryInput({ field, label, unit, value, disabled, commit, notify }) {
  const [draft, setDraft] = (0, import_react.useState)(String(value));
  (0, import_react.useEffect)(() => {
    setDraft(String(value));
  }, [value]);
  async function save() {
    const next = Number(draft);
    if (retryValue(field, next) !== next) {
      setDraft(String(value));
      notify(`${label}\u987B\u4E3A ${field.min}\u2013${field.max} \u4E4B\u95F4\u7684\u6574\u6570`);
      return;
    }
    if (next !== value && !await commit(field.key, next, "\u5DF2\u4FDD\u5B58")) setDraft(String(value));
  }
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { className: "dns-set-number", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: label }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "input",
      {
        className: "dns-number",
        type: "number",
        step: 1,
        min: field.min,
        max: field.max,
        "aria-label": `${label}\uFF08${unit}\uFF09`,
        disabled,
        value: draft,
        onChange: (event) => setDraft(event.target.value),
        onBlur: () => {
          void save();
        },
        onKeyDown: (event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-set-unit", children: unit })
  ] });
}
function SettingsSection({ useSettings, save, subscribeClock }) {
  const ready = useSettings((s) => s?.status === "ready");
  const writable = useSettings((s) => s?.writable !== false);
  const enabled = useSettings((s) => s?.value?.enabled !== false);
  const progressOnly = useSettings((s) => s?.value?.progressOnly === true);
  const retryMinutes = useSettings((s) => retryValue(RETRY_MINUTES, s?.value?.modelRetryMinutes));
  const retryCount = useSettings((s) => retryValue(RETRY_COUNT, s?.value?.modelRetryCount));
  const hours = useSettings((s) => {
    const value = Number(s?.value?.autoFollowHours);
    return Number.isFinite(value) && value >= MIN_AUTO_FOLLOW_HOURS && value <= MAX_AUTO_FOLLOW_HOURS ? Math.round(value) : DEFAULT_AUTO_FOLLOW_HOURS;
  });
  const autoAnswer = useSettings((s) => s?.value?.autoAnswer !== false);
  const answerMinutes = useSettings((s) => {
    const value = Number(s?.value?.autoAnswerMinutes);
    return Number.isFinite(value) && value >= MIN_AUTO_ANSWER_MINUTES && value <= MAX_AUTO_ANSWER_MINUTES ? Math.round(value) : DEFAULT_AUTO_ANSWER_MINUTES;
  });
  const autoAnswerFallback = useSettings((s) => s?.value?.autoAnswerFallback !== false);
  const fallbackMinutes = useSettings((s) => {
    const value = Number(s?.value?.autoAnswerFallbackMinutes);
    return Number.isFinite(value) && value >= MIN_AUTO_ANSWER_MINUTES && value <= MAX_AUTO_ANSWER_MINUTES ? Math.round(value) : DEFAULT_AUTO_ANSWER_MINUTES;
  });
  const [busyField, setBusyField] = (0, import_react.useState)(null);
  const [notice, setNotice] = (0, import_react.useState)("");
  const promptAssertions = useSettings((s) => typeof s?.value?.promptAssertions === "string" ? s.value.promptAssertions : "");
  const [hoursText, setHoursText] = (0, import_react.useState)(String(hours));
  const [answerMinutesText, setAnswerMinutesText] = (0, import_react.useState)(String(answerMinutes));
  const [fallbackMinutesText, setFallbackMinutesText] = (0, import_react.useState)(String(fallbackMinutes));
  const [assertionsText, setAssertionsText] = (0, import_react.useState)(promptAssertions);
  (0, import_react.useEffect)(() => {
    setHoursText(String(hours));
  }, [hours]);
  (0, import_react.useEffect)(() => {
    setAnswerMinutesText(String(answerMinutes));
  }, [answerMinutes]);
  (0, import_react.useEffect)(() => {
    setFallbackMinutesText(String(fallbackMinutes));
  }, [fallbackMinutes]);
  (0, import_react.useEffect)(() => {
    setAssertionsText(promptAssertions);
  }, [promptAssertions]);
  const disabled = !ready || !writable || busyField !== null;
  async function commit(field, value, okText) {
    setBusyField(field);
    setNotice("");
    let ok = false;
    try {
      ok = await save(field, value);
    } catch {
      ok = false;
    }
    setBusyField(null);
    setNotice(ok ? okText : "\u4FDD\u5B58\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5");
    return ok;
  }
  function commitAssertions() {
    if (assertionsText === promptAssertions) return;
    void commit("promptAssertions", assertionsText, "\u5DF2\u4FDD\u5B58");
  }
  function commitAnswerMinutes() {
    const parsed = Number(answerMinutesText);
    if (!Number.isFinite(parsed) || parsed < MIN_AUTO_ANSWER_MINUTES || parsed > MAX_AUTO_ANSWER_MINUTES) {
      setNotice(`\u8BF7\u8F93\u5165 ${MIN_AUTO_ANSWER_MINUTES}\u2013${MAX_AUTO_ANSWER_MINUTES} \u4E4B\u95F4\u7684\u6574\u6570\u5206\u949F`);
      setAnswerMinutesText(String(answerMinutes));
      return;
    }
    const next = Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(parsed)));
    if (next === answerMinutes) return;
    void commit("autoAnswerMinutes", next, "\u5DF2\u4FDD\u5B58");
  }
  function commitFallbackMinutes() {
    const parsed = Number(fallbackMinutesText);
    if (!Number.isFinite(parsed) || parsed < MIN_AUTO_ANSWER_MINUTES || parsed > MAX_AUTO_ANSWER_MINUTES) {
      setNotice(`\u8BF7\u8F93\u5165 ${MIN_AUTO_ANSWER_MINUTES}\u2013${MAX_AUTO_ANSWER_MINUTES} \u4E4B\u95F4\u7684\u6574\u6570\u5206\u949F`);
      setFallbackMinutesText(String(fallbackMinutes));
      return;
    }
    const next = Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(parsed)));
    if (next === fallbackMinutes) return;
    void commit("autoAnswerFallbackMinutes", next, "\u5DF2\u4FDD\u5B58");
  }
  function commitHours() {
    const parsed = Number(hoursText);
    if (!Number.isFinite(parsed) || parsed < MIN_AUTO_FOLLOW_HOURS || parsed > MAX_AUTO_FOLLOW_HOURS) {
      setNotice(`\u8BF7\u8F93\u5165 ${MIN_AUTO_FOLLOW_HOURS}\u2013${MAX_AUTO_FOLLOW_HOURS} \u4E4B\u95F4\u7684\u6574\u6570\u5C0F\u65F6`);
      setHoursText(String(hours));
      return;
    }
    const next = Math.min(MAX_AUTO_FOLLOW_HOURS, Math.max(MIN_AUTO_FOLLOW_HOURS, Math.round(parsed)));
    if (next === hours) return;
    void commit("autoFollowHours", next, "\u5DF2\u4FDD\u5B58");
  }
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      SettingsRow,
      {
        title: "\u542F\u7528\u540E\u7EED\u5EFA\u8BAE",
        description: "\u52A9\u624B\u6BCF\u8F6E\u56DE\u590D\u7ED3\u675F\u540E\uFF0C\u9884\u6D4B\u4E00\u6761\u7528\u6237\u53EF\u80FD\u63A5\u7740\u53D1\u51FA\u7684\u6D88\u606F\uFF1A\u8F93\u5165\u6846\u4E3A\u7A7A\u65F6\u4EE5\u7070\u8272\u6587\u5B57\u76F4\u63A5\u663E\u793A\u5728\u8F93\u5165\u6846\u5185\uFF0C\u6309 Tab \u91C7\u7EB3\u3001Esc \u5FFD\u7565\uFF1B\u8F93\u5165\u6846\u5DF2\u6709\u6587\u5B57\u65F6\u663E\u793A\u5728\u8F93\u5165\u6846\u4E0B\u65B9\uFF0C\u53EF\u70B9\u51FB\u91C7\u7EB3\u6216\u8DF3\u8FC7\u3002",
        checked: enabled,
        disabled,
        onChange: (next) => {
          void commit("enabled", next, "\u5DF2\u4FDD\u5B58");
        }
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      SettingsRow,
      {
        title: "\u53EA\u50AC\u8FDB\u5EA6",
        description: "\u5F00\u542F\u540E\u53EA\u50AC\u8FDB\u5EA6\u3002\u5173\u95ED\u65F6\uFF0C\u6A21\u578B\u4F1A\u5BF9\u7167\u4F60\u7684\u771F\u5B9E\u7528\u6CD5\u548C\u672C\u8F6E\u7ED3\u679C\uFF0C\u4E3B\u52A8\u63D0\u9192\u53EF\u80FD\u9057\u6F0F\u7684\u95EE\u9898\u3002\u9700\u8981\u4F60\u5224\u65AD\u7684\u8FFD\u95EE\u53EA\u5728\u624B\u52A8\u6A21\u5F0F\u4E0B\u63D0\u793A\u3002",
        checked: progressOnly,
        disabled,
        onChange: (next) => {
          void commit("progressOnly", next, "\u5DF2\u4FDD\u5B58");
        }
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-row", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-copy", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-title", children: [
          "\u81EA\u4E3B\u8DDF\u8FDB\u65F6\u957F\u4E0A\u9650 ",
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dns-set-unit", children: [
            "\uFF08",
            MIN_AUTO_FOLLOW_HOURS,
            "\u2013",
            MAX_AUTO_FOLLOW_HOURS,
            " \u5C0F\u65F6\uFF0C\u9ED8\u8BA4 ",
            DEFAULT_AUTO_FOLLOW_HOURS,
            " \u5C0F\u65F6\uFF09"
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { id: FOLLOW_INFO_ID, children: [
          ready && /* @__PURE__ */ (0, import_jsx_runtime.jsx)(FollowClock, { subscribe: subscribeClock }, hours),
          ready && !enabled && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-desc", children: "\u540E\u7EED\u5EFA\u8BAE\u5DF2\u5173\u95ED\uFF0C\u8BA1\u65F6\u7EE7\u7EED\uFF0C\u6682\u505C\u53D1\u9001\u3002" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-desc", children: "\u5728\u53D1\u9001\u6846\u65C1\u52FE\u9009\u300C\u81EA\u52A8\u53D1\u9001\u300D\u540E\uFF0C\u4EC5\u5F53\u524D\u4F1A\u8BDD\u5F00\u59CB\u8BA1\u65F6\u3002\u53EF\u5728\u8F93\u5165\u6846\u4E0B\u65B9\u5355\u72EC\u8BBE\u7F6E\u65F6\u957F\u3002\u91CD\u65B0\u52FE\u9009\u6216\u624B\u52A8\u505C\u6B62\u4F1A\u8BDD\u4F1A\u91CD\u7F6E\u8BA1\u65F6\uFF0C\u4FEE\u6539\u65F6\u957F\u4E0D\u91CD\u7F6E\u3002" })
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-number", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            className: "dns-number",
            type: "number",
            min: MIN_AUTO_FOLLOW_HOURS,
            max: MAX_AUTO_FOLLOW_HOURS,
            step: 1,
            value: hoursText,
            disabled,
            "aria-label": "\u81EA\u4E3B\u8DDF\u8FDB\u65F6\u957F\u4E0A\u9650\uFF08\u5C0F\u65F6\uFF09",
            "aria-describedby": FOLLOW_INFO_ID,
            onChange: (event) => setHoursText(event.target.value),
            onBlur: commitHours,
            onKeyDown: (event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-set-unit", children: "\u5C0F\u65F6" })
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-row dns-set-row-column", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-copy", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-title", children: "\u6A21\u578B\u51FA\u9519\u65F6\u81EA\u52A8\u91CD\u8BD5" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-desc", children: [
          "\u81EA\u52A8\u8DDF\u8FDB\u9047\u5230\u6A21\u578B\u670D\u52A1\u9519\u8BEF\u65F6\uFF0C\u6309\u56FA\u5B9A\u95F4\u9694\u76F4\u63A5\u53D1\u9001\u201C",
          RETRY_TEXT,
          "\u201D\uFF0C\u4E0D\u8C03\u7528\u8F85\u52A9\u6A21\u578B\u3002 \u9ED8\u8BA4\u6BCF ",
          RETRY_MINUTES.initial,
          " \u5206\u949F\u91CD\u8BD5\u4E00\u6B21\uFF0C\u6700\u591A ",
          RETRY_COUNT.initial,
          " \u6B21\u3002\u6BCF\u6B21\u72EC\u7ACB\u62A5\u9519\u91CD\u65B0\u8BA1\u6570\uFF0C\u6B21\u6570\u81F3\u5C11\u8BBE\u4E3A ",
          RETRY_COUNT.min,
          "\u3002"
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-retry-fields", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          RetryInput,
          {
            field: RETRY_MINUTES,
            label: "\u91CD\u8BD5\u95F4\u9694",
            unit: "\u5206\u949F",
            value: retryMinutes,
            disabled,
            commit,
            notify: setNotice
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          RetryInput,
          {
            field: RETRY_COUNT,
            label: "\u91CD\u8BD5\u6B21\u6570",
            unit: "\u6B21",
            value: retryCount,
            disabled,
            commit,
            notify: setNotice
          }
        )
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      SettingsRow,
      {
        title: "\u6709\u63A8\u8350\u65F6\u81EA\u52A8\u9009\u62E9\u63A8\u8350\u9879",
        description: "\u9009\u62E9\u6846\u5E26\u6709\u201C\u63A8\u8350\u201D\u6807\u8BB0\u7684\u9009\u9879\u65F6\uFF0C\u82E5\u8D85\u8FC7\u4E0B\u65B9\u7B49\u5F85\u65F6\u95F4\u4ECD\u65E0\u4EBA\u64CD\u4F5C\uFF0C\u81EA\u52A8\u9009\u62E9\u63A8\u8350\u9879\u5E76\u63D0\u4EA4\u3002\u5173\u95ED\u540E\u5E26\u63A8\u8350\u7684\u9009\u62E9\u6846\u4E0D\u4F1A\u81EA\u52A8\u9009\u62E9\uFF0C\u4F1A\u4E00\u76F4\u7B49\u5F85\u4EBA\u5DE5\u5904\u7406\u3002\u7528\u6237\u70B9\u51FB\u6216\u5F00\u59CB\u8F93\u5165\u540E\uFF0C\u672C\u6B21\u9009\u62E9\u6846\u4E0D\u518D\u81EA\u52A8\u64CD\u4F5C\u3002",
        checked: autoAnswer,
        disabled,
        onChange: (next) => {
          void commit("autoAnswer", next, "\u5DF2\u4FDD\u5B58");
        }
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-row", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-copy", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-title", children: "\u6709\u63A8\u8350\u65F6\u7B49\u5F85\u65F6\u95F4" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-desc", children: [
          "\u9009\u62E9\u6846\u5E26\u6709\u201C\u63A8\u8350\u201D\u6807\u8BB0\u7684\u9009\u9879\u65F6\uFF0C\u7B49\u5F85\u591A\u4E45\u4ECD\u65E0\u4EBA\u64CD\u4F5C\u5C31\u81EA\u52A8\u9009\u62E9\u63A8\u8350\u9879\u5E76\u63D0\u4EA4\u3002\u9ED8\u8BA4 ",
          DEFAULT_AUTO_ANSWER_MINUTES,
          " \u5206\u949F\uFF0C\u53EF\u8BBE ",
          MIN_AUTO_ANSWER_MINUTES,
          "\u2013",
          MAX_AUTO_ANSWER_MINUTES,
          " \u5206\u949F\u3002"
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-number", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            className: "dns-number",
            type: "number",
            min: MIN_AUTO_ANSWER_MINUTES,
            max: MAX_AUTO_ANSWER_MINUTES,
            step: 1,
            value: answerMinutesText,
            disabled: disabled || !autoAnswer,
            "aria-label": "\u6709\u63A8\u8350\u65F6\u7B49\u5F85\u65F6\u95F4\uFF08\u5206\u949F\uFF09",
            onChange: (event) => setAnswerMinutesText(event.target.value),
            onBlur: commitAnswerMinutes,
            onKeyDown: (event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-set-unit", children: "\u5206\u949F" })
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      SettingsRow,
      {
        title: "\u65E0\u63A8\u8350\u65F6\u81EA\u52A8\u9009\u62E9\u7B2C\u4E00\u9879",
        description: "\u9009\u62E9\u6846\u6CA1\u6709\u201C\u63A8\u8350\u201D\u6807\u8BB0\u7684\u9009\u9879\u65F6\uFF0C\u662F\u5426\u5728\u8D85\u8FC7\u4E0B\u65B9\u7B49\u5F85\u65F6\u95F4\u540E\u81EA\u52A8\u9009\u62E9\u7B2C\u4E00\u9879\u5E76\u63D0\u4EA4\u3002\u5173\u95ED\u540E\u65E0\u63A8\u8350\u7684\u9009\u62E9\u6846\u4E0D\u4F1A\u81EA\u52A8\u9009\u62E9\uFF0C\u4F1A\u4E00\u76F4\u7B49\u5F85\u4EBA\u5DE5\u5904\u7406\u3002",
        checked: autoAnswerFallback,
        disabled,
        onChange: (next) => {
          void commit("autoAnswerFallback", next, "\u5DF2\u4FDD\u5B58");
        }
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-row", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-copy", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-title", children: "\u65E0\u63A8\u8350\u65F6\u7B49\u5F85\u65F6\u95F4" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-desc", children: [
          "\u9009\u62E9\u6846\u6CA1\u6709\u201C\u63A8\u8350\u201D\u6807\u8BB0\u7684\u9009\u9879\u65F6\uFF0C\u7B49\u5F85\u591A\u4E45\u4ECD\u65E0\u4EBA\u64CD\u4F5C\u5C31\u81EA\u52A8\u9009\u62E9\u7B2C\u4E00\u9879\u5E76\u63D0\u4EA4\u3002\u9ED8\u8BA4 ",
          DEFAULT_AUTO_ANSWER_MINUTES,
          " \u5206\u949F\uFF0C\u53EF\u8BBE ",
          MIN_AUTO_ANSWER_MINUTES,
          "\u2013",
          MAX_AUTO_ANSWER_MINUTES,
          " \u5206\u949F\u3002"
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-number", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            className: "dns-number",
            type: "number",
            min: MIN_AUTO_ANSWER_MINUTES,
            max: MAX_AUTO_ANSWER_MINUTES,
            step: 1,
            value: fallbackMinutesText,
            disabled: disabled || !autoAnswerFallback,
            "aria-label": "\u65E0\u63A8\u8350\u65F6\u7B49\u5F85\u65F6\u95F4\uFF08\u5206\u949F\uFF09",
            onChange: (event) => setFallbackMinutesText(event.target.value),
            onBlur: commitFallbackMinutes,
            onKeyDown: (event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dns-set-unit", children: "\u5206\u949F" })
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-row dns-set-row-column", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "dns-set-copy", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-title", children: "\u63D0\u793A\u8BCD\u65AD\u8A00" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-desc", children: "\u6BCF\u884C\u4E00\u6761\uFF0C\u4FDD\u5B58\u540E\u4E0B\u4E00\u8F6E\u4F18\u5148\u53C2\u8003\u3002\u5F15\u7528\u539F\u8BDD\u3001\u4EFB\u52A1\u72B6\u6001\u548C\u53D1\u9001\u6761\u4EF6\u4ECD\u9700\u6838\u5BF9\u3002" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "textarea",
        {
          className: "dns-textarea",
          rows: 4,
          value: assertionsText,
          disabled,
          "aria-label": "\u63D0\u793A\u8BCD\u65AD\u8A00",
          placeholder: "\u4E00\u884C\u4E00\u6761\uFF0C\u4F8B\u5982\uFF1A\u53EA\u8F93\u51FA\u4E00\u53E5\u7B80\u77ED\u50AC\u4FC3\uFF0C\u4E0D\u590D\u8FF0\u4EFB\u4F55\u5177\u4F53\u5185\u5BB9",
          onChange: (event) => setAssertionsText(event.target.value),
          onBlur: commitAssertions
        }
      )
    ] }),
    notice !== "" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dns-set-notice", children: notice }) : null
  ] });
}
var inject = ["slots", "configForms"];
function apply(ctx) {
  const form = ctx.configForms.get(PLUGIN_NAME);
  const save = async (field, value) => {
    try {
      return await form.set(field, value) === true;
    } catch {
      return false;
    }
  };
  const styleId = PLUGIN_NAME + "/client";
  const styles = `
.dns-bar{display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;margin-top:6px;border:1px solid var(--dsw-alias-border-l2, #e5e7eb);border-radius:8px;background:var(--dsw-alias-bg-layer-3, #f7f7f8);font-size:13px;line-height:1.5}
.dns-bar-label{flex:none;color:var(--dsw-alias-brand-primary, #2563eb);font-weight:600}
.dns-bar-text{flex:1;min-width:0;color:var(--dsw-alias-label-primary, #1f2328);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dns-bar-accept{flex:none;appearance:none;height:26px;padding:0 10px;border:0;border-radius:6px;background:var(--dsw-alias-brand-primary, #2563eb);color:#fff;font:inherit;font-size:12px;cursor:pointer}
.dns-bar-skip{flex:none;appearance:none;height:26px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2, #e5e7eb);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary, #57606a);font:inherit;font-size:12px;cursor:pointer}
.dns-hint{display:flex;justify-content:flex-end;padding:0 6px 2px;pointer-events:none;user-select:none}
.dns-hint-text{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-caption, #8b929a)}
.dns-status{align-items:center;flex-wrap:wrap;gap:4px 8px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-status[title]{pointer-events:auto}
.dns-status [role=timer]{font-variant-numeric:tabular-nums}
.dns-status[data-error]{color:var(--dsw-alias-label-danger, #ba2525)}
.dns-spinner{width:11px;height:11px;box-sizing:border-box;border:1.5px solid var(--dsw-alias-brand-primary, #2563eb);border-right-color:transparent;border-radius:50%}
@media(prefers-reduced-motion:no-preference){.dns-spinner{animation:dns-spin 30s linear infinite}}
@keyframes dns-spin{to{transform:rotate(360deg)}}
.dns-ghost{font:inherit;color:inherit}
.${SESSION_AUTO_CLASS}{display:inline-flex;align-items:center;gap:5px;min-height:24px;font-size:12px;white-space:nowrap;color:var(--dsw-alias-label-secondary, #57606a);cursor:pointer}
.${SESSION_AUTO_CLASS} input{appearance:auto;width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary, #2563eb);cursor:inherit}
.${SESSION_AUTO_CLASS}:has(:disabled){cursor:default;opacity:.65}
.dns-session-dock{display:flex;align-items:center;flex-wrap:wrap;justify-content:center;gap:4px 10px;min-width:0}
.dns-session-dock:empty{display:none}
.dns-session-dock .dns-bar{box-sizing:border-box}
.${SESSION_TIME_CLASS}{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary, #57606a);min-width:0}
.${SESSION_TIME_CLASS} [role=alert]{color:var(--dsw-alias-label-danger, #ba2525)}
.${SESSION_TIME_CLASS} button{border:none;border-radius:6px;padding:3px 6px;background:transparent;color:inherit;cursor:pointer;font:inherit}
.${SESSION_TIME_CLASS} button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-3, #f2f4f7);color:var(--dsw-alias-brand-primary, #2563eb)}
.${SESSION_TIME_CLASS} button:disabled{cursor:default;opacity:.5}
.dns-time-toggle{display:inline-flex;white-space:nowrap;gap:6px;align-items:center;justify-content:center;font-variant-numeric:tabular-nums}
.dns-time-toggle [role=timer]{color:var(--dsw-alias-label-primary, #1f2328)}
.dns-time-arrow{width:5px;height:5px;border:solid currentColor;border-width:0 1px 1px 0;transform:translateY(-2px) rotate(45deg)}
.dns-time-toggle[aria-expanded=true] .dns-time-arrow{transform:translateY(1px) rotate(225deg)}
.dns-time-editor{padding:8px 10px;margin:4px 0;border-radius:8px;border:1px solid var(--dsw-alias-border-l2, #e5e7eb)}
.dns-time-actions,.dns-time-actions label{display:flex;align-items:center;gap:6px}
.dns-time-actions{flex-wrap:wrap;margin-bottom:4px}
.dns-time-actions .dns-number{box-sizing:border-box;width:74px;height:28px}
.dns-time-actions button:first-of-type{background:var(--dsw-alias-brand-primary, #2563eb);color:#fff;padding:4px 10px}
.dns-set{display:flex;flex-direction:column;gap:16px;padding:4px 2px}
.dns-set-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l2, #e5e7eb)}
.dns-set-copy{flex:1;min-width:0}
.dns-set-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary, #1f2328)}
.dns-set-desc{margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-clock{display:flex;flex-wrap:wrap;gap:2px 12px;align-items:baseline;margin:6px 0;font-size:12px;line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-clock strong{font-size:13px;color:var(--dsw-alias-label-primary, #1f2328)}
.dns-set-number{flex:none;display:flex;align-items:center;gap:6px}
.dns-retry-fields{display:flex;flex-wrap:wrap;gap:10px 24px;font-size:13px;color:var(--dsw-alias-label-primary, #1f2328)}
.dns-number{width:84px;height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2, #d1d5db);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary, #1f2328);font:inherit;font-size:13px;text-align:right}
.dns-number:disabled{opacity:.5}
.dns-set-unit{font-size:12px;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-set-notice{font-size:12px;color:var(--dsw-alias-label-secondary, #57606a)}
.dns-set-row-column{flex-direction:column;align-items:stretch;gap:10px}
.dns-textarea{width:100%;box-sizing:border-box;min-height:92px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2, #d1d5db);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary, #1f2328);font:inherit;font-size:13px;line-height:1.6;resize:vertical}
.dns-textarea:disabled{opacity:.5}
.dns-switch{flex:none;appearance:none;width:40px;height:22px;border:0;border-radius:11px;background:var(--dsw-alias-border-l2, #d1d5db);position:relative;cursor:pointer;transition:background .15s}
.dns-switch:disabled{opacity:.5;cursor:default}
.dns-switch-on{background:var(--dsw-alias-brand-primary, #2563eb)}
.dns-switch-thumb{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .15s}
.dns-switch-on .dns-switch-thumb{transform:translateX(18px)}
`;
  ctx.effect(() => {
    if (document.querySelector(`style[data-plugin-css="${styleId}"]`) !== null) return () => {
    };
    const tag = document.createElement("style");
    tag.dataset.plugin = PLUGIN_NAME;
    tag.dataset.pluginCss = styleId;
    tag.textContent = styles;
    document.head.appendChild(tag);
    return () => tag.remove();
  }, "dsh-next-suggestion: styles");
  const autoAnswerSettings = {
    enabled: true,
    autoAnswer: true,
    autoAnswerMinutes: DEFAULT_AUTO_ANSWER_MINUTES,
    autoAnswerFallback: true,
    autoAnswerFallbackMinutes: DEFAULT_AUTO_ANSWER_MINUTES
  };
  const questionFrameStates = /* @__PURE__ */ new WeakMap();
  function questionSignature(frame, options) {
    const title = frame.querySelector("h2")?.textContent?.trim() ?? "";
    const labels = options.map((button) => `${button.getAttribute("aria-label") ?? ""}:${button.textContent?.trim() ?? ""}`).join("|");
    return `${title}::${labels}`;
  }
  function visibleOptionButtons(frame) {
    return Array.from(frame.querySelectorAll('button[role="radio"], button[role="checkbox"]')).filter((button) => !button.disabled && button.getClientRects().length > 0);
  }
  function isRecommendedOption(button) {
    const spans = Array.from(button.querySelectorAll("span"));
    return spans.some((span) => /^[（(]?\s*(推荐|recommended)\s*[）)]?$/i.test((span.textContent ?? "").trim()));
  }
  function findSubmitButton(frame) {
    const buttons = Array.from(frame.querySelectorAll("button")).filter((button) => !button.disabled && button.getClientRects().length > 0);
    return buttons.find((button) => /^(提交|下一步|submit|next)$/i.test((button.textContent ?? "").trim()));
  }
  function rememberUserInteraction(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const frame = target.closest("[data-question-key]");
    if (frame === null) return;
    const options = visibleOptionButtons(frame);
    const signature = questionSignature(frame, options);
    const current = questionFrameStates.get(frame);
    if (current !== void 0 && current.signature === signature) {
      current.cancelled = true;
    } else {
      questionFrameStates.set(frame, { signature, startedAt: 0, cancelled: true, submitted: false });
    }
  }
  ctx.effect(() => {
    const events = ["pointerdown", "keydown", "input", "change"];
    for (const name of events) document.addEventListener(name, rememberUserInteraction, true);
    return () => {
      for (const name of events) document.removeEventListener(name, rememberUserInteraction, true);
    };
  }, "dsh-next-suggestion: question user activity");
  const clockListeners = /* @__PURE__ */ new Set();
  const subscribeClock = (listener) => {
    clockListeners.add(listener);
    void refreshSettings();
    return () => clockListeners.delete(listener);
  };
  let requestId = 0;
  async function refreshSettings() {
    const id = ++requestId;
    let timing = null;
    try {
      const cards = clockListeners.size ? document.querySelectorAll(COMPOSER_SELECTOR) : [];
      const sessionId = cards.length === 1 ? cards[0].dataset.composerSession : void 0;
      const res = await fetch(sessionURL(SETTINGS_PATH, sessionId), {
        cache: "no-store",
        signal: AbortSignal.timeout(SETTINGS_REFRESH_MS)
      });
      if (!res.ok) return;
      const data = await res.json();
      if (id !== requestId) return;
      const { autoSendSince, sessionDeadline, now } = data;
      if (Number.isFinite(now)) {
        if (!sessionId) timing = { now };
        else if (Number.isFinite(autoSendSince) && Number.isFinite(sessionDeadline)) {
          timing = { autoSendSince, sessionDeadline, now };
        }
      }
      const minutes = Number(data.autoAnswerMinutes);
      const fallbackMinutesValue = Number(data.autoAnswerFallbackMinutes);
      autoAnswerSettings.enabled = data.enabled !== false;
      autoAnswerSettings.autoAnswer = data.autoAnswer !== false;
      autoAnswerSettings.autoAnswerMinutes = Number.isFinite(minutes) ? Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(minutes))) : DEFAULT_AUTO_ANSWER_MINUTES;
      autoAnswerSettings.autoAnswerFallback = data.autoAnswerFallback !== false;
      autoAnswerSettings.autoAnswerFallbackMinutes = Number.isFinite(fallbackMinutesValue) ? Math.min(MAX_AUTO_ANSWER_MINUTES, Math.max(MIN_AUTO_ANSWER_MINUTES, Math.round(fallbackMinutesValue))) : DEFAULT_AUTO_ANSWER_MINUTES;
    } catch {
    } finally {
      if (id === requestId) for (const listener of clockListeners) listener(timing);
    }
  }
  function scanQuestionFrames() {
    const frames = Array.from(document.querySelectorAll("[data-question-key]"));
    for (const frame of frames) {
      if (!(frame instanceof HTMLElement)) continue;
      const options = visibleOptionButtons(frame);
      if (options.length === 0) continue;
      const signature = questionSignature(frame, options);
      let state = questionFrameStates.get(frame);
      if (state === void 0 || state.signature !== signature) {
        state = { signature, startedAt: 0, cancelled: false, submitted: false };
        questionFrameStates.set(frame, state);
      }
      const recommendedNow = options.filter(isRecommendedOption);
      const hasRecommendedNow = recommendedNow.length > 0;
      const autoAllowed = hasRecommendedNow ? autoAnswerSettings.autoAnswer : autoAnswerSettings.autoAnswerFallback;
      if (!autoAnswerSettings.enabled || !autoAllowed) {
        state.startedAt = 0;
        continue;
      }
      if (state.cancelled || state.submitted) continue;
      if (state.startedAt === 0) {
        state.startedAt = Date.now();
        continue;
      }
      const waitMinutes = hasRecommendedNow ? autoAnswerSettings.autoAnswerMinutes : autoAnswerSettings.autoAnswerFallbackMinutes;
      if (Date.now() - state.startedAt < waitMinutes * MINUTE_MS) continue;
      if (frame.dataset.dshAutoAnswered === signature) continue;
      const latestOptions = visibleOptionButtons(frame);
      if (latestOptions.length === 0) continue;
      const recommended = latestOptions.filter(isRecommendedOption);
      if (recommended.length === 0 && !autoAnswerSettings.autoAnswerFallback) continue;
      const targets = recommended.length > 0 ? recommended : [latestOptions[0]];
      state.submitted = true;
      frame.dataset.dshAutoAnswered = signature;
      for (const button of targets) button.click();
      let attempts = 0;
      const submit = () => {
        if (!frame.isConnected) return;
        const button = findSubmitButton(frame);
        if (button !== void 0) {
          button.click();
          return;
        }
        attempts += 1;
        if (attempts < 10) window.setTimeout(submit, 120);
      };
      window.setTimeout(submit, 80);
    }
  }
  ctx.effect(() => {
    let alive = true;
    void refreshSettings();
    const refreshTimer = window.setInterval(() => {
      void refreshSettings();
    }, SETTINGS_REFRESH_MS);
    const scanTimer = window.setInterval(() => {
      if (alive) scanQuestionFrames();
    }, AUTO_ANSWER_SCAN_MS);
    return () => {
      alive = false;
      requestId++;
      clockListeners.clear();
      window.clearInterval(refreshTimer);
      window.clearInterval(scanTimer);
    };
  }, "dsh-next-suggestion: auto-answer question cards");
  const ghosts = /* @__PURE__ */ new Map();
  const ghost = {
    set(sessionId, text) {
      const current = ghosts.get(sessionId);
      if (text === null || text === "") {
        if (current !== void 0) {
          ghosts.delete(sessionId);
          current.dispose();
        }
        return;
      }
      if (current !== void 0 && current.text === text) return;
      if (current !== void 0) {
        ghosts.delete(sessionId);
        current.dispose();
      }
      const dispose = ctx.slots.inject("conversation.input.placeholder", () => ctx.slots.register({
        name: "conversation.input.placeholder",
        select: (owner) => owner.sessionId === sessionId ? { text } : null
      }, GhostPlaceholder));
      ghosts.set(sessionId, { text, dispose });
    }
  };
  ctx.effect(() => () => {
    for (const record of ghosts.values()) record.dispose();
    ghosts.clear();
  }, "dsh-next-suggestion: inline ghosts");
  const feeds = createSessionFeeds();
  ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
    name: "conversation.input.right",
    id: PLUGIN_NAME,
    order: 10,
    inject: () => ({ feeds })
  }, SessionAutoSend));
  ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
    name: "conversation.composer.dock",
    id: PLUGIN_NAME,
    order: 10,
    inject: () => ({ ghost, feeds })
  }, SessionDock));
  ctx.effect(() => ctx.configForms.whileServed([PLUGIN_NAME], () => ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section",
    id: PLUGIN_NAME,
    order: 30,
    label: () => "\u540E\u7EED\u5EFA\u8BAE",
    inject: () => ({ hooks: { settings: form }, save, subscribeClock })
  }, SettingsSection))), "dsh-next-suggestion: settings section");
}
return module.exports; } });
//# sourceMappingURL=client.js.map
