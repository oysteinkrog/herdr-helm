// The My questions panel: what the person asked their Claude Code agents, each with the agent's
// answer, for the selected agent, the shown space or every space. A row opens the question and
// its answers here in the panel, so nothing has to be found in a terminal's long history.
// Answers from the last few days (the person picks 1 to 30) that came while the person was
// elsewhere are unread until opened or marked read with the row's Read button or Mark all read.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle, TextView } from "gpui-base";
import { theme, run, checking } from "herdr";
import { icon, hoverBg, spinner } from "../lib/ui.js";
import { prefs, setPref } from "../lib/store.js";
import { ago } from "../engines/artifacts.js";
import { REFRESH_MS, UNREAD_DAYS, scopeAgents, scan, detail, rows, title, shown, markRead, markAllRead, markOlderRead, markFocused, unreadDays } from "../engines/questions.js";

const SCOPES = [["agent", "Agent"], ["space", "Space"], ["all", "All"]];

export class Questions {
  init(_p, cx) {
    this.byAddress = {};
    this.loading = false;
    this.error = null;
    this.query = "";
    this.open = null;       // { agent, entry, p } of the message shown in full
    this.full = null;       // its --detail answer, or { error }
    this.lastKey = "";
    this.copied = false;
    this.list = ScrollHandle.new();
    this.reader = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Search your questions and the answers" });
    this.input.on("change", (_e, cx) => { this.query = this.input.value(); cx.notify(); });
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
  }

  close() { this.list.release(); this.reader.release(); }

  get scope() { const s = prefs().questionsScope; return s === "space" || s === "all" ? s : "agent"; }
  get everything() { return prefs().questionsAll === true; }

  command(c, cx) {
    if (c === "questions-refresh") this.refresh(cx, true);
    else if (c === "questions-scope") this.setScope(SCOPES[(SCOPES.findIndex(([s]) => s === this.scope) + 1) % SCOPES.length][0], cx);
    else if (c === "questions-all") { setPref("questionsAll", !this.everything); cx.notify(); }
    else if (c === "questions-search") this.input.focus();
    else if (c === "questions-read-all") { markAllRead(this.shownRows ?? []); cx.notify(); }
  }

  setScope(scope, cx) { setPref("questionsScope", scope); this.refresh(cx, true); }

  // One scan at a time: a forced refresh while one runs asks for one more when it ends, so an
  // older scan can never finish last and put back old data.
  refresh(cx, force = false) {
    if (checking()) return;
    if (this.loading) { if (force) this.again = true; return; }
    const list = scopeAgents(this.scope).map((a) => a.address);
    if (!list.length) { this.byAddress = {}; this.error = null; return; }
    this.loading = true; this.again = false;
    cx.spawn(async (cx) => {
      try {
        const r = await scan(list);
        const keep = new Set(list);
        this.byAddress = Object.fromEntries(Object.entries({ ...this.byAddress, ...r.byAddress }).filter(([a]) => keep.has(a)));
        this.error = r.errors.length ? r.errors.join("; ") : null;
        markFocused(this.byAddress);
        this.followOpen(cx);
      } catch (e) {
        this.error = `Scan failed: ${e}`;
      } finally {
        this.loading = false;
        if (this.again) this.refresh(cx, true);
        cx.notify();
      }
    });
  }

  // The message shown in full, after a scan: if its answer moved on, read it again.
  followOpen(cx) {
    if (!this.open) return;
    const now = this.byAddress[this.open.agent.address]?.prompts?.find((p) => p.id === this.open.p.id);
    if (!now) return;
    const was = this.open.p;
    if (now.state === was.state && now.answer_ts === was.answer_ts && now.updates === was.updates) return;
    this.open = { ...this.open, p: now };
    markRead(this.open.entry.session, now);
    this.load(this.open, cx);
  }

  load(row, cx) {
    cx.spawn(async (cx) => {
      const full = await detail(row.agent.address, row.entry.transcript, row.p.id).catch((e) => ({ error: String(e) }));
      if (this.open?.p.id !== row.p.id || this.open?.agent.address !== row.agent.address) return; // another row was opened since
      this.full = full;
      cx.notify();
    });
  }

  openRow(row, cx) {
    this.open = row; this.full = null; this.copied = false;
    markRead(row.entry.session, row.p);
    this.load(row, cx);
    cx.notify();
  }

  // Which session a row is from: its space's name, then the session's own name. A tab name such
  // as "1" or "2" says nothing, so it comes last, and only adds to a space name when it is a word.
  agentName(agent, entry) {
    const tab = agent.tab_name && !/^\d+$/.test(agent.tab_name) ? agent.tab_name : "";
    const space = agent.space_name || "";
    if (space) return tab && tab !== space ? `${space} / ${tab}` : space;
    return entry?.session_name || tab || agent.title || agent.address;
  }

