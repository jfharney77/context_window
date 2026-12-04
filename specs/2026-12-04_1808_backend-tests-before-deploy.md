# Run the backend test suite in CI before deploying

Idea `context_window-1204-1`, approved 2026-12-04.

## Critique

`.gitlab-ci.yml` deploys both services to Railway on every push to the default branch, and the
only backend gate is `validate-backend`, which checks that `main.py` imports. The 170-test pytest
suite in `backend/test_main.py` never runs in CI. A change that breaks loading, tokenizing or any
endpoint ships as long as the module still imports.

## Current state

- `validate` stage: `validate-frontend` (`npm ci && npm run build`) and `validate-backend`
  (`pip install -r requirements.txt`, then `import main`).
- `deploy` stage, default branch only: `deploy-backend` needs `validate-backend`;
  `deploy-frontend` needs `validate-frontend`.
- The GitHub repo has no Actions workflows, so CI is GitLab only.
- Running the suite needs:
  - `requirements.txt` plus `requirements-dev.txt` (pytest, httpx), on Python 3.12 like the
    existing jobs.
  - Network on first run: tiktoken downloads the `cl100k_base` and `o200k_base` encodings, and
    `transformers` downloads the public Llama 3 tokenizer (`NousResearch/Meta-Llama-3.1-8B`, no
    token needed). Without them 12 tests fail, because counts fall back to estimates.
  - No secrets. The suite must run without the app's own settings: with `API_KEY` set, 158 tests
    fail (every request gets a 401); with `CV_LOCAL_ROOT` set, 7 fail.

## Spec

1. Add a `test-backend` job to the `validate` stage, on the same `python:3.12-slim` image:
   install `requirements.txt` and `requirements-dev.txt`, then run `python -m pytest -q` from
   `backend/`. It runs on every pipeline, branches and merge requests included, like the other
   validate jobs.
2. Before running pytest, unset the app's runtime settings (`API_KEY`, `CV_ALLOW_LOCAL_PATHS`,
   `CV_LOCAL_ROOT`, `ALLOWED_PATHS`, the rate-limit, size and session settings, and the
   Gist/Notion/Linear/Jira settings) so a project-level CI/CD variable can never change what the
   tests see. GitLab project variables override job variables in the YAML, so this has to be an
   `unset` in the script, not a `variables:` entry.
3. Cache pip downloads, the tiktoken encodings and the Hugging Face tokenizer under
   `.cache/` in the project directory, keyed on the two requirements files, so most runs
   need no downloads and a network blip is less likely to fail a deploy.
4. Write a JUnit report (`backend/report.xml`) and publish it as a GitLab test report, kept
   for a week, so a failing test shows by name on the pipeline and merge request.
5. Gate both deploys on it: `deploy-backend` needs `validate-backend` and `test-backend`;
   `deploy-frontend` needs `validate-frontend` and `test-backend`. The frontend waits too, so a
   failing backend never leaves a new frontend talking to the old backend.
6. Leave `validate-backend` as it is: it fails fast on an import error.

## Acceptance

- [ ] `.gitlab-ci.yml` parses as YAML and has a `test-backend` job in `validate`.
- [ ] `deploy-backend` and `deploy-frontend` both list `test-backend` in `needs`.
- [ ] Locally on Python 3.12, with the tiktoken encodings available, `python -m pytest -q` in
      `backend/` passes 169 of 170; the remaining test needs the Hugging Face download, which CI
      has and this build sandbox does not.
- [ ] A failing test fails the pipeline before any deploy job starts.

## Out of scope

- Moving CI to GitHub Actions.
- Frontend tests (there are none yet).
- Fixing the `on_event` deprecation warnings pytest reports.
