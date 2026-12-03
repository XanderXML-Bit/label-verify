import { describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/application/parse/route";
import * as demoMode from "@/lib/demo-mode";

vi.spyOn(demoMode, "providerKey").mockReturnValue(undefined);

const image = "upload/Front.jpg";
const formats = ["CSV", "JSON array", "filename-keyed JSON"] as const;
type Format = (typeof formats)[number];
type Row = { filename: string; brand_name: string };

function submit(format: Format, rows: Row[], imageFilename?: string) {
  let text: string;
  if (format === "CSV") {
    text = ["filename,brand_name", ...rows.map((r) => `${r.filename},${r.brand_name}`)].join("\n");
  } else if (format === "JSON array") {
    text = JSON.stringify(rows);
  } else {
    text = JSON.stringify(Object.fromEntries(
      rows.map(({ filename, brand_name }) => [filename, { fields: { brand_name } }]),
    ));
  }

  return upload(format, text, imageFilename);
}

async function upload(format: Format, text: string, imageFilename?: string) {
  const csv = format === "CSV";
  const form = new FormData();
  form.append("file", new File([text], csv ? "manifest.csv" : "manifest.json", {
    type: csv ? "text/csv" : "application/json",
  }));
  if (imageFilename) form.append("imageFilename", imageFilename);
  const response = await POST(new Request("http://test.local/api/application/parse", {
    method: "POST",
    // Give each format its own fixture caller so the route's rate limit stays active.
    headers: { "x-real-ip": `192.0.2.${formats.indexOf(format) + 1}` },
    body: form,
  }));
  return { status: response.status, body: await response.json() };
}

const exact = { filename: "east/FRONT.jpg", brand_name: "Aster" };
const otherExact = { filename: "west\\front.JPG", brand_name: "Birch" };
const stem = { filename: "east/FRONT.png", brand_name: "Cedar" };
const otherStem = { filename: "west\\front.webp", brand_name: "Elm" };
const unrelated = { filename: "back.png", brand_name: "Holly" };

describe.each(formats)("single-image application with %s", (format) => {
  const source = format === "CSV" ? "csv" : "json";
  for (const order of ["forward", "reverse"] as const) {
    const ordered = (rows: Row[]) => order === "forward" ? rows : [...rows].reverse();

    it.each([
      { name: "basename", rows: [stem, exact, otherExact] },
      { name: "stem", rows: [stem, unrelated, otherStem] },
    ])(`reports a $name tie in ${order} order`, async ({ rows }) => {
      const result = await submit(format, ordered(rows), image);
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("parse-failed");
      expect(result.body.error).toContain('Multiple manifest rows match image "Front.jpg"');
      expect(result.body).not.toHaveProperty("fields");
    });

    it.each([
      { name: "exact basename over two stems", rows: [stem, otherStem, exact], brand: "Aster" },
      { name: "unique stem", rows: [unrelated, otherStem], brand: "Elm" },
    ])(`returns the $name in ${order} order`, async ({ rows, brand }) => {
      const result = await submit(format, ordered(rows), image);
      expect(result.status).toBe(200);
      expect(result.body.source).toBe(source);
      expect(result.body.fields).toEqual({ brand_name: brand, country_of_origin: null });
      expect(result.body.warnings).toEqual([]);
    });
  }

  it.each([
    {
      name: "no matching row",
      target: "upload/missing.png",
      warning: `${source === "csv" ? "CSV manifest" : "Manifest"} has 2 rows but none matched image "missing.png"; using the first row instead.`,
    },
    {
      name: "no image filename",
      target: undefined,
      warning: `${source.toUpperCase()} contains 2 rows; using the first.`,
    },
  ])("keeps the first row and its warning for $name", async ({ target, warning }) => {
    const result = await submit(format, [unrelated, exact], target);
    expect(result.status).toBe(200);
    expect(result.body.fields).toEqual({ brand_name: "Holly", country_of_origin: null });
    expect(result.body.warnings).toEqual([expect.stringContaining(warning)]);
  });
});

it.each([
  { format: "CSV", text: "brand_name\nHolly\nAster", prefix: "CSV" },
  { format: "JSON array", text: '[{"brand_name":"Holly"},{"brand_name":"Aster"}]', prefix: "JSON" },
] as const)("preserves the $format warning when the manifest lacks a filename column", async ({ format, text, prefix }) => {
  const result = await upload(format, text, image);
  expect(result.status).toBe(200);
  expect(result.body.fields).toEqual({ brand_name: "Holly", country_of_origin: null });
  expect(result.body.warnings).toEqual([expect.stringContaining(`${prefix} contains 2 rows; using the first.`)]);
});

describe("JSON array rows with different keys", () => {
  const unnamed = { brand_name: "Holly" };
  const placements = [
    { name: "first", place: <T,>(row: T, rows: T[]) => [row, ...rows] },
    { name: "middle", place: <T,>(row: T, rows: T[]) => [rows[0]!, row, ...rows.slice(1)] },
    { name: "last", place: <T,>(row: T, rows: T[]) => [...rows, row] },
  ];

  it.each(placements)("reports a tie when the unnamed row is $name", async ({ place }) => {
    const result = await upload("JSON array", JSON.stringify(place<object>(unnamed, [exact, otherExact])), image);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("parse-failed");
    expect(result.body.error).toContain('Multiple manifest rows match image "Front.jpg"');
  });

  it.each(placements)("returns the only match when the unnamed row is $name", async ({ place }) => {
    const result = await upload("JSON array", JSON.stringify(place<object>(unnamed, [unrelated, exact])), image);
    expect(result.status).toBe(200);
    expect(result.body.fields).toEqual({ brand_name: "Aster", country_of_origin: null });
    expect(result.body.warnings).toEqual([]);
  });

  it("chooses the filename column by name, not by which key comes first", async () => {
    // `id` is also a filename alias. A row that lists it first must not
    // make the parser match against ids instead of filenames.
    const rows = [
      { id: "lot-7", brand_name: "Holly" },
      { filename: "east/Front.jpg", id: "lot-8", brand_name: "Aster" },
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const result = await upload("JSON array", JSON.stringify(ordered), image);
      expect(result.status).toBe(200);
      expect(result.body.fields).toEqual({ brand_name: "Aster", country_of_origin: null });
      expect(result.body.warnings).toEqual([]);
    }
  });
});

describe("JSON filename identity before field flattening", () => {
  it.each([
    {
      name: "a basename under another row's alias beats a stem",
      rows: [stem, { "Image Filename": "Front.jpg", brand_name: "Aster" }],
    },
    {
      name: "a blank higher alias does not hide a usable lower alias",
      rows: [unrelated, { Filename: " ", file: "Front.jpg", brand_name: "Aster" }],
    },
    {
      name: "a lower alias cannot beat another row's stem",
      rows: [
        { ...unrelated, id: "Front.jpg" },
        { "Image Filename": "Front.png", brand_name: "Aster" },
      ],
    },
    {
      name: "nested filenames cannot replace or supply an outer alias",
      rows: [
        { fields: { filename: "Front.jpg", brand_name: "Birch" } },
        { filename: "Front.jpg", fields: { filename: "back.jpg", brand_name: "Aster" } },
      ],
    },
  ])("selects without a warning when $name", async ({ rows }) => {
    for (const ordered of [rows, [...rows].reverse()]) {
      const result = await upload("JSON array", JSON.stringify(ordered), image);
      expect(result.status).toBe(200);
      expect(result.body.fields).toEqual({ brand_name: "Aster", country_of_origin: null });
      expect(result.body.warnings).toEqual([]);
    }
  });

  it("refuses a basename tie across different alias families", async () => {
    const rows = [exact, { "Image Filename": "west/Front.jpg", brand_name: "Birch" }];
    for (const ordered of [rows, [...rows].reverse()]) {
      const result = await upload("JSON array", JSON.stringify(ordered), image);
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("parse-failed");
      expect(result.body).not.toHaveProperty("fields");
    }
  });
});

describe("JSON filename keys spelled differently", () => {
  const tieError = 'Multiple manifest rows match image "Front.jpg"';

  it.each([
    { name: "capitalization", west: "Filename", east: "filename" },
    { name: "separators", west: "Image Filename", east: "image-filename" },
  ])("reports a tie across $name in both row orders", async ({ west, east }) => {
    const rows = [
      { [west]: "west/Front.jpg", brand_name: "Birch" },
      { [east]: "east/Front.jpg", brand_name: "Aster" },
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const result = await upload("JSON array", JSON.stringify(ordered), image);
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("parse-failed");
      expect(result.body.error).toContain(tieError);
      expect(result.body).not.toHaveProperty("fields");
    }
  });

  it("reports a tie whichever spelling a row lists first", async () => {
    const other = { filename: "west/Front.jpg", brand_name: "Birch" };
    const spellings: [string, string][] = [["Filename", "east/Front.jpg"], ["filename", "back.jpg"]];
    for (const keys of [spellings, [...spellings].reverse()]) {
      const both = { ...Object.fromEntries(keys), brand_name: "Aster" };
      for (const rows of [[both, other], [other, both]]) {
        const result = await upload("JSON array", JSON.stringify(rows), image);
        expect(result.status).toBe(400);
        expect(result.body.error).toContain(tieError);
      }
    }
  });

  it("returns the only row whose spelling matches", async () => {
    const rows = [
      { Filename: "west/Back.jpg", brand_name: "Birch" },
      { filename: "east/Front.jpg", brand_name: "Aster" },
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const result = await upload("JSON array", JSON.stringify(ordered), image);
      expect(result.status).toBe(200);
      expect(result.body.fields).toEqual({ brand_name: "Aster", country_of_origin: null });
      expect(result.body.warnings).toEqual([]);
    }
  });
});

describe("filename-keyed JSON with inner filename keys", () => {
  it("uses the top-level image key, not an inner Filename", async () => {
    const entries: [string, object][] = [
      ["back.jpg", { Filename: "east/Front.jpg", fields: { brand_name: "Back" } }],
      ["east/Front.jpg", { Filename: "unrelated.jpg", fields: { brand_name: "Aster" } }],
    ];
    for (const ordered of [entries, [...entries].reverse()]) {
      const result = await upload("filename-keyed JSON", JSON.stringify(Object.fromEntries(ordered)), image);
      expect(result.status).toBe(200);
      expect(result.body.fields).toEqual({ brand_name: "Aster", country_of_origin: null });
      expect(result.body.warnings).toEqual([]);
    }
  });
});
