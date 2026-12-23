import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["dist/", "vendor/", "wasm/"]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      // load() creates the host imports before it has the WASM exports they read. With
      // `const exports`, an import that runs too early would hit a ReferenceError
      // instead of reading `undefined`. Such a variable may stay a `let`.
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
    },
  },
  {
    // TypeScript checks undefined names in .ts files; the .mjs files need the list.
    files: ["**/*.mjs"],
    languageOptions: { globals: { process: "readonly", URL: "readonly" } },
  },
  {
    // Adding a `cause` would change what a failed build prints; the message has the
    // text of the original error already.
    files: ["scripts/copy-wasm.mjs"],
    rules: { "preserve-caught-error": "off" },
  },
]);
