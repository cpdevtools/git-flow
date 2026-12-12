# @cpdevtools/git-flow-skills

Skills for [Claude Code](https://claude.com/claude-code), shipped as the `cpdevtools-gitflow` plugin.

| Skill       | What it is                                                                                |
| ----------- | ----------------------------------------------------------------------------------------- |
| `release`   | A short index over the git-flow wiki: which page answers which question                   |
| `workspace` | The root scripts and `.publish/` files of a git-flow workspace, and which tool owns which |

The wiki (`wiki/` at the repository root) is the one place git-flow is documented. The `release`
skill carries a copy of every page in `skills/release/references/`; nothing there is edited by hand.

```bash
pnpm sync.skills    # from the repository root: copy the wiki pages in
pnpm test           # in this project: fail if the copies differ from the wiki
```

See the wiki's [Packages](https://github.com/cpdevtools/git-flow/wiki/Packages#skills-for-claude-code)
page for how the plugin is installed and why it has no version.
