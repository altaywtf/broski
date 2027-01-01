# Installed OpenCode checks

[Run the installed package checks](../../docs/lab.md#verify-the-installed-package).
[companion.ts](companion.ts) starts stock OpenCode in disposable homes on
loopback and cleans up on exit. It checks first refresh on older stores,
native tools, worker routing and remote handoffs.

With a previous archive, [test-upgrade.sh](../../packaging/test-upgrade.sh)
switches the loader from old to new and back in one disposable home and
checks stored state. [Interpret failures](../../.agents/skills/verify-companion/SKILL.md#interpret-failures)
before relying on receipts.

The lab scripts model responses, credentials and network faults. Status replay
substitutes historical CLI responses. These checks cannot verify live accounts,
provider behavior or quality, production rollout, power-loss recovery or
whether remote work stopped.
