/**
 * Apply home: the one inline script (nonce in the CSP, see apply-home.ts)
 * =======================================================================
 * Runs inside the Telegram Mini App. Plain fetch() to the same origin with the X-Telegram-Init-Data header:
 *   1. GET /apply/api/jobs: the signed-in profile's queue, one button per job, with a text filter and a count.
 *      Rows in the `ask` section sit in their own group, "Needs your call", after the others.
 *   2. A tap asks GET /apply/api/job-status/<id>. A ready form has a url, so go there. Otherwise POST
 *      /apply/api/prepare/<id> (202 started, 409 already running), then poll job-status every 2 s.
 *   3. When the status carries a url the page navigates to that row's signed answer page.
 * Server text goes in through textContent only, never innerHTML.
 * The Startups tab (T-142): GET /apply/api/startups?q=&filter= lists funded startups, a tap opens one with its dossier
 * (GET startups/<id>), and Sent / Skipped / Replied POST startups/<id>/<status>. Links are set as href only when https.
 */

export const APPLY_HOME_SCRIPT = String.raw`(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  var initData = tg && tg.initData ? tg.initData : "";
  var listEl = document.getElementById("jobs");
  var msgEl = document.getElementById("msg");
  var filterEl = document.getElementById("filter");
  var countEl = document.getElementById("count");
  if (!listEl || !msgEl || !filterEl || !countEl) return;
  var allItems = [];
  if (tg) { tg.ready(); tg.expand(); }
  var STATE_TEXT = { preparing: "filling the form...", ready: "ready to review", blocked: "needs your answers", submitting: "submitting...", refilling: "re-filling...", unconfirmed: "check your email", confirmed: "sent", cancelled: "cancelled", idle: "" };
  var MAX_POLLS = 300;
  var timer = 0;
  var buttons = [];

  function say(text) { msgEl.textContent = text; }
  function api(method, path) {
    return fetch("/apply/api/" + path, { method: method, headers: { "X-Telegram-Init-Data": initData } }).then(function (r) {
      return r.json().then(function (j) { return { code: r.status, data: j }; }, function () { return { code: r.status, data: {} }; });
    });
  }
  function lock(on) { for (var i = 0; i < buttons.length; i++) buttons[i].disabled = on; }
  function go(url) { say("Opening the form..."); location.href = url; }
  function fail(text) { clearInterval(timer); say(text); lock(false); }

  function poll(id) {
    var n = 0;
    clearInterval(timer);
    timer = setInterval(function () {
      n += 1;
      if (n > MAX_POLLS) { fail("Still working. Check the Telegram chat, then reopen this list."); return; }
      api("GET", "job-status/" + id).then(function (r) {
        if (r.code !== 200) { fail("Could not read the status. Reopen this list."); return; }
        var s = r.data;
        if (s.url) { clearInterval(timer); go(s.url); return; }
        if (s.state === "failed") { fail(s.detail || "The form could not be prepared."); return; }
        say(s.detail || STATE_TEXT[s.state] || "Working...");
      }, function () { fail("Network error. Reopen this list."); });
    }, 2000);
  }

  function pick(item) {
    lock(true);
    say("Checking " + item.company + "...");
    api("GET", "job-status/" + item.id).then(function (r) {
      if (r.code !== 200) { fail("Could not start. Reopen this list from Telegram."); return; }
      if (r.data.url) { go(r.data.url); return; }
      if (r.data.state === "preparing") { say(r.data.detail || "Filling the form..."); poll(item.id); return; }
      return api("POST", "prepare/" + item.id).then(function (p) {
        if (p.code === 202 || p.code === 409) { say("Opening " + item.company + "'s form and filling it. This takes about a minute."); poll(item.id); }
        else fail("Could not start. Reopen this list from Telegram.");
      });
    }, function () { fail("Network error. Reopen this list."); });
  }

  function addRow(ul, item) {
    var li = document.createElement("li");
    var b = document.createElement("button");
    b.type = "button";
    var co = document.createElement("span");
    co.className = "co";
    co.textContent = (item.rank ? item.rank + ". " : "") + item.company;
    var title = document.createElement("span");
    title.textContent = item.title;
    var st = document.createElement("span");
    st.className = "st";
    st.textContent = STATE_TEXT[item.state] || "";
    b.appendChild(co);
    b.appendChild(document.createElement("br"));
    b.appendChild(title);
    b.appendChild(st);
    b.addEventListener("click", function () { pick(item); });
    li.appendChild(b);
    ul.appendChild(li);
    buttons.push(b);
  }

  function group(items, heading) {
    if (!items.length) return;
    if (heading) {
      var h = document.createElement("h2");
      h.className = "grp";
      h.textContent = heading;
      listEl.appendChild(h);
    }
    var ul = document.createElement("ul");
    items.forEach(function (item) { addRow(ul, item); });
    listEl.appendChild(ul);
  }

  function render() {
    var q = filterEl.value.trim().toLowerCase();
    var shown = allItems.filter(function (i) {
      return !q || (i.company || "").toLowerCase().indexOf(q) !== -1 || (i.title || "").toLowerCase().indexOf(q) !== -1;
    });
    listEl.textContent = "";
    buttons = [];
    group(shown.filter(function (i) { return i.section !== "ask"; }), "");
    group(shown.filter(function (i) { return i.section === "ask"; }), "Needs your call");
    countEl.textContent = q ? shown.length + " of " + allItems.length + " jobs" : allItems.length + " jobs";
  }

  filterEl.addEventListener("input", render);

  var stEl = { q: document.getElementById("sq"), f: document.getElementById("sf"), msg: document.getElementById("smsg"), list: document.getElementById("slist"), detail: document.getElementById("sdetail") };
  var tabs = { jobs: document.getElementById("tab-jobs"), startups: document.getElementById("tab-startups") };
  var panes = { jobs: document.getElementById("jobs-pane"), startups: document.getElementById("startups-pane") };
  var stLoaded = false, stTimer = 0;

  function el(tag, text, cls) { var e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; }
  function show(which) {
    Object.keys(panes).forEach(function (k) { panes[k].hidden = k !== which; tabs[k].setAttribute("aria-pressed", k === which ? "true" : "false"); });
    if (which === "startups" && !stLoaded) { stLoaded = true; loadStartups(); }
  }
  function money(s) { return s.amount_millions === null ? "" : s.amount_millions + "M " + (s.currency || ""); }
  function meta(s) { return [s.round, money(s), s.country, s.announced].filter(Boolean).join(" · "); }
  function stState(s) { return s.outreach ? s.outreach : s.researched ? "researched" : ""; }

  function loadStartups() {
    stEl.detail.hidden = true; stEl.list.hidden = false;
    stEl.msg.textContent = "Loading...";
    api("GET", "startups?q=" + encodeURIComponent(stEl.q.value.trim()) + "&filter=" + encodeURIComponent(stEl.f.value)).then(function (r) {
      if (r.code !== 200) { stEl.msg.textContent = "Could not load startups. Open this page from the bot in Telegram."; return; }
      var items = r.data.startups || [];
      stEl.msg.textContent = items.length ? items.length + " startups" : "No startups match.";
      stEl.list.textContent = "";
      var ul = document.createElement("ul");
      items.forEach(function (s) {
        var li = document.createElement("li"), b = el("button"), t = stState(s);
        b.type = "button";
        b.appendChild(el("span", s.company, "co"));
        b.appendChild(el("span", meta(s), "st"));
        if (t) b.appendChild(el("span", t, "st"));
        b.addEventListener("click", function () { openStartup(s.id); });
        li.appendChild(b); ul.appendChild(li);
      });
      stEl.list.appendChild(ul);
    }, function () { stEl.msg.textContent = "Network error. Reopen this page."; });
  }

  function line(d) {
    var box = el("div", "", "dl");
    box.appendChild(el("b", d.label));
    if (d.url && d.url.indexOf("https://") === 0) { var a = el("a", d.text); a.href = d.url; a.target = "_blank"; a.rel = "noopener noreferrer"; box.appendChild(a); }
    else box.appendChild(el("span", d.text));
    return box;
  }

  function openStartup(id) {
    stEl.msg.textContent = "Loading...";
    api("GET", "startups/" + id).then(function (r) {
      if (r.code !== 200) { stEl.msg.textContent = "Could not open this startup."; return; }
      var d = r.data, s = d.startup, box = stEl.detail;
      stEl.msg.textContent = ""; stEl.list.hidden = true; box.hidden = false; box.textContent = "";
      var back = el("button", "Back to the list"); back.id = "back"; back.type = "button"; back.addEventListener("click", loadStartups);
      box.appendChild(back);
      box.appendChild(el("h2", s.company, "grp"));
      box.appendChild(el("p", meta(s), "sub"));
      if (d.what_it_does) box.appendChild(line({ label: "What it does", text: d.what_it_does }));
      if (d.reason) box.appendChild(line({ label: "Why it is here", text: d.reason }));
      if (d.link) box.appendChild(line({ label: "Article", text: d.link, url: d.link }));
      if (d.dossier) d.dossier.forEach(function (x) { box.appendChild(line(x)); });
      else box.appendChild(el("p", "No dossier yet. In Telegram, send /startup " + s.company + " and tap Research.", "sub"));
      var status = el("p", s.outreach ? "Marked " + s.outreach : "", "sub"), act = el("div", "", "act");
      ["sent", "skipped", "replied"].forEach(function (name) {
        var b = el("button", name[0].toUpperCase() + name.slice(1)); b.type = "button";
        b.addEventListener("click", function () {
          api("POST", "startups/" + id + "/" + name).then(function (p) { status.textContent = p.code === 200 ? "Marked " + name : "Could not save. Try again."; }, function () { status.textContent = "Network error. Try again."; });
        });
        act.appendChild(b);
      });
      box.appendChild(act); box.appendChild(status);
    }, function () { stEl.msg.textContent = "Network error. Reopen this page."; });
  }

  tabs.jobs.addEventListener("click", function () { show("jobs"); });
  tabs.startups.addEventListener("click", function () { show("startups"); });
  stEl.q.addEventListener("input", function () { clearTimeout(stTimer); stTimer = setTimeout(loadStartups, 300); });
  stEl.f.addEventListener("change", loadStartups);

  if (!initData) { say("Open this page from the bot in Telegram: send /apply."); return; }
  api("GET", "jobs").then(function (r) {
    if (r.code !== 200) { say("Could not sign you in. Open this page from the bot in Telegram: send /apply."); return; }
    var items = r.data.jobs || [];
    say(items.length ? "" : "Nothing waiting in your queue.");
    allItems = items;
    render();
  }, function () { say("Network error. Reopen this list."); });
})();`;
