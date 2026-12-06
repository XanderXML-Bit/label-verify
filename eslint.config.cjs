const { FlatCompat } = require("@eslint/eslintrc");
const sonarjs = require("eslint-plugin-sonarjs");

const compat = new FlatCompat({ baseDirectory: __dirname });

module.exports = [
  { ignores: ["benchmarks/results/**", "test-data/**", ".next/**"] },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "warn",
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
  // Simplification trial (2026-12): rules aimed at agent-written code, on
  // the area already cleaned. Widen a glob only after that area passes.
  {
    files: ["src/lib/vision/**/*.ts"],
    plugins: { sonarjs },
    // No inline disables here, so `any` and other bans cannot be waved through.
    linterOptions: { noInlineConfig: true },
    rules: {
      "sonarjs/cognitive-complexity": ["error", 15],
      "sonarjs/no-identical-functions": "error",
      "sonarjs/no-duplicated-branches": "error",
      "sonarjs/no-collapsible-if": "error",
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
];
