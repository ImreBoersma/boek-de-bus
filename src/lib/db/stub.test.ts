import { describe, expect, test } from "bun:test";
import { day } from "@/lib/boek-de-bus/schedule";
import { runRepositoryContract, SEED } from "./repository-contract";
import { resetStubStore, stubRepository } from "./stub";
import {
  fromDateString,
  initialOf,
  nameFromEmail,
  toDateString,
} from "./types";

runRepositoryContract({
  name: "in-memory stub",
  repo: stubRepository,
  async reset() {
    process.env.OWNER_EMAILS = SEED.owners.join(",");
    process.env.GUEST_EMAILS = SEED.guests.join(",");
    resetStubStore();
  },
});

describe("date conversion", () => {
  test("round-trips through the wire format Postgres uses", () => {
    for (const d of [
      day(2026, 7, 1),
      day(2026, 7, 31),
      day(2027, 0, 1),
      day(2028, 1, 29),
    ]) {
      expect(fromDateString(toDateString(d))).toBe(d);
    }
  });

  test("renders as a plain calendar date, with no time and no zone", () => {
    expect(toDateString(day(2026, 7, 6))).toBe("2026-08-06");
    expect(toDateString(day(2028, 1, 29))).toBe("2028-02-29");
  });
});

describe("names", () => {
  test("the initial is the first letter, upper-cased", () => {
    expect(initialOf("Sanne")).toBe("S");
    expect(initialOf("els")).toBe("E");
    expect(initialOf("  jan ")).toBe("J");
  });

  test("an empty name does not crash the badge", () => {
    expect(initialOf("")).toBe("?");
    expect(initialOf("   ")).toBe("?");
  });

  test("a display name is guessed from the address", () => {
    expect(nameFromEmail("jan@example.com")).toBe("Jan");
    expect(nameFromEmail("imre.boersma@gmail.com")).toBe("Imre");
    expect(nameFromEmail("els-de-vries@example.com")).toBe("Els");
    expect(nameFromEmail("tom_v@example.com")).toBe("Tom");
  });
});
