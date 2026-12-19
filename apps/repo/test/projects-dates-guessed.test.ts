// A roadmap whose view names no date fields uses the ones it would guess (projects-grid.ts
// datesGuessed), as GitHub "will attempt to use existing date and iteration fields".
import { describe, expect, it } from "vitest";
import { datesGuessed } from "../src/projects/projects-grid.ts";
import type * as Projects from "../src/projects/projects.ts";

const field = (
  fieldId: number,
  name: string,
  dataType: Projects.FieldType,
): Projects.FieldVal => ({
  fieldId,
  name,
  dataType,
  position: fieldId,
  options: [],
  iteration:
    dataType === "ITERATION"
      ? { startDay: 1, duration: 14, iterations: [] }
      : null,
  createdAt: 0,
  updatedAt: 0,
});

const TITLE = field(1, "Title", "TITLE");
const STATUS = field(2, "Status", "SINGLE_SELECT");

describe("datesGuessed", () => {
  it("takes the date fields named for a start and a target", () => {
    expect(
      datesGuessed([
        TITLE,
        field(5, "Target date", "DATE"),
        field(4, "Start date", "DATE"),
        field(6, "Shipped", "DATE"),
      ]),
    ).toEqual({ startField: 4, targetField: 5 });
  });

  it("makes a lone date field the target, and leaves the start unset", () => {
    expect(datesGuessed([TITLE, STATUS, field(7, "Launch", "DATE")])).toEqual({
      startField: null,
      targetField: 7,
    });
    expect(datesGuessed([field(8, "Due", "DATE")])).toEqual({
      startField: null,
      targetField: 8,
    });
  });

  it("doesn't pick between unnamed date fields", () => {
    expect(
      datesGuessed([field(3, "Reviewed", "DATE"), field(4, "Shipped", "DATE")]),
    ).toEqual({ startField: null, targetField: null });
  });

  it("uses a lone iteration field for both ends when there's no date field", () => {
    expect(datesGuessed([TITLE, field(9, "Sprint", "ITERATION")])).toEqual({
      startField: 9,
      targetField: 9,
    });
  });

  it("guesses nothing for a Project with no date or iteration field", () => {
    expect(datesGuessed([TITLE, STATUS])).toEqual({
      startField: null,
      targetField: null,
    });
  });
});
