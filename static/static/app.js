const APP_NAME = "School Contracts";
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

const STATUS_TEXT = {
  active: "Active", renewal: "Renewal due", critical: "Critical", dueSoon: "Due soon",
  expired: "Expired", noEnd: "No end date", closed: "Closed",
};
const CELL_LABEL = { name: "Name", location: "Location", amount: "Value", start: "Starts", due: "Ends", closed: "Status" };
const NEEDS_ACTION = new Set(["renewal", "critical", "dueSoon", "expired"]);
const PAGES = {
  dashboard: "Dashboard", bills: "Bills", contracts: "Contracts", spending: "Spending",
  locations: "Locations", forecast: "12-month forecast", notifications: "Notifications", settings: "Settings",
};
const ALERT_ORDER = { expired: 0, critical: 1, due: 2, budget: 3, renewal: 4 };
const ALERT_TYPES = { due: "Due soon", renewal: "Renewal due", critical: "Critical", expired: "Expired", budget: "Over budget" };

let data = null;
let page = "dashboard";
let contractFilter = "";
let notifFilter = "unread";
const locPick = { dashboard: "", bills: "", contracts: "" };
const pickHtml = {};
const openTerms = new Set();
let editing = null; // { list, id } while the dialog edits an existing entry
let cellEdit = null;
let rowsStale = false;
let rowFocus = "";
let pressedAt = 0;
let renderTimer = 0;
let seenUnread = null; // unread alert keys already shown, so the toast only fires for new ones

