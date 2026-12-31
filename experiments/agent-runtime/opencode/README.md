# OpenCode transports (#136)

Three ways to run dev-rover's workers on OpenCode, measured with the scenarios of #135. The conclusion
is in [EVIDENCE.md](EVIDENCE.md).

| Driver | Transport |
| --- | --- |
| `drivers/opencode-server.ts` | an isolated `opencode serve --service`, driven by `@opencode/client` |
| `drivers/opencode-embedded.ts` | `@opencode/sdk`, hosted by a Node process of its own |
| `drivers/opencode-plugin.ts` | native child sessions made by a plugin inside that server, as dev-rover does today |

`host.ts` starts the hosts, `model.ts` is a scripted model behind real sessions and tools, `companion/` is
a plugin that uses dev-rover's own check replay, worktree hooks and `placeChild`, and `probes.ts` holds
what the shared scenarios do not ask.

## Run

Node 24. The packages of the experiment take about 1.1 GB, because of the CLI. No credential is needed.

```sh
npm ci && npm run build                  # repository root: two probes load the built plugin
cd experiments/agent-runtime && npm ci
export TMPDIR=/work/tmp                  # PowerShell: $env:TEMP = $env:TMP = "C:\work\tmp"

for transport in server plugin embedded; do
  node --no-warnings src/cli.ts run --driver drivers/opencode-$transport.ts --out results/opencode/windows-$transport
done
node --no-warnings opencode/cli.ts --out results/opencode/probes/windows.json          # every probe, both hosts
node --no-warnings opencode/cli.ts --host server --probe attach --probe second-host    # some of them
```

The Linux recordings come from the image `node:24`, as the user `node`: clone, then the same commands with
`linux` in the output names. The user needs `git` and `ps`, which the image has.

The temporary directory must exist, outside your home and outside any repository: OpenCode reads
configuration and skills from every parent directory, so a fixture in the default `Temp` of Windows
loads your real skills. The driver refuses to start there, and on a machine with a system-wide OpenCode
configuration (`C:\ProgramData\opencode`, `/etc/opencode`).

A real model is opt-in: it needs both the variable and `--live`, and sends the fixture to its provider.
The home is empty and provider keys are removed from the environment, so only a model without a login works.

```sh
SPIKE_OPENCODE_MODEL=opencode/<free-model> node --no-warnings src/cli.ts run --driver drivers/opencode-server.ts --live --out results/opencode/windows-server-live
# PowerShell: $env:SPIKE_OPENCODE_MODEL = "opencode/<free-model>", then the same command
```

Every host gets its own home, state directory and free port, and an allowlist of environment variables.
Your own OpenCode service, its sessions and its credentials are not used. Hosts normally end with the command
that started them, also after Ctrl+C; one that is still starting, or a killed command, can leave a server behind.
