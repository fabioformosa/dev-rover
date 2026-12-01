import parser from "@typescript-eslint/parser"
import sonarjs from "eslint-plugin-sonarjs"

export default [
  { ignores: ["dist/**", "gui/**", "**/node_modules/**", "docs/local/**"] },
  {
    ...sonarjs.configs.recommended,
    files: ["**/*.{js,mjs,cjs,ts,tsx}"],
    languageOptions: {
      parser,
      parserOptions: {
        project: "./tooling/sonar/tsconfig.json",
        tsconfigRootDir: process.cwd(),
      },
    },
  },
]