const todayISO = () => new Date().toLocaleDateString("en-CA");
const dayNum = (iso) => { const [y, m, d] = iso.split("-").map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
const daysLeft = (iso) => dayNum(iso) - dayNum(todayISO());
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtDate = (iso) => iso ? new Date(iso + "T00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
const sum = (list) => list.reduce((t, x) => t + Number(x.amount || 0), 0);

function money(n, withCur = false) {
  const v = Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return withCur ? `${v} ${data.settings.currency}` : v;
}
function compact(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "k";
  return String(Math.round(n));
}

// Mirrors status_of in server.py so the tables and the emails agree.
function statusOf(it) {
  const st = data.settings;
  if (it.closed) return "closed";
  if (!it.due) return "noEnd";
  const left = daysLeft(it.due);
  if (left < 0) return "expired";
  if (it.kind === "bill") return left <= st.dueSoonDays ? "dueSoon" : "active";
  if (left <= st.criticalDays) return "critical";
  if (left <= (it.reminderDays || st.reminderDays)) return "renewal";
  return "active";
}

function addMonths(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}

function monthSpend() {
  const prefix = todayISO().slice(0, 7);
  const t = {};
  for (const s of data.spending) if (s.date.startsWith(prefix)) t[s.location] = (t[s.location] || 0) + Number(s.amount);
  for (const it of data.items) {
    if (it.kind === "bill" && !it.closed && (it.due || "").startsWith(prefix)) t[it.location] = (t[it.location] || 0) + Number(it.amount || 0);
  }
  return t;
}

function forecastMonths(loc) {
  const start = todayISO().slice(0, 7) + "-01";
  return Array.from({ length: 12 }, (_, i) => {
    const key = addMonths(start, i).slice(0, 7);
    const list = data.items.filter((it) => it.due?.startsWith(key) && (!loc || it.location === loc) && !["closed", "expired"].includes(statusOf(it)));
    return { key, label: new Date(key + "-01T00:00").toLocaleDateString("en-GB", { month: "short", year: "numeric" }), n: list.length, v: sum(list) };
  });
}

const sortedAlerts = () => [...data.alerts].sort((a, b) => (a.read - b.read) || (ALERT_ORDER[a.type] - ALERT_ORDER[b.type]) || a.date.localeCompare(b.date));

// Data

async function api(path, body, method = "POST") {
  const r = await fetch(path, body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await r.json();
  if (!r.ok) throw new Error(json.error || "Request failed");
  return json;
}

function showScreen(id) {
  for (const s of ["setup", "login", "shell"]) $("#" + s).hidden = s !== id;
}

async function load() {
  const r = await fetch("/api/data");
  const json = await r.json();
  if (json.login) {
    showScreen("login");
    return;
  }
  data = json;
  document.body.className = "role-" + data.me.role + (data.me.isLocal ? " owner" : "");
  $("#who").hidden = data.me.isLocal;
  $("#whoName").textContent = data.me.name;
  showScreen(data.setup ? "setup" : "shell");
  if (data.setup) return;
  render();
  announce();
}

async function save(parts) {
  try {
    data.alerts = (await api("/api/data", parts, "PUT")).alerts;
  } catch {
    alert("Could not save. Is the server running?");
    return;
  }
  render();
  announce();
}

async function markRead(keys) {
  if (!keys.length) return;
  data.alerts = (await api("/api/alerts/read", { keys })).alerts;
  render();
}

// Rendering

function render() {
  clearTimeout(renderTimer);
  if (Date.now() - pressedAt < 300) { renderTimer = setTimeout(render, 30); return; }
  $("#asOf").textContent = page === "dashboard" ? "As of " + fmtDate(todayISO()) : "";
  $("#pageTitle").textContent = PAGES[page];
  $$("#nav a").forEach((a) => a.classList.toggle("on", a.hash === "#" + page));
  $$(".page").forEach((p) => (p.hidden = p.id !== "page-" + page));
  const unread = data.alerts.filter((a) => !a.read).length;
  $("#navBadge").hidden = !unread;
  $("#navBadge").textContent = unread;
  document.title = (unread ? `(${unread}) ` : "") + APP_NAME;
  fillLocPicks();
  ({ dashboard: renderDashboard, bills: renderBills, contracts: renderContracts, spending: renderSpending,
     locations: renderLocations, forecast: renderForecast, notifications: renderNotifications, settings: renderSettings })[page]();
}

function fillLocPicks() {
  for (const sel of $$(".loc-pick")) {
    const list = sel.dataset.list;
    if (!data.locations.some((l) => l.name === locPick[list])) locPick[list] = "";
    const html = `<option value="">All locations</option>${data.locations.map((l) => `<option value="${esc(l.name)}">${esc(l.name)}</option>`).join("")}${
      list !== "dashboard" && data.me.role !== "view" ? "<option data-add>New location</option>" : ""}`;
    if (pickHtml[list] !== html) sel.innerHTML = pickHtml[list] = html;
    sel.value = locPick[list];
  }
}

function alertItem(a, withActions) {
  const item = a.itemId && data.items.find((x) => x.id === a.itemId);
  const acts = [];
  if (item) acts.push(`<button class="small ghost" data-open-alert="${esc(a.key)}">Open</button>`);
  if (withActions && item?.kind === "bill" && a.type === "due") acts.push(`<button class="small edit-only" data-pay="${item.id}">Paid</button>`);
  if (withActions && !a.read) acts.push(`<button class="small ghost" data-read="${esc(a.key)}">Mark read</button>`);
  const meta = withActions && a.emailed ? `<span class="meta">Emailed ${fmtDate(a.emailed)}</span>` : "";
  return `<li class="${a.read ? "read" : ""}"><span class="dot ${a.type}"></span>
    <div class="txt"><div class="t">${esc(a.title)}</div><div class="b">${esc(a.body)}</div></div>${meta}<div class="acts">${acts.join("")}</div></li>`;
}

function renderDashboard() {
  const c = { active: 0, renewal: 0, critical: 0, dueSoon: 0, expired: 0, noEnd: 0, closed: 0 };
  let total = 0, action = 0;
  const loc = locPick.dashboard;
  const items = loc ? data.items.filter((it) => it.location === loc) : data.items;
  for (const it of items) {
    const s = statusOf(it);
    c[s]++;
    if (s !== "closed") total += Number(it.amount || 0);
    if (NEEDS_ACTION.has(s)) action += Number(it.amount || 0);
  }
  $("#stats").innerHTML = `
    <div class="stat"><div class="label">Total value</div><div class="value">${compact(total)}</div><div class="sub">${money(total, true)}</div></div>
    <div class="stat"><div class="label">Active</div><div class="value">${c.active}</div><div class="sub">of ${items.length}</div></div>
    <div class="stat warn"><div class="label">Renewal due</div><div class="value">${c.renewal + c.dueSoon}</div></div>
    <div class="stat ${c.critical ? "bad" : "dim"}"><div class="label">Critical</div><div class="value">${c.critical}</div></div>
    <div class="stat ${c.expired ? "bad" : "dim"}"><div class="label">Expired</div><div class="value">${c.expired}</div></div>
    <div class="stat dim"><div class="label">No end date</div><div class="value">${c.noEnd}</div></div>
    <div class="stat"><div class="label">Needs action</div><div class="value">${compact(action)}</div><div class="sub">${money(action)}</div></div>`;

  const top = sortedAlerts().filter((a) => !a.read && (!loc || (a.itemId ? items.some((it) => it.id === a.itemId) : a.key.slice(7, -8) === loc))).slice(0, 6);
  $("#dashAlerts").innerHTML = top.length ? top.map((a) => alertItem(a, false)).join("") : `<li class="empty-li">Nothing needs attention.</li>`;

  renderOverdue();

  $("#dashLocations").innerHTML = data.locations.filter((l) => !loc || l.name === loc).map((l) => {
    const list = data.items.filter((it) => it.location === l.name);
    return `<tr><td>${esc(l.name)}</td><td class="num">${list.length}</td><td class="num">${list.length ? money(sum(list.filter((it) => !it.closed))) : "-"}</td></tr>`;
  }).join("");
  drawChart($("#dashChart"), forecastMonths(loc));
}

// Payments logged before itemId existed only carry the bill's name and location.
function paymentsOf(it) {
  return data.spending
    .filter((s) => s.itemId ? s.itemId === it.id : s.name === it.name && s.location === it.location)
    .sort((a, b) => b.date.localeCompare(a.date));
}

// The lines monthSpend counts for one location, oldest first.
function monthLines(loc) {
  const prefix = todayISO().slice(0, 7);
  return [
    ...data.spending.filter((s) => s.location === loc && s.date.startsWith(prefix)),
    ...data.items.filter((it) => it.kind === "bill" && !it.closed && it.location === loc && (it.due || "").startsWith(prefix))
      .map((it) => ({ name: it.name + " (bill due)", amount: it.amount, date: it.due })),
  ].sort((a, b) => a.date.localeCompare(b.date));
}

function overdueList() {
  const out = [];
  for (const it of data.items) {
    if (statusOf(it) !== "expired") continue;
    out.push({ key: "item:" + it.id, it, name: it.name, amount: Number(it.amount || 0), days: -daysLeft(it.due),
      sub: `${it.kind === "bill" ? "Bill" : "Contract"} · ${it.location || "No location"}` });
  }
  const spent = monthSpend();
  for (const l of data.locations) {
    if (!l.budget || !(spent[l.name] > l.budget)) continue;
    const lines = monthLines(l.name);
    let run = 0;
    const crossed = lines.find((x) => (run += Number(x.amount || 0)) > l.budget);
    out.push({ key: "budget:" + l.name, loc: l, lines, spent: spent[l.name], name: l.name, amount: spent[l.name] - l.budget,
      days: Math.max(0, -daysLeft(crossed.date)), sub: "Over monthly budget" });
  }
  return out.sort((a, b) => b.days - a.days);
}

function payTable(rows, emptyText) {
  if (!rows.length) return `<p class="muted">${emptyText}</p>`;
  return `<table class="compact"><thead><tr><th>Date</th><th>Note</th><th class="num">Amount</th></tr></thead><tbody>${
    rows.map((p) => `<tr><td>${fmtDate(p.date)}</td><td>${esc(p.name)}</td><td class="num">${money(p.amount)}</td></tr>`).join("")}</tbody></table>`;
}

function reportBody(o) {
  if (o.loc) {
    return `<dl class="facts">
        <dt>Location</dt><dd>${esc(o.loc.name)}</dd>
        <dt>Monthly budget</dt><dd>${money(o.loc.budget, true)}</dd>
        <dt>Spent this month</dt><dd>${money(o.spent, true)}</dd>
        <dt>Over by</dt><dd class="bad">${money(o.amount, true)}</dd>
      </dl>
      <h3>Spending this month</h3>${payTable([...o.lines].reverse(), "Nothing logged this month.")}`;
  }
  const it = o.it;
  const pays = paymentsOf(it);
  const paid = sum(pays);
  const bill = it.kind === "bill";
  return `<dl class="facts">
      <dt>Type</dt><dd>${bill ? "Bill" : "Contract"}</dd>
      <dt>Location</dt><dd>${esc(it.location) || "-"}</dd>
      <dt>${bill ? "Amount" : "Value"}</dt><dd>${money(it.amount, true)}</dd>
      ${bill ? "" : `<dt>Started</dt><dd>${fmtDate(it.start) || "-"}</dd>`}
      <dt>${bill ? "Was due" : "Ended"}</dt><dd>${fmtDate(it.due)} (${o.days} day${o.days === 1 ? "" : "s"} ago)</dd>
      ${bill ? `<dt>Repeats</dt><dd>${it.repeat ? it.repeat[0].toUpperCase() + it.repeat.slice(1) : "No"}</dd>`
             : `<dt>Renewal reminder</dt><dd>${it.reminderDays || data.settings.reminderDays} days before the end</dd>`}
      <dt>Paid so far</dt><dd>${money(paid, true)}</dd>
      ${bill ? "" : `<dt>Left to pay</dt><dd>${money(Math.max(0, Number(it.amount || 0) - paid), true)}</dd>`}
    </dl>
    <h3>Major terms</h3><p class="terms-full">${esc(it.terms) || "No terms recorded."}</p>
    <h3>Payment history</h3>${payTable(pays, "No payments logged yet.")}
    <div class="row">${bill ? `<button class="small edit-only" data-pay="${it.id}">Paid</button>` : ""}<button class="small ghost" data-edit="${it.id}">Edit</button></div>`;
}

function renderOverdue() {
  // Read open state from the page itself so a re-render mid-click cannot close a report.
  const openReports = new Set([...$$("#overdue details[open]")].map((d) => d.dataset.key));
  const loc = locPick.dashboard;
  const list = overdueList().filter((o) => !loc || (o.it ? o.it.location : o.name) === loc);
  $("#overdueCount").textContent = list.length || "";
  $("#overdue").innerHTML = list.length ? list.map((o) => `
    <details class="report" data-key="${esc(o.key)}"${openReports.has(o.key) ? " open" : ""}>
      <summary><span class="dot expired"></span>
        <span class="txt"><span class="t">${esc(o.name)}</span><span class="b">${esc(o.sub)}</span></span>
        <span class="num">${o.loc ? "+" : ""}${money(o.amount, true)}</span>
        <span class="late">${o.days} day${o.days === 1 ? "" : "s"} overdue</span></summary>
      <div class="report-body">${reportBody(o)}</div>
    </details>`).join("") : `<p class="muted">Nothing is overdue.</p>`;
}

function renderBills() {
  const q = $('.search[data-list="bills"]').value.trim().toLowerCase();
  const all = data.items.filter((it) => it.kind === "bill");
  const loc = locPick.bills;
  const rows = all.filter((it) => (!loc || it.location === loc) && (!q || `${it.name} ${it.location}`.toLowerCase().includes(q)))
    .sort((a, b) => (a.closed - b.closed) || (a.due || "9").localeCompare(b.due || "9"));
  $("#billRows").innerHTML = rows.map((it) => {
    const s = statusOf(it);
    const left = it.due && s !== "closed" ? daysLeft(it.due) : null;
    const when = left === null ? "" : left < 0 ? `${-left} days ago` : left === 0 ? "today" : `in ${left} days`;
    return `<tr class="click" data-edit="${it.id}"><td>${esc(it.name)}</td><td>${esc(it.location)}</td><td class="num">${money(it.amount)}</td>
      <td>${fmtDate(it.due)} <span class="muted small">${when}</span></td><td>${{ monthly: "Monthly", yearly: "Yearly" }[it.repeat] || "-"}</td>
      <td><span class="pill ${s}">${STATUS_TEXT[s]}</span></td>
      <td class="actions">${s !== "closed" ? `<button class="small edit-only" data-pay="${it.id}">Paid</button>` : ""}</td></tr>`;
  }).join("");
  $("#billsEmpty").hidden = rows.length > 0;
  $("#billsEmpty").textContent = all.length ? "No matches." : "No bills yet. Press Add to put in rent, phone, internet and other bills.";
}

const cellRaw = (it, field) => field === "closed" ? (it.closed ? "1" : "") : String(it[field] ?? "");

function renderContracts() {
  const q = $('.search[data-list="contracts"]').value.trim().toLowerCase();
  const loc = locPick.contracts;
  const mine = data.items.filter((it) => it.kind === "contract");
  const all = mine.filter((it) => !loc || it.location === loc).map((it) => ({ it, s: statusOf(it) }));
  const counts = { "": all.length, open: all.filter((x) => NEEDS_ACTION.has(x.s)).length };
  for (const x of all) counts[x.s] = (counts[x.s] || 0) + 1;
  const chips = [["", "All"], ["open", "Needs action"], ["active", "Active"], ["renewal", "Renewal due"], ["critical", "Critical"], ["expired", "Expired"], ["noEnd", "No end date"], ["closed", "Closed"]];
  $("#contractChips").innerHTML = chips.filter(([k]) => k === "" || k === "open" || counts[k])
    .map(([k, l]) => `<button class="${contractFilter === k ? "on" : ""}" data-cfilter="${k}">${l} <span class="n">${counts[k] || 0}</span></button>`).join("");
  const rows = all
    .filter(({ it, s }) => (!q || `${it.name} ${it.location} ${it.terms || ""}`.toLowerCase().includes(q)) && (!contractFilter || (contractFilter === "open" ? NEEDS_ACTION.has(s) : s === contractFilter)))
    .sort((a, b) => (a.it.closed - b.it.closed) || (a.it.due || "9").localeCompare(b.it.due || "9"));
  const tbody = $("#contractRows");
  const at = document.activeElement;
  if (tbody.contains(at) && at.matches("input, select, textarea")) { rowsStale = true; return; }
  const back = rowFocus || (tbody.contains(at) && at.id);
  rowFocus = "";
  rowsStale = false;
  const canEdit = data.me.role !== "view";
  const cell = (it, field, text, cls = "") => {
    if (!canEdit) return `<td class="${cls}">${text}</td>`;
    if (cellEdit?.id !== it.id || cellEdit.field !== field) return `<td class="cellbox ${cls}"><button class="cell" id="c-${field}-${it.id}" data-cell="${field}" data-id="${it.id}">${text}</button></td>`;
    const raw = cellRaw(it, field);
    const attrs = `class="cell-input" data-id="${it.id}" data-field="${field}" aria-label="${CELL_LABEL[field]}"`;
    const type = { name: "required", amount: 'type="number" min="0" step="0.01" required' }[field] || 'type="date"';
    let box = `<input ${attrs} ${type} value="${esc(raw)}">`;
    if (field === "closed") box = `<select ${attrs}><option value="">Open</option><option value="1"${raw && " selected"}>Closed</option></select>`;
    if (field === "location") {
      const names = data.locations.map((l) => l.name);
      if (!names.includes(raw)) names.unshift(raw);
      box = `<select ${attrs}>${names.map((n) => `<option${n === raw ? " selected" : ""}>${esc(n)}</option>`).join("")}<option data-add>New location</option></select>`;
    }
    return `<td class="cellbox ${cls}"><span class="cell">${text}</span>${box}</td>`;
  };
  tbody.innerHTML = rows.map(({ it, s }) => {
    const left = it.due && s !== "closed" ? daysLeft(it.due) : null;
    const open = openTerms.has(it.id);
    return `<tr class="click" data-edit="${it.id}">${cell(it, "name", esc(it.name))}${cell(it, "location", esc(it.location))}${cell(it, "amount", money(it.amount), "num")}
      ${cell(it, "start", fmtDate(it.start) || "-")}${cell(it, "due", fmtDate(it.due) || "-")}<td class="num">${left === null ? "-" : left}</td>
      <td class="terms"><button class="terms-toggle" id="t-${it.id}" data-terms="${it.id}" aria-expanded="${open}"><span>${esc(it.terms) || "-"}</span></button></td>${cell(it, "closed", `<span class="pill ${s}">${STATUS_TEXT[s]}</span>`)}
      <td class="row-add-cell edit-only"><button class="row-add" id="ra-${it.id}" data-scan aria-label="Add contract"><svg><use href="#i-plus"/></svg><span>Add contract</span></button></td></tr>${!open ? "" : !canEdit ? `
      <tr class="detail"><td colspan="9"><h3>Major terms</h3><p class="terms-full">${esc(it.terms) || "No terms recorded."}</p>
        <h3>Payment history</h3>${payTable(paymentsOf(it), "No payments logged yet.")}</td></tr>` : `
      <tr class="detail" data-id="${it.id}"><td colspan="9"><h3>Major terms</h3>
        <textarea name="terms" class="terms-edit" data-id="${it.id}" aria-label="Major terms" placeholder="Payment terms, notice period, renewal, penalties">${esc(it.terms)}</textarea>
        <h3>Payment history</h3>
        <table class="compact pay-edit"><thead><tr><th>Date</th><th>Note</th><th class="num">Amount</th><th></th></tr></thead><tbody>${
          paymentsOf(it).map((p) => `<tr><td><input type="date" name="date" id="p-date-${p.id}" data-spend="${p.id}" value="${p.date}" required aria-label="Date"></td>
            <td><input name="name" id="p-name-${p.id}" data-spend="${p.id}" value="${esc(p.name)}" aria-label="Note"></td>
            <td class="num"><input type="number" name="amount" id="p-amount-${p.id}" data-spend="${p.id}" value="${Number(p.amount).toFixed(2)}" min="0" step="0.01" required aria-label="Amount"></td>
            <td class="num"><button class="small ghost danger" id="pd-${p.id}" data-del-spend="${p.id}">Delete</button></td></tr>`).join("")}
          <tr class="pay-add" data-id="${it.id}"><td><input type="date" id="pa-date-${it.id}" value="${todayISO()}" required aria-label="Date"></td>
            <td><input id="pa-name-${it.id}" placeholder="${esc(it.name)}" aria-label="Note"></td>
            <td class="num"><input type="number" id="pa-amount-${it.id}" min="0" step="0.01" required aria-label="Amount"></td>
            <td class="num"><button class="small" id="pa-${it.id}" data-add-spend>Add</button></td></tr></tbody></table></td></tr>`}`;
  }).join("");
  const box = tbody.querySelector(".cell-input");
  if (box) {
    box.focus();
    box.select?.();
    if (box.tagName === "SELECT" && navigator.userActivation?.isActive) box.showPicker?.();
  } else {
    cellEdit = null;
    if (back) document.getElementById(back)?.focus();
  }
  $("#contractsEmpty").hidden = rows.length > 0;
  $("#contractsEmpty").textContent = mine.length ? "No matches." : "No contracts yet. Press Add, or Import to bring them in from Excel.";
}

function renderSpending() {
  const rows = [...data.spending].sort((a, b) => b.date.localeCompare(a.date));
  const month = todayISO().slice(0, 7);
  $("#spendTotals").innerHTML = rows.length ? `<span>This month<b>${money(sum(rows.filter((s) => s.date.startsWith(month))), true)}</b></span><span>All time<b>${money(sum(rows), true)}</b></span>` : "";
  $("#spendRows").innerHTML = rows.map((s) => `<tr class="click" data-edit-spend="${s.id}">
    <td>${fmtDate(s.date)}</td><td>${esc(s.name)}</td><td>${esc(s.location)}</td><td class="num">${money(s.amount)}</td></tr>`).join("");
  $("#spendEmpty").hidden = rows.length > 0;
}

function renderLocations() {
  const spent = monthSpend();
  const tot = { n: 0, active: 0, renewal: 0, critical: 0, expired: 0, value: 0, spent: 0 };
  const rows = data.locations.map((l, i) => {
    const r = { n: 0, active: 0, renewal: 0, critical: 0, expired: 0, value: 0, spent: spent[l.name] || 0 };
    for (const it of data.items) {
      if (it.location !== l.name) continue;
      const s = statusOf(it);
      r.n++;
      if (s === "active") r.active++;
      if (s === "renewal" || s === "dueSoon") r.renewal++;
      if (s === "critical") r.critical++;
      if (s === "expired") r.expired++;
      if (s !== "closed") r.value += Number(it.amount || 0);
    }
    for (const k in tot) tot[k] += r[k];
    const over = l.budget && r.spent > Number(l.budget);
    return `<tr><td>${esc(l.name)}</td><td class="num">${r.n}</td><td class="num">${r.active}</td><td class="num">${r.renewal}</td>
      <td class="num">${r.critical}</td><td class="num">${r.expired}</td><td class="num">${r.value ? money(r.value) : "-"}</td>
      <td class="num ${over ? "over" : ""}">${money(r.spent)}</td>
      <td class="num"><input class="budget" data-loc="${i}" type="number" min="0" step="0.01" value="${l.budget ?? ""}" placeholder="None"></td>
      <td class="actions"><button class="small ghost" data-del-loc="${i}">Remove</button></td></tr>`;
  });
  rows.push(`<tr class="total"><td>Total</td><td class="num">${tot.n}</td><td class="num">${tot.active}</td><td class="num">${tot.renewal}</td>
    <td class="num">${tot.critical}</td><td class="num">${tot.expired}</td><td class="num">${money(tot.value)}</td><td class="num">${money(tot.spent)}</td><td></td><td></td></tr>`);
  $("#locRows").innerHTML = rows.join("");
}

function renderForecast() {
  const months = forecastMonths();
  drawChart($("#forecastChart"), months);
  $("#monthRows").innerHTML = months.map((m) => `<tr><td>${m.label}</td><td class="num">${m.n}</td><td class="num">${m.v ? money(m.v) : "-"}</td></tr>`).join("")
    + `<tr class="total"><td>Total</td><td class="num">${months.reduce((t, m) => t + m.n, 0)}</td><td class="num">${money(months.reduce((t, m) => t + m.v, 0))}</td></tr>`;
}

function renderNotifications() {
  const all = sortedAlerts();
  const counts = { unread: all.filter((a) => !a.read).length, all: all.length };
  for (const a of all) counts[a.type] = (counts[a.type] || 0) + 1;
  const chips = [["unread", "Unread"], ["all", "All"], ...Object.entries(ALERT_TYPES)];
  $("#notifChips").innerHTML = chips.filter(([k]) => k === "unread" || k === "all" || counts[k])
    .map(([k, l]) => `<button class="${notifFilter === k ? "on" : ""}" data-nfilter="${k}">${l} <span class="n">${counts[k] || 0}</span></button>`).join("");
  const list = all.filter((a) => notifFilter === "all" || (notifFilter === "unread" ? !a.read : a.type === notifFilter));
  $("#notifList").innerHTML = list.map((a) => alertItem(a, true)).join("");
  $("#notifList").hidden = !list.length;
  $("#notifEmpty").hidden = list.length > 0;
  $("#notifEmpty").textContent = notifFilter === "unread" ? "All caught up." : "No notifications.";
  $("#readAll").disabled = !counts.unread;
}

const ROLE_TEXT = { view: "View only", edit: "Can edit", admin: "Admin" };

function renderSettings() {
  renderNotifyState();
  renderAppearance();
  if (data.me.role !== "admin") return;
  const e = $("#emailForm");
  if (document.activeElement?.form !== e) {
    e.gmail.value = data.email.gmail;
    e.emailOn.checked = data.email.emailOn;
    e.appPassword.placeholder = data.email.hasPassword ? "Saved. Type to replace" : "16 letters from Google";
  }
  const r = $("#rulesForm");
  if (document.activeElement?.form !== r) for (const k of ["dueSoonDays", "reminderDays", "criticalDays", "currency"]) r[k].value = data.settings[k];
  if (!data.me.isLocal) return;
  const lan = data.email.lanUrl;
  $("#lanInfo").innerHTML = lan ? `Other people open <span class="lan">${esc(lan)}</span> on the same Wi-Fi and sign in with a login you make here. This computer never needs one.` : "Not connected to a network.";
  renderPeople();
}

function renderPeople() {
  const p = data.people;
  $("#userRows").innerHTML = p.users.length ? p.users.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.username)}</td><td class="role">${ROLE_TEXT[u.role]}</td>
    <td class="actions"><button class="small ghost" data-edit-user="${esc(u.username)}">Edit</button><button class="small ghost danger" data-del-user="${esc(u.username)}">Remove</button></td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">No logins yet. Add one below.</td></tr>`;
  $("#deviceRows").innerHTML = p.sessions.length ? p.sessions.map((d) => {
    const u = p.users.find((x) => x.username === d.user);
    return `<li><div class="txt"><div>${esc(d.device)}${d.current ? " (this device)" : ""}</div><div class="b">${esc(u?.name || d.user)} · signed in ${fmtDate(d.since)} · last used ${fmtDate(d.seen)}</div></div>
      <button class="small ghost danger" data-del-session="${esc(d.id)}">Sign out</button></li>`;
  }).join("") : `<li class="muted">No other devices signed in.</li>`;
  $("#allowLogins").checked = p.allowNewLogins;
}

// Appearance is saved per device, so each person can pick their own.
const SWATCHES = ["#4f8ff7", "#1aa179", "#12a5b5", "#8e4ec6", "#d6409f", "#e5484d", "#d9822b", "#c9a227"];

function applyTheme() {
  const pref = localStorage.getItem("theme") || "system";
  const dark = pref === "dark" || (pref === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelector('meta[name="theme-color"]').content = dark ? "#000000" : "#f4f5f8";
  const accent = localStorage.getItem("accent");
  const st = document.documentElement.style;
  if (accent) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(accent.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    st.setProperty("--accent", accent);
    st.setProperty("--on-accent", 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? "#111111" : "#ffffff");
  } else {
    st.removeProperty("--accent");
    st.removeProperty("--on-accent");
  }
  $("#themeLabel").textContent = dark ? "Light mode" : "Dark mode";
}

function renderAppearance() {
  const pref = localStorage.getItem("theme") || "system";
  $$("#themeSeg input").forEach((i) => (i.checked = i.value === pref));
  const accent = localStorage.getItem("accent") || "";
  $("#swatches").innerHTML = SWATCHES.map((c) => `<button type="button" style="--c:${c}" class="${c === accent ? "on" : ""}" data-accent="${c}" aria-label="Colour ${c}"></button>`).join("");
  $("#accentPick").value = accent || getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
}

function setTheme(key, value) {
  if (value) localStorage.setItem(key, value);
  else localStorage.removeItem(key);
  applyTheme();
  if (data && !data.setup && !data.login) render();
}

// Single-series bar chart: value of contracts ending per month.
function drawChart(el, months) {
  const W = el.clientWidth || 900, H = 240, L = 48, B = 26, T = 12;
  const max = Math.max(...months.map((m) => m.v), 1);
  const step = Math.pow(10, Math.floor(Math.log10(max)));
  const top = Math.ceil(max / step / 2) * step * 2 || 1;
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const band = (W - L) / months.length, bw = Math.min(40, band * 0.56);
  let svg = "";
  for (let i = 0; i <= 4; i++) {
    const v = (top / 4) * i;
    svg += `<line class="grid" x1="${L}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${compact(v)}</text>`;
  }
  months.forEach((m, i) => {
    const x = L + band * i + (band - bw) / 2, yt = y(m.v), base = y(0), h = base - yt, r = Math.min(4, h);
    const bar = m.v ? `<path class="bar" d="M${x},${base} V${yt + r} a${r},${r} 0 0 1 ${r},${-r} H${x + bw - r} a${r},${r} 0 0 1 ${r},${r} V${base} Z"/>` : "";
    svg += `<g data-i="${i}"><rect class="hit" x="${L + band * i}" y="${T}" width="${band}" height="${H - T - B}"/>${bar}
      <text class="axis" x="${L + band * i + band / 2}" y="${H - 8}" text-anchor="middle">${m.label.split(" ")[0]}</text></g>`;
  });
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Value of contracts ending each month">${svg}</svg>`;
  const tip = $("#tooltip");
  el.querySelectorAll("g[data-i]").forEach((g) => {
    const m = months[g.dataset.i];
    g.addEventListener("mousemove", (e) => {
      tip.hidden = false;
      tip.innerHTML = `<b>${m.label}</b><span>${m.n} ending · ${money(m.v, true)}</span>`;
      tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + "px";
      tip.style.top = e.clientY + 14 + "px";
    });
    g.addEventListener("mouseleave", () => (tip.hidden = true));
  });
}

// Routing

function go() {
  page = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : "dashboard";
  $("#side").classList.remove("open");
  if (data && !data.setup) render();
}
addEventListener("hashchange", go);
addEventListener("resize", () => data && !data.setup && (page === "dashboard" || page === "forecast") && render());
$("#menuBtn").addEventListener("click", (e) => { e.stopPropagation(); $("#side").classList.toggle("open"); });
document.addEventListener("click", (e) => { if (!e.target.closest("#side")) $("#side").classList.remove("open"); });
$$(".search").forEach((s) => s.addEventListener("input", render));

// Add / edit dialog

const dlg = $("#itemDlg");
const form = $("#itemForm");

function syncKind() {
  const kind = form.kind.value;
  form.querySelectorAll("[data-for]").forEach((el) => (el.hidden = !el.dataset.for.split(" ").includes(kind)));
  form.querySelector("[data-kind-label]").textContent = kind === "contract" ? "End date" : "Due date";
  form.due.required = kind === "bill";
  form.date.required = kind === "spending";
}
form.querySelectorAll("[name=kind]").forEach((r) => r.addEventListener("change", syncKind));

function fillLocSelect(value) {
  $("#locSelect").innerHTML = data.locations.map((l) => `<option>${esc(l.name)}</option>`).join("") + "<option data-add>New location</option>";
  if (value) $("#locSelect").value = value;
}

function openDialog(entry, list) {
  if (data.me.role === "view") return;
  if (!data.locations.length) { alert("Add a location first."); location.hash = "#locations"; return; }
  editing = entry ? { list, id: entry.id } : null;
  form.reset();
  fillLocSelect(entry ? "" : locPick[page]);
  $("#itemDlgTitle").textContent = entry ? "Edit" : "Add";
  $("#deleteItem").hidden = !entry;
  form.querySelectorAll("[name=kind]").forEach((r) => (r.disabled = !!entry));
  form.kind.value = list === "spending" ? "spending" : entry?.kind || ({ bills: "bill", contracts: "contract", spending: "spending" }[page] || "bill");
  form.date.value = todayISO();
  if (entry) {
    for (const k of ["name", "location", "amount", "start", "due", "repeat", "reminderDays", "date", "terms"]) if (form[k] && entry[k] != null) form[k].value = entry[k];
    form.closed.checked = !!entry.closed;
  }
  syncKind();
  dlg.showModal();
  form.name.focus();
}

$("#addBtn").addEventListener("click", () => openDialog(null));

form.addEventListener("submit", (e) => {
  if (e.submitter?.value !== "save") return;
  const kind = form.kind.value;
  const base = { id: editing?.id || newId(), name: form.name.value.trim(), location: form.location.value, amount: Number(form.amount.value) };
  if (kind === "spending") {
    const entry = { ...data.spending.find((s) => s.id === base.id), ...base, date: form.date.value };
    data.spending = editing ? data.spending.map((s) => (s.id === entry.id ? entry : s)) : [...data.spending, entry];
    save({ spending: data.spending });
    return;
  }
  const entry = { ...base, kind, due: form.due.value || null, closed: form.closed.checked };
  if (kind === "bill") entry.repeat = form.repeat.value;
  if (kind === "contract") {
    entry.start = form.start.value || null;
    entry.terms = form.terms.value.trim();
    if (form.reminderDays.value) entry.reminderDays = Number(form.reminderDays.value);
  }
  data.items = editing ? data.items.map((it) => (it.id === entry.id ? entry : it)) : [...data.items, entry];
  save({ items: data.items });
});

$("#deleteItem").addEventListener("click", () => {
  if (!confirm("Delete this entry?")) return;
  const { list, id } = editing;
  data[list] = data[list].filter((x) => x.id !== id);
  dlg.close();
  save({ [list]: data[list] });
});

// Paying logs the spend and moves a repeating bill to its next date, so it is counted once.
function payBill(id) {
  const it = data.items.find((x) => x.id === id);
  data.spending.push({ id: newId(), itemId: it.id, name: it.name, location: it.location, amount: it.amount, date: todayISO() });
  if (it.repeat === "monthly") it.due = addMonths(it.due, 1);
  else if (it.repeat === "yearly") it.due = addMonths(it.due, 12);
  else it.closed = true;
  save({ items: data.items, spending: data.spending });
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("button, tr.click");
  if (!t) return;
  const d = t.dataset;
  if (d.pay) { e.stopPropagation(); payBill(d.pay); return; }
  const own = e.target.closest(".cellbox")?.firstElementChild;
  if (own?.dataset.cell) { cellEdit = { id: own.dataset.id, field: own.dataset.cell }; render(); }
  if (own) return;
  if (d.edit) openDialog(data.items.find((x) => x.id === d.edit), "items");
  if (d.editSpend) openDialog(data.spending.find((x) => x.id === d.editSpend), "spending");
  if (d.scan !== undefined) openScan();
  if (d.cfilter !== undefined) { contractFilter = d.cfilter; render(); }
  if (d.terms) {
    if (!openTerms.delete(d.terms)) openTerms.add(d.terms);
    render();
    $(`[data-terms="${CSS.escape(d.terms)}"]`).focus();
  }
  if (d.addSpend !== undefined) addPayment(t.closest("tr"));
  if (d.delSpend) {
    if (!confirm("Delete this entry?")) return;
    rowFocus = "pa-" + t.closest("tr.detail").dataset.id;
    data.spending = data.spending.filter((s) => s.id !== d.delSpend);
    save({ spending: data.spending });
  }
  if (d.nfilter) { notifFilter = d.nfilter; render(); }
  if (d.read) markRead([d.read]);
  if (d.openAlert) {
    const a = data.alerts.find((x) => x.key === d.openAlert);
    if (!a.read) markRead([a.key]);
    openDialog(data.items.find((x) => x.id === a.itemId), "items");
  }
  if (d.delLoc) {
    const l = data.locations[Number(d.delLoc)];
    if (data.items.some((it) => it.location === l.name) || data.spending.some((s) => s.location === l.name)) { alert(`${l.name} still has entries. Move or delete them first.`); return; }
    data.locations.splice(Number(d.delLoc), 1);
    save({ locations: data.locations });
  }
});
$("#readAll").addEventListener("click", () => markRead(data.alerts.filter((a) => !a.read).map((a) => a.key)));

// Locations

function addLocation(name, budget = null) {
  if (!name) return false;
  if (data.locations.some((l) => l.name.toLowerCase() === name.toLowerCase())) { alert("That location exists."); return false; }
  data.locations.push({ name, budget });
  return true;
}

$("#locForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  if (!addLocation(f.name.value.trim(), f.budget.value ? Number(f.budget.value) : null)) return;
  f.reset();
  save({ locations: data.locations });
});

