# Brain Kit picker adapter

The MS1 worker builds an interactive Storybook preview from a **trusted disposable source copy**. It runs the project's own Bun and Vite scripts with local user access. It refuses Git roots and nonempty output directories. Give every attempt a fresh output path outside the source copy.

The pilot uses [Brain Kit at 211bacc](https://github.com/schlessera/brain-kit/tree/211bacc269cc864a5d32c57a52d5d903e2f08c66), Bun 1.4.4 and Node 22.18 or newer. Install this project's npm dependencies and Playwright Chromium first. To reproduce the corrected sample independently of the service, set `BRAIN_KIT` to a checkout containing that commit and run from the Agentic Design root.

```sh
set -eu
run=$(mktemp -d)
mkdir "$run/source"
git -C "$BRAIN_KIT" archive 211bacc269cc864a5d32c57a52d5d903e2f08c66 | tar -xf - -C "$run/source"
git -C "$run/source" apply "$PWD/adapters/storybook/fixtures/1a.patch"
git -C "$run/source" apply "$PWD/adapters/storybook/fixtures/2a.patch"
node adapters/storybook/build.ts "$run/source" "$run/preview" chrome-modelpicker--temporary-handoff-with-effort
node adapters/storybook/verify.ts "$run/preview" 'Chat model · locked' "$run/screenshots"
```

Set `DESIGN_STORYBOOK_TESTS=1` for the worker to run the native ModelPicker and ComposerTheme Vitest suites in both Storybook projects before building. Those suites also need the Chromium revision for Brain Kit's pinned Playwright version. Diagnostics go to stderr. On success stdout contains one JSON result with the preview path.

The native `chrome-modelpicker--pinned-handoff-unavailable` story offers no effort controls. The temporary case extends it with medium and high effort levels so a reviewer can focus different rows without changing the source revision. The six native picker stories remain available. No temporary story goes into a candidate patch.

The verifier accepts a static output directory or the service's live iframe URL. It compares the picker with the real React `ComposerView` and shipped styles in a temporary Storybook fixture. It checks the current heading and footer, disabled handoff, Escape dismissal and the phone sheet versus desktop popup in Dark and Paper. External font requests are blocked during verification. The fixture supplies fictional provider state and callbacks. Full chat transport, model feedback and evidence delivery require separate checks.
