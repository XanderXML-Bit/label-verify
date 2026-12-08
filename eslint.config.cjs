const nextCoreWebVitals = require("eslint-config-next/core-web-vitals");
const nextTypescript = require("eslint-config-next/typescript");
const sonarjs = require("eslint-plugin-sonarjs");

module.exports = [
  { ignores: ["benchmarks/results/**", "test-data/**", ".next/**"] },
  // eslint-config-next 16 ships flat configs; FlatCompat no longer loads them.
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "warn",
      "no-console": ["warn", { allow: ["warn", "error"] }],
      // New React Compiler rules in eslint-config-next 16 (react-hooks 7).
      // They report 15 existing patterns; keep them visible as warnings
      // until the components are reworked, so the bump changes no code.
      "react-hooks/purity": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/set-state-in-effect": "warn",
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
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
];