let locDone = null;
function askLocation(done) {
  locDone = done;
  $("#locAddForm").reset();
  $("#locDlg").showModal();
}
$("#locAddForm").addEventListener("submit", (e) => {
  if (e.submitter?.value !== "save") return;
  const name = e.target.name.value.trim();
  if (!addLocation(name)) { e.preventDefault(); return; }
  locDone(name);
  save({ locations: data.locations, items: data.items, spending: data.spending });
});

$$(".loc-pick").forEach((sel) => sel.addEventListener("change", () => {
  const list = sel.dataset.list;
  if (sel.selectedOptions[0].dataset.add === undefined) { locPick[list] = sel.value; render(); return; }
  sel.value = locPick[list];
  askLocation((name) => (locPick[list] = name));
}));

let formLoc = "";
$("#locSelect").addEventListener("focus", (e) => (formLoc = e.target.value));
$("#locSelect").addEventListener("change", (e) => {
  if (e.target.selectedOptions[0].dataset.add === undefined) { formLoc = e.target.value; return; }
  e.target.value = formLoc;
  askLocation(fillLocSelect);
});
function addPayment(row) {
  const it = data.items.find((x) => x.id === row.dataset.id);
  const [date, name, amount] = row.querySelectorAll("input");
  if (![date, amount].every((b) => b.reportValidity())) return;
  data.spending.push({ id: newId(), itemId: it.id, name: name.value.trim() || it.name, location: it.location, amount: Number(amount.value), date: date.value });
  rowFocus = document.activeElement.id;
  document.activeElement.blur();
  save({ spending: data.spending });
}

