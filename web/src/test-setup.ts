import "@testing-library/jest-dom/vitest"
import { cleanup, configure } from "@testing-library/react"
import { afterEach } from "vitest"

// Under the loaded check shard a React update can land seconds after the 1 s default.
configure({ asyncUtilTimeout: 15_000 })

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute("data-theme")
  window.localStorage.clear()
  window.history.replaceState(null, "", "/")
})
