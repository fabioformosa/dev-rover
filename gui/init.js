const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { createHelpWindow } = require("./help-window.js")

/**
 * The zero-build Psychoscript window entry: a composer pill with contextual `/dev-rover` help.
 * Everything it knows about the draft comes from the local server RPC `dev-rover.help`; it never
 * reads files, the environment or an external network, and it has no send action.
 */
module.exports = plugin.defineWindow((ctx) => {
  const { Composer, Server } = ctx.services
  const signal = ctx.CreateSignal()
  const help = createHelpWindow({ ctx, ui, Composer, Server, signal })
  const pill = ctx.AddComposerPill({
    id: "dev-rover-help",
    order: 10,
    show: () => help.show(),
    renderMenu: (view, props) => help.renderMenu(view, props),
  })
  Composer.TextChanged.Connect(() => {
    pill.Refresh()
    help.textChanged()
  })
})