document.addEventListener("mousedown", () => (pressedAt = Date.now()), true);
document.addEventListener("mouseup", () => (pressedAt = 0), true);

$("#contractRows").addEventListener("focusout", (e) => {
  const box = e.target;
  const d = box.dataset;
  const v = box.value?.trim();
  if (box.classList.contains("cell-input")) {
    const it = data.items.find((x) => x.id === d.id);
    cellEdit = null;
    rowsStale = true;
    if (it && box.checkValidity() && v !== cellRaw(it, d.field) && (v || d.field !== "name") && box.selectedOptions?.[0].dataset.add === undefined) {
      const parts = { items: data.items };
      if (d.field === "name" || d.field === "location") {
        for (const s of paymentsOf(it)) s.itemId = it.id;
        parts.spending = data.spending;
      }
      it[d.field] = d.field === "amount" ? Number(v) : d.field === "closed" ? v === "1" : v || null;
      save(parts);
    }
  } else if (box.classList.contains("terms-edit")) {
    const it = data.items.find((x) => x.id === d.id);
    if (it && v !== (it.terms || "")) {
      it.terms = v;
      save({ items: data.items });
    }
  } else if (d.spend) {
    const s = data.spending.find((x) => x.id === d.spend);
    if (!s || !v || !box.checkValidity()) box.value = box.defaultValue;
    else if (v !== box.defaultValue) {
      s[box.name] = box.name === "amount" ? Number(v) : v;
      s.itemId = box.closest("tr.detail").dataset.id;
      save({ spending: data.spending });
    }
  }
  if (rowsStale) setTimeout(render);
});