  row(r, t, showAgent) {
    const { p } = r;
    // A read row's dot is an empty ring: no bg at all ("transparent" is not a color here).
    const dot = div().size(8).rounded(4).flex_none().border_1().border_color(r.unread ? t.accent : t.border);
    const mark = p.state === "working" ? spinner(t, 11) : r.unread ? dot.bg(t.accent) : dot;
    const preview = p.state === "working" ? "Working on it…" : p.state === "no-answer" ? "No answer (interrupted or a new message came first)" : p.answer.replace(/\s+/g, " ");
    return v_flex().id(`q-${r.agent.address}-${p.id}`).px(8).py(6).gap(2).rounded(7).cursor_pointer().flex_none()
      .hover((s) => s.bg(hoverBg(t, "background")))
      .on_click((_e, cx) => this.openRow(r, cx))
      // The whole prompt as the person wrote it, wrapped, not one sentence picked out of it.
      .child(h_flex().gap(8).items_start()
        .child(div().w(12).h(18).flex_none().flex().items_center().justify_center().child(mark))
        .child(div().flex_1().min_w(0).text_color(r.question ? t.foreground : t.muted).when(r.unread, (e) => e.font_semibold())
          .child(`${shown(p.text).replace(/\s+/g, " ").trim()}${(p.text ?? "").length >= 1200 ? " …" : ""}` || r.title || "(empty)"))
        .when(p.updates > 0, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`+${p.updates}`)))
        .when(r.unread, (e) => e.child(div().id(`q-read-${r.agent.address}-${p.id}`).flex_none().px(6).py(1).rounded(5).text_size(10.5).text_color(t.muted)
          .border_1().border_color(t.border).cursor_pointer().hover((s) => s.bg(hoverBg(t, "background")).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); markRead(r.entry.session, p); cx.notify(); }).child("Read")))
        .child(div().flex_none().w(30).text_right().text_size(11).text_color(t.dim).child(ago(p.ts))))
      .child(h_flex().pl(20).gap(6).items_center()
        .when(showAgent, (e) => e.child(div().flex_none().max_w(160).truncate().text_size(11).text_color(t.accent).child(this.agentName(r.agent, r.entry))))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(preview)));
  }

  // The message in full: the question, the answer, the later updates.
  reading(t) {
    const { agent, entry, p } = this.open;
    const f = this.full;
    const answerText = f?.answer || (!f && p.answer) || (p.state === "working" ? "Working on it…" : "No answer.");
    // The question, the answer and the updates are one Markdown text in one TextView, so a
    // single drag (or ctrl-a) selects across all of them and ctrl-c copies them together.
    const sections = [["You asked", p.ts, shown(f?.question ?? p.text)]];
    if (!f?.error) sections.push(["Answer", f?.answer_ts ?? p.answer_ts, answerText]);
    (f?.updates ?? []).forEach((u, i) => sections.push([`Later update ${i + 1}`, u.ts, u.text]));
    const markdown = sections.map(([label, ts, text]) => `**${label}**${ts ? ` · ${ago(ts)}` : ""}\n\n${String(text || " ")}`).join("\n\n---\n\n");
    const plain = sections.map(([label, , text]) => `${label}:\n${String(text || "").trim()}`).join("\n\n");
    const copy = div().id("q-copy").px(7).py(3).rounded(5).cursor_pointer().text_size(11).text_color(this.copied ? t.done ?? t.accent : t.muted)
      .border_1().border_color(t.border).hover((s) => s.bg(hoverBg(t, "background")).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.write_to_clipboard(plain);
        this.copied = true; cx.notify();
      }).child(this.copied ? "Copied" : "Copy all");
    const goTo = div().id("q-goto").px(7).py(3).rounded(5).cursor_pointer().text_size(11).text_color(t.muted)
      .border_1().border_color(t.border).hover((s) => s.bg(hoverBg(t, "background")).text_color(t.foreground))
      .on_click(() => run("agent.focus", { terminal: agent.address })).child("Go to agent");
    return v_flex().flex_1().min_h(0)
      .child(h_flex().h(36).flex_none().px(10).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().id("q-back").px(6).py(2).rounded(5).cursor_pointer().text_size(12).text_color(t.muted)
          .hover((s) => s.bg(hoverBg(t, "background")).text_color(t.foreground))
          .on_click((_e, cx) => { this.open = null; this.full = null; cx.notify(); }).child("‹ Back"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.agentName(agent, entry)))
        .child(copy).child(goTo))
      .child(v_flex().id("q-reader").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.reader).p(12).gap(14)
        .when(Boolean(f?.error), (e) => e.child(div().text_size(11.5).text_color(t.ansi1).child(f.error)))
        .when(!f, (e) => e.child(h_flex().gap(6).items_center().child(spinner(t, 12)).child(div().text_size(11.5).text_color(t.dim).child("Reading the transcript…"))))
        .child(div().w_full().min_w(0).flex_none().text_size(12.5).text_color(t.foreground)
          .child(TextView.markdown(`q-text-${agent.address}-${p.id}`, markdown).selectable(true).raw_html(false))));
  }

  render(cx) {
    const t = theme();
    const agentList = scopeAgents(this.scope);
    const key = `${this.scope}|${agentList.map((a) => `${a.address}:${a.status}`).join(",")}`;
    if (key !== this.lastKey) { this.lastKey = key; this.refresh(cx, true); }
    const list = rows(agentList, this.byAddress, { questionsOnly: !this.everything, query: this.query });
    const unreadRows = list.filter((r) => r.unread);
    const unread = unreadRows.length;
    this.shownRows = unreadRows;
    const days = unreadDays();
    const showAgent = true;

    const toggle = (id, label, on, action) => div().id(id).px(7).py(2).rounded(4).cursor_pointer().text_size(10.5)
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.dim).hover((s) => s.bg(on ? t.selected : hoverBg(t, "background")))
      .on_click((_e, cx) => { if (!on) action(cx); cx.notify(); }).child(label);
    const group = (children) => h_flex().p(2).gap(1).rounded(6).border_1().border_color(t.border).children(children);

    const header = h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().font_semibold().child("My questions"))
      .when(unread > 0, (e) => e.child(div().h(16).min_w(16).px(5).rounded(8).flex().items_center().justify_center().text_size(10.5).font_semibold().bg(t.accent).text_color(t.background).child(String(unread))))
      .child(div().flex_1())
      .child(group([
        toggle("q-only", "Questions", !this.everything, () => setPref("questionsAll", false)),
        toggle("q-every", "All I sent", this.everything, () => setPref("questionsAll", true)),
      ]))
      .child(group(SCOPES.map(([s, label]) => toggle(`q-scope-${s}`, label, this.scope === s, (cx) => this.setScope(s, cx)))))
      .child(div().id("q-refresh").size(20).flex().items_center().justify_center().rounded(5).cursor_pointer().text_color(t.dim).hover((s) => s.bg(hoverBg(t, "background")))
        .on_click((_e, cx) => this.refresh(cx, true))
        .child(this.loading ? spinner(t, 12) : svg(icon("refresh")).size(12)));

    const searchBar = h_flex().flex_none().px(8).pt(8).pb(4)
      .child(h_flex().id("q-search").flex_1().min_w(0).h(30).px(9).gap(7).items_center().rounded(8).border_1().border_color(t.border).bg(t.background).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(svg(icon("search")).size(13).flex_none().text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(12.5).text_color(t.foreground)));

    // Unread: how many, how far back an answer can be unread, and Mark all read for the rows shown.
    const pill = (id, label, onClick) => div().id(id).px(7).py(2).rounded(5).cursor_pointer().text_size(11).text_color(t.muted)
      .border_1().border_color(t.border).hover((s) => s.bg(hoverBg(t, "background")).text_color(t.foreground))
      .on_click((_e, cx) => { onClick(); cx.notify(); }).child(label);
    const readBar = h_flex().flex_none().px(10).pb(4).gap(6).items_center().text_size(11).text_color(t.dim)
      .child(div().child(unread ? `${unread} unread` : "All read"))
      .child(div().child("· from the last"))
      .child(pill("q-days", `${days} ${days === 1 ? "day" : "days"}`, () => setPref("questionsUnreadDays", UNREAD_DAYS[(UNREAD_DAYS.indexOf(days) + 1) % UNREAD_DAYS.length])))
      .child(div().flex_1())
      .when(unread > 0, (e) => e.child(pill("q-read-all", "Mark all read", () => markAllRead(unreadRows))));
    // Mark read only the older answers: each age shorter than the look-back that has unread rows.
    const nowSec = Date.now() / 1000;
    const AGES = [[1, "1 day"], [3, "3 days"], [7, "1 week"], [14, "2 weeks"]];
    const ages = AGES.filter(([d]) => d < days && unreadRows.some((r) => r.p.answer_ts < nowSec - d * 86400));
    const olderBar = h_flex().flex_none().px(10).pb(4).gap(6).items_center().text_size(11).text_color(t.dim)
      .child(div().child("Mark read if older than"))
      .children(ages.map(([d, label]) => pill(`q-older-${d}`, label, () => markOlderRead(d))));

    const empty = !agentList.length ? "No Claude Code agent here yet."
      : !list.length ? (this.query ? "Nothing matches." : this.everything ? "No messages yet." : "No questions yet. Switch to All I sent to see your commands too.") : null;
    const body = v_flex().id("q-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.list).p(6).gap(1)
      .when(Boolean(this.error), (el) => el.child(div().p(10).text_color(t.ansi1).text_size(11).child(this.error)))
      .when(Boolean(empty), (el) => el.child(div().p(10).text_color(t.dim).text_size(12).child(empty)))
      .children(list.slice(0, 200).map((r) => this.row(r, t, showAgent)));

    return v_flex().id("questions").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(header)
      .child(this.open ? this.reading(t) : v_flex().flex_1().min_h(0).child(searchBar).child(readBar).when(ages.length > 0, (e) => e.child(olderBar)).child(body));
  }
}
