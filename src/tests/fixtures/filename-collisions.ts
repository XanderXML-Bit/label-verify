// Synthetic uploads in picker order. The expected rows do not depend on the matcher.
export const filenames = [
  "twin-app-form.json", "shared_back.jpg", "split-form.json", "missing.zip",
  "twin-app.txt", "split-back.jpg", "pin-app-form.json", "loose-app.json",
  "shared-app.json", "PIN-app-front.jpg", "missing.jpg", "split-front.json",
  "twin-app.jpg", "split-side.jpg", "shared-front.jpg", "twin-app.json",
  "pin-app-front.json", "split-front.jpg", "pin-app-front.png",
];

export const uploadOrders = [
  { order: "mixed", names: filenames },
  { order: "reversed", names: [...filenames].reverse() },
];

export const expectedPairing = {
  mode: "auto-stem",
  totalItems: 5,
  pairedCount: 5,
  pairs: [
    { image: "PIN-app-front.jpg", application: "pin-app-front.json", stem: "pin-app-front", source: "filename-strict" },
    { image: "pin-app-front.png", application: "pin-app-front.json", stem: "pin-app-front", source: "filename-strict" },
    { image: "shared-front.jpg", application: "shared-app.json", stem: "shared", source: "filename-relaxed" },
    { image: "shared_back.jpg", application: "shared-app.json", stem: "shared", source: "filename-relaxed" },
    { image: "split-front.jpg", application: "split-front.json", stem: "split-front", source: "filename-strict" },
  ],
  unpairedImages: ["missing.jpg", "split-back.jpg", "split-side.jpg", "twin-app.jpg"],
  unpairedApplications: ["loose-app.json", "pin-app-form.json", "split-form.json", "twin-app-form.json", "twin-app.json", "twin-app.txt"],
  ignored: ["missing.zip"],
  submittedImages: 9,
  skippedImages: [
    { image: "missing.jpg", reason: "unmatched" },
    { image: "split-back.jpg", reason: "ambiguous", applications: ["split-form.json", "split-front.json"] },
    { image: "split-side.jpg", reason: "ambiguous", applications: ["split-form.json", "split-front.json"] },
    { image: "twin-app.jpg", reason: "ambiguous", applications: ["twin-app.json", "twin-app.txt"] },
  ],
};

// Compare row membership without assigning a display order to the API.
export function byImage(a: { image: string }, b: { image: string }): number {
  return a.image < b.image ? -1 : a.image > b.image ? 1 : 0;
}