$("#contractRows").addEventListener("keydown", (e) => {
  const box = e.target;
  const d = box.dataset;
  if (!box.matches("input, select, textarea")) return;
  if (e.key === "Escape") {
    if ("defaultValue" in box) box.value = box.defaultValue;
    if (d.field) rowFocus = `c-${d.field}-${d.id}`;
    box.blur();
  }
  if (e.key === "Enter" && !e.isComposing && box.tagName === "INPUT") {
    const row = box.closest(".pay-add");
    if (row) { addPayment(row); return; }
    if (!box.reportValidity()) return;
    rowFocus = d.field ? `c-${d.field}-${d.id}` : box.id;
    rowsStale = true;
    box.blur();
  }
});

$("#contractRows").addEventListener("change", (e) => {
  const box = e.target;
  if (!box.matches("select.cell-input")) return;
  const { id, field } = box.dataset;
  if (box.selectedOptions[0].dataset.add === undefined) { rowFocus = `c-${field}-${id}`; box.blur(); return; }
  askLocation((name) => {
    const it = data.items.find((x) => x.id === id);
    if (!it) return;
    for (const s of paymentsOf(it)) s.itemId = id;
    it.location = name;
  });
});

$("#locRows").addEventListener("change", (e) => {
  if (!e.target.classList.contains("budget")) return;
  data.locations[Number(e.target.dataset.loc)].budget = e.target.value ? Number(e.target.value) : null;
  save({ locations: data.locations });
});

