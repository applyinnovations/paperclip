# Re-import updates the same project and workspaces

- Branch: `fix/import-project-matching`
- Upstream status: Offered upstream: [paperclipai/paperclip#22587](https://github.com/paperclipai/paperclip/pull/22587) (2026-11-23)
- Disposition: upstream-pr — offered as paperclipai/paperclip#22587 (open at f91e05406d0c)

A package project with a `slug` that differs from its name's URL key (`slug: calile`, name "The Calile app") never matched the project it created, so every `replace` import added "The Calile app 2", "3", …; and replacing a project created its workspaces again each time. Matching now also tries the name's URL key, and replace updates existing workspaces (by name, then repository URL)
