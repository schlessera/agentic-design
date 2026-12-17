//! An exit status is sufficient for a build, never for a test runner. For
//! scripts without a reporter, require a reviewed assertion and project input.
use super::{Evidence, Requirement, relative};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::{fs, path::Path};

fn program(check: &Requirement) -> &str {
    check.argv[0].rsplit('/').next().unwrap_or_default()
}

fn suite(check: &Requirement) -> bool {
    let args = &check.argv[1..];
    match program(check) {
        "vitest" | "jest" | "pytest" | "playwright" => true,
        "bun" | "npm" | "pnpm" | "yarn" | "npx" | "bunx" => args.iter().any(|arg| {
            matches!(arg.as_str(), "test" | "vitest" | "jest" | "playwright")
                || arg.starts_with("test:")
        }),
        _ => false,
    }
}

pub(super) fn validate_assertion(check: &Requirement, dir: &Path) -> Result<()> {
    if suite(check) {
        return Ok(());
    }
    let args = &check.argv[1..];
    ensure!(
        matches!(
            program(check),
            "node" | "bun" | "python" | "python3" | "ruby"
        ),
        "Use a reviewed project assertion or a test runner with test results"
    );
    let script;
    let code = match args {
        [flag, code]
            if matches!(
                (program(check), flag.as_str()),
                ("node" | "bun", "-e" | "--eval") | ("ruby", "-e") | ("python" | "python3", "-c")
            ) =>
        {
            code
        }
        [file, ..] if !file.starts_with('-') && relative(file) => {
            let path = dir.join(file);
            ensure!(
                path.is_file() && path.canonicalize()? == path,
                "Invalid project assertion script"
            );
            script = fs::read_to_string(path)?;
            &script
        }
        _ => anyhow::bail!("Specify a reviewed assertion script. Use node-test for node --test."),
    };
    // These are sanity checks for an explicitly reviewed script. The review
    // remains responsible for the assertion's relevance to the change.
    let mut body = code
        .split_whitespace()
        .collect::<String>()
        .replace('"', "'");
    for module in [
        "node:assert",
        "node:assert/strict",
        "assert",
        "assert/strict",
    ] {
        body = body.replace(&format!("require('{module}')"), "assert");
    }
    let assertion = body.contains("assert(")
        || body.split("assert.").skip(1).any(|s| {
            s.split_once('(')
                .is_some_and(|(method, _)| method.chars().all(|c| c.is_alphanumeric() || c == '.'))
        })
        || body.contains("expect(")
        || code.contains("assert ");
    let input = [
        "readFile",
        "existsSync(",
        "require('./",
        "import(",
        "from'./",
        "from.",
        "open(",
        "read_text(",
        "page.",
        "fetch(",
        "document.",
        "process.env.DESIGN_CHANGED_FILES",
    ]
    .iter()
    .any(|s| body.contains(s));
    ensure!(
        assertion
            && input
            && ![
                "process.exit(0)",
                ".skip(",
                ".todo(",
                "assert(true)",
                ".ok(true)"
            ]
            .iter()
            .any(|s| body.contains(s)),
        "Expected a reviewed project assertion for {}",
        check.id
    );
    Ok(())
}

#[derive(Default, Debug, Serialize)]
pub(super) struct Tests {
    pub passed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub names: Vec<String>,
}

impl Tests {
    pub fn passing(&self) -> bool {
        self.passed > 0 && self.failed == 0 && self.skipped == 0
    }
}

// Node emits one synthetic passing subtest for a file with no tests.
fn tap(output: &str, expected: Option<&str>) -> Result<Tests> {
    let count = |key: &str| {
        output
            .lines()
            .rev()
            .find_map(|line| line.strip_prefix(key))
            .and_then(|n| n.trim().parse::<usize>().ok())
    };
    let passed = count("# pass ").context("Missing TAP pass count")?;
    let failed = count("# fail ").unwrap_or(0) + count("# cancelled ").unwrap_or(0);
    let skipped = count("# skipped ").unwrap_or(0) + count("# todo ").unwrap_or(0);
    let mut empty_expected = false;
    let names = output
        .lines()
        .filter_map(|line| {
            let line = line.trim_start();
            let line = line
                .strip_prefix("ok ")
                .or_else(|| line.strip_prefix("not ok "))?;
            let (_, name) = line.split_once(" - ")?;
            if expected.is_some_and(|file| Path::new(name).ends_with(file.trim_start_matches("./")))
            {
                empty_expected = true;
                return None;
            }
            if expected.is_none()
                && !name.contains(' ')
                && matches!(
                    Path::new(name).extension().and_then(|s| s.to_str()),
                    Some("js" | "mjs" | "cjs" | "ts" | "mts" | "cts")
                )
            {
                return None;
            }
            Some(name.to_string())
        })
        .collect::<Vec<_>>();
    ensure!(
        !empty_expected
            && !names.is_empty()
            && count("# tests ") == Some(passed + failed + skipped)
            && (skipped > 0
                || !names
                    .iter()
                    .any(|s| s.contains(" # SKIP") || s.contains(" # TODO"))),
        "Missing or incomplete TAP test results"
    );
    Ok(Tests {
        passed,
        failed,
        skipped,
        names,
    })
}

