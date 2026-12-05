# Contributing

## Commit messages

Use `<type>(<scope>): <description>` for each commit.

| Type | Use it for |
| --- | --- |
| `feat` | Adding or extending a feature |
| `fix` | Correcting a bug |
| `docs` | Updating documentation |
| `test` | Adding or updating tests |
| `refactor` | Restructuring code while preserving behavior |
| `chore` | Routine maintenance, such as dependency updates |

Choose a short lowercase scope that names the area changed, such as `agent`, `macro` or `readme`. Start the description with a lowercase action verb and omit the final period.

```text
feat(agent): add evidence checks
fix(collector): retry temporary request failures
docs(readme): document the reporting workflow
chore(deps): update development dependencies
```
