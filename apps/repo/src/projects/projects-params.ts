// A grid's and a view page's query as URL parameters, as projects-parse.ts reads them back. Types only
// besides, so any client (the Projects', the record's file board) can build them without importing the
// other's Worker code.
import type * as Projects from "./projects.ts";

/** A grid's query as projects-parse.ts parseGridQuery reads it. */
function gridParams(q: Projects.GridQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (q.filter !== null) p.set("filter", q.filter);
  if (q.sortBy !== null)
    p.set(
      "sortBy",
      q.sortBy.map((s) => String(s.fieldId) + ":" + s.direction).join(","),
    );
  if (q.groupBy !== null) p.set("groupBy", q.groupBy.join(","));
  if (q.verticalGroupBy !== null)
    p.set("verticalGroupBy", q.verticalGroupBy.join(","));
  p.set("perCell", String(q.perCell));
  if (q.layout !== null) p.set("layout", q.layout);
  if (q.slice !== null) p.set("slice", q.slice);
  if (q.sliceBy !== null) p.set("sliceBy", String(q.sliceBy.field ?? ""));
  if (q.visibleFields !== null)
    p.set("visibleFields", q.visibleFields.join(","));
  if (q.fieldSums !== null)
    p.set(
      "fieldSums",
      [...(q.fieldSums.count ? ["count"] : []), ...q.fieldSums.fields].join(
        ",",
      ),
    );
  if ("cell" in q.page) {
    p.set("group", q.page.cell.group);
    p.set("column", q.page.cell.column);
    p.set("after", q.page.cell.after);
  } else if (q.page.groups.after !== null) p.set("after", q.page.groups.after);
  return p;
}

/** A roadmap's query as parseViewPageQuery reads it. */
function roadmapParams(q: Projects.RoadmapQuery): URLSearchParams {
  const p = gridParams(q);
  if (q.startField !== null) p.set("startField", String(q.startField));
  if (q.targetField !== null) p.set("targetField", String(q.targetField));
  if (q.markers !== null)
    p.set(
      "markers",
      q.markers
        .map((m) =>
          m.kind === "milestone" ? m.kind : m.kind + ":" + String(m.fieldId),
        )
        .join(","),
    );
  if (q.window !== null) {
    p.set("from", q.window.from);
    p.set("to", q.window.to);
  }
  return p;
}

export { gridParams, roadmapParams };
