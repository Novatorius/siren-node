# Evaluation cases for the coding-agent skills

These cases test the skills in `skills/` and stay out of the npm package. Each case is a prompt, a
project fixture and success criteria written before any run. A run compares two fresh
`claude -p` sessions, one with the skill folder in the project's `.claude/skills` and one
without, with the same fixture, prompt, CLI build and Siren.

- `siren-build-app/cases.md` and `siren-debug-app/cases.md` hold the paired cases.
- `routing.json` holds labelled prompts for both skills with near-miss negatives. A routing run
  installs both skills, sends each prompt, and records which skill the session loaded, if any.

Run against a sandbox organization where one is reachable. A case that must run against a live
organization goes through a guard that refuses every write, so no run can change it. Results are
saved to Navigator as sources titled "Findings: eval of <skill-name> ...". The first round and its
re-run are in "Findings: evaluation and review of Siren's developer workflow skills".
