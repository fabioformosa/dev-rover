import path from "node:path"
import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"
import { isStrictlyWithin, resolvedPath } from "./scripts/contained-path.ts"
import { e2eOutDir } from "./scripts/e2e-config.ts"

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const WEB = path.join(ROOT, "web")

function allowedOutputRoots(root: string, env: NodeJS.ProcessEnv): string[] {
  const roots = [path.join(root, "dist")]
  try {
    roots.push(e2eOutDir(root, env))
  } catch {
    // An invalid E2E output override never authorizes a web output root.
  }
  return roots
}

/** Resolves the web build outDir, confining it strictly inside dist/ or the validated E2E output. */
export function resolveWebOutDir(env: NodeJS.ProcessEnv = process.env, root = ROOT, web = WEB): string {
  const raw = env.DEV_ROVER_UI_OUT
  if (raw !== undefined && raw.trim() === "") throw new Error("web build: DEV_ROVER_UI_OUT must not be empty")
  const candidate = raw === undefined ? path.join(root, "dist", "ui") : path.resolve(web, raw)
  const rootReal = resolvedPath(root)
  const candidateReal = resolvedPath(candidate)
  const allowed = allowedOutputRoots(root, env)
  for (const allowedRoot of allowed) {
    const allowedReal = resolvedPath(allowedRoot)
    if (isStrictlyWithin(rootReal, allowedReal) && isStrictlyWithin(allowedReal, candidateReal)) return candidate
  }
  const label = raw === undefined ? path.relative(root, candidate) : `DEV_ROVER_UI_OUT=${JSON.stringify(raw)}`
  throw new Error(`web build: refusing ${label}: outDir must be strictly inside an output root under ${root} (dist/ or the validated E2E output)`)
}

/**
 * Development-only mock of the local API, used by `npm run dev:web` so Vite HMR needs no running
 * plugin. Production builds never include this plugin and are served by the authenticated server.
 */
function devMockApi(): Plugin {
  const sendJson = (res: { statusCode: number; setHeader: (name: string, value: string) => void; end: (body: string) => void }, body: unknown, status = 200) => {
    res.statusCode = status
    res.setHeader("Content-Type", "application/json; charset=utf-8")
    res.end(JSON.stringify(body))
  }
  return {
    name: "dev-rover-ui-dev-mock-api",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1")
        if (url.pathname === "/api/session" && req.method === "POST") {
          req.on("end", () => {
            res.setHeader("Set-Cookie", "dev_rover_ui_session=dev-mock; HttpOnly; SameSite=Strict; Path=/")
            sendJson(res, { authenticated: true })
          })
          req.resume()
          return
        }
        if (url.pathname === "/api/status" && req.method === "GET") {
          sendJson(res, { project: { name: "dev-project", directory: process.cwd() }, server: { version: "dev" } })
          return
        }
        if (url.pathname === "/api/projects" && req.method === "GET") {
          sendJson(res, { projects: [], active: { state: "none" } })
          return
        }
        if (url.pathname === "/api/projects/active" && req.method === "GET") {
          sendJson(res, { active: { state: "none" } })
          return
        }
        if (url.pathname === "/api/folders/suggestions" && req.method === "POST") {
          req.on("end", () => sendJson(res, { suggestions: [] }))
          req.resume()
          return
        }
        if (url.pathname === "/api/folders/browse" && req.method === "GET") {
          sendJson(res, {
            roots: [{ id: "d_dev_home", label: "Home", kind: "home" }],
            current: { id: "d_dev_home", name: "~", marker: null },
            crumbs: [{ id: "d_dev_home", name: "~" }],
            entries: [],
            suggestions: [],
          })
          return
        }
        next()
      })
    },
  }
}

export default defineConfig(({ command }) => ({
  root: WEB,
  base: "/",
  plugins: [react(), ...(command === "serve" ? [devMockApi()] : [])],
  build: {
    outDir: resolveWebOutDir(),
    emptyOutDir: true,
    sourcemap: false,
    ...(process.env.DEV_ROVER_E2E_BUILD === "1" ? { minify: false } : {}),
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
}))