// Import from Excel, Google Sheets, Numbers or a file

const FIELDS = { "": "Skip", name: "Name", location: "Location", amount: "Amount", start: "Start date", date: "Date", terms: "Major terms", status: "Status" };
const GUESS = [
  ["terms", /term|condition|note|remark|detail|scope/i], ["location", /locat|site|branch|building|categ|dept|department/i],
  ["amount", /amount|value|cost|price|total|aed|usd|sum|fee/i], ["start", /start|begin|commenc|effective/i], ["date", /date|end|expir|due|renew|until|valid/i],
  ["status", /status|state|closed/i], ["name", /name|contract|vendor|supplier|description|title|item|service|company/i],
];
let importRows = [];
let importMap = [];

function parseDelimited(text) {
  const first = text.split("\n")[0];
  const delim = first.includes("\t") ? "\t" : (first.split(";").length > first.split(",").length ? ";" : ",");
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delim) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

function parseAmount(s) {
  const n = parseFloat(String(s).replace(/[^\d.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function isoOf(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null;
}

// Day-first for ambiguous dates like 03/04/2027, as used in the UAE and UK.
function parseDate(s) {
  s = String(s).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return isoOf(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})$/);
  if (m) {
    let [a, b, y] = [+m[1], +m[2], +m[3]];
    if (y < 100) y += 2000;
    return b > 12 ? isoOf(y, a, b) : isoOf(y, b, a);
  }
  if (/^\d{5}(\.\d+)?$/.test(s)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 86400000).toISOString().slice(0, 10);
  const t = new Date(s.replace(/-/g, " "));
  return isNaN(t) ? null : isoOf(t.getFullYear(), t.getMonth() + 1, t.getDate());
}

function guessMap(rows, hasHeader) {
  const head = rows[0] || [];
  const body = rows.slice(hasHeader ? 1 : 0, 30);
  const used = new Set();
  return head.map((h, i) => {
    let f = "";
    if (hasHeader) f = (GUESS.find(([k, re]) => !used.has(k) && re.test(h)) || [""])[0];
    if (!f) {
      const vals = body.map((r) => r[i] || "").filter((v) => v.trim());
      if (vals.length && vals.every((v) => parseDate(v) && !/^\d+(\.\d+)?$/.test(v.replace(/,/g, "")) || /^\d{5}$/.test(v)) && !used.has("date")) f = "date";
      else if (vals.length && vals.every((v) => parseAmount(v) !== null && /^[\d,.\s\-A-Za-z]*$/.test(v) && /\d/.test(v)) && !used.has("amount")) f = "amount";
      else if (vals.length && !used.has("name")) f = "name";
    }
    if (f) used.add(f);
    return f;
  });
}

function buildImport() {
  const kind = $("#importKind").value;
  const body = importRows.slice($("#hasHeader").checked ? 1 : 0);
  const col = (r, f) => { const i = importMap.indexOf(f); return i < 0 ? "" : (r[i] || "").trim(); };
  const fallback = data.locations[0]?.name || "Other";
  const entries = [], newLocs = new Set();
  let skipped = 0;
  for (const r of body) {
    const name = col(r, "name"), amount = parseAmount(col(r, "amount"));
    if (!name || amount === null) { skipped++; continue; }
    const loc = col(r, "location") || fallback;
    if (!data.locations.some((l) => l.name.toLowerCase() === loc.toLowerCase())) newLocs.add(loc);
    const date = parseDate(col(r, "date"));
    const base = { id: newId(), name, location: data.locations.find((l) => l.name.toLowerCase() === loc.toLowerCase())?.name || loc, amount };
    if (kind === "spending") entries.push({ ...base, date: date || todayISO() });
    else entries.push({ ...base, kind, due: date, closed: /closed|terminat|cancel/i.test(col(r, "status")),
      ...(kind === "contract" ? { start: parseDate(col(r, "start")), terms: col(r, "terms") } : { repeat: "" }) });
  }
  return { kind, entries, skipped, newLocs: [...newLocs] };
}

function renderPreview() {
  const hasHeader = $("#hasHeader").checked;
  const width = Math.max(...importRows.map((r) => r.length));
  const sel = (i) => `<select data-col="${i}">${Object.entries(FIELDS).map(([k, l]) => `<option value="${k}" ${importMap[i] === k ? "selected" : ""}>${l}</option>`).join("")}</select>`;
  const rows = importRows.slice(0, 9).map((r, ri) => `<tr class="${hasHeader && ri === 0 ? "head" : ""}">${Array.from({ length: width }, (_, i) => `<td>${esc(r[i])}</td>`).join("")}</tr>`).join("");
  $("#previewTable").innerHTML = `<thead><tr>${Array.from({ length: width }, (_, i) => `<th>${sel(i)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody>`;
  const res = buildImport();
  const parts = [`${res.entries.length} ready`];
  if (res.skipped) parts.push(`${res.skipped} skipped`);
  if (res.newLocs.length) parts.push(`new locations: ${res.newLocs.join(", ")}`);
  $("#importSummary").textContent = parts.join(" · ");
  $("#importGo").disabled = !res.entries.length;
}

function showImportRows(rows) {
  if (!rows.length) { $("#importErr").textContent = "No rows found."; return; }
  importRows = rows;
  const width = Math.max(...rows.map((r) => r.length));
  rows.forEach((r) => { while (r.length < width) r.push(""); });
  const firstLooksLikeHeader = rows[0].every((c) => !c.trim() || parseAmount(c) === null || /[a-z]/i.test(c)) && rows[0].some((c) => /[a-z]/i.test(c));
  $("#hasHeader").checked = firstLooksLikeHeader;
  importMap = guessMap(rows, firstLooksLikeHeader);
  $("#importKind").value = page === "bills" ? "bill" : page === "spending" ? "spending" : "contract";
  $("#importStep1").hidden = true;
  $("#importStep2").hidden = false;
  $("#importBack").hidden = false;
  renderPreview();
}

function resetImport() {
  importRows = []; importMap = [];
  $("#pasteBox").value = ""; $("#importFile").value = ""; $("#importErr").textContent = "";
  $("#importStep1").hidden = false; $("#importStep2").hidden = true; $("#importBack").hidden = true;
  $("#importGo").disabled = true;
}

$("#importBtn").addEventListener("click", () => { resetImport(); $("#importDlg").showModal(); $("#pasteBox").focus(); });
$("#importBack").addEventListener("click", resetImport);
$("#pasteBox").addEventListener("paste", (e) => {
  e.preventDefault();
  showImportRows(parseDelimited(e.clipboardData.getData("text/plain")));
});
$("#importFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $("#importErr").textContent = "";
  if (/\.xlsx$/i.test(file.name)) {
    const r = await fetch("/api/xlsx", { method: "POST", body: await file.arrayBuffer() });
    const json = await r.json();
    if (!r.ok) { $("#importErr").textContent = json.error; return; }
    showImportRows(json.rows.map((row) => row.map((c) => String(c ?? ""))));
  } else {
    showImportRows(parseDelimited(await file.text()));
  }
});
$("#hasHeader").addEventListener("change", () => { importMap = guessMap(importRows, $("#hasHeader").checked); renderPreview(); });
$("#importKind").addEventListener("change", renderPreview);
$("#previewTable").addEventListener("change", (e) => {
  const i = Number(e.target.dataset.col);
  const prev = importMap.indexOf(e.target.value);
  if (e.target.value && prev >= 0 && prev !== i) importMap[prev] = "";
  importMap[i] = e.target.value;
  renderPreview();
});
$("#importForm").addEventListener("submit", (e) => {
  if (e.submitter?.value !== "import") return;
  const { kind, entries, newLocs } = buildImport();
  data.locations.push(...newLocs.map((name) => ({ name, budget: null })));
  if (kind === "spending") data.spending.push(...entries);
  else data.items.push(...entries);
  save({ locations: data.locations, items: data.items, spending: data.spending });
  location.hash = "#" + (kind === "spending" ? "spending" : kind + "s");
});

const scanDlg = $("#scanDlg");
let scanAbort = null;

function scanState(text, bad) {
  $("#scanMsg").textContent = text;
  $("#scanMsg").hidden = !text;
  $("#scanMsg").classList.toggle("bad", !!bad);
  $("#scanPick").hidden = !!text && !bad;
}

function openScan() {
  if (!data.locations.length) { alert("Add a location first."); location.hash = "#locations"; return; }
  $("#scanFile").value = "";
  scanState("");
  scanDlg.showModal();
}

scanDlg.addEventListener("close", () => scanAbort?.abort());
$("#scanFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = "";
  if (file.size > 20 * 1024 * 1024) { scanState("File is too large (20 MB at most)", true); return; }
  scanState("Reading file");
  const { signal } = (scanAbort = new AbortController());
  const r = await fetch("/api/scan", { method: "POST", body: file, signal }).catch(() => null);
  const json = r ? await r.json().catch(() => ({})) : {};
  if (signal.aborted) return;
  if (!r?.ok) { scanState(json.error || "Could not read that file", true); return; }
  scanDlg.close();
  openDialog(null);
  for (const k of ["name", "location", "amount", "start", "due", "terms"]) if (json.fields[k] != null) form[k].value = json.fields[k];
});

// Setup, settings and data

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/login", { username: e.target.username.value, password: e.target.password.value });
    e.target.reset();
    load();
  } catch (err) {
    setMsg($("#loginMsg"), err.message, true);
  }
});
$("#logout").addEventListener("click", async () => { await api("/api/logout"); load(); });

$("#themeToggle").addEventListener("click", () => setTheme("theme", document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
$("#themeSeg").addEventListener("change", (e) => setTheme("theme", e.target.value === "system" ? "" : e.target.value));
$("#swatches").addEventListener("click", (e) => e.target.dataset.accent && setTheme("accent", e.target.dataset.accent));
$("#accentPick").addEventListener("input", (e) => setTheme("accent", e.target.value));
$("#accentReset").addEventListener("click", () => setTheme("accent", ""));
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

let editingUser = null;
function resetUserForm() {
  editingUser = null;
  const f = $("#userForm");
  f.reset();
  f.username.readOnly = false;
  f.password.required = true;
  f.password.placeholder = "";
  $("#userSave").textContent = "Add person";
  $("#userCancel").hidden = true;
}
$("#userCancel").addEventListener("click", resetUserForm);
$("#userForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    data.people = await api("/api/users", { name: f.name.value, username: f.username.value, password: f.password.value, role: f.role.value });
    setMsg($("#userMsg"), editingUser ? "Saved" : `Added. They sign in as ${f.username.value.trim().toLowerCase()}.`);
    resetUserForm();
    renderPeople();
  } catch (err) {
    setMsg($("#userMsg"), err.message, true);
  }
});
$("#allowLogins").addEventListener("change", async (e) => { data.people = await api("/api/access", { allowNewLogins: e.target.checked }); renderPeople(); });
document.addEventListener("click", async (e) => {
  const d = e.target.closest("button")?.dataset;
  if (!d) return;
  if (d.editUser) {
    const u = data.people.users.find((x) => x.username === d.editUser);
    const f = $("#userForm");
    editingUser = u.username;
    f.name.value = u.name; f.username.value = u.username; f.username.readOnly = true; f.role.value = u.role;
    f.password.value = ""; f.password.required = false; f.password.placeholder = "Leave empty to keep";
    $("#userSave").textContent = "Save";
    $("#userCancel").hidden = false;
    f.name.focus();
  }
  if (d.delUser && confirm(`Remove ${d.delUser}? They are signed out everywhere.`)) { data.people = await api("/api/users/delete", { username: d.delUser }); renderPeople(); }
  if (d.delSession && confirm("Sign out this device?")) { data.people = await api("/api/sessions/delete", { id: d.delSession }); renderPeople(); }
});

$("#setupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const locations = [...new Set(f.locations.value.split("\n").map((s) => s.trim()).filter(Boolean))];
  await api("/api/setup", { locations, settings: { currency: f.currency.value.trim().toUpperCase(), dueSoonDays: +f.dueSoonDays.value, reminderDays: +f.reminderDays.value, criticalDays: +f.criticalDays.value } });
  location.hash = "#dashboard";
  load();
});
$("#useSample").addEventListener("click", async () => { await api("/api/setup", { sample: true }); load(); });
$("#loadSample").addEventListener("click", async () => {
  if (!confirm("Replace all entries with the sample data?")) return;
  await api("/api/setup", { sample: true });
  load();
});
$("#eraseAll").addEventListener("click", async () => {
  if (!confirm("Erase all entries and the saved email? This cannot be undone.")) return;
  await api("/api/reset");
  localStorage.removeItem("notified");
  load();
});

function setMsg(el, text, bad) { el.textContent = text; el.classList.toggle("bad", !!bad); }

$("#emailForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  data.email = await api("/api/email", { gmail: f.gmail.value, appPassword: f.appPassword.value, emailOn: f.emailOn.checked });
  f.appPassword.value = "";
  renderSettings();
  setMsg($("#emailMsg"), "Saved");
});
$("#testEmail").addEventListener("click", async (e) => {
  e.target.disabled = true;
  setMsg($("#emailMsg"), "Sending…");
  try {
    await api("/api/email/test");
    setMsg($("#emailMsg"), "Sent. Check your inbox.");
  } catch (err) {
    setMsg($("#emailMsg"), err.message, true);
  }
  e.target.disabled = false;
});
$("#rulesForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  data.settings = { currency: f.currency.value.trim().toUpperCase(), dueSoonDays: +f.dueSoonDays.value, reminderDays: +f.reminderDays.value, criticalDays: +f.criticalDays.value };
  save({ settings: data.settings });
  setMsg($("#rulesMsg"), "Saved");
});

// Notifications: in-page toast for new ones, plus a system notification when allowed

function renderNotifyState() {
  const btn = $("#notifyBtn"), msg = $("#notifyMsg");
  if (!("Notification" in window)) { btn.disabled = true; setMsg(msg, "Not supported in this browser", true); return; }
  const p = Notification.permission;
  btn.hidden = p === "granted";
  setMsg(msg, p === "granted" ? "On" : p === "denied" ? "Blocked. Allow notifications for this site in the browser settings." : "", p === "denied");
}
$("#notifyBtn").addEventListener("click", async () => {
  await Notification.requestPermission();
  renderNotifyState();
  if (Notification.permission === "granted") systemNotify(data.alerts);
});

let toastTimer;
function announce() {
  const unread = data.alerts.filter((a) => !a.read);
  const fresh = seenUnread ? unread.filter((a) => !seenUnread.has(a.key)) : unread;
  seenUnread = new Set(unread.map((a) => a.key));
  systemNotify(unread);
  if (!fresh.length || page === "notifications") return;
  $("#toastText").textContent = fresh.length === 1 ? fresh[0].title : `${fresh.length} new notifications`;
  $("#toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("#toast").hidden = true), 8000);
}
$("#toastView").addEventListener("click", () => ($("#toast").hidden = true));

async function systemNotify(alerts) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const seen = new Set(JSON.parse(localStorage.getItem("notified") || "[]"));
  const reg = await navigator.serviceWorker?.getRegistration();
  for (const a of alerts) {
    if (seen.has(a.key) || a.read) continue;
    if (reg) reg.showNotification(a.title, { body: a.body, tag: a.key, icon: "icon.svg" });
    else new Notification(a.title, { body: a.body, tag: a.key });
    seen.add(a.key);
  }
  localStorage.setItem("notified", JSON.stringify([...seen].slice(-500)));
}

$$("[data-app-name]").forEach((el) => (el.textContent = APP_NAME));
applyTheme();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
go();
load();
setInterval(load, 5 * 60 * 1000);