// Strip terminal styles, including Vitest's colors even under CI.
fn plain(output: &str) -> String {
    let mut chars = output.chars().peekable();
    let mut result = String::new();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.next_if_eq(&'[').is_some() {
            chars.find(|c| ('@'..='~').contains(c));
        } else {
            result.push(c);
        }
    }
    result
}

fn counts(summary: &str) -> Tests {
    let mut tests = Tests::default();
    let mut words = summary.split_whitespace();
    while let Some(word) = words.next() {
        let Ok(value) = word.parse::<usize>() else {
            continue;
        };
        match words.next().unwrap_or_default().trim_end_matches(',') {
            "pass" | "passed" => tests.passed += value,
            "skip" | "skipped" | "todo" | "pending" => tests.skipped += value,
            "fail" | "failed" | "cancelled" => tests.failed += value,
            _ => {}
        }
    }
    tests
}

fn reported(output: &str, expected: Option<&str>) -> Result<Tests> {
    let output = plain(output);
    if let Some(file) = expected {
        // Package managers echo the invocation even if the runner filters
        // out the named file. Look for its path in the reporter's results.
        let file = file.trim_start_matches("./");
        ensure!(
            output.lines().map(str::trim).any(|line| {
                let result = ["✓ ", "✔ ", "× ", "✗ ", "↓ ", "PASS ", "FAIL "]
                    .iter()
                    .any(|prefix| line.starts_with(prefix))
                    || line.ends_with(':')
                    || line.ends_with("%]");
                let path = line.split_once(" > ").map_or(line, |(path, _)| path);
                result
                    && path.match_indices(file).any(|(start, _)| {
                        path[..start]
                            .chars()
                            .next_back()
                            .is_none_or(|c| c.is_whitespace() || c == '/')
                            && path[start + file.len()..]
                                .chars()
                                .next()
                                .is_none_or(|c| c.is_whitespace() || c == ':')
                    })
            }),
            "Expected test file missing from the runner output"
        );
    }
    // A project script can run several suites, e.g. one for each theme.
    let summaries = output
        .lines()
        .filter_map(|s| {
            let s = s.trim();
            s.strip_prefix("Tests ")
                .or_else(|| s.strip_prefix("Tests:"))
        })
        .collect::<Vec<_>>();
    let mut tests = if !summaries.is_empty() {
        counts(&summaries.join(" "))
    } else {
        // Bun emits one count per line before its final "Ran ... tests".
        let footer = output
            .trim_end()
            .lines()
            .rev()
            .take_while(|line| !line.trim().is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        counts(&footer)
    };
    for line in output.lines().map(str::trim) {
        // Bun repeats previously listed failing names in the summary.
        if line.ends_with(" tests failed:") || line.ends_with(" test failed:") {
            break;
        }
        if let Some(name) = line
            .strip_prefix("(pass) ")
            .or_else(|| line.strip_prefix("(fail) "))
        {
            tests
                .names
                .push(name.rsplit_once(" [").map_or(name, |(s, _)| s).to_owned());
        } else if let Some(name) = line
            .strip_prefix("✓ ")
            .filter(|s| !s.contains(" tests)") && !s.contains(" test)"))
        {
            tests.names.push(
                name.rsplit_once(' ')
                    .filter(|(_, ms)| ms.ends_with("ms"))
                    .map_or(name, |(s, _)| s)
                    .to_owned(),
            );
        }
    }
    ensure!(
        tests.passed + tests.skipped + tests.failed > 0,
        "No test results reported"
    );
    Ok(tests)
}

pub(super) fn read(check: &Requirement, log: &Path) -> Result<Option<Tests>> {
    if check.evidence() == Evidence::Exit {
        return Ok(None);
    }
    let bytes = fs::read(log)?;
    let output = String::from_utf8_lossy(&bytes);
    let expected = check.expected_test.as_deref();
    if matches!(check.evidence(), Evidence::Tap | Evidence::NodeTest)
        || output.contains("TAP version")
    {
        return tap(&output, expected).map(Some);
    }
    if suite(check) || output.contains("Test Files") || output.contains("bun test v") {
        return reported(&output, expected).map(Some);
    }
    let lower = output.to_lowercase();
    ensure!(
        ![
            "no tests",
            "no test files",
            "0 tests",
            "skipped",
            "# skip",
            "# todo"
        ]
        .iter()
        .any(|s| lower.contains(s)),
        "Expected a completed assertion"
    );
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tap_requires_real_completed_tests() -> Result<()> {
        let data = "ok 1 - picker.test.mjs\n# tests 1\n# pass 1\n# skipped 0\n";
        assert!(tap(data, Some("picker.test.mjs")).is_err());
        assert!(tap(data, None).is_err());
        let data = data.replace("picker.test.mjs", "shows approved label");
        let verified = tap(&data, Some("picker.test.mjs"))?;
        assert!(verified.passing());
        assert_eq!(verified.names, ["shows approved label"]);
        assert!(tap(&data.replace("skipped 0", "skipped 1"), None).is_err());
        assert!(tap("v24.0", None).is_err());
        assert!(
            !tap(
                "ok 1 - color # SKIP\n# tests 1\n# pass 0\n# skipped 1\n",
                None
            )?
            .passing()
        );
        Ok(())
    }

    #[test]
    fn a_passing_suite_cannot_hide_a_skipped_or_absent_required_file() -> Result<()> {
        let report = "✓ other.test.js (1 test)\nTests 1 passed (1)";
        let skipped = format!("↓ picker.test.js\nTests 1 skipped (1)\n{report}");
        assert!(!reported(&skipped, Some("picker.test.js"))?.passing());
        let echoed = format!("> vitest run picker.test.js\n{report}");
        assert!(reported(&echoed, Some("picker.test.js")).is_err());
        assert!(
            reported(
                &report.replace("other", "picker label"),
                Some("picker label.test.js")
            )?
            .passing()
        );
        let tap_output = "ok 1 - picker.test.js\nok 2 - unrelated\n# tests 2\n# pass 2\n";
        assert!(tap(tap_output, Some("picker.test.js")).is_err());
        Ok(())
    }

    #[test]
    fn native_reporters_preserve_counts_and_names_and_reject_missing_evidence() -> Result<()> {
        let vitest = " \x1b[32m✓\x1b[39m storybook (chromium)  Picker.stories.tsx > Phone 138ms\n Test Files 1 passed (1)\n\x1b[2m      Tests  \x1b[22m1 passed (1)\n Duration 1.8s\n";
        let result = reported(vitest, Some("Picker.stories.tsx"))?;
        assert_eq!(
            result.names,
            ["storybook (chromium)  Picker.stories.tsx > Phone"]
        );
        assert!(result.passing());
        assert!(reported(vitest, Some("Other.stories.tsx")).is_err());
        let bun = "bun test v1.4.4\n\ntests/render.test.tsx:\n(pass) updates the caller [3.1ms]\n\n 1 pass\n 0 fail\n 2 expect() calls\nRan 1 test across 1 file. [1.56s]\n";
        let result = reported(bun, Some("./tests/render.test.tsx"))?;
        assert_eq!(result.names, ["updates the caller"]);
        assert!(result.passing());
        assert!(!reported(&bun.replace("0 fail", "1 skip\n 0 fail"), None)?.passing());
        assert!(!reported("Tests 2 passed | 1 skipped (3)", None)?.passing());
        assert!(!reported("Tests 1 failed | 2 passed (3)", None)?.passing());
        assert!(reported("No test files found, exiting with code 0", None).is_err());
        assert!(reported("0 pass\n0 fail\nRan 0 tests", None).is_err());
        Ok(())
    }

    #[test]
    fn a_review_cannot_convert_an_unrelated_command_or_empty_script_into_an_assertion() -> Result<()>
    {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        fs::write(root.join("empty.js"), "process.exit(0)")?;
        let empty_suite: Requirement = serde_json::from_value(json!({
            "id":"behaviour","purpose":"Read model state","evidence":"exit",
            "argv":["node","--test","empty.js"],"expectedTest":"empty.js"
        }))?;
        assert!(empty_suite.validate(root, &Default::default()).is_err());
        let reviewed = |args: &[&str]| -> Result<()> {
            let item: Requirement = serde_json::from_value(json!({
                "id":"behaviour","purpose":"Read model state","evidence":"assertion",
                "argv":args,"review":"The model is selected"
            }))?;
            item.validate(root, &Default::default())
        };
        for argv in [
            &["/bin/true"][..],
            &["sh", "-c", "exit 0"],
            &["node", "empty.js"],
            &["node", "--test", "empty.js"],
            &["node", "-e", "process.exit(0)"],
            &["node", "-e", "console.log('assert')"],
            &["node", "-e", "require('node:assert').ok(true)"],
            &[
                "node",
                "-e",
                "require('node:assert'); require('fs').readFileSync('empty.js')",
            ],
            &["npm", "run", "build"],
        ] {
            assert!(reviewed(argv).is_err(), "{argv:?}");
        }
        reviewed(&[
            "node",
            "-e",
            "require('node:assert/strict').ok(require('fs').existsSync('picker.js'))",
        ])?;
        reviewed(&[
            "../../node_modules/.bin/vitest",
            "run",
            "--project=storybook",
        ])?;
        reviewed(&["bun", "test", "tests/render.test.tsx"])?;
        Ok(())
    }
}
