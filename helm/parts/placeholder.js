// The view a space shows in place of its shells when nothing runs there: a big icon, a title,
// a few lines of text, one button in the middle, and an error line. The Frozen tab (a frozen
// space, button Thaw) and the Scheduled tab (a scheduled agent's space between runs, button
// Run now) both draw it. Enter presses the button, so Ctrl+K to the space, then Enter, acts.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { icon, spinner } from "../lib/ui.js";

// t: theme. o: { id, handle, iconName, iconColor, title, lines: [string], button: { id, label,
// iconName, working, workingLabel, enabled, onClick(cx) } | null, error }.
export function placeholder(t, o) {
  const b = o.button;
  const enabled = Boolean(b?.enabled) && !b?.working;
  const btn = b && h_flex().id(b.id).h(40).px(22).gap(8).items_center().rounded(10)
    .bg(t.solid).text_color(t.solid_foreground).text_size(14).font_semibold()
    .when(!enabled, (el) => el.opacity(0.45))
    .when(enabled, (el) => el.cursor_pointer().hover((st) => st.opacity(0.88)).on_click((_e, cx) => b.onClick(cx)))
    .child(b.working ? spinner(t, 14) : svg(icon(b.iconName)).size(14).text_color(t.solid_foreground))
    .child(b.working ? b.workingLabel : b.label)
    .child(div().ml(4).px(6).py(1).rounded(5).bg(t.solid_foreground + "26").text_size(11).child("Enter"));
  const lines = (o.lines ?? []).filter(Boolean);
  return v_flex().id(o.id).size_full().items_center().justify_center().gap(14).p(24)
    .bg(t.background).text_color(t.foreground)
    .when(Boolean(o.handle), (el) => el.track_focus(o.handle))
    .on_key_down((e, cx) => { if (e.key === "enter" && enabled) { b.onClick(cx); cx.stop_propagation(); } })
    .child(svg(icon(o.iconName)).size(44).text_color(o.iconColor ?? t.accent ?? t.foreground))
    .child(div().text_size(20).font_semibold().child(o.title))
    .when(lines.length > 0, (el) => el.child(v_flex().gap(4).items_center()
      .children(lines.map((l) => div().max_w(460).text_center().text_color(t.muted).child(l)))))
    .when(Boolean(btn), (el) => el.child(div().pt(6).child(btn)))
    .when(Boolean(o.error), (el) => el.child(div().max_w(460).text_center().text_color(t.ansi1).child(o.error)));
}
