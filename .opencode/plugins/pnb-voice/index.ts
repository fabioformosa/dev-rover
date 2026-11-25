import { Plugin } from '@opencode/plugin';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const COMMAND = 'pnb-voice';
const RULES_FILE = path.join('.opencode', 'plugins', 'pnb-voice', 'rules.md');

const ACTIVE_HEADER =
  'PNB-VOICE ACTIVE. The rules below shape the delivery of every reply in this session.';

// The suspended branch is a positive instruction, not silence: silence lets the
// rules creep back in and makes the state unknowable to the model.
const SUSPENDED =
  'PNB-VOICE SUSPENDED for this session: the reader turned it off with /pnb-voice off. ' +
  'Answer in your normal style and do not apply the PNB Voice rules until /pnb-voice on.';

export default Plugin.define({ id: COMMAND, async setup(ctx) {
  // Per session, in memory only: restarting OpenCode returns to ACTIVE, which is the
  // safe default. A suspension is a decision for one session, not a configuration.
  const state = new Map<string, boolean>();
  const isOn = (sessionID: string) => state.get(sessionID) ?? true;

  let rules: string | null = null;
  try {
    rules = readFileSync(path.join(ctx.location.directory, RULES_FILE), 'utf8').trim();
  } catch {
    rules = null; // Fail open: a missing rules file means normal replies, never a broken session.
  }

  await (ctx.session as any).hook('context', (event: any) => {
    if (!rules) return;
    const text = isOn(event.sessionID) ? `${ACTIVE_HEADER}\n\n${rules}` : SUSPENDED;
    event.system.push({ type: 'text', text });
  });

  await ctx.command.transform((editor) => editor.add({
    name: COMMAND,
    description: 'Show, turn on or turn off the PNB Voice reply rules for this session: /pnb-voice [on|off]',
    execute: async ({ sessionID, prompt, delivery }: any) => {
      const arg = String(prompt?.text ?? '').trim().toLowerCase().split(/\s+/)[0];
      if (arg === 'on') state.set(sessionID, true);
      else if (arg === 'off') state.set(sessionID, false);
      await ctx.session.prompt({ ...prompt, sessionID, delivery,
        text: `Reply with exactly one line and nothing else: PNB-VOICE ${isOn(sessionID) ? 'ACTIVE' : 'SUSPENDED'}` });
    },
  }));
} });
