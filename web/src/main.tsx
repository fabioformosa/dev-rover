import { createRoot } from "react-dom/client"
import { App } from "./App.tsx"
import { applyTheme, initialTheme } from "./theme.ts"
import "./styles.css"

applyTheme(initialTheme())

createRoot(document.getElementById("root")!).render(<App />)
