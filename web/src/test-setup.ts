import "@testing-library/jest-dom/vitest"
import { cleanup, configure } from "@testing-library/react"
import { afterEach } from "vitest"

// One async budget for every web suite: the default 1-4 s expires while sibling check shards load
// the machine, even though the UI settles in well under a second on an idle CPU.
configure({ asyncUtilTimeout: 30_000 })

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute("data-theme")
  window.localStorage.clear()
  window.history.replaceState(null, "", "/")
})
