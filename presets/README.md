# Built-in presets

One folder per preset: `<name>/preset.jsonc` (schema: [`../schema/preset.schema.json`](../schema/preset.schema.json)).
A configuration uses it with `"adapter": "<name>"`; its `options` go over the preset's.

dev-rover looks for a preset, in order, in `<project>/.dev-rover/adapters/`, in the locations listed
in `adapters` (directories, or npm packages with a `presets/` folder), and here. See
[design §5.8](../docs/design.md#58-adapter-preset-e-integrazioni-nuove).
